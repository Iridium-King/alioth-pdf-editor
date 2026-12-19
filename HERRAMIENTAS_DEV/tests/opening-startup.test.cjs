const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { loadAppModules } = require('./helpers/document-harness.cjs');

const splashScript = fs.readFileSync(path.resolve(__dirname, '../../BASE.html'), 'utf8')
  .match(/<script id="alioth-startup-session">([\s\S]*?)<\/script>/)[1];

function visitSplash(session, saved = new Map(), search = '', tab = new Map()) {
  const storage = values => ({ getItem: key => values.get(key) ?? null, setItem: (key, value) => values.set(key, value) });
  const window = { __aliothLogonSession: session };
  const classes = new Set();
  vm.runInNewContext(splashScript, {
    window, URLSearchParams, location: { search },
    localStorage: storage(saved), sessionStorage: storage(tab),
    document: { documentElement: { classList: { add: value => classes.add(value) } } }
  });
  return { skipped: window.__aliothSkipSplash, hidden: classes.has('skip-splash') };
}

test('splash appears once across new windows and process restarts in one Windows logon', () => {
  const saved = new Map();
  assert.deepEqual(visitSplash('logon-1', saved), { skipped: false, hidden: false });
  assert.deepEqual(visitSplash('logon-1', saved), { skipped: true, hidden: true });
  assert.deepEqual(visitSplash('logon-1', saved, '?openfile=otro.pdf'), { skipped: true, hidden: true });
});

test('a new Windows logon allows the splash again', () => {
  const saved = new Map();
  visitSplash('logon-1', saved);
  assert.equal(visitSplash('logon-2', saved).skipped, false);
  assert.equal(visitSplash('logon-2', saved).skipped, true);
});

test('detached and transferred windows skip the splash without consuming the first normal opening', () => {
  for (const query of ['?detach=1', '?transferToken=1', '?token=1']) {
    const saved = new Map();
    assert.equal(visitSplash('logon-1', saved, query).skipped, true);
    assert.equal(saved.size, 0);
    assert.equal(visitSplash('logon-1', saved).skipped, false);
  }
});

test('browser fallback remembers the splash within the browser tab session', () => {
  const tab = new Map();
  assert.equal(visitSplash(null, new Map(), '', tab).skipped, false);
  assert.equal(visitSplash(null, new Map(), '', tab).skipped, true);
});

test('unavailable storage does not interrupt startup or detached windows', () => {
  for (const search of ['', '?detach=1']) {
    const window = {};
    vm.runInNewContext(splashScript, {
      window, URLSearchParams, location: { search },
      sessionStorage: { getItem() { throw new Error('Storage unavailable'); } },
      document: { documentElement: { classList: { add() {} } } }
    });
    assert.equal(window.__aliothSkipSplash, Boolean(search));
  }
});

test('native splash waits for the host to hide its controls before revealing the editor', () => {
  for (const search of ['', '?detach=1']) {
    const messages = [], classes = [], timers = [];
    let removed = false;
    const window = {
      __aliothNativeHost: true,
      chrome: { webview: { postMessage: message => messages.push(message.state) } }
    };
    vm.runInNewContext(splashScript, {
      window, URLSearchParams, location: { search },
      sessionStorage: { getItem: () => null, setItem() {} },
      setTimeout: callback => timers.push(callback),
      document: {
        documentElement: { classList: { add() {} } },
        getElementById: () => ({ classList: { add: value => classes.push(value) }, remove: () => { removed = true; } })
      }
    });
    window.__aliothFinishSplash();
    assert.deepEqual(messages, ['splash-finished']);
    assert.equal(removed, false);
    assert.deepEqual(classes, []);
    window.__aliothDismissSplash();
    if (search) {
      assert.equal(removed, true);
      assert.equal(timers.length, 0);
    } else {
      assert.deepEqual(classes, ['fade-out']);
      assert.equal(removed, false);
      timers[0]();
      assert.equal(removed, true);
    }
  }
});

