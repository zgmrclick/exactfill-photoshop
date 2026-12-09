/* Language, privacy, project support and safe GitHub bug reporting. */
const publicAppInfo = require('./app-info.js');
const publicI18n = require('./i18n.js');
const publicKeys = require('./storage-keys.js').LS;
const publicDom = require('./ui-dom.js');
const publicUpdates = require('./update-check.js');
const publicCurl = require('./providers/curl-transport.js');

function optionalRequire(name) {
    try { return require(name); } catch (e) { return null; }
}

const uxp = optionalRequire('uxp');
const os = optionalRequire('os');
const publicShell = uxp?.shell;

function storedSetting(key, fallback) {
    try { return localStorage.getItem(key) ?? fallback; }
    catch (e) { return fallback; }
}

async function openExternal(url, consent) {
    if (publicShell?.openExternal) return publicShell.openExternal(url, consent);
    if (typeof window !== 'undefined' && window.open) return window.open(url, '_blank');
    throw new Error(publicI18n.t('common.externalUnavailable'));
}

function safeDiagnostics() {
    const host = uxp?.host || {};
    return [
        `- ExactFill: ${publicAppInfo.version}`,
        `- Host: ${host.name || 'Photoshop'} ${host.version || 'unknown'}`,
        `- OS: ${os?.platform ? os.platform() : 'unknown'}`,
        `- UI locale: ${host.uiLocale || publicI18n.getLocale()}`,
        `- Provider: ${storedSetting(publicKeys.provider, 'unknown')}`,
        `- Model: ${storedSetting(publicKeys.model, 'unknown')}`,
        `- Quality: ${storedSetting(publicKeys.quality, 'medium')}`,
        // маршрут мережі — перше, що потрібно знати в звіті про «немає з'єднання»
        `- Network route: ${storedSetting(publicKeys.transport, 'auto')}`,
        `- Lossless input: ${storedSetting(publicKeys.lossless, 'default')}`,
        `- Live preview: ${storedSetting(publicKeys.preview, 'default')}`,
    ].join('\n');
}

function setReportStatus(text) {
    const el = document.getElementById('report-status');
    if (el) el.textContent = text || '';
}

/**
 * Стеля довжини URL створення issue. GitHub на довший відповідає 414 URI Too
 * Long, і звіт не відкривається взагалі — мовчки, з погляду користувача.
 */
const MAX_REPORT_URL = 7800;

/**
 * Обрізає рядок, не розриваючи сурогатну пару.
 * Без цього emoji на межі лишає самотній верхній сурогат, а encodeURIComponent
 * на ньому кидає URIError — тобто спроба вкластися в ліміт ламала б звіт
 * надійніше за сам ліміт.
 */
function sliceSafe(text, n) {
    let end = Math.min(n, text.length);
    if (end <= 0) return '';
    const code = text.charCodeAt(end - 1);
    if (code >= 0xD800 && code <= 0xDBFF) end--;
    return text.slice(0, end);
}

function buildReportUrl(summary, details, includeDiagnostics = true) {
    const assemble = text => {
        const parts = [text || '_No additional details provided._'];
        if (includeDiagnostics) parts.push(`\n### Safe diagnostics\n${safeDiagnostics()}`);
        parts.push('\n> ExactFill did not include API keys, prompts, document names, paths, images, or usage history.');
        // encodeURIComponent віддає чистий ASCII, тому .length тут — це байти
        return `${publicAppInfo.issues}?title=${encodeURIComponent('[Bug] ' + sliceSafe(summary, 110))}` +
            `&body=${encodeURIComponent(parts.join('\n'))}`;
    };

    const text = details || '';
    const full = assemble(text);
    if (full.length <= MAX_REPORT_URL) return full;

    /* ⚠️ ЧОМУ РІЗАТИ ДОВОДИТЬСЯ ТУТ, А НЕ maxlength НА ПОЛІ: у percent-encoding
       латинська літера коштує 1 байт, кирилична — 6, емодзі — 12. Одна й та сама
       межа В СИМВОЛАХ дає URL, довший удванадцятеро, тож жодне статичне число в
       HTML ліміту не гарантує. Обрізане не зникає мовчки — на місці зрізу
       лишається помітка, і решту користувач вставляє вже у вікні GitHub. */
    const note = '\n\n' + publicI18n.t('report.truncated');
    let lo = 0, hi = text.length;
    while (lo < hi) {
        const mid = Math.ceil((lo + hi) / 2);
        if (assemble(sliceSafe(text, mid) + note).length <= MAX_REPORT_URL) lo = mid;
        else hi = mid - 1;
    }
    return assemble(sliceSafe(text, lo) + note);
}

