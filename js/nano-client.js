(() => {
    const engine = document.getElementById('ai-chat-engine');
    if (!engine) return;
    const options = document.getElementById('ai-nano-options');
    const connect = document.getElementById('ai-nano-connect');
    const label = document.getElementById('ai-nano-label');
    const connection = document.getElementById('ai-nano-state');
    const status = document.getElementById('ai-nano-status');
    const settings = document.getElementById('ai-settings-btn');
    const menu = document.getElementById('ai-chat-provider');
    const states = {
        idle: 'En Ajustes del chat, pulsa «Conectar Nano» para usar el modo local.',
        paused: 'Nano desconectado. Puedes reconectarlo en Ajustes del chat.',
        consent: 'Activa las funciones de IA para usar el chat.',
        opening: 'Abriendo Chrome…',
        activate: 'Confirma la activación en Chrome si te lo pide.',
        loading: 'Preparando el modelo en Chrome…',
        ready: 'Conectado · Solo en este equipo',
        unavailable: 'Nano no está disponible en Chrome.',
        failed: 'No se pudo activar Nano. Revisa Chrome.',
        closed: 'Se cerró la conexión local. Reintenta en Ajustes del chat.',
        CHROME: 'No se encontró Google Chrome.',
        BUSY: 'Cierra una conexión local antes de abrir otra.'
    };
    let token, timer, percent, state = 'idle', busy = false, connecting = false;
    let notifyReady;
    const local = () => engine.value !== 'cloud';
    const notes = {
        auto: 'Sin Nano conectado, responde la nube. Si conectas Nano, se prioriza para tareas sencillas. La nube recibe la consulta y el contenido necesario.',
        nano: 'Solo texto en este equipo. Sin nube ni búsquedas web.',
        cloud: 'El proveedor recibe la consulta y el contenido necesario. Las búsquedas web usan Gemini.'
    };

    function closeSettings() {
        if (menu.hidden) return false;
        menu.hidden = true;
        settings.setAttribute('aria-expanded', 'false');
        return true;
    }

    settings.onclick = () => {
        if (closeSettings()) return;
        menu.hidden = false;
        settings.setAttribute('aria-expanded', 'true');
        if (!engine.disabled) engine.focus();
    };
    function closeOutside(event) {
        if (!menu.hidden && !menu.contains(event.target) && !settings.contains(event.target)) closeSettings();
    }
    document.addEventListener('click', closeOutside);
    document.addEventListener('focusin', closeOutside);

    function render(next) {
        state = next;
        if (!['opening', 'loading'].includes(state) || Number.isInteger(percent)) notifyReady?.();
        options.hidden = !local();
        engine.disabled = busy;
        connect.disabled = busy || connecting;
        connect.dataset.state = state;
        label.textContent = token ? 'Desconectar' : 'Conectar Nano';
        connection.textContent = ({ ready: 'Nano listo', unavailable: 'No disponible', failed: 'Falló la conexión',
            activate: 'Confirma en Chrome', opening: 'Conectando…', loading: 'Preparando…' })[state] || 'Sin conexión';
        connect.title = token ? 'Desconectar Gemini Nano' : 'Abrir Chrome para conectar Gemini Nano';
        settings.dataset.mode = !local() ? 'cloud' : state === 'ready' ? 'ready' : 'nano';
        document.getElementById('ai-chat-mode-note').textContent = notes[engine.value];
        settings.title = 'Ajustes del chat · ' + ({ auto: 'Automático', nano: 'Solo local', cloud: 'Nube' })[engine.value];
        settings.setAttribute('aria-label', settings.title);
        status.hidden = !local() || state === 'ready' || state === 'idle';
        status.textContent = state === 'loading' && Number.isInteger(percent)
            ? 'Descargando Nano · ' + percent + ' %' : states[state] || states.closed;
    }

    async function send(action, data = {}, signal = AbortSignal.timeout(5000), keepalive = false) {
        const response = await fetch('/api/ai/nano', {
            method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ action, token, ...data }), signal, keepalive,
            credentials: 'omit', redirect: 'error'
        });
        if (!response.ok) throw new Error('NANO_CLOSED');
        return response.json();
    }

    function disconnect(next = 'idle') {
        clearTimeout(timer);
        if (token) send('close', {}, undefined, true).catch(() => {});
        token = null;
        render(next);
    }

    async function refresh(current) {
        if (!current || current !== token) return;
        const result = await send('status').catch(() => ({}));
        if (current !== token) return;
        if (!result.state) return disconnect('closed');
        percent = result.percent;
        render(result.state);
        timer = setTimeout(() => refresh(current), state === 'ready' ? 10000 : 1500);
    }

    connect.onclick = async event => {
        if (!event?.isTrusted || !local() || busy || connecting) return;
        if (token) return disconnect('paused');
        if (!window.aliothLegal?.isAiEnabled(localStorage)) return render('consent');
        connecting = true;
        render('opening');
        const result = await send('connect').catch(() => ({}));
        connecting = false;
        if (!result.token) return render(result.error || 'closed');
        token = result.token;
        if (!local()) return disconnect();
        return refresh(token);
    };

    engine.onchange = () => {
        if (busy) return;
        if (token && (local() || state === 'loading')) render(state);
        else disconnect();
        localStorage.setItem('alioth_chat_mode', engine.value);
        document.getElementById('api-key-prompt')?.remove();
    };
    window.addEventListener('pagehide', () => disconnect());
    const saved = localStorage.getItem('alioth_chat_mode');
    engine.value = window.ALIOTH_NANO_PREVIEW ? 'nano' : Object.hasOwn(notes, saved) ? saved : 'auto';
    render('idle');

    window.aliothNano = {
        closeSettings,
        get mode() { return engine.value; },
        get statusText() { return status.textContent; },
        get ready() { return state === 'ready' && !!token; },
        async waitForStart(signal) {
            if (!['opening', 'loading'].includes(state) || Number.isInteger(percent)) return;
            await new Promise(resolve => {
                const done = () => {
                    clearTimeout(timeout);
                    signal.removeEventListener('abort', done);
                    notifyReady = null;
                    resolve();
                };
                const timeout = setTimeout(done, 1200);
                notifyReady = done;
                signal.addEventListener('abort', done, { once: true });
            });
            signal.throwIfAborted();
        },
        setBusy(value) { busy = value; render(state); },
        async ask(prompt, signal) {
            if (!local() || !this.ready) return { error: 'NANO_NOT_READY' };
            const id = crypto.randomUUID().replace(/-/g, '');
            const cancel = () => send('cancel', { id }, undefined, true).catch(() => {});
            signal.throwIfAborted();
            signal.addEventListener('abort', cancel, { once: true });
            try {
                const result = await send('ask', { id, prompt }, signal);
                if (result.error === 'CLOSED') disconnect('closed');
                if (result.error || !result.text) return { error: 'NANO_' + (result.error || 'FAILED') };
                return { success: true, text: result.text };
            } catch {
                signal.throwIfAborted();
                disconnect('closed');
                return { error: 'NANO_CLOSED' };
            } finally {
                signal.removeEventListener('abort', cancel);
            }
        }
    };
})();
