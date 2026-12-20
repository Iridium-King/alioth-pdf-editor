import ast
import base64
import datetime
import io
import json
import os
import queue
import threading
import time
import urllib.parse
from types import SimpleNamespace
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import Mock, patch
from zipfile import ZipFile

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT))

import fitz
import openpyxl
from _excel_append import append_row, checked_write
from _ocr_service import page_has_native_text, _mask_existing_words
from _credentials import migrate_config, key_stamp
from _update_files import PERSONAL_EXE, legacy_compatible, profile_path


def handler_method(name, **overrides):
    tree = ast.parse((ROOT / '_proxy.py').read_text(encoding='utf-8-sig'))
    method, = [node for node in ast.walk(tree) if isinstance(node, ast.FunctionDef) and node.name == name]
    env = dict(globals(), **overrides)
    exec(ast.unparse(method), env)
    return env[name]


class LocalIntegrityTests(unittest.TestCase):
    def setUp(self):
        self.root = Path(self.enterContext(tempfile.TemporaryDirectory(dir=ROOT)))
        self.enterContext(patch.dict('os.environ', {'APPDATA': str(self.root)}))

    def workbook(self):
        wb = openpyxl.Workbook()
        wb.active['B1'] = '=1+2'
        ws = wb.create_sheet('Destino')
        ws.append(['Nombre', 'Fecha', 'Medida'])
        ws.append(['Ejemplo', '=TODAY()', 1.5])
        ws['A4'] = 'Conservar'
        buf = io.BytesIO()
        wb.save(buf)
        wb.close()
        with ZipFile(buf, 'a') as archive:
            archive.writestr('customXml/item.xml', b'<synthetic/>')
        return buf.getvalue()

    def test_only_selected_sheet_changes(self):
        original = self.workbook()
        def values(headers):
            self.assertEqual(tuple(headers), ('Nombre', 'Fecha', 'Medida'))
            return {1: '=literal', 2: datetime.date(2026, 1, 1), 3: 1.23}
        data, row, name = append_row(original, 'Destino', 1, values)
        self.assertEqual((row, name), (3, 'Destino'))
        with ZipFile(io.BytesIO(original)) as a, ZipFile(io.BytesIO(data)) as b:
            self.assertEqual(a.namelist(), b.namelist())
            self.assertEqual([n for n in a.namelist() if a.read(n) != b.read(n)], ['xl/worksheets/sheet2.xml'])
        wb = openpyxl.load_workbook(io.BytesIO(data))
        ws = wb['Destino']
        self.assertEqual(ws['A3'].data_type, 's')
        self.assertEqual(ws['A3'].value, '=literal')
        self.assertEqual(ws['B2'].value, '=TODAY()')
        self.assertEqual(ws['C3'].value, 1.23)
        self.assertEqual(ws['A4'].value, 'Conservar')
        wb.close()

    def test_missing_sheet_and_changed_destination(self):
        path = self.root / 'synthetic.xlsx'
        data = self.workbook()
        with self.assertRaises(KeyError):
            append_row(data, 'No existe', 1, lambda _: {1: 'x'})
        checked_write(path, data)
        with self.assertRaises(ValueError):
            checked_write(path, data, b'old')
        self.assertEqual(path.read_bytes(), data)
        self.assertFalse(list(self.root.glob('*.part')))

    def test_mixed_page_keeps_original_native_text(self):
        with fitz.open() as doc:
            page = doc.new_page(width=300, height=400)
            page.insert_text((20, 30), 'Encabezado digital visible')
            self.assertTrue(page_has_native_text(page))
            img = fitz.Pixmap(fitz.csRGB, fitz.IRect(0, 0, 220, 240), False)
            img.clear_with(0)
            page.insert_image(fitz.Rect(20, 100, 240, 340), pixmap=img)
            self.assertFalse(page_has_native_text(page))
            pix = page.get_pixmap()
            _mask_existing_words(page, pix, 72)
            self.assertEqual(pix.pixel(100, 200), (0, 0, 0))
            self.assertIn('Encabezado', page.get_text())
            self.assertTrue(pix.is_unicolor or pix.pixel(22, 25) == (255, 255, 255))

    def test_merge_once_and_legacy_compatibility(self):
        target = self.root / PERSONAL_EXE
        portable = target.with_name('config.ini')
        profile = profile_path(target)
        profile.parent.mkdir()
        profile.write_text('[a]\napi_key=new\n')
        portable.write_text('[a]\napi_key=old\napi_key_2=extra\n')
        with patch('_credentials.protect', side_effect=lambda s: 'dpapi:' + s), patch('_credentials.reveal', side_effect=lambda s: s.removeprefix('dpapi:')):
            migrate_config(profile, portable=portable)
            data = profile.read_text()
            self.assertIn('dpapi:new', data)
            self.assertIn('dpapi:extra', data)
            record = {'keys': key_stamp(profile)}
            self.assertFalse(legacy_compatible(target, record))
            portable.write_text('[a]\napi_key=new\napi_key_2=extra\n')
            self.assertTrue(legacy_compatible(target, record))
            profile.write_text(data.replace('api_key_2 = dpapi:extra', ''))
            migrate_config(profile, portable=portable)
            self.assertNotIn('extra', profile.read_text())
            self.assertFalse(legacy_compatible(target, record))

    def test_inline_append_preserves_other_sheets_and_rejects_ambiguous_headers(self):
        method = handler_method('_excel_write_openpyxl_handler')
        payload = dict(workbook=base64.b64encode(self.workbook()).decode(), sheet='Destino', rowData={'Nombre': 'Prueba'})
        handler = SimpleNamespace(_read_body=lambda: json.dumps(payload), _send_json=lambda status, result: result)
        result = method(handler)
        self.assertTrue(result['ok'], result)
        self.assertEqual(result['row'], 3)
        wb = openpyxl.load_workbook(io.BytesIO(base64.b64decode(result['data_base64'])))
        self.assertEqual(wb.active['B1'].value, '=1+2')
        ws = wb['Destino']
        self.assertEqual(ws['A3'].value, 'Prueba')
        ws['D1'] = 'NÓMBRE'
        stream = io.BytesIO()
        wb.save(stream)
        wb.close()
        payload['workbook'] = base64.b64encode(stream.getvalue()).decode()
        self.assertFalse(method(handler)['ok'])
        payload['path'] = 'also.xlsx'
        self.assertFalse(method(handler)['ok'])

    def test_merged_destinations_are_never_overwritten(self):
        wb = openpyxl.load_workbook(io.BytesIO(self.workbook()))
        wb['Destino'].merge_cells('A3:B3')
        data = io.BytesIO()
        wb.save(data)
        wb.close()
        with self.assertRaisesRegex(ValueError, 'combinadas'):
            append_row(data.getvalue(), 'Destino', 1, lambda _: {2: 'text'})

    def test_wrong_same_named_workbook_never_receives_data(self):
        path = self.root / 'book.xlsx'
        path.write_bytes(self.workbook())
        sibling = self.root / 'other' / path.name
        sibling.parent.mkdir()
        sibling.write_bytes(path.read_bytes())
        wrong = Mock(Name=path.name, FullName=str(sibling))
        client = Mock()
        client.GetActiveObject.return_value.Workbooks = [wrong]
        handler = SimpleNamespace(_read_body=lambda: json.dumps(dict(path=str(path), rowData={'Nombre': 'Value'})),
                                  _send_json=lambda status, result: result, _is_safe_path=lambda p: True)
        method = handler_method('_excel_write_openpyxl_handler')
        with patch.dict(sys.modules, {'pythoncom': Mock(), 'win32com': SimpleNamespace(client=client),
                                      'win32com.client': client}):
            result = method(handler)
        self.assertFalse(result['ok'])
        self.assertIn('homónimo', result['error'])
        wrong.Save.assert_not_called()
        client.DispatchEx.assert_not_called()

    def test_connection_cleanup_distinguishes_initial_failure_and_reconnect(self):
        store, sessions, grace = Mock(), {}, {}
        method = handler_method('_handle_tab_events', _CLIENTS_LOCK=threading.Lock(),
                                _EVENT_QUEUES=sessions, _DISCONNECTED_CLIENTS=grace, _NATIVE_SAVE_STORE=store)
        handler = Mock(path='/api/tab-events?client_id=synthetic')
        handler.wfile.write.side_effect = BrokenPipeError()
        method(handler)
        store.revoke_session.assert_called_once_with('synthetic')
        store.reset_mock()
        handler.wfile.write.side_effect = [None, BrokenPipeError()]
        with patch.object(queue.Queue, 'get', return_value={}):
            method(handler)
        self.assertIn('synthetic', grace)
        self.assertFalse(sessions)
        store.revoke_session.assert_not_called()

    def test_edition_routing_uses_local_identity(self):
        edition = handler_method('_instance_edition', _PROJECT_PREVIEW=False,
                                 sys=SimpleNamespace(frozen=True, executable='Alioth_PDF_Editor_Distribucion.exe'))
        self.assertEqual(edition(), 'distribution')
        edition.__globals__['sys'].executable = PERSONAL_EXE
        self.assertEqual(edition(), 'personal')
