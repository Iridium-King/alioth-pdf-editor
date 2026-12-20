"""Write only the selected worksheet, preserving other OOXML parts verbatim."""
import datetime
import io
import os
from pathlib import Path
import posixpath
import tempfile
import threading
from lxml import etree as xml
from zipfile import ZipFile

_LOCK = threading.RLock()


def checked_write(path, data, previous=None):
    path = Path(path)
    with ZipFile(io.BytesIO(data)) as book:
        if 'xl/workbook.xml' not in book.namelist() or book.testzip():
            raise ValueError('El archivo de Excel está incompleto.')
    path.parent.mkdir(parents=True, exist_ok=True)
    fd, staged = tempfile.mkstemp(dir=path.parent, suffix='.part')
    try:
        with os.fdopen(fd, 'wb') as stream:
            stream.write(data)
            stream.flush()
            os.fsync(stream.fileno())
        if previous is not None and path.read_bytes() != previous:
            raise ValueError('El libro cambió. Vuelve a abrirlo antes de agregar filas.')
        os.replace(staged, path)
    finally:
        Path(staged).unlink(missing_ok=True)


def _parse(data):
    return xml.fromstring(data, parser=xml.XMLParser(resolve_entities=False, no_network=True))


def _worksheet(book, title):
    root = _parse(book.read('xl/workbook.xml'))
    sheet = next(s for s in root.iter('{*}sheet') if s.get('name') == title)
    rel = sheet.get('{http://schemas.openxmlformats.org/officeDocument/2006/relationships}id')
    links = _parse(book.read('xl/_rels/workbook.xml.rels'))
    target, = [item.get('Target') for item in links.iter('{*}Relationship')
               if rel and item.get('Id') == rel and item.get('Type').endswith('/worksheet')]
    return posixpath.normpath(posixpath.join('xl', target)).lstrip('/')


def append_row(data, title, header, make_values):
    import openpyxl
    from openpyxl.utils import get_column_letter, coordinate_to_tuple
    from openpyxl.worksheet.cell_range import CellRange
    wb = openpyxl.load_workbook(io.BytesIO(data), read_only=True, data_only=False)
    try:
        ws = wb[title] if title else wb.worksheets[0]
        title = ws.title
        ws.reset_dimensions()
        rows = ws.iter_rows(min_row=header, values_only=True)
        headers = next(rows, ())
        values = make_values(headers)
        row = header + 1
        for cells in rows:
            if all(value in (None, '') for value in cells):
                break
            row += 1
    finally:
        wb.close()
    if row > 1048576:
        raise ValueError('La hoja está llena.')
    result = io.BytesIO()
    with ZipFile(io.BytesIO(data)) as book, ZipFile(result, 'w') as output:
        name = _worksheet(book, title)
        root = _parse(book.read(name))
        ns = '{' + xml.QName(root).namespace + '}'
        grid = root.find(ns + 'sheetData')
        protection = root.find(ns + 'sheetProtection')
        if protection is not None and protection.get('sheet') in ('1', 'true'):
            raise ValueError('La hoja está protegida. Revisa los permisos en Excel.')
        for merged in root.iter(ns + 'mergeCell'):
            area = CellRange(merged.get('ref'))
            if area.min_row <= row <= area.max_row and any(area.min_col <= col <= area.max_col for col in values):
                raise ValueError('La fila de destino contiene celdas combinadas.')

        def sorted_node(parent, tag, key, index):
            for child in parent.iterchildren(ns + tag):
                current = key(child.get('r'))
                if current == index:
                    return child
                if current > index:
                    node = xml.Element(ns + tag)
                    child.addprevious(node)
                    return node
            return xml.SubElement(parent, ns + tag)

        record = sorted_node(grid, 'row', int, row)
        record.set('r', str(row))
        for column, value in values.items():
            cell = sorted_node(record, 'c', lambda r: coordinate_to_tuple(r)[1], column)
            if cell.find(ns + 'f') is not None or cell.findtext(ns + 'v') or cell.find(ns + 'is') is not None:
                raise ValueError('La celda de destino ya contiene datos o fórmulas.')
            cell.set('r', get_column_letter(column) + str(row))
            for item in list(cell):
                if item.tag in (ns + 'is', ns + 'v'):
                    cell.remove(item)
            if isinstance(value, str):
                cell.set('t', 'inlineStr')
                node = xml.SubElement(xml.SubElement(cell, ns + 'is'), ns + 't')
                node.set('{http://www.w3.org/XML/1998/namespace}space', 'preserve')
            else:
                cell.set('t', 'd' if isinstance(value, datetime.date) else 'n')
                node = xml.SubElement(cell, ns + 'v')
            node.text = str(value)
        dimension = root.find(ns + 'dimension')
        if dimension is not None:

            area = CellRange(dimension.get('ref'))
            area.max_row = max(area.max_row, row)
            area.max_col = max(area.max_col, max(values))
            dimension.set('ref', str(area))
        updated = xml.tostring(root, encoding='UTF-8', xml_declaration=True)
        for item in book.infolist():
            output.writestr(item, updated if item.filename == name else book.read(item))
    return result.getvalue(), row, title
