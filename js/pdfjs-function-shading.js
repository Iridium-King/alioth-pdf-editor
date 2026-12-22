// Se ejecuta dentro de Pattern.parseShading del worker local de PDF.js.
function parseFunctionShading(dict, xref, resources, pdfFunctionFactory, localColorSpaceCache) {
    const { Util } = _util;
    const domain = dict.getArray('Domain') || [0, 1, 0, 1];
    const matrix = dict.getArray('Matrix') || _util.IDENTITY_MATRIX;
    const [x0, x1, y0, y1] = domain;
    if (domain.length !== 4 || !domain.every(Number.isFinite) || x1 <= x0 || y1 <= y0 ||
        matrix.length !== 6 || !matrix.every(Number.isFinite)) {
        throw new _util.FormatError('Invalid function shading domain or matrix');
    }
    const cs = _colorspace.ColorSpace.parse({
        cs: dict.getRaw('CS') || dict.getRaw('ColorSpace'),
        xref, resources, pdfFunctionFactory, localColorSpaceCache
    });
    const source = dict.get('Function');
    // En los degradados de Skia, el primer "pop" descarta Y. Conservar los
    // saltos de color evita que una malla gruesa borre las líneas finas.
    const onlyX = source.dict?.get('FunctionType') === 4 &&
        /^\s*\{\s*pop\b/.test(String.fromCharCode(...source.peekBytes(64)));
    const fn = pdfFunctionFactory.createFromArray(dict.getRaw('Function'));
    const point = new Float32Array(2);
    const color = new Float32Array(cs.numComps);
    const bbox = dict.getArray('BBox');
    const bounds = Util.getAxialAlignedBoundingBox([x0, y0, x1, y1], matrix);
    if (onlyX && matrix[1] === 0 && matrix[2] === 0) {
        const clip = bbox ? Util.intersect(bounds, bbox) || [0, 0, 0, 0] : bounds;
        const count = Math.min(16384, Math.max(2048, Math.ceil((x1 - x0) * 64)));
        const stops = [];
        point[1] = y0;
        let previous;
        for (let i = 0; i < count; i++) {
            point[0] = x0 + (x1 - x0) * (i + 0.5) / count;
            fn(point, 0, color, 0);
            const current = Util.makeHexColor(...cs.getRgb(color, 0));
            if (current === previous) continue;
            if (i) stops.push([i / count - BaseShading.SMALL_NUMBER, previous]);
            stops.push([i / count, current]);
            previous = current;
        }
        stops.push([1, previous]);
        const start = Util.applyTransform([x0, y0], matrix);
        const end = Util.applyTransform([x1, y0], matrix);
        return { getIR: () => ['RadialAxial', 'axial', clip, stops, start, end, null, null] };
    }

    // Funciones de dos variables: malla acotada en el espacio del sombreado.
    // 61 intervalos para evitar que las uniones coincidan con columnas enteras.
    const side = 62, size = side * side;
    const coords = new Float32Array(size * 2);
    const colors = new Uint8ClampedArray(size * 3);
    const grid = { type: 'lattice', verticesPerRow: side, coords: new Int32Array(size), colors: new Int32Array(size) };
    for (let i = 0; i < size; i++) {
        point[0] = x0 + (x1 - x0) * (i % side) / (side - 1);
        point[1] = y0 + (y1 - y0) * Math.floor(i / side) / (side - 1);
        fn(point, 0, color, 0);
        coords.set(Util.applyTransform(point, matrix), i * 2);
        cs.getRgbItem(color, 0, colors, i * 3);
        grid.coords[i] = i * 2;
        grid.colors[i] = i * 3;
    }
    const background = dict.has('Background') ? cs.getRgb(dict.getArray('Background'), 0) : null;
    return { getIR: () => ['Mesh', ShadingType.LATTICE_FORM_MESH, coords, colors, [grid], bounds, null, bbox, background] };
}
