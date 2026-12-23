const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const root = path.resolve(__dirname, '../..');

test('the viewer forces Mozilla’s safe configuration for all document input forms', () => {
  const requests = [];
  const originalViewer = { version: '3.11.174', getDocument: options => requests.push(options) };
  const window = { pdfjsLib: originalViewer };
  const script = fs.readFileSync(path.join(root, 'js/pdfjs-safety.js'), 'utf8');
  vm.runInNewContext(script, { window, URL, ArrayBuffer });

  const url = new URL('https://example.invalid/test.pdf');
  const buffer = new ArrayBuffer(2);
  const typed = new Uint8Array(2);
  const settings = { data: typed, isEvalSupported: true, stopAtErrors: true };
  for (const source of ['local.pdf', url, buffer, typed, settings]) {
    window.pdfjsLib.getDocument(source);
  }
  assert.equal(window.pdfjsLib.version, originalViewer.version);
  assert.equal(requests[0].url, 'local.pdf');
  assert.equal(requests[1].url, url);
  assert.equal(requests[2].data, buffer);
  assert.equal(requests[3].data, typed);
  assert.equal(requests[4].stopAtErrors, true);
  assert.equal(settings.isEvalSupported, true);
  assert.ok(requests.every(request => request.isEvalSupported === false));

  const html = fs.readFileSync(path.join(root, 'BASE.html'), 'utf8');
  assert.match(html, /src="libs\/pdf\.js\?v=[\d.]+"[^>]*><\/script>\s*<script src="js\/pdfjs-safety\.js(\?v=[^"]*)?"/);
  const core = fs.readFileSync(path.join(root, 'js/app.core.js'), 'utf8');
  assert.ok(core.includes("workerSrc = 'libs/pdf.worker.js?v=' + window.ALIOTH_VERSION"));
});

test('Canvas 2D guard forces willReadFrequently idempotently without altering non-2D contexts', () => {
  const calls = [];
  class HTMLCanvasElement {}
  HTMLCanvasElement.prototype.getContext = function (type, options) {
    calls.push([type, options]);
    return options;
  };
  class OffscreenCanvas {}
  OffscreenCanvas.prototype.getContext = function (type, options) {
    calls.push([type, options]);
    return options;
  };
  const window = { HTMLCanvasElement, OffscreenCanvas, pdfjsLib: { getDocument() {} } };
  const script = fs.readFileSync(path.join(root, 'js/pdfjs-safety.js'), 'utf8');
  vm.runInNewContext(script, { window, URL, ArrayBuffer });
  vm.runInNewContext(script, { window, URL, ArrayBuffer });

  const canvas = new HTMLCanvasElement();
  const c1 = canvas.getContext('2d');
  const c2 = canvas.getContext('2d', { alpha: false });
  const c3 = canvas.getContext('2d', { alpha: false, willReadFrequently: false });
  const c4 = canvas.getContext('webgl', { antialias: true });
  const c5 = new OffscreenCanvas().getContext('2d');

  assert.equal(calls.length, 5);
  assert.equal(c1.willReadFrequently, true);
  assert.equal(c1.alpha, undefined);
  assert.equal(c2.willReadFrequently, true);
  assert.equal(c2.alpha, false);
  assert.equal(c3.willReadFrequently, true);
  assert.equal(c3.alpha, false);
  assert.equal(c4.willReadFrequently, undefined);
  assert.equal(c4.antialias, true);
  assert.equal(c5.willReadFrequently, true);
});
