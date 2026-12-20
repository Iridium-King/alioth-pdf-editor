"""User-approved stable releases. The browser never supplies a file path or URL."""
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import tempfile
import threading
import time
import urllib.parse
import urllib.request

from _update_files import (LEGACY, PERSONAL_EXE, PUBLIC_EXE, _message, atomic_json, copy_verified,
                           history, numbers, restore_record, snapshot, start_swap, update_root, verify_editor)

REPO = 'Iridium-King/alioth-pdf-editor'
LATEST = f'https://api.github.com/repos/{REPO}/releases/latest'
HOSTS = ('github.com', 'release-assets.githubusercontent.com', 'objects.githubusercontent.com')
MAX_BYTES = 512 * 1024 * 1024
DAY = 86400


class GitHubRedirects(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        url = urllib.parse.urlsplit(newurl)
        if url.scheme != 'https' or url.netloc not in HOSTS:
            raise ValueError('Destino no permitido')
        return super().redirect_request(req, fp, code, msg, headers, newurl)


def get(url):
    request = urllib.request.Request(url, headers={'User-Agent': 'Alioth-PDF-Editor',
        'Accept': 'application/vnd.github+json' if url == LATEST else 'application/octet-stream'})
    return urllib.request.build_opener(GitHubRedirects()).open(request, timeout=20)


def release_info(record, current):
    if record.get('draft') is not False or record.get('prerelease') is not False:
        raise ValueError('Se requiere una versión estable')
    tag = record['tag_name']
    version = tag.removeprefix('v')
    if numbers(version) <= numbers(current):
        return None
    asset, = [a for a in record['assets'] if a.get('name') == PUBLIC_EXE and a.get('state') == 'uploaded']
    if (asset.get('browser_download_url') != asset_url(tag) or type(asset.get('size')) is not int
            or not 0 < asset['size'] <= MAX_BYTES or not re.fullmatch(r'sha256:[a-f0-9]{64}', asset.get('digest') or '')):
        raise ValueError('Descarga incompatible')
    return dict(version=version, tag=tag, size=asset['size'], hash=asset['digest'][7:],
                notes=(record.get('body') or '').strip()[:3500])


def asset_url(tag):
    numbers(tag.removeprefix('v'))
    return f'https://github.com/{REPO}/releases/download/{tag}/{PUBLIC_EXE}'


def download(release, destination, progress):
    checksum = hashlib.sha256()
    total = 0
    start = time.monotonic()
    with get(asset_url(release['tag'])) as response, destination.open('wb') as output:
        if response.status != 200:
            raise OSError()
        while chunk := response.read(512 * 1024):
            total += len(chunk)
            if total > min(release['size'], MAX_BYTES) or time.monotonic() - start > 1800:
                raise ValueError()
            checksum.update(chunk)
            output.write(chunk)
            progress(total * 100 // release['size'])
        output.flush()
        os.fsync(output.fileno())
    if total != release['size'] or checksum.hexdigest() != release['hash']:
        raise ValueError('Descarga incompleta o modificada')


class Updates:
    def __init__(self, target, current, config_ok):
        self.target = Path(target)
        self.current = current
        self.root = update_root(self.target)
        self.settings = self.root / 'preferences.json'
        self.ready = self.root / 'ready.exe'
        self.lock = threading.RLock()
        self.busy = self.pending = self.offer = None
        self.progress = 0
        self.approved = False
        self.stop = threading.Event()
        self.config_ok = config_ok
        self.error = ''
        self.closing = False
        self.options = {}
        try:
            values = json.loads(self.settings.read_text(encoding='utf-8'))
            if isinstance(values, dict):
                self.options = values
                if values.get('targetVersion') and values['targetVersion'] != current:
                    self.error = 'No se completó el cambio de versión. Puedes intentarlo de nuevo.'
                if values.get('targetVersion'):
                    self.save(targetVersion=None)
                if values.get('installed') == current and values.get('release'):
                    self.offer = release_info(values['release'], current)
                elif values.get('installed') != current:
                    self.options.update(last=0, checked=0, release=None)
        except FileNotFoundError:
            pass
        except (OSError, ValueError, TypeError, KeyError, AttributeError):
            self.options = {}
            self.error = 'No se pudieron leer las preferencias de actualización.'

    def save(self, **changes):
        options = {**self.options, **changes}
        atomic_json(self.settings, options)
        self.options = options

    def status(self):
        opts = self.options
        last = opts.get('last', 0)
        last = last if type(last) is int and 0 < last <= time.time() else 0
        available = self.offer and self.offer['version']
        skipped = opts.get('skip') == available and bool(available)
        previous = []
        incompatible = False
        for path in history(self.target, self.current):
            version = path.parent.name
            if numbers(version) < numbers(self.current):
                try:
                    restore_record(self.target, version)
                except Exception:
                    incompatible = True
                    continue
                previous.append(version)
                if len(previous) == 3:
                    break
        return dict(supported=True, current=self.current, edition='Personal' if self.target.name == PERSONAL_EXE else 'Distribución',
                    approved=self.approved, checked=opts.get('checked', 0),
                    auto=opts.get('auto'), last=last, busy=self.busy, progress=self.progress,
                    pending=self.pending and self.pending['version'], previous=previous, incompatible=incompatible,
                    offer=self.offer, skipped=skipped, deferred=opts.get('later') == available,
                    error=self.error if self.config_ok else 'No se pudo verificar la configuración. Se bloqueó el cambio de versión.',
                    configOK=self.config_ok)

    def request(self, data):
        with self.lock:
            action, version = data.get('action'), data.get('version')
            if self.closing:
                raise ValueError()
            if action == 'status':
                return self.status()
            if action == 'cancel':
                if self.busy in ('download', 'restore'):
                    self.stop.set()
                elif self.pending:
                    self.pending = None
                    self.ready.unlink(missing_ok=True)
                return self.status()
            if self.busy or self.pending:
                return self.status()
            if action == 'auto' and type(data.get('enabled')) is bool:
                self.save(auto=data['enabled'])
            elif action in ('skip', 'later') and self.offer and version == self.offer['version']:
                self.save(**{action: version})
            elif action in ('tick', 'check'):
                if action == 'tick' and (self.options.get('auto') is not True
                        or time.time() - self.status()['last'] < DAY):
                    return self.status()
                self.save(last=int(time.time()), later=None, installed=self.current, release=None)
                self.offer = None
                self.launch('check', self.check)
            elif action in ('download', 'restore') and self.config_ok:
                if action == 'restore':
                    if version not in self.status()['previous']:
                        raise ValueError()
                elif not self.offer or version != self.offer['version']:
                    raise ValueError()
                self.launch(action, lambda: self.prepare(action, version))
            else:
                raise ValueError()
            return self.status()

    def launch(self, activity, operation):
        self.approved = False
        self.progress, self.busy, self.error = 0, activity, ''
        self.stop.clear()
        def worker():
            error = ''
            try:
                operation()
            except InterruptedError:
                pass
            except Exception:
                error = ('No se pudo consultar una versión estable compatible en GitHub.' if activity == 'check'
                         else 'No se pudo preparar el cambio. Revisa la conexión, el espacio, los permisos y la firma de Alioth.')
            finally:
                with self.lock:
                    self.busy, self.error = None, error
        try:
            threading.Thread(target=worker, daemon=True, name='AliothUpdates').start()
        except RuntimeError:
            self.busy = None
            self.error = 'No se pudo iniciar la operación. Vuelve a intentarlo.'

    def check(self):
        with get(LATEST) as response:
            if response.status != 200:
                raise ValueError()
            raw = response.read(1024 * 1024 + 1)
        if len(raw) > 1024 * 1024:
            raise ValueError()
        record = json.loads(raw)
        offer = release_info(record, self.current)
        # Cache only public release fields needed for a second launch within 24 h.
        cached = None
        if offer:
            cached = dict(tag_name=offer['tag'], body=offer['notes'], draft=False, prerelease=False,
                          assets=[dict(name=PUBLIC_EXE, state='uploaded', size=offer['size'],
                                       digest='sha256:' + offer['hash'], browser_download_url=asset_url(offer['tag']))])
        with self.lock:
            self.offer = offer
            self.save(checked=int(time.time()), release=cached)

    def prepare(self, action, version):
        restoring = action == 'restore'
        prompt = (f'¿Restaurar la versión local {version}?' if restoring else
                  f'¿Descargar la versión {version} desde GitHub ({self.offer["size"] / 1048576:.1f} MB)?')
        if restoring and version == LEGACY:
            prompt += '\nEsta versión no incluye el actualizador. Para volver, abre el respaldo en:\n' + str(snapshot(self.target, self.current))
        if _message(f'{prompt}\n\nSe instalará al cerrar el editor. Se conservarán tus claves y preferencias.', 0x124) != 6:
            if not restoring:
                with self.lock:
                    self.save(later=version)
            return
        def progress(value):
            if self.stop.is_set():
                raise InterruptedError()
            self.progress = value
        progress(0)
        self.approved = True
        original = verify_editor(self.target, self.current)
        self.root.mkdir(parents=True, exist_ok=True)
        fd, name = tempfile.mkstemp(dir=self.root, prefix='incoming-', suffix='.exe')
        os.close(fd)
        incoming = Path(name)
        try:
            if restoring:
                source = snapshot(self.target, version)
                record = restore_record(self.target, version)
                expected = record['hash']
                shutil.copyfile(source, incoming)
            else:
                expected = self.offer['hash']
                download(self.offer, incoming, progress)
            progress(100)
            verify_editor(incoming, version, expected, legacy=restoring and version == LEGACY)
            copy_verified(self.target, snapshot(self.target, self.current), self.current, original)
            with self.lock:
                progress(100)
                os.replace(incoming, self.ready)
                self.pending = dict(version=version, hash=expected, original=original, restore=restoring)
        finally:
            incoming.unlink(missing_ok=True)

    def finish(self, launch_external=lambda action: action()):
        with self.lock:
            if self.busy in ('download', 'restore'):
                return False
            if not self.closing and self.pending:
                try:
                    if self.pending['version'] == LEGACY:
                        restore_record(self.target, LEGACY)
                    skip = self.current if self.pending['restore'] else None
                    self.save(targetVersion=self.pending['version'], skip=skip, later=None, last=0, release=None)
                    launch_external(lambda: start_swap(self.target, self.current, self.pending))
                except Exception:
                    _message('No se inició la instalación. Se conserva la versión actual.')
            self.closing = True
            return True
