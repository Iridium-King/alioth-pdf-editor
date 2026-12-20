const test = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { loadAppModules } = require('./helpers/document-harness.cjs');

function fixture(...modules) {
  const h = loadAppModules(modules.map(m => 'js/app.' + m + '.js'), {
    structuredClone, TextEncoder, TextDecoder, Blob, File, alert: message => { throw Error(message); },
    localStorage: { getItem() { return null; } }, PythonManager: { isLoaded: false },
    console: { error() {}, log() {}, warn() {}, info() {} }
  });
  Object.assign(h.app, {
    showToast() {}, toggleLoader() {}, renderTabs() {}, switchTab(id) { this.activeDocId = id; },
    async loadPage() {}, removeDocumentFromSession() {}, saveState() {}
  });
  return h;
}

test('unsaved tab can be kept and later reopened with both sources and baseline', async () => {
  const { app, first, second, windowObject } = fixture('ui');
  await app.setDocumentBaseline(first.id);
  first.sources['source-b'] = second.sources['source-b'];
  first.pages.push(second.pages[0]);
  first.pages[0].rotation = 180;
  app.markDocumentChanged(first.id);
  app.activeDocId = second.id;
  windowObject.confirm = () => false;
  app.closeTab(first.id);
  assert.equal(app.docs.length, 2);
  windowObject.confirm = () => true;
  app.closeTab(first.id);
  assert.equal(app.docs.length, 1);
  await app.reopenLastClosedTab();
  const reopened = app.getDoc();
  assert.equal(reopened.pages.length, 3);
  assert.equal(reopened.pages[0].rotation, 180);
  assert.equal(reopened.documentState.baselineSnapshot.payload.pages[0].rotation, 0);
  assert.equal(Object.keys(reopened.sources).length, 2);
  assert.equal(reopened.sources['source-b'].buffer.byteLength, 4);
  assert.ok(app.isDocumentDirty(reopened.id));
});

test('detaching waits for receipt and does not discard intervening edits', async () => {
  const { app, first, context, windowObject } = fixture('ui');
  context.location = { href: 'about:blank' };
  windowObject.open = () => null;
  let sent;
  app._saveTransferPayload = async (token, payload) => { sent = payload; };
  let closed = 0;
  app.closeTab = () => { closed++; };
  await app.detachTabToNewWindow(first.id);
  assert.equal(closed, 0);
  app.markDocumentChanged(first.id);
  app.completeDetach(sent.token);
  assert.equal(closed, 0);
  await app.detachTabToNewWindow(first.id);
  app.completeDetach(sent.token);
  app.completeDetach(sent.token);
  assert.equal(closed, 1);
});

test('window opening delegates the raw PDF to the normal loader once', async () => {
  const { app } = fixture('ui');
  app.openFile = async file => {
    assert.equal(file._forceSameWindow, true);
    assert.equal(file.size, 2);
    return { id: 'ok' };
  };
  assert.equal(await app.loadDetachedDocument({ name: 'test.pdf', pages: [], sourcesBuffers: { s: new Uint8Array([1, 2]).buffer } }), 'ok');
});

test('extraction changes document without reusing other records', () => {
  const { app, first, second } = fixture('ui');
  app._dexSetResult(first, { fields: [{ key: 'A', value: 1 }], paragraphs: ['previous'] });
  app._dexNormalizedMap = { a: 1 };
  app._dexSetResult(second, { fields: [{ key: 'B', value: 2 }] });
  assert.equal(app._dexFields.length, 1);
  assert.equal(app._dexFields[0].key, 'B');
  assert.equal(app._dexRawParagraphs.length, 0);
  assert.equal(app._dexNormalizedMap, null);
  app._dexSetResult(first, { fields: [{ key: 'A', value: 1 }] }, true);
  assert.equal(app._dexFields.length, 2);
});

