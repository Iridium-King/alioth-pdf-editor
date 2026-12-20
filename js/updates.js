const byId = id => document.getElementById(id);
const pane = byId('pref-updates');
const tab = byId('updates-tab');
const button = action => pane.querySelector('[data-update="' + action + '"]');
const notice = document.createElement('aside');
notice.id = 'update-notice';
notice.hidden = true;
notice.setAttribute('aria-label', 'Actualizaciones de Alioth PDF Editor');
notice.innerHTML = '<strong role="status"></strong><p></p><div class="update-actions"></div>';
document.body.append(notice);
let state, timer, dismissed = '', noticeKey = '', manual = false, loading = false;

function actionButton(action, text, primary = false) {
    const control = document.createElement('button');
    control.type = 'button';
    control.dataset.update = action;
    control.textContent = text;
    if (primary) control.className = 'update-primary';
    return control;
}

function showNotice(key, title, detail, actions) {
    if (!key || dismissed === key) {
        notice.hidden = true;
        return;
    }
    if (noticeKey !== key) {
        noticeKey = key;
        notice.querySelector('strong').textContent = title;
        notice.querySelector('div').replaceChildren(...actions.map(args => actionButton(...args)));
    }
    notice.querySelector('p').textContent = detail;
    notice.hidden = false;
}

function draw(next) {
    state = next;
    if (!state.supported) {
        tab.hidden = true;
        notice.hidden = true;
        return;
    }
    tab.hidden = false;
    const {current, edition, auto, busy, pending, progress, offer, previous, error, configOK} = state;
    const locked = !!(busy || pending);
    const available = !!offer && !locked && !error;
    const restoring = busy === 'restore';
    const preparing = restoring || busy === 'download';
    byId('update-version').textContent = 'Alioth PDF Editor · ' + edition + ' · v' + current;
    byId('update-auto').checked = auto === true;
    byId('update-auto').disabled = locked;
    button('check').disabled = locked;
    byId('update-checked').textContent = state.checked
        ? 'Última consulta · ' + new Date(state.checked * 1000).toLocaleString() : 'Sin consultas recientes';
    const status = error || (pending ? 'Versión ' + pending + ' lista para instalar al cerrar.'
        : busy === 'check' ? 'Buscando versiones estables…'
        : preparing ? (!state.approved ? 'Esperando autorización…' : progress === 100 ? 'Verificando la firma y el respaldo…'
            : restoring ? 'Preparando restauración…' : 'Descargando · ' + progress + ' %')
        : available ? 'Versión ' + offer.version + (state.skipped ? ' omitida' : ' disponible') + ' · ' + (offer.size / 1048576).toFixed(1) + ' MB'
        : state.checked && state.checked >= state.last && state.last ? 'No hay una versión estable más reciente.'
        : 'Puedes buscar actualizaciones cuando quieras.');
    byId('update-status').textContent = status;
    byId('update-status').classList.toggle('update-error', !!error);
    const bar = byId('update-progress');
    bar.hidden = !preparing;
    if (progress && progress < 100) bar.value = progress;
    else bar.removeAttribute('value');
    byId('update-details').hidden = !available;
    byId('update-notes').textContent = offer?.notes || 'Esta versión no incluye notas de publicación.';
    button('download').hidden = !available || !configOK;
    button('skip').hidden = !available || state.skipped;
    button('cancel').hidden = !(pending || (preparing && state.approved));
    const list = byId('update-history');
    list.replaceChildren();
    if (state.incompatible) list.textContent = 'Se ocultaron respaldos incompletos o incompatibles con tu configuración actual.';
    else if (!previous.length) list.textContent = 'Aún no hay versiones para restaurar.';
    for (const version of previous) {
        const row = document.createElement('div');
        const control = actionButton('restore', 'Restaurar');
        control.dataset.version = version;
        control.disabled = locked || !configOK;
        control.setAttribute('aria-label', 'Restaurar versión ' + version);
        row.append('v' + version, control);
        list.append(row);
    }
    const notify = available && !state.skipped && !state.deferred && auto === true;
    tab.classList.toggle('has-update', notify || !!pending);
    if (!configOK || (manual && error)) {
        showNotice('error', 'Actualizaciones', status, [['dismiss', 'Cerrar']]);
    } else if (pending || (preparing && state.approved)) {
        showNotice(pending ? 'ready' : 'preparing', 'Alioth PDF Editor', status, [['cancel', 'Cancelar'], ['minimize', 'Ocultar']]);
    } else if (notify) {
        showNotice(offer.version, 'Actualización disponible · v' + offer.version,
            'Puedes seguir trabajando durante la descarga.', [['download', 'Actualizar', true],
                ['details', 'Ver novedades'], ['later', 'Más tarde'], ['skip', 'Omitir']]);
    } else if (auto == null && !locked && !manual) {
        showNotice('optin', 'Avisos de actualización', '¿Permitir que Alioth consulte GitHub cada 24 horas? Las descargas requieren tu autorización.',
            [['enable', 'Permitir avisos', true], ['disable', 'Solo manual']]);
    } else notice.hidden = true;
}

async function request(action, data = {}) {
    if (loading) return;
    loading = true;
    clearTimeout(timer);
    try {
        const response = await fetch('/api/updates', {
            method: 'POST', headers: {'Content-Type': 'application/json'},
            body: JSON.stringify({action, ...data}), signal: AbortSignal.timeout(10000)
        });
        if (!response.ok) throw new Error();
        draw(await response.json());
    } catch {
        byId('update-status').textContent = 'No se pudo consultar el estado local. Vuelve a intentarlo.';
        button('check').disabled = false;
    } finally {
        loading = false;
        if (state?.supported) {
            const active = pane.classList.contains('active') && byId('preferences-modal').style.display === 'flex';
            timer = setTimeout(() => request(state.busy ? 'status' : 'tick'),
                state.busy ? 900 : active ? 10000 : 600000);
        }
    }
}

async function handle(event) {
    const control = event.target.closest('[data-update]');
    if (!control || loading) return;
    const action = control.dataset.update;
    if (action === 'details') {
        notice.hidden = true;
        window.app.showPreferencesModal('pref-updates');
        byId('update-details').open = true;
        return;
    }
    if (action === 'dismiss' || action === 'minimize') {
        dismissed = noticeKey;
        notice.hidden = true;
        return;
    }
    if (action === 'enable' || action === 'disable') return setAuto(action === 'enable');
    if (['check', 'download', 'restore'].includes(action)) {
        manual = true;
        dismissed = '';
    }
    if (['skip', 'later'].includes(action)) notice.hidden = true;
    await request(action, {version: control.dataset.version || state?.offer?.version});
}

async function setAuto(enabled) {
    notice.hidden = true;
    await request('auto', {enabled});
    if (enabled) await request('tick');
}

if (pane && tab) {
    pane.addEventListener('click', handle);
    notice.addEventListener('click', handle);
    byId('update-auto').addEventListener('change', event => setAuto(event.target.checked));
    new MutationObserver(() => {
        if (pane.classList.contains('active')) request('status');
    }).observe(pane, {attributes: true, attributeFilter: ['class']});
    window.addEventListener('focus', () => { if (state?.supported) request('tick'); });
    setTimeout(() => request('tick'), 3500);
}
