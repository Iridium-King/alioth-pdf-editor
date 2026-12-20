// app.document_state.js
// Estado durable por documento. No guarda DOM, PDF.js ni tareas en curso.

if (!window.app) window.app = {};
const app = window.app;

const transientKeys = new Set([
    'doc', 'pdf', 'pdfDocument', 'loadingTask', 'renderTask', 'promise',
    'originalBuffer', '_thumbCache', '_thumbCacheObjects', '_bgBitmap',
    '_bgBitmapScale', '_bgBitmapW', '_bgBitmapH'
]);

function copyBuffer(value) {
    if (!value) return value;
    if (Object.prototype.toString.call(value) === '[object ArrayBuffer]') {
        return new Uint8Array(value).slice().buffer;
    }
    if (ArrayBuffer.isView(value)) {
        return new Uint8Array(value.buffer, value.byteOffset, value.byteLength).slice().buffer;
    }
    return value;
}

function cloneDurable(value) {
    if (value === null || typeof value !== 'object') return value;
    const buffer = copyBuffer(value);
    if (buffer !== value) return buffer;
    if (Array.isArray(value)) return value.map(cloneDurable);
    if (value instanceof Date) return new Date(value.getTime());
    const copy = {};
    for (const [key, entry] of Object.entries(value)) {
        if (transientKeys.has(key) || key.startsWith('_history')) continue;
        if (typeof entry !== 'function') copy[key] = cloneDurable(entry);
    }
    return copy;
}

function snapshotId() {
    return 'snapshot_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2);
}