async function submitReport() {
    const summary = document.getElementById('report-summary')?.value?.trim();
    const details = document.getElementById('report-details')?.value?.trim();
    const include = document.getElementById('report-diagnostics')?.checked !== false;
    if (!summary) { setReportStatus(publicI18n.t('report.required')); return; }

    const url = buildReportUrl(summary, details, include);
    try {
        setReportStatus(publicI18n.t('report.opening'));
        await openExternal(url, publicI18n.t('report.consent'));
    } catch (e) {
        setReportStatus(publicI18n.t('report.openError', { error: e?.message || e }));
    }
}

/* ── Оновлення ──────────────────────────────────────────────────────────── */

let updateInfo = null;

function renderUpdate() {
    const banner = document.getElementById('update-banner');
    const text = document.getElementById('update-text');
    const dot = document.getElementById('settings-dot');
    const show = Boolean(updateInfo && updateInfo.showBanner);
    if (banner) banner.classList.toggle('hidden', !show);
    if (text && updateInfo) text.textContent = publicI18n.t('update.available', { version: updateInfo.version });
    if (dot) dot.classList.toggle('hidden', !(updateInfo && updateInfo.newer));
}

function setUpdateStatus(text) {
    const el = document.getElementById('update-status');
    if (el) el.textContent = text || '';
}

async function runUpdateCheck(force) {
    if (force) setUpdateStatus(publicI18n.t('update.checking'));
    try {
        // Запасний curl — лише для ручної перевірки: фонова не має щодня
        // запускати системну оболонку (на Windows це ще й вікно консолі).
        const fallbackFetch = force && publicCurl.getMode() !== 'direct'
            ? (url, init) => publicCurl.fetchLike(url, init) : null;
        updateInfo = await publicUpdates.check({ force, fallbackFetch });
        renderUpdate();
        await showUpdatePopup();
        if (force && updateInfo) {
            setUpdateStatus(updateInfo.newer
                ? publicI18n.t('update.available', { version: updateInfo.version })
                : publicI18n.t('update.current', { version: publicAppInfo.version }));
        }
    } catch (e) {
        // Автоперевірка мовчить: мережа без GitHub — не привід лякати людину.
        console.log('[update] перевірка не вдалась:', e?.message || e);
        if (force) setUpdateStatus(publicI18n.t('update.failed', { error: e?.message || e }));
    }
}

async function openRelease() {
    const url = updateInfo?.url || `${publicAppInfo.repository}/releases/latest`;
    try { await openExternal(url, publicI18n.t('update.consent')); }
    catch (e) { setUpdateStatus(publicI18n.t('report.openError', { error: e?.message || e })); }
}

/** Пряме завантаження архіву; без нього — сторінка релізу, як раніше. */
async function downloadUpdate() {
    if (!updateInfo?.asset) return openRelease();
    try { await openExternal(updateInfo.asset, publicI18n.t('update.downloadConsent')); }
    catch (e) { setUpdateStatus(publicI18n.t('report.openError', { error: e?.message || e })); }
}

/**
 * Спливне вікно нової версії — один раз на версію. Плагін НЕ переписує себе
 * (тека плагіна лише на читання, див. update-check.js): вікно качає архів і
 * пояснює, що замінити. Позначку «показано» ставимо ДО показу: якщо діалог
 * упаде, людина не отримає його на кожному старті.
 */