test('save and save copy return the first tab to its last successful save', async () => {
  const { app, first } = fixture('native_save');
  await app.setDocumentBaseline(first.id);
  app.prepareDocumentPdf = async () => ({ bytes: new Uint8Array([1]), sha256: 'a'.repeat(64) });
  app.nativeSaveTransport = {
    async begin() { return { uploadId: 'u' }; }, async chunk() {}, async commit() { return { status: 'committed' }; }
  };
  first.pages[0].rotation = 90;
  app.markDocumentChanged(first.id);
  await app.saveDocument(first.id, { token: 'original' });
  first.pages[0].rotation = 180;
  app.markDocumentChanged(first.id);
  const pending = app.saveCopyDocument(first.id, { token: 'copy' });
  await app.waitForDocumentOperations();
  const copy = app.getDocumentById((await pending).docId);
  assert.equal(first.pages[0].rotation, 90);
  assert.equal(copy.pages[0].rotation, 180);
  assert.equal(app.isDocumentDirty(first.id), false);
  assert.equal(app.isDocumentDirty(copy.id), false);
});

test('a changed file cannot be overwritten when reconnecting', async () => {
  const { app, first } = fixture('native_save');
  first.filePath = 'synthetic.pdf';
  app.rememberNativeSaveTarget(first.id, { token: 'old', fingerprint: 'old' });
  app.prepareDocumentPdf = async () => ({ bytes: new Uint8Array([1]), sha256: 'a'.repeat(64) });
  app.nativeSaveTransport = {
    async begin() { throw Error('SAVE_TOKEN_UNAVAILABLE'); },
    async bindOpened() { return { token: 'renewed', fingerprint: 'changed' }; }
  };
  await assert.rejects(app.saveDocument(first.id, { token: 'old', expectedFingerprint: 'old' }), /SAVE_TARGET_CHANGED/);
});

test('failure on the last print page sends nothing', async () => {
  const { app, documentObject, context } = fixture('pdf');
  let requests = 0, count = 0;
  context.fetch = () => { requests++; };
  documentObject.getElementById = id => id === '_pr_printer' ? { value: 'simulated' } : null;
  app._printGetMargins = () => [0, 0, 0, 0];
  app._printGetPageIndices = () => [0, 1];
  app._printPageCanvas = async () => {
    if (++count === 2) throw Error('fixture');
    return { getContext() {}, toDataURL: () => 'data:image/jpeg;base64,AAAA' };
  };
  await app.executePrint();
  assert.equal(count, 2);
  assert.equal(requests, 0);
});

test('all OCR sources validate before any source changes', async () => {
  const { app, first, second } = fixture('ocr');
  Object.assign(first.sources, second.sources);
  first.pages.push(...second.pages);
  const before = first.sources['source-a'].buffer;
  let fail = true;
  app._prepareOcrSource = async (doc, curPage, src) => {
    if (fail && curPage.sourceId === 'source-b') throw Error('invalid');
    return { ok: true, modified: true, engine: 'test', stats: { processed_pages: [0,1], words_inserted: 1 },
      curPage, src, sourceAtStart: src.buffer, beforeBuffer: src.buffer, outBuffer: new Uint8Array([9]).buffer };
  };
  await assert.rejects(app.applyOcrToDocument(), /invalid/);
  assert.equal(first.sources['source-a'].buffer, before);
  fail = false;
  const result = await app.applyOcrToDocument();
  assert.equal(result.stats.processed_pages.length, 4);
  assert.equal(first._historyBuffers[first.historyIndex].changes.length, 2);
  assert.equal(first.sources['source-b'].buffer.byteLength, 1);
});

test('generated index spans all entries with correct physical destinations', async () => {
  const { app, first, documentObject } = fixture('panels');
  documentObject.getElementById = () => ({});
  documentObject.createElement = () => ({ getContext: () => ({ fillRect() {} }) });
  first.sources['source-a'].doc.getPage = async () => ({ getViewport: () => ({ width: 612, height: 792 }) });
  app.indexEntries = Array.from({ length: 80 }, (_, i) => ({ page: 2, title: 'Entry ' + i, level: 1 }));
  app.renderIndexEntries = app.updateIndexCount = () => {};
  await app.createIndexPage();
  const links = first.pages.flatMap(p => p.objects.filter(o => o.isIndexLink));
  assert.equal(links.length, 80);
  assert.ok(first.pages.length > 3);
  assert.ok(links.every(o => o.linkTarget === first.pages.length - 1));
});

