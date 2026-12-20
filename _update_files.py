"""Offline verification and atomic replacement of the portable Windows editor."""
import ctypes as ct
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys
import tempfile
import time
import uuid


SIGNER = 'e7a3eef42a79f92cfb072ce7e439d89e4eb9790a593e20b46f9b0380b7b1ce37'
PUBLIC_EXE = 'Alioth_PDF_Editor_Distribucion.exe'
PERSONAL_EXE = 'Alioth_PDF_Editor_Personal.exe'
PROFILE = 'AliothPDF.Profile1'
LEGACY = '3.2.71'
VERSION = re.compile(r'(?:0|[1-9]\d{0,4})(?:\.(?:0|[1-9]\d{0,4})){2}', re.ASCII)


def numbers(version):
    if not isinstance(version, str) or not VERSION.fullmatch(version):
        raise ValueError('Versión inválida')
    return tuple(map(int, version.split('.')))


def digest(path):
    with path.open('rb') as stream:
        return hashlib.file_digest(stream, 'sha256').hexdigest()


def update_root(target):
    identity = hashlib.sha256(os.path.normcase(str(target.absolute())).encode('utf-8')).hexdigest()[:24]
    return Path(os.environ['LOCALAPPDATA']) / 'AliothPDFEditor' / 'Updates' / identity


def atomic_json(path, data):
    path.parent.mkdir(parents=True, exist_ok=True)
    fd, name = tempfile.mkstemp(dir=path.parent, prefix='.settings-')
    try:
        with os.fdopen(fd, 'w', encoding='utf-8') as stream:
            json.dump(data, stream, ensure_ascii=False)
            stream.flush()
            os.fsync(stream.fileno())
        os.replace(name, path)
    finally:
        Path(name).unlink(missing_ok=True)


def _trusted_signer(path):
    """Inspect the actual WinVerifyTrust signer, with no network retrieval."""
    ptr, uint = ct.c_void_p, ct.c_uint32

    class FileInfo(ct.Structure):
        _fields_ = [('size', uint), ('path', ct.c_wchar_p), ('file', ptr), ('subject', ptr)]

    class TrustData(ct.Structure):
        _fields_ = [('size', uint), ('callback', ptr), ('client', ptr), ('ui', uint),
                    ('revocation', uint), ('choice', uint), ('info', ptr), ('action', uint),
                    ('state', ptr), ('url', ptr), ('flags', uint), ('context', uint), ('settings', ptr)]

    class Certificate(ct.Structure):
        _fields_ = [('encoding', uint), ('der', ptr), ('length', uint)]

    class ProviderCert(ct.Structure):
        _fields_ = [('size', uint), ('cert', ct.POINTER(Certificate))]

    lib = ct.WinDLL('wintrust.dll', winmode=0x800)
    verify = lib.WinVerifyTrust
    verify.argtypes = (ptr, ptr, ct.POINTER(TrustData))
    verify.restype = ct.c_long
    provider = lib.WTHelperProvDataFromStateData
    provider.argtypes, provider.restype = [ptr], ptr
    signer = lib.WTHelperGetProvSignerFromChain
    signer.argtypes, signer.restype = [ptr, uint, ct.c_int, uint], ptr
    certificate = lib.WTHelperGetProvCertFromChain
    certificate.argtypes, certificate.restype = [ptr, uint], ct.POINTER(ProviderCert)
    policy = ct.create_string_buffer(uuid.UUID('00aac56b-cd44-11d0-8cc2-00c04fc295ee').bytes_le)
    file = FileInfo(ct.sizeof(FileInfo), str(path))
    data = TrustData(size=ct.sizeof(TrustData), ui=2, choice=1, info=ct.addressof(file),
                     action=1, flags=0x1000 | 0x10)
    try:
        if verify(None, policy, ct.byref(data)) or not data.state:
            return False
        chain = provider(data.state)
        leaf = signer(chain, 0, 0, 0) if chain else None
        item = certificate(leaf, 0) if leaf else None
        if not item or not item.contents.cert:
            return False
        cert = item.contents.cert.contents
        return hashlib.sha256(ct.string_at(cert.der, cert.length)).hexdigest() == SIGNER
    finally:
        if data.state:
            data.action = 2
            verify(None, policy, ct.byref(data))


def verify_editor(path, version, expected=None, *, legacy=False):
    import win32api
    numbers(version)
    if not path.is_file() or path.is_symlink() or not _trusted_signer(path):
        raise ValueError('Firma de Alioth no válida')
    def field(name):
        return win32api.GetFileVersionInfo(str(path), '\\StringFileInfo\\040904B0\\' + name)
    if (field('ProductName') != 'ALIOTH PDF EDITOR' or field('ProductVersion') != version
            or field('InternalName') != ('AliothPDF' if legacy else PROFILE)):
        raise ValueError('Editor o perfil incompatible')
    actual = digest(path)
    if expected is not None and actual != expected:
        raise ValueError('SHA-256 incorrecto')
    return actual


def copy_verified(source, target, version, expected, *, legacy=False):
    """Stage on the destination volume. Keep the original until the last rename."""
    target.parent.mkdir(parents=True, exist_ok=True)
    fd, name = tempfile.mkstemp(prefix='.alioth-', suffix='.exe', dir=target.parent)
    staged = Path(name)
    try:
        with os.fdopen(fd, 'wb') as output, source.open('rb') as stream:
            shutil.copyfileobj(stream, output, 1024 * 1024)
            output.flush()
            os.fsync(output.fileno())
        verify_editor(staged, version, expected, legacy=legacy)
        for attempt in range(61):
            try:
                os.replace(staged, target)
                return
            except PermissionError:
                if attempt == 60:
                    raise
                time.sleep(.25)
    finally:
        staged.unlink(missing_ok=True)


