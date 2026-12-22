const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const tick = () => new Promise(resolve => setImmediate(resolve));

function fixture() {
    const tasks = [], bitmaps = [], listeners = {}, timers = [];
    const ctx = { drawImage() {}, fillRect() {}, isContextLost() { return false; } };
    const pdf = { async getPage() { return {
        rotate: 0,
        async getOperatorList() { return { fnArray: [], argsArray: [] }; },
        getViewport({ scale }) { return { width: 100 * scale, height: 120 * scale }; },
        render({ transform }) {
            let resolve, reject;
            const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
            const task = { promise, resolve, reject, transform, cancel() { reject({ name: 'RenderingCancelledException' }); } };
            tasks.push(task);
            return task;
        }
    }; } };
    const doc = { id: 'doc', pages: Array.from({ length: 8 }, () => ({ sourceId: 'src', pageIndex: 0, rotation: 0, objects: [] })), sources: { src: { doc: pdf, buffer: {} } } };
    const elements = doc.pages.map((page, index) => ({
        dataset: { index: String(index) }, isConnected: true, _thumbVisible: true,
        querySelector() { return this.canvas; }, canvas: { getContext() { return ctx; } }
    }));
    const context = {
        pdfjsLib: { OPS: { dependency: 1 }, AnnotationMode: { ENABLE_FORMS: 2 } },
        console: { warn() {}, error() {} },
        setTimeout(fn) { timers.push(fn); return timers.length; }, clearTimeout() {},
        ImageBitmap: class {},
        async createImageBitmap() { const bitmap = { width: 100, height: 120, close() { this.closed = true; } }; bitmaps.push(bitmap); return bitmap; },
        window: { app: {}, chrome: { webview: { addEventListener(name, fn) { listeners[name] = fn; } } } },
        document: {
            addEventListener(name, fn) { listeners[name] = fn; }, querySelectorAll() { return []; },
            getElementById() { return null; }, createElement() { return { getContext() { return ctx; } }; }
        }
    };
    vm.runInNewContext(fs.readFileSync(path.resolve(__dirname, '../../js/app.render.js'), 'utf8'), context);
    const app = context.window.app;
    Object.assign(app, { docs: [doc], getDoc() { return doc; } });
    return { app, doc, elements, tasks, bitmaps, listeners, timers, window: context.window };
}

test('always CPU, no getOperatorList', async () => {
    const f = fixture(), calls = [];
    const canvas = { getContext(kind, settings) { calls.push([kind, settings]); return settings; } };
    let scans = 0;
    const page = {
        async getOperatorList() { scans++; return { fnArray: [], argsArray: [] }; }
    };
    const result = await f.app.getPdfCanvasContext(page, canvas);
    assert.equal(scans, 0);
    assert.equal(calls.length, 1);
    const [kind, settings] = calls[0];
    assert.equal(kind, '2d');
    assert.equal(settings.alpha, false);
    assert.equal(settings.willReadFrequently, true);
    assert.equal(result, settings);
});

test('el motor local solo recupera páginas incompletas o con error', async () => {
    const { app, window, bitmaps } = fixture();
    const calls = [], draws = [];
    window.PythonManager = { async renderPageFallback(...args) { calls.push(args); return { png: {} }; } };
    const canvas = { width: 300, height: 400 };
    const params = { canvasContext: { canvas, drawImage(...args) { draws.push(args); } }, viewport: { rotation: 90 } };
    const source = { buffer: new ArrayBuffer(5) };
    const page = { pageNumber: 3, objs: {}, render: () => ({ promise: Promise.resolve() }) };
    await app._renderPdfTask(page, params, source).promise;
    assert.equal(calls.length, 0);
    page.objs.aliothIncomplete = true;
    await app._renderPdfTask(page, params, source).promise;
    assert.deepEqual(calls[0], [source, 3, 90, 300, 400]);
    assert.deepEqual(draws[0], [bitmaps[0], 0, 0, 300, 400]);
    assert.equal(bitmaps[0].closed, true);
    page.render = () => { throw new Error('bad image'); };
    await app._renderPdfTask(page, params, source).promise;
    assert.equal(draws.length, 2);
});

test('la recuperación respeta las capas y descarta resultados cancelados', async () => {
    const { app, window } = fixture();
    let finish, warnings = 0, draws = 0;
    app.showToast = () => warnings++;
    window.PythonManager = { renderPageFallback: () => new Promise(resolve => { finish = resolve; }) };
    const page = { pageNumber: 1, objs: { aliothIncomplete: true }, render: () => ({ promise: Promise.resolve() }) };
    const params = { canvasContext: { canvas: { width: 10, height: 20 }, drawImage() { draws++; } },
        viewport: { rotation: 0 }, optionalContentConfigPromise: Promise.resolve({ hasInitialVisibility: false }) };
    await app._renderPdfTask(page, params, {}).promise;
    assert.equal(warnings, 1);
    assert.equal(finish, undefined);
    delete params.optionalContentConfigPromise;
    const task = app._renderPdfTask(page, params, {});
    await tick();
    task.cancel();
    finish({ png: {} });
    await assert.rejects(task.promise, { name: 'RenderingCancelledException' });
    assert.equal(draws, 0);
    assert.equal(warnings, 1);
});

