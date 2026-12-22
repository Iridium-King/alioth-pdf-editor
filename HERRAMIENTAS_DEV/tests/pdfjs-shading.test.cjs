const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { PDFDocument, PDFName } = require('../../libs/pdf-lib.min.js');
const pdfjs = require('../../libs/pdf.js');

test('PDF.js conserva el rayado, las máscaras y los sombreados de dos variables', async () => {
    const read = name => fs.readFileSync(path.resolve(__dirname, '../..', name), 'utf8');
    const worker = read('libs/pdf.worker.js');
    const marker = 'case ShadingType.AXIAL:';
    assert.equal(worker.split(marker).length, 2);
    const handler = 'case ShadingType.FUNCTION_BASED: return (' + read('js/pdfjs-function-shading.js') +
        '\n)(dict, xref, res, pdfFunctionFactory, localColorSpaceCache);\n';
    const factory = vm.compileFunction(worker.replace(marker, () => handler + marker), ['module', 'exports', 'require']);
    const previous = globalThis.pdfjsWorker;
    const file = await PDFDocument.create();
    const ctx = file.context;
    for (const code of [
        '{pop dup truncate sub dup 0 le {1 add} if 0.9 le {0 0 0} {0.78 0.83 0.89} ifelse}',
        '{pop 0 lt {0 0 0} {1 1 1} ifelse}',
        '{0}'
    ]) {
        const page = file.addPage([200, 100]);
        const domain = [-16, 16, 0, 1];
        const fn = ctx.register(ctx.stream(code, { FunctionType: 4, Domain: domain, Range: [0, 1, 0, 1, 0, 1] }));
        const shade = ctx.register(ctx.obj({ ShadingType: 1, ColorSpace: 'DeviceRGB', Function: fn, Domain: domain }));
        page.node.set(PDFName.of('Resources'), ctx.obj({ Shading: { Test: shade } }));
        page.node.set(PDFName.of('Contents'), ctx.register(ctx.stream('q 4 6 6 -4 100 50 cm /Test sh Q')));
    }
    factory({ exports: {} }, {}, require);
    const task = pdfjs.getDocument({ data: await file.save(), isEvalSupported: false });
    try {
        const doc = await task.promise;
        async function pattern(n) {
            const page = await doc.getPage(n);
            const ops = await page.getOperatorList();
            return page.objs.get(ops.argsArray[ops.fnArray.indexOf(pdfjs.OPS.shadingFill)][0]);
        }
        const stripes = await pattern(1);
        assert.equal(stripes[0], 'RadialAxial');
        assert.equal(stripes[3].length, 32 * 4);
        assert.deepEqual(stripes[3][2][1], '#c7d4e3');
        assert.deepEqual((await pattern(2))[3].map(stop => stop[1]), ['#000000', '#000000', '#ffffff', '#ffffff']);
        const mesh = await pattern(3);
        assert.equal(mesh[0], 'Mesh');
        assert.deepEqual([...mesh[3].slice(-3)], [255, 255, 0]);
    } finally {
        await task.destroy();
        globalThis.pdfjsWorker = previous;
    }
});
