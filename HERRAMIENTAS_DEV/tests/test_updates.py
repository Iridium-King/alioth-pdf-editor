import hashlib
import io
import json
import os
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import Mock, patch

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT))
import _credentials as credentials
import _update_files as files
import _updates as updates


def release(version='3.2.73', data=b'editor'):
    tag = 'v' + version
    return dict(tag_name=tag, draft=False, prerelease=False, body='Novedades', assets=[
        dict(name=files.PUBLIC_EXE, state='uploaded', size=len(data),
             browser_download_url=updates.asset_url(tag), digest='sha256:' + hashlib.sha256(data).hexdigest())])


class UpdatesTests(unittest.TestCase):
    def setUp(self):
        self.root = Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.enterContext(patch.dict(os.environ, LOCALAPPDATA=str(self.root), APPDATA=str(self.root)))
        self.target = self.root / files.PERSONAL_EXE
        self.manager = updates.Updates(self.target, '3.2.72', True)
        self.get = self.enterContext(patch.object(updates, 'get', side_effect=AssertionError('network')))
        self.launch = self.enterContext(patch.object(updates, 'start_swap', side_effect=AssertionError('process')))

    def test_local_profile_migration_keeps_newer_keys_and_does_not_reencrypt(self):
        path = files.profile_path(self.target)
        path.parent.mkdir()
        path.write_text('[a]\napi_key = newer\n', encoding='utf-8')
        with patch.object(credentials, 'protect', side_effect=lambda s: 'dpapi:' + s) as protect, \
                patch.object(credentials, 'reveal', side_effect=lambda s: s.removeprefix('dpapi:')):
            credentials.migrate_config(path, b'[a]\napi_key=old\napi_key_2=second\nendpoint=test')
            credentials.migrate_config(path)
        self.assertEqual(protect.call_count, 2)
        text = path.read_text(encoding='utf-8')
        self.assertIn('api_key = dpapi:newer', text)
        self.assertIn('api_key_2 = dpapi:second', text)
        self.assertNotIn('old', text)
        self.assertIn('endpoint = test', text)
        self.assertNotEqual(path, files.profile_path(self.root / files.PUBLIC_EXE))

    def test_failed_migration_keeps_original(self):
        path = self.root / 'config.ini'
        original = b'[a]\napi_key=demo'
        path.write_bytes(original)
        with patch.object(credentials, 'protect', side_effect=OSError()), self.assertRaises(OSError):
            credentials.migrate_config(path)
        self.assertEqual(path.read_bytes(), original)

    def test_stable_releases_only_and_strict_asset_identity(self):
        self.assertIsNone(updates.release_info(release('3.2.9'), '3.2.72'))
        self.assertIsNone(updates.release_info(release('3.2.72'), '3.2.72'))
        for key in ('draft', 'prerelease'):
            with self.assertRaises(ValueError):
                updates.release_info({**release(), key: True}, '3.2.72')
        for key, value in [('name', files.PERSONAL_EXE), ('browser_download_url', 'https://example.invalid/a'),
                           ('size', updates.MAX_BYTES + 1), ('digest', None)]:
            data = release()
            data['assets'][0][key] = value
            with self.assertRaises(ValueError):
                updates.release_info(data, '3.2.72')
        with self.assertRaises(ValueError):
            updates.GitHubRedirects().redirect_request(None, None, 302, '', {}, 'http://github.com/test')

    def test_opt_in_manual_check_daily_limit_skip_and_cache(self):
        manager = self.manager
        response = io.BytesIO(json.dumps(release()).encode())
        response.status = 200
        self.get.side_effect = [response]
        with patch.object(manager, 'launch', side_effect=lambda _, operation: operation()):
            manager.request({'action': 'tick'})
            self.get.assert_not_called()
            manager.request({'action': 'auto', 'enabled': True})
            self.assertEqual(manager.request({'action': 'tick'})['offer']['version'], '3.2.73')
            manager.request({'action': 'skip', 'version': '3.2.73'})
            reopened = updates.Updates(self.target, '3.2.72', True)
            self.assertTrue(reopened.request({'action': 'tick'})['skipped'])
            self.get.assert_called_once_with(updates.LATEST)

    def test_no_download_without_native_confirmation(self):
        self.manager.offer = updates.release_info(release(), '3.2.72')
        with patch.object(updates, '_message', return_value=7):
            self.manager.prepare('download', '3.2.73')
        self.get.assert_not_called()
        self.assertIsNone(self.manager.pending)
        self.assertTrue(self.manager.finish())
        self.launch.assert_not_called()

    def test_incomplete_or_corrupt_payload_never_eligible(self):
        info = updates.release_info(release(), '3.2.72')
        for data in (b'ed', b'xxxxxx', b'editorX'):
            response = io.BytesIO(data)
            response.status = 200
            self.get.side_effect = [response]
            with self.assertRaises(ValueError):
                updates.download(info, self.root / 'download', lambda progress: None)
        self.assertFalse(self.manager.ready.exists())

    def test_bad_signature_preserves_installed_copy(self):
        self.target.write_bytes(b'current')
        source = self.root / 'candidate'
        source.write_bytes(b'new')
        with patch.object(files, 'verify_editor', side_effect=ValueError()), self.assertRaises(ValueError):
            files.copy_verified(source, self.target, '3.2.73', files.digest(source))
        self.assertEqual(self.target.read_bytes(), b'current')

    def test_restore_requires_local_record_and_unchanged_legacy_keys(self):
        path = files.profile_path(self.target)
        path.parent.mkdir()
        path.write_text('[a]\napi_key=dpapi:sample', encoding='utf-8')
        copy = files.snapshot(self.target, files.LEGACY)
        copy.parent.mkdir(parents=True)
        copy.write_bytes(b'previous')
        self.assertFalse(self.manager.status()['previous'])
        files.atomic_json(copy.with_suffix('.restore.json'),
                          dict(target=str(self.target), hash=files.digest(copy), keys=credentials.key_stamp(path)))
        self.assertEqual(self.manager.status()['previous'], [files.LEGACY])
        path.write_text('[a]\n', encoding='utf-8')
        with self.assertRaises(ValueError):
            self.manager.request({'action': 'restore', 'version': files.LEGACY})

    def test_cancel_and_shutdown(self):
        self.manager.busy = 'download'
        self.assertFalse(self.manager.finish())
        self.manager.request({'action': 'cancel'})
        self.assertTrue(self.manager.stop.is_set())
        self.manager.busy = None
        self.manager.pending = dict(version='3.2.73', restore=False)
        self.manager.request({'action': 'cancel'})
        self.assertTrue(self.manager.finish())
        self.launch.assert_not_called()

    def test_approved_change_launches_once_at_shutdown(self):
        self.manager.pending = dict(version='3.2.73', restore=False)
        self.launch.side_effect = None
        self.launch.assert_not_called()
        self.assertTrue(self.manager.finish())
        self.assertTrue(self.manager.finish())
        self.launch.assert_called_once_with(self.target, '3.2.72', self.manager.pending)

    def test_swap_uses_local_backup_and_recovers_after_a_failed_postcheck(self):
        old, new = b'current', b'candidate'
        backup = files.snapshot(self.target, '3.2.72')
        backup.parent.mkdir(parents=True)
        backup.write_bytes(old)
        candidate = self.manager.ready
        profile = files.profile_path(self.target)
        profile.parent.mkdir()
        profile.write_bytes(b'[general]\nopen_mode=tab')
        gui = Mock()
        for fail in (False, True):
            self.target.write_bytes(old)
            candidate.write_bytes(new)
            files.atomic_json(self.manager.root / 'apply.json', dict(
                current='3.2.72', version='3.2.73', original=files.digest(backup),
                hash=files.digest(candidate), restore=False))

            def verify(path, version, expected, **kwargs):
                if fail and path == self.target and version == '3.2.73':
                    raise ValueError()
                self.assertEqual(files.digest(path), expected)

            with patch.dict(sys.modules, win32gui=gui), patch.object(sys, 'frozen', True, create=True), \
                    patch.object(sys, 'executable', str(backup)), patch.object(files, '_message'), \
                    patch.object(files, 'verify_editor', side_effect=verify):
                result = files.run_swap([str(self.target)], '3.2.72')
            self.assertEqual(result, int(fail))
            self.assertEqual(self.target.read_bytes(), old if fail else new)
            self.assertEqual(backup.read_bytes(), old)
            self.assertEqual(profile.read_bytes(), b'[general]\nopen_mode=tab')
            self.assertFalse((self.manager.root / 'apply.json').exists())

    def test_only_three_previous_snapshots_kept_per_executable(self):
        other = self.root / files.PUBLIC_EXE
        for target in (self.target, other):
            for version in ('3.2.72', '3.2.73', '3.2.74', '3.2.75'):
                copy = files.snapshot(target, version)
                copy.parent.mkdir(parents=True)
                copy.write_bytes(b'local snapshot')
        files.trim_history(self.target, '3.2.76')
        self.assertEqual(len(files.history(self.target, '3.2.76')), 3)
        self.assertEqual(len(files.history(other, '3.2.76')), 4)
