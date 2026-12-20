"""Compila una prueba local aislada, sin incrustar claves ni reemplazar el editor instalado."""
import os
import shutil
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))
import build_executables as build


def main():
    version = '3.2.65'
    output = ROOT / 'RELEASE' / (version + '-Nano')
    stage = ROOT / 'build' / ('nano-preview-' + version)
    if (output / 'Personal/Alioth_PDF_Editor_Personal.exe').exists():
        raise FileExistsError(output)
    stage.mkdir(parents=True, exist_ok=True)
    scripts = stage / 'js'
    shutil.copytree(ROOT / 'js', scripts, dirs_exist_ok=True, ignore=shutil.ignore_patterns('__pycache__', '*.pyc'))
    version_file = scripts / 'version.js'
    source = version_file.read_text(encoding='utf-8')
    source = source.replace("const ALIOTH_VERSION = '" + build.get_app_version() + "';",
                            f"const ALIOTH_VERSION = '{version}';", 1)
    version_file.write_text(source + "\nwindow.ALIOTH_NANO_PREVIEW = true;\n"
                            "window.ALIOTH_VERSION = ALIOTH_VERSION + ' · Nano';\n", encoding='utf-8')
    (scripts / 'browser_migration.js').write_text(
        "const target = new URLSearchParams(location.search).get('target') || '/BASE.html';\n"
        "location.replace(/^\\/BASE\\.html(?:\\?|$)/.test(target) ? target : '/BASE.html');\n", encoding='utf-8')
    marker = stage / 'nano.preview'
    marker.touch()
    build.DATA_FOLDERS = [(str(scripts) if src == 'js' else src, dest) for src, dest in build.DATA_FOLDERS]
    build.DATA_FOLDERS.append((str(marker), '.'))
    build.VERSION_SOURCE = str(version_file)
    build.RELEASE_DIR = str(output)
    os.chdir(ROOT)
    if build.get_app_version() != version:
        raise ValueError('Versión de prueba incorrecta')
    build.build_exe('Alioth_PDF_Editor_Nano', False, 'Personal')
    (output / 'Personal/Alioth_PDF_Editor_Nano.exe').rename(output / 'Personal/Alioth_PDF_Editor_Personal.exe')


if __name__ == '__main__':
    main()
