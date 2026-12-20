(async () => {
    const status = document.getElementById('status');
    const note = document.getElementById('note');
    const start = document.getElementById('start');
    const stop = document.getElementById('stop');
    const progress = document.getElementById('progress');
    const ticket = location.hash.slice(1);
    const originalTitle = document.title;
    history.replaceState(null, '', location.pathname);
    const lifetime = new AbortController();
    const options = {
        expectedInputs: [{ type: 'text', languages: ['es', 'en'] }],
        expectedOutputs: [{ type: 'text', languages: ['es', 'en'] }]
    };
    let token, model, instructions;

    function display(message, tone = '') {
        status.textContent = message;
        status.dataset.tone = tone;
    }

    async function post(action, data = {}, signal = lifetime.signal) {
        const response = await fetch('/api/ai/nano', {
            method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ action, token, ...data }), credentials: 'omit',
            redirect: 'error', signal: AbortSignal.any([signal, AbortSignal.timeout(30000)])
        });
        const result = await response.json();
        if (!response.ok || result.error) throw new Error('CLOSED');
        return result;
    }

    function disconnect() {
        if (lifetime.signal.aborted) return;
        lifetime.abort();
        model?.destroy();
        if (token) fetch('/api/ai/nano', {
            method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ action: 'leave', token }), keepalive: true, credentials: 'omit', redirect: 'error'
        }).catch(() => {});
        token = null;
        document.title = originalTitle;
        start.hidden = stop.hidden = progress.hidden = true;
        display('Sesión cerrada.');
        note.textContent = 'Puedes cerrar esta ventana. Para volver a conectarte, usa el panel IA de Alioth.';
    }

    async function watch(id, controller) {
        try {
            while (!controller.signal.aborted) {
                const result = await post('watch', { id }, controller.signal);
                if (result.cancelled) controller.abort();
            }
        } catch { controller.abort(); }
    }

    async function answer({ id, prompt }) {
        const controller = new AbortController();
        const signal = AbortSignal.any([controller.signal, lifetime.signal, AbortSignal.timeout(145000)]);
        watch(id, controller);
        let session, result;
        try {
            session = await model.clone({ signal });
            if (session.measureContextUsage && session.contextWindow) {
                const used = await session.measureContextUsage(prompt);
                if (used + (session.contextUsage || 0) >= session.contextWindow) {
                    throw new DOMException('Contexto insuficiente', 'QuotaExceededError');
                }
            }
            const text = await session.prompt(prompt, { signal });
            result = text?.trim() && text.length <= 64000 ? { text } : { error: 'FAILED' };
        } catch (error) {
            result = { error: error.name === 'QuotaExceededError' ? 'TOO_LONG' :
                error.name === 'NotAllowedError' ? 'BLOCKED' : 'FAILED' };
        } finally {
            controller.abort();
            session?.destroy();
        }
        if (!lifetime.signal.aborted) await post('answer', { id, ...result });
    }

    async function serve() {
        await post('state', { state: 'ready' });
        start.hidden = progress.hidden = true;
        note.textContent = 'Regresa al panel IA de Alioth. Mantén esta ventana abierta mientras uses el modelo local.';
        while (!lifetime.signal.aborted) {
            display('Conectado al editor · Solo texto', 'ready');
            const job = await post('next');
            if (!job.id) continue;
            display('Procesando en este equipo…');
            await answer(job);
        }
    }

    async function activate() {
        if (lifetime.signal.aborted || model) return;
        start.hidden = start.disabled = true;
        display('Preparando el modelo…');
        try {
            let lastPercent = -1;
            const loading = post('state', { state: 'loading' });
            const creation = LanguageModel.create({
                ...options, signal: lifetime.signal,
                initialPrompts: [{ role: 'system', content: instructions }],
                monitor(monitor) {
                    monitor.addEventListener('downloadprogress', event => {
                        const percent = Math.round(event.loaded * 100);
                        if (lifetime.signal.aborted || !Number.isFinite(percent) || percent <= lastPercent) return;
                        lastPercent = percent;
                        progress.hidden = false;
                        progress.value = event.loaded;
                        display('Descargando el modelo · ' + percent + ' %');
                        note.textContent = 'Puedes seguir editando el PDF. Mantén esta ventana abierta o minimizada.';
                        loading.then(() => post('progress', { percent })).catch(() => {});
                    });
                }
            });
            [model] = await Promise.all([creation, loading]);
        } catch (error) {
            if (lifetime.signal.aborted) return;
            display(error.name === 'NotAllowedError' ? 'Confirma la activación en Chrome.' : 'Chrome no pudo preparar el modelo.', 'error');
            start.hidden = start.disabled = false;
            progress.hidden = true;
            await post('state', { state: error.name === 'NotAllowedError' ? 'activate' : 'failed' }).catch(disconnect);
            return;
        }
        await serve().catch(disconnect);
    }

    start.onclick = activate;
    stop.onclick = disconnect;
    window.addEventListener('pagehide', disconnect, { once: true });
    try {
        if (!/^[a-f0-9]{64}$/.test(ticket)) throw new Error();
        const paired = await post('pair', { token: ticket });
        if (!paired.instructions) throw new Error('MISSING_CHAT_RULES');
        instructions = paired.instructions + ' Solo si la tarea válida es demasiado compleja para tu capacidad, responde NECESITA_NUBE. Si faltan datos o la tarea no está permitida, no uses esa señal.';
        token = paired.token;
        if (paired.title) document.title = paired.title;
        stop.disabled = false;
        if (!window.isSecureContext || !window.LanguageModel?.availability || !window.LanguageModel?.create) {
            display('La API local no está disponible en este navegador.', 'error');
            note.textContent = 'Comprueba la versión de Chrome y las políticas de tu organización.';
            await post('state', { state: 'unavailable' });
            return;
        }
        display('Comprobando el modelo…');
        const state = await LanguageModel.availability(options);
        if (lifetime.signal.aborted) return;
        if (state === 'available') return activate();
        if (state === 'downloadable' || state === 'downloading') {
            start.hidden = start.disabled = false;
            display('Confirma la activación de Gemini Nano en Chrome.');
            await post('state', { state: 'activate' });
            return;
        }
        display('Gemini Nano no está disponible en este perfil.', 'error');
        note.textContent = 'Revisa los requisitos de Chrome y los permisos de tu organización.';
        await post('state', { state: 'unavailable' });
    } catch { disconnect(); }
})();
