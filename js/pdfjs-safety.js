// Rasterize every Canvas 2D on the CPU (same default as Mozilla PDF.js, enableHWA=false).
// GPU-accelerated Canvas 2D can lose the D3D device in WebView2 (GPU process exit code 34)
// with path-heavy content such as Type 3 fonts; other viewers rasterize on the CPU.
(() => {
    const MARK = '__aliothCpuRaster2d';
    for (const type of [window.HTMLCanvasElement, window.OffscreenCanvas]) {
        const proto = type && type.prototype;
        const native = proto && proto.getContext;
        if (typeof native !== 'function' || native[MARK]) continue;
        const getContext = function getContext(kind, options) {
            if (kind !== '2d') return native.apply(this, arguments);
            const settings = Object.assign({}, options && typeof options === 'object' ? options : null, { willReadFrequently: true });
            return native.call(this, kind, settings);
        };
        Object.defineProperty(getContext, MARK, { value: true });
        proto.getContext = getContext;
    }
})();

(() => {
    const viewer = window.pdfjsLib;

    // Mozilla GHSA-wgrm-67xf-hhpq. Force the safe path for every PDF entry point.
    window.pdfjsLib = {
        ...viewer,
        getDocument(source) {
            let options = source;
            if (typeof source === 'string' || source instanceof URL) {
                options = { url: source };
            } else if (source instanceof ArrayBuffer || ArrayBuffer.isView(source)) {
                options = { data: source };
            }
            return viewer.getDocument({ ...options, isEvalSupported: false });
        }
    };
})();