test('direct PDF starts reading once, with a splash only after 500 ms of startup', async () => {
  for (const slow of [false, true]) {
    const messages = [], requests = [], saved = new Map(), classes = new Set();
    let timer;
    const window = {
      __aliothNativeHost: true, __aliothLogonSession: 'test',
      chrome: { webview: { postMessage: message => messages.push(message.state) } }
    };
    vm.runInNewContext(splashScript, {
      window, URLSearchParams, location: { search: '?openfile=a%20b.PDF' },
      fetch(url) { requests.push(url); return Promise.resolve({ ok: true, arrayBuffer: async () => 'pdf' }); },
      performance: { now: () => 120 },
      setTimeout(callback, delay) { assert.equal(delay, 380); timer = callback; return 1; },
      clearTimeout() { timer = null; },
      localStorage: { getItem: key => saved.get(key), setItem: (key, value) => saved.set(key, value) },
      document: {
        documentElement: { classList: { add: key => classes.add(key), remove: key => classes.delete(key) } },
        getElementById: () => ({})
      }
    });
    assert.deepEqual(requests, ['/open-file?path=a%20b.PDF']);
    window.__aliothStartSplash();
    assert.ok(classes.has('skip-splash'));
    if (slow) timer();
    window.__aliothFinishSplash();
    assert.equal(classes.has('alioth-starting'), false);
    assert.equal(saved.size, slow ? 1 : 0);
    if (!slow) assert.equal(timer, null);
    assert.deepEqual(messages, slow ? ['splash-visible', 'splash-finished'] : ['splash-finished']);
    assert.equal((await window.__aliothPdfRequest).arrayBuffer, 'pdf');
    assert.equal(requests.length, 1);
  }
});

test('browser splash completes without waiting for a native host', () => {
  let faded = false, removed = false;
  const window = {};
  vm.runInNewContext(splashScript, {
    window, URLSearchParams, location: { search: '' },
    sessionStorage: { getItem: () => null, setItem() {} }, setTimeout: callback => callback(),
    document: {
      documentElement: { classList: { add() {} } },
      getElementById: () => ({ classList: { add: () => { faded = true; } }, remove: () => { removed = true; } })
    }
  });
  window.__aliothFinishSplash();
  assert.equal(faded, true);
  assert.equal(removed, true);
});

function openingApp() {
  let finishDatabase;
  const databaseGate = new Promise(resolve => { finishDatabase = resolve; });
  class Dexie {
    constructor() { this.appState = { where: () => ({ between: () => ({ delete: async () => {} }) }) }; }
    version() { return { stores() {} }; }
    open() { return databaseGate; }
  }
  const { app, context, documentObject, windowObject } = loadAppModules(
    ['js/app.core.js', 'js/app.pdf.js'],
    {
      Dexie, URLSearchParams, location: { search: '' },
      localStorage: { getItem: () => 'tab' },
      pdfjsLib: { getDocument: () => ({ promise: Promise.resolve({ numPages: 1 }) }) }
    }
  );
  app.docs = [];
  app.activeDocId = null;
  let sequence = 0;
  app.createNewTab = (name, activate = true) => {
    const doc = { id: 'doc-' + ++sequence, name, pages: [], sources: {} };
    app.docs.push(doc);
    if (activate) app.activeDocId = doc.id;
    return doc.id;
  };
  for (const name of ['migrateOldFavoritesAndRecents', 'clearOldRecents', 'setDocumentBaseline', 'addToRecentDocs']) {
    app[name] = async () => {};
  }
  for (const name of ['renderTabs', 'toggleLoader', 'saveState', 'showToast', 'loadSystemFonts', 'startAutoSave', 'renderHomeDocuments', 'updateWindowTitle']) {
    app[name] = () => {};
  }
  app.switchTab = id => { app.activeDocId = id; };
  windowObject.removeEventListener = () => {};
  documentObject.body = { classList: { add() {} } };
  const bytes = Buffer.from('%PDF-1.7\n');
  const file = name => ({
    name, type: 'application/pdf',
    arrayBuffer: async () => bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength)
  });
  return { app, context, file, finishDatabase };
}

test('a PDF opened during database startup leaves exactly one populated tab', async () => {
  const { app, file, finishDatabase } = openingApp();
  const startup = app.initDatabaseAndApp();
  await app.openFile(file('primero.pdf'));
  finishDatabase();
  await startup;
  assert.equal(app.docs.length, 1);
  assert.equal(app.getDoc().name, 'primero.pdf');
  assert.equal(app.getDoc().pages.length, 1);
});

test('opening into the existing empty tab preserves its identity', async () => {
  const { app, file, finishDatabase } = openingApp();
  const id = app.createNewTab('Nuevo Doc');
  const startup = app.initDatabaseAndApp();
  await app.openFile(file('original.pdf'));
  finishDatabase();
  await startup;
  assert.equal(app.docs.length, 1);
  assert.equal(app.activeDocId, id);
  assert.equal(app.getDoc().pages.length, 1);
});

test('a later startup failure does not append an empty tab after opening a PDF', async () => {
  const { app, file, finishDatabase } = openingApp();
  app.migrateOldFavoritesAndRecents = async () => { throw new Error('Database unavailable'); };
  const startup = app.initDatabaseAndApp();
  await app.openFile(file('original.pdf'));
  finishDatabase();
  await startup;
  assert.equal(app.docs.length, 1);
  assert.equal(app.getDoc().name, 'original.pdf');
});