test('native comments and later internal destinations survive a PDF round trip', async () => {
  const { app, context, documentObject } = fixture('pdf');
  documentObject.getElementById = () => ({});
  delete context.Object;
  vm.runInNewContext(readFileSync(path.resolve(__dirname, '../../libs/pdf-lib.min.js'), 'utf8'), context);
  const snapshot = await vm.runInNewContext(`(async () => {
    const doc = await PDFLib.PDFDocument.create();
    const page = doc.addPage();
    doc.addPage();
    const comments = ['delete','edit'].map(text => doc.context.register(doc.context.obj({
      Type:'Annot', Subtype:'Text', Rect:[0,0,20,20], Contents: PDFLib.PDFString.of(text)
    })));
    page.node.set(PDFLib.PDFName.of('Annots'), doc.context.obj(comments));
    const bytes = await doc.save();
    return { schemaVersion:1, docId:'links', revision:1, payload:{
      document:{ name:'links.pdf', currentIndex:0, scale:1 },
      pages:[{ sourceId:'s', pageIndex:0, rotation:0, hiddenNativeAnnotIds:{[comments[0].objectNumber+'R']:true},
        modifiedNativeComments:{[comments[1].objectNumber+'R']:{text:'Edición'}},
        objects:[{type:'link',x:20,y:100,width:100,height:20,text:'later',linkType:'internal',internalPage:2},
          {type:'text',x:20,y:200,width:100,height:20,text:'Index',isIndexLink:true,linkTarget:1}] },
        { sourceId:'s', pageIndex:1, rotation:0, objects:[] }],
      sources:[{sourceId:'s',buffer:bytes.buffer}]
    }};
  })()`, context);
  const result = await app.prepareDocumentPdf(snapshot, { omitAttachments: true });
  const doc = await context.PDFLib.PDFDocument.load(result.bytes);
  const annots = doc.getPage(0).node.Annots();
  const key = context.PDFLib.PDFName.of;
  assert.equal(annots.size(), 3);
  assert.equal(annots.lookup(0).lookup(key('Contents')).decodeText(), 'Edición');
  for (const i of [1,2]) assert.equal(annots.lookup(i).lookup(key('Dest')).get(0), doc.getPage(1).ref);
});

test('batch cancellation never submits a second row', async () => {
  const { app, context, windowObject } = fixture('ui');
  const ctrl = new AbortController(), requests = [];
  windowObject.location = { protocol: 'http:', origin: 'http://localhost' };
  context.localStorage = { getItem: () => JSON.stringify({ path: 'book.xlsx', name: 'book.xlsx' }) };
  context.fetch = async (_, opts) => {
    requests.push(JSON.parse(opts.body).rowData);
    ctrl.abort();
    return { ok: true, json: async () => ({ ok: true }) };
  };
  app._dexBatchResults = [{ n: 1 }, { n: 2 }];
  await app.dexExportBatchAppend({ id: 'p', excelFileName: 'book.xlsx' }, ctrl.signal);
  assert.deepEqual(requests, [{ n: 1 }]);
});

test('batch normalization does not read or replace an existing single extraction', async () => {
  const { app, first } = fixture('ui');
  const profile = { id: 'p', fields: [{ column: 'Code' }] };
  app._dexGeminiNormalize = async fields => fields.map(f => ({ ...f }));
  app._dexSetResult(first, { fields: [{ key: 'Code', value: 'single' }] });
  assert.equal((await app._dexBuildProfileFields(profile)).code, 'single');
  for (const code of ['one', 'two']) {
    const normalized = await app._dexBuildProfileFields(profile, [{ key: 'Code', value: code }], {});
    assert.equal(normalized.code, code);
  }
  assert.equal((await app._dexBuildProfileFields(profile)).code, 'single');
});

