"""One-time local deployment from 3.2.71. No uploads or program launches."""
import argparse
from pathlib import Path
import sys

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))
from _credentials import key_stamp, migrate_config
from _update_files import (LEGACY, PERSONAL_EXE, PUBLIC_EXE, atomic_json, copy_verified, digest,
                           numbers, profile_path, snapshot, verify_editor)
from build_executables import get_app_version


def upgrade(target, source, version):
    from PyInstaller.archive.readers import CArchiveReader
    if (target.name not in (PERSONAL_EXE, PUBLIC_EXE) or source.name not in (target.name, PUBLIC_EXE)
            or target == source or target.is_symlink() or numbers(version) <= numbers(LEGACY)):
        raise ValueError('Destino o versión incorrectos')
    incoming = verify_editor(source, version)
    if any(Path(name.replace('\\', '/')).name.lower() in ('config.ini', 'preferences.json')
           for name in CArchiveReader(str(source)).toc):
        raise ValueError('La nueva compilación debe estar libre de configuración personal')
    original = verify_editor(target, LEGACY, legacy=True)
    backup = snapshot(target, LEGACY)
    if backup.exists() and digest(backup) != original:
        raise ValueError('Ya existe otro respaldo de esta versión')
    copy_verified(target, backup, LEGACY, original, legacy=True)
    archive = CArchiveReader(str(backup))
    personal = target.name == PERSONAL_EXE
    if not personal and 'config.ini' in archive.toc:
        raise ValueError('Edición de origen incompatible')
    seed = archive.extract('config.ini') if personal and 'config.ini' in archive.toc else b''
    path = profile_path(target)
    migrate_config(path, seed, target.with_name('config.ini'))
    record = {'target': str(target), 'hash': original}
    portable = target.with_name('config.ini')
    if portable.is_file():
        record['portable'] = key_stamp(portable)
    if personal and path.exists():
        record['keys'] = key_stamp(path)
    atomic_json(backup.with_suffix('.restore.json'), record)
    if digest(target) != original:
        raise ValueError('El editor cambió durante la preparación')
    copy_verified(source, target, version, incoming)
    try:
        verify_editor(target, version, incoming)
    except Exception:
        copy_verified(backup, target, LEGACY, original, legacy=True)
        raise


if __name__ == '__main__':
    parser = argparse.ArgumentParser()
    parser.add_argument('target', type=Path)
    parser.add_argument('source', type=Path)
    args = parser.parse_args()
    try:
        upgrade(args.target.absolute(), args.source.absolute(), get_app_version())
    except Exception:
        sys.exit('No se completó la migración local. Comprueba la firma, la edición, el perfil y que el editor esté cerrado.')
    print('Migración local verificada.')
