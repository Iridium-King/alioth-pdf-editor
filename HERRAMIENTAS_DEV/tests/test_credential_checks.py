import configparser
import io
import json
from pathlib import Path
import sys
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[2]))
import _proxy as proxy


class CredentialChecks(unittest.TestCase):
    def setUp(self):
        self.opener = self.enterContext(patch.object(proxy.urllib.request, 'build_opener')).return_value
        self.enterContext(patch.multiple(proxy, _KEY_HEALTH=proxy.OrderedDict(), _KEY_CHECKS={}, _EVENT_QUEUES={}))
        self.cfg = configparser.ConfigParser()
        self.cfg.read_dict({'groq': {'api_key_2': 'fake-first', 'api_key_7': 'fake-second'}})
        self.enterContext(patch.object(proxy, 'load_config', return_value=self.cfg))

    def rows(self):
        result = proxy._secure_credential_status(self.cfg)
        self.assertNotIn('fake-', json.dumps(result))
        return result['slots']['groq']

    def check(self, slot):
        handler = object.__new__(proxy.AliothHandler)
        handler._read_body = lambda: json.dumps({'provider': 'groq', 'slot': slot}).encode()
        handler._send_json = lambda code, data: (code, data)
        return handler._check_secure_credential()

    def test_exact_slot_and_recovery(self):
        slot = self.rows()[1]['slot']
        self.opener.open.assert_not_called()
        self.opener.open.side_effect = [
            proxy.urllib.error.HTTPError('mock', 429, 'mock', {}, io.BytesIO()),
            io.BytesIO(b'{"data":[{"id":"mock"}]}'),
        ]
        self.assertEqual(self.check(slot)[1]['checkStatus'], 'quota')
        self.assertEqual(self.check(slot)[1]['checkStatus'], 'verified')
        first, second = self.rows()
        self.assertEqual(first['status'], 'unknown')
        self.assertEqual(second['status'], 'verified')
        self.assertGreater(second['checkedAt'], 0)
        self.assertGreaterEqual(second['elapsedMs'], 0)
        request = self.opener.open.call_args.args[0]
        self.assertEqual(request.get_header('Authorization'), 'Bearer fake-second')
        self.assertNotIn('fake-', request.full_url)
        self.assertIsNone(request.data)

    def test_replaced_slot_cannot_check_different_key(self):
        slot = self.rows()[0]['slot']
        self.cfg.set('groq', 'api_key_2', 'fake-new')
        self.assertEqual(self.check(slot)[0], 404)
        self.opener.open.assert_not_called()

    def test_reject_untrusted_azure_endpoint_and_invalid_response(self):
        for url in ('http://localhost', 'https://sample.cognitiveservices.azure.com.invalid'):
            self.assertEqual(proxy._probe_credential('azure', 'fake', url), 'endpoint')
        self.opener.open.assert_not_called()
        self.opener.open.return_value = io.BytesIO(b'<html>sign in</html>')
        self.assertEqual(proxy._probe_credential('gemini', 'fake'), 'response')