test('a selected page retains edits and discards out-of-range link destinations', () => {
  const { app, first } = fixture('pdf');
  first.pages[1].objects = [{ type: 'text', text: 'preserved' }, { type:'link', linkType:'internal', internalPage:1 }];
  const snapshot = app.snapshotDocument(first);
  app._selectSnapshotPages(snapshot, [1]);
  assert.equal(snapshot.payload.pages.length, 1);
  assert.equal(snapshot.payload.pages[0].objects[0].text, 'preserved');
  assert.equal(snapshot.payload.pages[0].objects[1].internalPage, 0);
  assert.equal(first.pages[1].objects[1].internalPage, 1);
});

test('generated index and blank pages save and reopen with all their destinations', async () => {
  const { app, first, context, documentObject } = fixture('pdf','panels');
  documentObject.getElementById = () => ({});
  documentObject.createElement = () => ({ getContext: () => ({ fillRect() {} }) });
  delete context.Object;
  vm.runInNewContext(readFileSync(path.resolve(__dirname, '../../libs/pdf-lib.min.js'), 'utf8'), context);
  first.pages = [{ sourceId: null, _blank: true, width: 612, height: 792, objects: [] }];
  first.sources = {};
  app.indexEntries = Array.from({length: 32}, (_, n) => ({ title: 'Entry ' + n, page: 1, level: n % 3 + 1 }));
  app.renderIndexEntries = app.updateIndexCount = () => {};
  await app.createIndexPage();
  const output = await app.prepareDocumentPdf(app.snapshotDocument(first), { omitAttachments:true });
  const doc = await context.PDFLib.PDFDocument.load(output.bytes);
  assert.equal(doc.getPageCount(), first.pages.length);
  const dest = context.PDFLib.PDFName.of('Dest');
  let count = 0;
  for (const page of doc.getPages().slice(0,-1)) {
    const annots = page.node.Annots();
    for (let n=0; n<annots.size(); n++) {
      assert.equal(annots.lookup(n).lookup(dest).get(0), doc.getPages().at(-1).ref);
      const rect = annots.lookup(n).lookup(context.PDFLib.PDFName.of('Rect'));
      assert.ok(rect.lookup(2).asNumber() > rect.lookup(0).asNumber());
      count++;
    }
  }
  assert.equal(count, 32);
});

test('the AI JSON request never leaves the interceptor before consent', async () => {
  const source = readFileSync(path.resolve(__dirname, '../../js/init.js'), 'utf8');
  const calls = [];
  const window = {
    location: { hostname:'alioth.localhost' }, localStorage: {},
    aliothLegal: { isAiEnabled: () => false },
    fetch: async (url, opts) => calls.push({url, opts})
  };
  vm.runInNewContext(source.slice(0,source.indexOf('})();')+5), {window});
  await assert.rejects(window.fetch('/api/ai/generate-json', { method:'POST' }), /AI notice/);
  assert.equal(calls.length,0);
  window.aliothLegal.isAiEnabled = () => true;
  await window.fetch('/api/ai/generate-json', { method:'POST', headers:{'Content-Type':'application/json'} });
  assert.equal(calls[0].opts.headers['X-Alioth-AI-Consent'], 'ai');
  assert.equal(calls[0].opts.headers['Content-Type'], 'application/json');
});

test('a newly opened unchanged PDF is clean before and after the initial history checkpoint', async () => {
  const { app, first, context } = fixture('pdf');
  first.pages = [];
  first.sources = {};
  app.addToRecentDocs = async () => {};
  context.pdfjsLib = { getDocument: () => ({promise:Promise.resolve({numPages:1})}) };
  app.saveState = (id, options) => { if (!options?.initial) app.markDocumentChanged(id); };
  await app.openFile({name:'example.pdf', type:'application/pdf', arrayBuffer: async () => new TextEncoder().encode('%PDF-1.7').buffer});
  assert.equal(first.pages.length,1);
  assert.equal(app.isDocumentDirty(first.id),false);
  app.saveStateDebounced();
  assert.equal(app.isDocumentDirty(first.id),true);
  const snapshot = await app.captureDocumentSnapshot(first.id);
  assert.equal(snapshot.revision,1);
});