test('queue waits for PDF completion and never exceeds three active thumbnails', async () => {
    const f = fixture();
    f.elements.forEach(el => f.app._enqueueThumbnail(el));
    await tick();
    assert.equal(f.tasks.length, 3);
    assert.equal(f.app._thumbActive, 3);
    assert.equal(f.elements[0].dataset.rendered, undefined);
    f.tasks[0].resolve();
    await tick();
    assert.equal(f.tasks.length, 4);
    assert.equal(f.app._thumbActive, 3);
    assert.equal(f.elements[0].dataset.rendered, 'true');
});

test('failed thumbnails remain retryable and release the queue slot', async () => {
    const f = fixture();
    f.app._enqueueThumbnail(f.elements[0]);
    await tick();
    f.tasks[0].reject(new Error('device lost'));
    await tick();
    assert.equal(f.app._thumbActive, 0);
    assert.equal(f.elements[0].dataset.rendered, undefined);
    f.timers[0]();
    await tick();
    assert.equal(f.tasks.length, 2);
    f.tasks[1].resolve();
    await tick();
    assert.equal(f.elements[0].dataset.rendered, 'true');
});

test('late renders from a replaced sidebar cannot publish a cached bitmap', async () => {
    const f = fixture();
    f.app._enqueueThumbnail(f.elements[0]);
    await tick();
    f.app._thumbGeneration = 1;
    f.tasks[0].resolve();
    await tick();
    assert.equal(f.doc.pages[0]._thumbCache, undefined);
    assert.equal(f.elements[0].dataset.rendered, undefined);
});

test('native GPU exit and restored canvas both schedule recovery', () => {
    const f = fixture();
    let recoveries = 0;
    f.app.scheduleGraphicsRecovery = () => recoveries++;
    f.listeners.message({ data: { channel: 'alioth-gpu-recovery' } });
    f.listeners.contextrestored({ target: { tagName: 'CANVAS' } });
    assert.equal(recoveries, 2);
});

test('single-page viewer preserves its previous pixels on errors or obsolete requests', async () => {
    const { app, doc, tasks, window } = fixture();
    window.devicePixelRatio = 1.5;
    const mainView = { querySelector() { return null; } };
    const canvasContainer = { style: {}, parentElement: mainView, querySelectorAll() { return []; } };
    const canvas = { width: 88, style: {}, getContext() { return { drawImage() {} }; } };
    const drawingLayer = {};
    Object.assign(app, {
        splitView: { activePanel: 'primary', primary: { docId: doc.id, scale: 1 } },
        getPanelElements() { return { canvas, mainView, canvasContainer, drawingLayer }; },
        setPageCount() {}, renderAnnotationLayer() {}, renderTextLayer() {}, renderOverlays() {}, redrawDrawings() {}
    });
    for (const mode of ['failed', 'obsolete', 'success']) {
        const pending = app.loadPage(0);
        await tick();
        const task = tasks.shift();
        assert.deepEqual([...task.transform], [1.5, 0, 0, 1.5, 0, 0]);
        if (mode === 'obsolete') canvasContainer._pageRenderToken = null;
        if (mode === 'failed') task.reject(new Error('device lost'));
        else task.resolve();
        await pending;
        assert.equal(app.renderTask_primary, null);
        assert.equal(canvas.width, mode === 'success' ? 150 : 88);
    }
    assert.equal(canvas.height, 180);
    assert.equal(canvasContainer.style.width, '100px');
    assert.equal(drawingLayer.height, 120);
    assert.equal(canvas._translationViewport.viewport.width, 100);
});

test('recovery redraws both panels while preserving their state and scroll', async () => {
    const f = fixture();
    const views = { primary: { scrollLeft: 20, scrollTop: 60 }, secondary: { scrollLeft: 40, scrollTop: 90 } };
    const calls = [];
    f.app.activeDocId = f.doc.id;
    f.app.splitView = { enabled: true, primary: { docId: f.doc.id, pageIndex: 2, scale: 1.45 }, secondary: { docId: f.doc.id, pageIndex: 5, scale: 0.9 } };
    f.app.getPanelElements = id => ({ mainView: views[id], canvasContainer: {} });
    f.app.loadPage = async (index, id) => { calls.push([index, id]); views[id].scrollTop = 0; };
    f.app.renderSidebar = () => calls.push('sidebar');
    const pages = JSON.stringify(f.doc.pages.map(({ objects, rotation }) => ({ objects, rotation })));
    const buffer = f.doc.sources.src.buffer;
    await f.app.recoverGraphics();
    assert.deepEqual(calls, [[2, 'primary'], [5, 'secondary'], 'sidebar']);
    assert.equal(views.primary.scrollTop, 60);
    assert.equal(views.secondary.scrollTop, 90);
    assert.equal(f.app.splitView.primary.scale, 1.45);
    assert.equal(f.doc.sources.src.doc, null);
    assert.equal(f.doc.sources.src.buffer, buffer);
    assert.equal(JSON.stringify(f.doc.pages.map(({ objects, rotation }) => ({ objects, rotation }))), pages);
});
