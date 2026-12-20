import sys
import json
import io
import unittest
from concurrent.futures import ThreadPoolExecutor
from email.message import Message
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[2]))
from _nano_bridge import NanoBridge


class NanoTests(unittest.TestCase):
    def setUp(self):
        self.urls = []
        self.bridge = NanoBridge(self.urls.append)
        self.pool = self.enterContext(ThreadPoolExecutor(max_workers=3))
        self.editor = self.call('connect')['token']
        self.addCleanup(self.call, 'close', self.editor)
        self.ticket = self.urls[0].split('#')[1]
        paired = self.call('pair', self.ticket)
        self.worker = paired['token']
        self.title = paired['title']
        self.ask_id = 'd' * 32

    def call(self, action, token=None, **data):
        return self.bridge.dispatch(dict(action=action, token=token, **data), 8765)

    def begin(self):
        self.call('state', self.worker, state='ready')
        future = self.pool.submit(self.call, 'ask', self.editor, prompt='Texto de prueba', id=self.ask_id)
        job = self.call('next', self.worker)
        self.assertEqual(job, {'id': self.ask_id, 'prompt': 'Texto de prueba'})
        self.assertNotIn('prompt', self.bridge.sessions[self.editor]['job'])
        return future

    def test_pairing_is_single_use_and_roles_cannot_be_exchanged(self):
        self.assertEqual(self.urls[0].split('#')[0], 'http://127.0.0.1:8765/js/nano.html')
        self.assertEqual(self.call('pair', self.ticket)['error'], 'CLOSED')
        self.assertEqual(self.call('next', self.editor)['error'], 'CLOSED')
        self.assertEqual(self.call('ask', self.worker)['error'], 'CLOSED')
        self.assertEqual(self.call('ask', self.editor, prompt='Consulta', id=self.ask_id)['error'], 'NOT_READY')
        self.assertEqual(self.call('status', self.editor), {'state': 'opening'})

    def test_download_is_minimized_once_and_progress_cannot_overwrite_ready(self):
        minimized = []
        self.bridge.minimize = lambda title, restore=False: minimized.append(title) or True
        self.call('state', self.worker, state='loading')
        self.assertEqual(self.call('progress', self.editor, percent=1)['error'], 'CLOSED')
        self.assertEqual(self.call('progress', self.worker, percent=101)['error'], 'INVALID')
        self.assertEqual(minimized, [self.title])
        for percent in (7, 22, 12):
            self.call('progress', self.worker, percent=percent)
        self.assertEqual(self.call('status', self.editor), {'state': 'loading', 'percent': 22})
        self.call('state', self.worker, state='ready')
        self.call('progress', self.worker, percent=100)
        self.assertEqual(self.call('status', self.editor), {'state': 'ready'})
        self.assertEqual(minimized, [self.title])
        for token in (self.editor, self.worker, self.ticket):
            self.assertNotIn(token, self.title)

    def test_restore_only_for_activation(self):
        events = []
        self.bridge.minimize = lambda title, restore: events.append((title, restore)) or True
        for state in ('activate', 'loading', 'ready'):
            self.call('state', self.worker, state=state)
        self.assertEqual(events, [(self.title, True), (self.title, False)])

    def test_ready_without_download_targets_only_its_own_window(self):
        minimized = []
        self.bridge.minimize = lambda title, restore=False: minimized.append(title) or True
        other = self.call('connect')['token']
        paired = self.call('pair', self.urls[-1].split('#')[1])
        self.assertNotEqual(paired['title'], self.title)
        self.call('state', paired['token'], state='ready')
        self.assertEqual(minimized, [paired['title']])
        self.call('close', other)

    def test_one_request_per_session_and_only_matching_answer_returned(self):
        answer = self.begin()
        self.assertEqual(self.call('ask', self.editor, prompt='otra', id='f'*32)['error'], 'BUSY')
        self.assertTrue(self.call('answer', self.worker, text='incorrecta', id='e'*32)['cancelled'])
        self.call('answer', self.worker, id=self.ask_id, text='respuesta')
        self.assertEqual(answer.result(2), {'text': 'respuesta'})
        self.assertNotIn('job', self.bridge.sessions[self.editor])
        self.assertTrue(self.call('watch', self.worker, id=self.ask_id)['cancelled'])

    def test_cancel_and_close_clear_text_and_release_both_ends(self):
        answer = self.begin()
        self.call('cancel', self.editor, id=self.ask_id)
        self.assertEqual(answer.result(2), {'error': 'CANCELLED'})
        answer = self.begin()
        self.call('leave', self.worker)
        self.assertEqual(answer.result(2), {'error': 'CLOSED'})
        self.assertEqual(self.bridge.sessions, {})

    def test_failures_and_expiration_do_not_leave_a_session(self):
        with patch.object(self.bridge, 'launch', side_effect=FileNotFoundError()):
            self.assertEqual(self.call('connect')['error'], 'CHROME')
        self.assertEqual(len(self.bridge.sessions), 1)
        self.assertEqual(self.call('ask', self.editor, prompt='z'*48001, id=self.ask_id)['error'], 'INVALID')
        self.bridge.sessions[self.editor]['expires'] = 0
        self.assertEqual(self.call('status', self.editor)['error'], 'CLOSED')

    def test_handler_limits_origin_host_and_payload(self):
        import _proxy as proxy
        handler = object.__new__(proxy.AliothHandler)
        handler.command, handler.path = 'POST', '/api/ai/nano'
        sent = []
        handler._send_json = lambda status, result: sent.append(status)
        body = json.dumps({'action': 'connect'}).encode()
        with patch.multiple(proxy, _ACTIVE_PORT=8765, _NANO_BRIDGE=self.bridge):
            for host, origin, size, code in [
                    ('127.0.0.1:8765', 'https://example.invalid', len(body), 403),
                    ('127.0.0.1:8765', 'null', len(body), 403),
                    ('example.invalid', 'http://127.0.0.1:8765', len(body), 403),
                    ('127.0.0.1:8765', 'http://127.0.0.1:8765', 500000, 413),
                    ('127.0.0.1:8765', 'http://127.0.0.1:8765', len(body), 200)]:
                handler.headers = Message()
                handler.headers['Host'] = host
                handler.headers['Origin'] = origin
                handler.headers['Content-Type'] = 'application/json'
                handler.headers['Content-Length'] = str(size)
                handler.rfile = io.BytesIO(body)
                handler.do_POST()
                self.assertEqual(sent.pop(), code)
        self.assertEqual(len(self.urls), 2)
