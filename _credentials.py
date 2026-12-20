"""Store Windows credentials outside the portable editor."""
import configparser
import base64
import hashlib
import os
from pathlib import Path
import tempfile


def protect(value):
    import win32crypt
    blob = win32crypt.CryptProtectData(value.encode('utf-8'), 'Alioth PDF API key', None, None, None, 0)
    return 'dpapi:' + base64.b64encode(blob[-1] if isinstance(blob, tuple) else blob).decode('ascii')


def reveal(value):
    if not value or not value.startswith('dpapi:'):
        return value or ''
    import win32crypt
    blob = win32crypt.CryptUnprotectData(base64.b64decode(value[6:], validate=True), None, None, None, 0)
    return (blob[-1] if isinstance(blob, tuple) else blob).decode('utf-8')


def save_config(path, cfg):
    path = Path(path)
    path.parent.mkdir(parents=True, exist_ok=True)
    fd, name = tempfile.mkstemp(dir=path.parent, prefix='.alioth-', suffix='.ini')
    try:
        with os.fdopen(fd, 'w', encoding='utf-8') as stream:
            cfg.write(stream)
            stream.flush()
            os.fsync(stream.fileno())
        os.replace(name, path)
    finally:
        Path(name).unlink(missing_ok=True)


def key_stamp(path):
    cfg = configparser.ConfigParser(interpolation=None)
    with path.open(encoding='utf-8-sig') as stream:
        cfg.read_file(stream)
    values = sorted((section, key, value) for section in cfg.sections()
                    for key, value in cfg.items(section) if key.startswith(('api_key', 'endpoint')))
    return hashlib.sha256(repr(values).encode('utf-8')).hexdigest()


def same_credentials(portable, profile):
    def values(path):
        cfg = configparser.ConfigParser(interpolation=None)
        with path.open(encoding='utf-8-sig') as stream:
            cfg.read_file(stream)
        return {(section, key): reveal(value) if key.startswith('api_key') else value
                for section in cfg.sections() for key, value in cfg.items(section)
                if key.startswith(('api_key', 'endpoint')) and value.strip()}
    try:
        return values(portable) == values(profile)
    except Exception:
        return False


def migrate_config(path, embedded=b'', portable=None):
    """Read the effective legacy settings. Never replace a newer local key."""
    path = Path(path)
    cfg = configparser.ConfigParser(interpolation=None)
    if embedded:
        cfg.read_string(embedded.decode('utf-8-sig'))
    changed = bool(embedded)
    current = configparser.ConfigParser(interpolation=None)
    if path.exists():
        with path.open(encoding='utf-8-sig') as stream:
            current.read_file(stream)
    import_portable = (portable and Path(portable).is_file() and Path(portable).resolve() != path.resolve()
                       and not current.getboolean('alioth_migration', 'portable_imported', fallback=False))
    if import_portable:
        with Path(portable).open(encoding='utf-8-sig') as stream:
            cfg.read_file(stream)
        changed = True
    cfg.read_dict(current)
    if import_portable:
        if not cfg.has_section('alioth_migration'):
            cfg.add_section('alioth_migration')
        cfg.set('alioth_migration', 'portable_imported', 'true')
    for section in cfg.values():
        for name, value in list(section.items()):
            if not name.startswith('api_key') or not value.strip():
                continue
            clear = reveal(value)
            if not clear:
                raise ValueError('Credencial ilegible')
            if not value.startswith('dpapi:'):
                encrypted = protect(clear)
                if reveal(encrypted) != clear:
                    raise ValueError('No se pudo proteger la credencial')
                section[name] = encrypted
                changed = True
    if changed:
        save_config(path, cfg)