Object.assign(app, {
    ensureIndexCanvas: function (page) {
        const canvas = document.createElement('canvas');
        canvas.width = page.width || 612;
        canvas.height = page.height || 792;
        const ctx = canvas.getContext('2d');
        ctx.fillStyle = '#fff';
        ctx.fillRect(0, 0, canvas.width, canvas.height);
        page.canvas = canvas;
    },

    getDocumentById: function (docId) {
        return (this.docs || []).find(doc => doc.id === docId) || null;
    },

    ensureDocumentState: function (doc) {
        if (!doc) return null;
        const current = doc.documentState || {};
        doc.documentState = Object.assign(current, {
            docId: doc.id,
            revision: Number.isSafeInteger(current.revision) ? current.revision : 0,
            savedRevision: Number.isSafeInteger(current.savedRevision) ? current.savedRevision : null,
            binding: current.binding || null,
            baselineSnapshotId: current.baselineSnapshotId || snapshotId(),
            baselineSnapshot: current.baselineSnapshot || null,
            redactionVerification: current.redactionVerification || null,
            outputProtectionRequired: current.outputProtectionRequired === true,
            lifecycleEpoch: Number.isSafeInteger(current.lifecycleEpoch) ? current.lifecycleEpoch : 0,
            operation: current.operation || 'idle'
            });
        return doc.documentState;
    },

    trackDocumentEdit: function (docId, task) {
        if (!this._pendingDocumentEdits) this._pendingDocumentEdits = new Map();
        let pending = this._pendingDocumentEdits.get(docId);
        if (!pending) this._pendingDocumentEdits.set(docId, pending = new Set());
        const work = Promise.resolve(task);
        pending.add(work);
        const remove = () => {
            pending.delete(work);
            if (!pending.size) this._pendingDocumentEdits.delete(docId);
        };
        work.then(remove, remove);
        return work;
    },

    flushDocumentEdits: async function (docId, { blur = true } = {}) {
        const doc = this.getDocumentById(docId);
        if (!doc) return;
        const active = document.activeElement;
        if (blur && active && typeof active.blur === 'function') active.blur();
        while (this._pendingDocumentEdits?.get(docId)?.size) {
            await Promise.all([...this._pendingDocumentEdits.get(docId)]);
        }
        const pending = this._saveStateTimers?.get(docId);
        if (pending) {
            clearTimeout(pending.timer);
            this._saveStateTimers.delete(docId);
            if (pending.lifecycleEpoch === this.ensureDocumentState(doc).lifecycleEpoch) this.saveState(docId);
        }
    },

    captureDocumentSnapshot: async function (docId) {
        await this.flushDocumentEdits(docId);
        if (this.hydrateSessionDocument) await this.hydrateSessionDocument(this.getDocumentById(docId));
        const doc = this.getDocumentById(docId);
        if (!doc) throw new Error('DOCUMENT_NOT_FOUND');
        return this.snapshotDocument(doc);
    },

    snapshotDocument: function (doc, copySources = true) {
        const state = this.ensureDocumentState(doc);
        const payload = {
            document: {
                name: doc.name,
                originalPath: doc.originalPath || doc.filePath || null,
                currentIndex: doc.currentIndex,
                scale: doc.scale,
                indexEntries: cloneDurable(doc.indexEntries || []),
                metadata: cloneDurable(doc.metadata || {})
            },
            pages: cloneDurable(doc.pages || []),
            sources: Object.entries(doc.sources || {}).map(([sourceId, source]) => ({
                sourceId,
                buffer: copySources ? copyBuffer(source?.buffer) : source?.buffer,
                metadata: cloneDurable(source && source.metadata ? source.metadata : {})
            }))
        };
        return {
            schemaVersion: 1,
            snapshotId: snapshotId(),
            docId: doc.id,
            revision: state.revision,
            lifecycleEpoch: state.lifecycleEpoch,
            payload
        };
    },

    packClosedDocument: function (doc) {
        const snapshot = this.snapshotDocument(doc, false);
        const state = { ...this.ensureDocumentState(doc), operation: 'idle' };
        if (state.baselineSnapshot) {
            const { payload, ...meta } = state.baselineSnapshot;
            state.baselineSnapshot = { ...meta, payload: { ...payload, sources: payload.sources.map(s => ({ ...s })) } };
        }
        const sources = [...snapshot.payload.sources, ...(state.baselineSnapshot?.payload.sources || [])];
        const bytes = new Uint8Array(sources.reduce((n, s) => n + (s.buffer?.byteLength || 0), 0));
        let offset = 0;
        for (const source of sources) {
            if (!source.buffer) continue;
            const data = ArrayBuffer.isView(source.buffer)
                ? new Uint8Array(source.buffer.buffer, source.buffer.byteOffset, source.buffer.byteLength) : new Uint8Array(source.buffer);
            bytes.set(data, offset);
            source.range = [offset, offset += source.buffer.byteLength];
            source.buffer = null;
        }
        return { name: doc.name, filePath: doc.filePath, target: this._nativeSaveTargets?.get(doc.id),
            snapshot, state, buffer: bytes.buffer };
    },

    restoreClosedDocument: async function (item, buffer) {
        const { snapshot, state } = cloneDurable({ snapshot: item.snapshot, state: item.state });
        for (const source of [...snapshot.payload.sources, ...(state.baselineSnapshot?.payload.sources || [])]) {
            if (!source.range) continue;
            if (source.range[1] > buffer.byteLength) throw new Error('CLOSED_TAB_UNAVAILABLE');
            source.buffer = buffer.slice(...source.range);
            delete source.range;
        }
        const id = this.createNewTab(item.name, false);
        const doc = this.getDocumentById(id);
        try {
            doc.documentState = { ...state, docId: id };
            doc.filePath = item.filePath;
            if (state.baselineSnapshot) state.baselineSnapshot.docId = id;
            await this.restoreDocumentSnapshot(id, snapshot);
            if (item.target) this.rememberNativeSaveTarget?.(id, item.target);
            this.saveState?.(id, { initial: true });
            this.switchTab(id);
        } catch (error) {
            this.docs = this.docs.filter(d => d !== doc);
            this._nativeSaveTargets?.delete(id);
            throw error;
        }
    },

    cloneDocumentSnapshot: async function (snapshot) {
        if (!snapshot || snapshot.schemaVersion !== 1) throw new Error('INVALID_SNAPSHOT');
        return cloneDurable(snapshot);
    },

    setDocumentBaseline: async function (docId) {
        const snapshot = await this.captureDocumentSnapshot(docId);
        const doc = this.getDocumentById(docId);
        if (!doc) throw new Error('DOCUMENT_NOT_FOUND');
        const state = this.ensureDocumentState(doc);
        state.baselineSnapshot = snapshot;
        state.baselineSnapshotId = snapshot.snapshotId;
        return state.baselineSnapshot;
    },

    restoreDocumentBaseline: async function (docId) {
        const doc = this.getDocumentById(docId);
        if (!doc) throw new Error('DOCUMENT_NOT_FOUND');
        const state = this.ensureDocumentState(doc);
        if (!state.baselineSnapshot) throw new Error('BASELINE_UNAVAILABLE');
        return this.restoreDocumentSnapshot(docId, state.baselineSnapshot);
    },

    restoreDocumentSnapshot: async function (docId, snapshot) {
        if (!snapshot || snapshot.schemaVersion !== 1) throw new Error('INVALID_SNAPSHOT');
        const doc = this.getDocumentById(docId);
        if (!doc) throw new Error('DOCUMENT_NOT_FOUND');
        const { payload } = await this.cloneDocumentSnapshot(snapshot);
        doc.name = payload.document.name;
        doc.originalPath = payload.document.originalPath || doc.originalPath || null;
        doc.currentIndex = payload.document.currentIndex;
        doc.scale = payload.document.scale;
        doc.indexEntries = payload.document.indexEntries || [];
        if (this.activeDocId === docId) this.indexEntries = doc.indexEntries.slice();
        doc.metadata = payload.document.metadata;
        doc.pages = payload.pages;
        doc.sources = Object.fromEntries(payload.sources.map(source => [source.sourceId, {
            buffer: source.buffer, metadata: source.metadata || {}, doc: null
        }]));
        const state = this.ensureDocumentState(doc);
        state.revision = snapshot.revision;
        state.lifecycleEpoch = Math.max(state.lifecycleEpoch + 1, snapshot.lifecycleEpoch + 1);
        state.operation = 'idle';
    },

    updateDocumentDirtyIndicator: function (docId) {
        const tab = Array.from(document.querySelectorAll?.('#docTabsWrapper .doc-tab') || [])
            .find(item => item.dataset?.docId === docId);
        if (!tab) return;
        const mark = tab.querySelector('.doc-tab-dirty');
        if (!this.isDocumentDirty(docId)) return mark?.remove();
        if (!mark) {
            const dot = document.createElement('span');
            dot.className = 'doc-tab-dirty';
            dot.title = 'Cambios sin guardar';
            dot.textContent = '●';
            tab.prepend(dot);
        }
    },

    markDocumentChanged: function (docId) {
        const doc = this.getDocumentById(docId);
        if (!doc) return;
        const state = this.ensureDocumentState(doc);
        state.revision += 1;
        this.updateDocumentDirtyIndicator(docId);
    },

    isDocumentDirty: function (docId) {
        const doc = this.getDocumentById(docId);
        if (!doc) return false;
        const state = this.ensureDocumentState(doc);
        if (this._saveStateTimers?.has(docId) || this._pendingDocumentEdits?.get(docId)?.size) return true;
        if (!doc.pages?.length && !state.revision && state.savedRevision === null) return false;
        return state.savedRevision === null || state.revision !== state.savedRevision;
    },

    withDocumentOperation: function (docId, kind, task) {
        if (!this._documentOperationQueues) this._documentOperationQueues = new Map();
        const previous = this._documentOperationQueues.get(docId) || Promise.resolve();
        const run = previous.catch(() => {}).then(async () => {
            const doc = this.getDocumentById(docId);
            if (!doc) throw new Error('DOCUMENT_NOT_FOUND');
            const state = this.ensureDocumentState(doc);
            state.operation = kind;
            try {
                return await task(doc, state.lifecycleEpoch);
            } finally {
                const current = this.getDocumentById(docId);
                if (current) this.ensureDocumentState(current).operation = 'idle';
            }
        });
        this._documentOperationQueues.set(docId, run);
        const done = () => {
            if (this._documentOperationQueues.get(docId) === run) this._documentOperationQueues.delete(docId);
        };
        run.then(done, done);
        return run;
    },

    waitForDocumentOperations: async function () {
        while (this._documentOperationQueues?.size) await Promise.all([...this._documentOperationQueues.values()]);
    },

    saveStateDebounced: function (delay = 500) {
        const doc = this.getDocumentById(this.activeDocId);
        if (!doc) return;
        const state = this.ensureDocumentState(doc);
        if (!this._saveStateTimers) this._saveStateTimers = new Map();
        const existing = this._saveStateTimers.get(doc.id);
        if (existing) clearTimeout(existing.timer);
        const epoch = state.lifecycleEpoch;
        const timer = setTimeout(() => {
            this._saveStateTimers.delete(doc.id);
            const current = this.getDocumentById(doc.id);
            if (!current || this.ensureDocumentState(current).lifecycleEpoch !== epoch) return;
            this.saveState(doc.id);
        }, delay);
        this._saveStateTimers.set(doc.id, { timer, lifecycleEpoch: state.lifecycleEpoch });
    }
});