test('normal startup creates one empty tab and a second PDF keeps the first document', async () => {
  const { app, file, finishDatabase } = openingApp();
  finishDatabase();
  await app.initDatabaseAndApp();
  assert.equal(app.docs.length, 1);
  assert.equal(app.getDoc().pages.length, 0);
  await app.openFile(file('primero.pdf'));
  await app.openFile(file('segundo.pdf'));
  assert.deepEqual(app.docs.map(doc => doc.name), ['primero.pdf', 'segundo.pdf']);
  assert.equal(app.docs[0].pages.length, 1);
  assert.equal(app.docs[1].pages.length, 1);
});

test('second PDF keeps the first tab active until the new page is prepared', async () => {
  const { app, file } = openingApp();
  const original = await app.openFile(file('first.pdf'));
  let finish;
  app.prepareOpeningPage = () => new Promise(resolve => { finish = resolve; });
  const bytes = await file('next.pdf').arrayBuffer();
  const pdf = app._pdfFromPath('D:/next.pdf', 'next.pdf', bytes);
  const opening = app.openFile(pdf);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(app.getDoc(), original);
  assert.equal(app.docs.length, 2);
  finish();
  const next = await opening;
  assert.equal(app.getDoc(), next);
  assert.equal(next.filePath, 'D:/next.pdf');
  assert.equal(Object.values(next.sources)[0].buffer, bytes);
});

test('invalid header and cancelled password leave the open document unchanged', async () => {
  const { app, context, file } = openingApp();
  const original = await app.openFile(file('first.pdf'));
  await app.openFile({ ...file('bad.pdf'), arrayBuffer: async () => new ArrayBuffer(0) });
  let cancelled = false;
  context.prompt = () => null;
  context.pdfjsLib.PasswordResponses = { INCORRECT_PASSWORD: 2 };
  context.pdfjsLib.getDocument = () => {
    const task = {};
    task.promise = new Promise((resolve, reject) => {
      task.destroy = () => { cancelled = true; reject(new Error('cancelled')); };
      queueMicrotask(() => task.onPassword(null, 1));
    });
    return task;
  };
  await app.openFile(file('locked.pdf'));
  assert.equal(cancelled, true);
  assert.deepEqual(app.docs, [original]);
  assert.equal(app.getDoc(), original);
});

test('recents use the name index for plain names and compare decrypted names when protected', async () => {
  for (const encrypted of [false, true]) {
    const { app } = loadAppModules(['js/app.panels.js']);
    const record = { id: 5, name: encrypted ? 'ciphertext' : 'same.pdf', count: 2 };
    let indexed, scanned = false, saved, kept;
    app.dbKey = encrypted ? {} : null;
    app.db = { recents: {
      where: field => ({ equals: name => ({ first() { indexed = [field, name]; return record; } }) }),
      toArray() { scanned = true; return [record]; },
      put(value) { saved = value; },
      orderBy: () => ({ reverse: () => ({ offset: n => ({ delete() { kept = n; } }) }) })
    } };
    app.decryptRecord = async r => ({ ...r, name: 'same.pdf' });
    app.encryptRecord = async r => ({ ...r, name: record.name });
    await app.addToRecentDocs('same.pdf', '', new ArrayBuffer(10));
    assert.equal(scanned, encrypted);
    assert.deepEqual(indexed, encrypted ? undefined : ['name', 'same.pdf']);
    assert.equal(saved.id, 5);
    assert.equal(saved.count, 3);
    assert.equal(saved.size, 10);
    assert.equal(kept, 20);
  }
});

test('smart opening waits for PDF loading and returns the Office conversion promise', async () => {
  const { app, context, file } = openingApp();
  context.app = app;
  context.window.location = { protocol: 'http:', origin: 'http://127.0.0.1:8765' };
  vm.runInNewContext(fs.readFileSync(path.resolve(__dirname, '../../js/office_conversion.js'), 'utf8'), context);
  const id = app.createNewTab('Nuevo Doc');
  let finishRead;
  const pdf = file('original.pdf');
  const bytes = await pdf.arrayBuffer();
  pdf.arrayBuffer = () => new Promise(resolve => { finishRead = resolve; });
  const opening = app.smartOpenFile(pdf);
  assert.equal(typeof opening.then, 'function');
  assert.equal(app.getDoc().pages.length, 0);
  finishRead(bytes);
  await opening;
  assert.equal(app.docs.length, 1);
  assert.equal(app.activeDocId, id);
  assert.equal(app.getDoc().pages.length, 1);
  const conversion = Promise.resolve('converted');
  app.importOfficeFile = () => conversion;
  assert.equal(app.smartOpenFile({ name: 'documento.docx' }), conversion);
});