def snapshot(target, version):
    numbers(version)
    return update_root(target) / 'history' / version / target.name


def profile_path(target):
    profile = 'AliothPDF' if target.name == PERSONAL_EXE else 'AliothPDF-Distribucion'
    return Path(os.environ['APPDATA']) / profile / 'config.ini'


def legacy_compatible(target, record):
    from _credentials import key_stamp, same_credentials
    portable = target.with_name('config.ini')
    profile = profile_path(target)
    if portable.exists():
        if portable.is_symlink() or not same_credentials(portable, profile):
            return False
        if record.get('portable') and record['portable'] != key_stamp(portable):
            return False
    elif record.get('portable'):
        return False
    if target.name == PUBLIC_EXE:
        return True
    return bool(record.get('keys')) and record['keys'] == key_stamp(profile)


def restore_record(target, version):
    record = json.loads(snapshot(target, version).with_suffix('.restore.json').read_text(encoding='utf-8'))
    if (Path(record['target']) != target or not re.fullmatch('[a-f0-9]{64}', record['hash'])
            or (version == LEGACY and not legacy_compatible(target, record))):
        raise ValueError('Respaldo no compatible')
    return record


def history(target, current):
    folder = update_root(target) / 'history'
    if not folder.is_dir():
        return []
    paths = [p / target.name for p in folder.iterdir() if VERSION.fullmatch(p.name)
             and p.name != current and not p.is_symlink() and not os.path.isjunction(p)
             and (p / target.name).is_file() and not (p / target.name).is_symlink()]
    return sorted(paths, key=lambda p: p.stat().st_mtime_ns, reverse=True)


def trim_history(target, current):
    for old in history(target, current)[3:]:
        old.unlink(missing_ok=True)
        old.with_suffix('.restore.json').unlink(missing_ok=True)
        try:
            old.parent.rmdir()
        except OSError:
            pass


def start_swap(target, current, pending):
    # A verified copy of this editor can wait for the one-file launcher to exit.
    backup = snapshot(target, current)
    verify_editor(backup, current, pending['original'])
    request = update_root(target) / 'apply.json'
    atomic_json(request, dict(pending, current=current))
    try:
        subprocess.Popen([str(backup), '--apply-editor-update', str(target)], cwd=backup.parent,
                         env=dict(os.environ, PYINSTALLER_RESET_ENVIRONMENT='1'), close_fds=True)
    except OSError:
        request.unlink(missing_ok=True)
        raise


def _message(text, flags=0x10):
    return ct.windll.user32.MessageBoxW(None, text, 'Alioth PDF Editor', flags | 0x10000)


def run_swap(args, current):
    """Run only from the matching backup, never a command supplied by a release."""
    import win32gui
    window = None
    try:
        target, = args
        target, backup = Path(target), Path(sys.executable)
        if (not getattr(sys, 'frozen', False) or not target.is_absolute()
                or target.name not in (PERSONAL_EXE, PUBLIC_EXE) or target.is_symlink()
                or backup != snapshot(target, current)):
            raise ValueError()
        request = update_root(target) / 'apply.json'
        change = json.loads(request.read_text(encoding='utf-8'))
        request.unlink()
        version, expected, original = change['version'], change['hash'], change['original']
        if (change['current'] != current or version == current
                or not re.fullmatch('[a-f0-9]{64}', expected) or not re.fullmatch('[a-f0-9]{64}', original)
                or change['restore'] != (numbers(version) < numbers(current))):
            raise ValueError()
        window = win32gui.CreateWindow('STATIC', '   Alioth PDF Editor   ·   Instalando v' + version + '…',
                                       0x90C00200, 80, 80, 390, 76, 0, 0, 0, None)
        win32gui.UpdateWindow(window)
        verify_editor(backup, current, original)
        verify_editor(target, current, original)
        source = update_root(target) / 'ready.exe'
        legacy = version == LEGACY
        if change['restore'] and restore_record(target, version)['hash'] != expected:
            raise ValueError()
        verify_editor(source, version, expected, legacy=legacy)
        atomic_json(backup.with_suffix('.restore.json'), {'target': str(target), 'hash': original})
        copy_verified(source, target, version, expected, legacy=legacy)
        try:
            verify_editor(target, version, expected, legacy=legacy)
        except Exception:
            copy_verified(backup, target, current, original)
            raise
        try:
            source.unlink(missing_ok=True)
            trim_history(target, version)
        except OSError:
            pass
        return 0
    except Exception:
        _message('No se completó el cambio de versión. Cierra todas las instancias de Alioth y vuelve a intentarlo.')
        return 1
    finally:
        if window:
            win32gui.DestroyWindow(window)


def recover_backup(current):
    """Double-click recovery when the installed editor cannot open its preferences."""
    backup = Path(sys.executable)
    meta = backup.with_suffix('.restore.json')
    if not meta.is_file() or backup.parent.name != current:
        return False
    try:
        record = json.loads(meta.read_text(encoding='utf-8'))
        target = Path(record['target'])
        if (target.name not in (PUBLIC_EXE, PERSONAL_EXE) or target.is_symlink()
                or backup != snapshot(target, current)):
            raise ValueError()
        verify_editor(backup, current, record['hash'])
        if _message(f'¿Restaurar Alioth PDF Editor v{current} en\n{target}?\n\nCierra el editor antes de confirmar.', 0x124) == 6:
            copy_verified(backup, target, current, record['hash'])
            _message('Versión restaurada. Puedes abrir el editor.', 0x40)
    except Exception:
        _message('No se pudo restaurar la copia local.')
    return True