async function showUpdatePopup() {
    const dialog = document.getElementById('update-dialog');
    if (!dialog || !updateInfo?.showPopup) return;
    publicUpdates.markPopupShown(updateInfo.version);
    updateInfo = { ...updateInfo, showPopup: false };
    const set = (id, text) => { const el = document.getElementById(id); if (el) el.textContent = text; };
    set('update-dialog-title', publicI18n.t('update.popupTitle', { version: updateInfo.version }));
    set('update-dialog-notes', updateInfo.notes || '');
    try {
        if (typeof dialog.uxpShowModal === 'function') {
            await dialog.uxpShowModal({ title: 'ExactFill', resize: 'none' });
        } else if (typeof dialog.showModal === 'function') {
            dialog.showModal();
        }
    } catch (e) {
        console.log('[update] вікно не показалось:', e?.message || e);
    }
}

function initUpdateDialog() {
    const dialog = document.getElementById('update-dialog');
    if (!dialog) return;
    const close = () => { try { dialog.close(); } catch (e) {} };
    const on = (id, fn) => {
        const el = document.getElementById(id);
        if (el) el.addEventListener('click', () => { close(); fn(); });
    };
    on('update-dialog-later', () => {});
    on('update-dialog-notes-btn', openRelease);
    on('update-dialog-download', downloadUpdate);
}

function initUpdates() {
    const auto = document.getElementById('update-auto');
    if (auto) {
        auto.checked = publicUpdates.isAutoEnabled();
        if (!auto.checked) auto.removeAttribute('checked');
        auto.addEventListener('change', () => publicUpdates.setAutoEnabled(auto.checked));
    }
    const now = document.getElementById('update-check');
    if (now) now.addEventListener('click', () => runUpdateCheck(true));
    publicDom.button(document.getElementById('update-open'), downloadUpdate);
    initUpdateDialog();
    publicDom.button(document.getElementById('update-dismiss'), () => {
        if (updateInfo) publicUpdates.dismiss(updateInfo.version);
        if (updateInfo) updateInfo = { ...updateInfo, showBanner: false };
        renderUpdate();
    });
    // Не на старті: панель спершу малюється, мережа — потім.
    setTimeout(() => runUpdateCheck(false), 3000);
}

if (typeof document !== 'undefined') document.addEventListener('DOMContentLoaded', () => {
    const version = document.getElementById('app-version');
    if (version) version.textContent = `v${publicAppInfo.version}`;

    // sp-picker, а не <select>: рідний select від PS 27.11 малюється чужим віджетом.
    const language = publicDom.fillPicker('language-select', [
        { value: 'en', label: 'English' },
        { value: 'uk', label: 'Українська' },
    ], publicI18n.getLocale());
    if (language) language.addEventListener('change', e => publicI18n.setLocale(e.target.value || language.value));

    try { initUpdates(); } catch (e) { console.error('[update] панель оновлень:', e?.message || e); }

    publicDom.button(document.getElementById('support-btn'), async () => {
        if (!publicAppInfo.supportUrl) return;
        try { await openExternal(publicAppInfo.supportUrl, publicI18n.t('support.consent')); }
        catch (e) { setReportStatus(publicI18n.t('report.openError', { error: e?.message || e })); }
    });

    publicDom.button(document.getElementById('privacy-btn'), async () => {
        try { await openExternal(publicAppInfo.privacy, publicI18n.t('privacy.consent')); }
        catch (e) { setReportStatus(publicI18n.t('report.openError', { error: e?.message || e })); }
    });

    const report = document.getElementById('report-submit');
    if (report) report.addEventListener('click', submitReport);
});

if (typeof document !== 'undefined') document.addEventListener('exactfill:localechange', () => renderUpdate());

if (typeof module !== 'undefined') module.exports = { safeDiagnostics, buildReportUrl, submitReport, MAX_REPORT_URL };