test('saving a copy preserves edits made during the write', async () => {
  const { app, first } = fixture('native_save');
  await app.setDocumentBaseline(first.id);
  app.prepareDocumentPdf = async () => ({bytes:new Uint8Array([1]),sha256:'a'.repeat(64)});
  app.nativeSaveTransport = {
    async begin() { return { uploadId:'u' }; }, async chunk() {},
    async commit() { first.pages[0].rotation = 270; app.markDocumentChanged(first.id); return {status:'committed'}; }
  };
  first.pages[0].rotation = 90;
  app.markDocumentChanged(first.id);
  const {docId} = await app.saveCopyDocument(first.id, {token:'copy'});
  assert.equal(first.pages[0].rotation,270);
  assert.equal(app.getDocumentById(docId).pages[0].rotation,90);
  assert.equal(app.isDocumentDirty(first.id),true);
});

test('multi-source OCR undo and redo move both buffers as one operation', async () => {
  const { app, first, second } = loadAppModules(['js/app.tools.js','js/app.ocr.js']);
  app.showToast = app.toggleLoader = app.loadPage = () => {};
  Object.assign(first.sources, second.sources);
  first.pages.push(...second.pages);
  app.saveState(first.id, { initial: true });
  app._prepareOcrSource = async (doc, curPage, src) => ({
    ok:true, modified:true, src, curPage, sourceAtStart:src.buffer, beforeBuffer:src.buffer,
    outBuffer:new Uint8Array([8]).buffer, stats:{processed_pages:[0,1],words_inserted:1}
  });
  await app.applyOcrToDocument();
  const lengths = () => Object.values(first.sources).map(s => s.buffer.byteLength);
  assert.deepEqual(lengths(),[1,1]);
  app.undo();
  assert.deepEqual(lengths(),[4,4]);
  app.redo();
  assert.deepEqual(lengths(),[1,1]);
});

test('index undo and redo restore the panel numbering and existing internal links', async () => {
  const { app, first, documentObject } = loadAppModules(['js/app.tools.js','js/app.panels.js']);
  documentObject.getElementById = () => ({});
  documentObject.createElement = () => ({ getContext: () => ({ fillRect() {} }) });
  first.sources['source-a'].doc.getPage = async () => ({ getViewport: () => ({ width: 612, height: 792 }) });
  app.indexEntries = [{title:'Target',page:2,level:1}];
  first.pages[0].objects = [{type:'link',linkType:'internal',internalPage:2}];
  app.showToast = app.toggleLoader = app.loadPage = app.renderIndexEntries = app.updateIndexCount = () => {};
  app.saveState(first.id, { initial:true });
  await app.createIndexPage();
  assert.equal(first.pages[1].objects[0].internalPage,3);
  app.undo();
  assert.equal(first.pages[0].objects[0].internalPage,2);
  assert.equal(app.indexEntries[0].page,2);
  app.redo();
  assert.equal(app.indexEntries[0].page,3);
  assert.equal(first.pages[1].objects[0].internalPage,3);
});

test('the native close bridge waits for pending writes and rejects an unsuccessful save', async () => {
  const src = readFileSync(path.resolve(__dirname, '../../native_host/AliothPDFHost.cs'), 'utf8');
  const from = src.indexOf("if (message.channel !== 'alioth-close')");
  const to = src.indexOf('id:message.id,ok});', from) + 'id:message.id,ok});'.length;
  assert.ok(from > 0 && to > from);
  for (const fail of [false, true]) {
    const { app, first } = fixture();
    const events = [];
    let release;
    const gate = new Promise(resolve => { release = resolve; });
    app.db = {};
    app.saveSession = async () => { events.push('session'); return true; };
    const op = app.withDocumentOperation(first.id, 'saving', async () => {
      await gate;
      if (fail) throw Error('write failed');
    });
    const close = vm.runInNewContext('(async () => {' + src.slice(from,to) + '})()', {
      app, window:{app, dispatchEvent(){}}, Event:class {}, message:{channel:'alioth-close', id:1},
      chrome:{webview:{ postMessage: msg => events.push(msg.ok) }}
    });
    await Promise.resolve();
    assert.equal(events.length,0);
    release();
    await Promise.allSettled([op, close]);
    assert.deepEqual(events,fail ? [false] : ['session',true]);
  }
});
