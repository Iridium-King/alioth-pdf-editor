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
        render() {
            let resolve, reject;
            const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
            const task = { promise, resolve, reject, cancel() { reject({ name: 'RenderingCancelledException' }); } };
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
        pdfjsLib: { OPS: { dependency: 1 } },
        console: { warn() {} },
        setTimeout(fn) { timers.push(fn); return timers.length; }, clearTimeout() {},
        ImageBitmap: class {},
        async createImageBitmap() { const bitmap = { width: 100, height: 120, close() { this.closed = true; } }; bitmaps.push(bitmap); return bitmap; },
        window: { app: {}, chrome: { webview: { addEventListener(name, fn) { listeners[name] = fn; } } } },
        document: { addEventListener(name, fn) { listeners[name] = fn; }, querySelectorAll() { return []; } }
    };
    vm.runInNewContext(fs.readFileSync(path.resolve(__dirname, '../../js/app.render.js'), 'utf8'), context);
    const app = context.window.app;
    Object.assign(app, { docs: [doc], getDoc() { return doc; } });
    return { app, doc, elements, tasks, bitmaps, listeners, timers };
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
    const source = fs.readFileSync(path.resolve(__dirname, '../../js/app.render.js'), 'utf8');
    const start = source.indexOf('                const renderTask = page.render(renderParams);');
    const end = source.indexOf('                cvs._translationViewport', start);
    const render = vm.runInNewContext('(async function () {' + source.slice(start, end) + '})', {
        page: { render() { return { promise: Promise.reject(new Error('device lost')) }; } },
        renderParams: {}, renderTaskKey: 'task', console: { error() {} },
        isCurrentPage() { return true; }, offCtx: {}, vp: { width: 200, height: 300 },
        cvs: { set width(value) { throw new Error('Failed render published'); } }
    });
    const state = {};
    await render.call(state);
    assert.equal(state.task, null);
    const obsolete = vm.runInNewContext('(async function () {' + source.slice(start, end) + '})', {
        page: { render() { return { promise: Promise.resolve() }; } },
        renderParams: {}, renderTaskKey: 'task', isCurrentPage() { return false; },
        cvs: { set width(value) { throw new Error('Obsolete render published'); } }
    });
    await obsolete.call({});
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
