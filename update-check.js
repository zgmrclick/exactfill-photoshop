/* ============================================================================
 *  update-check.js — чи вийшла новіша версія ExactFill.
 *
 *  ⚠️ ЧОМУ ЛИШЕ ПЕРЕВІРКА, А НЕ САМООНОВЛЕННЯ. Папка плагіна для UXP лише на
 *  читання (`plugin:/`), а сама вона лежить у Plug-ins Photoshop, що на Windows
 *  сидить у Program Files, а на macOS часто належить root. Писати туди можна
 *  було б тільки обхідним шляхом (curl через ExtendScript) — і це був би
 *  плагін, який сам собі переписує код. Тому плагін лише повідомляє про реліз
 *  і відкриває його сторінку; файли міняє людина, як і під час встановлення.
 *
 *  Що йде в мережу: один GET до api.github.com раз на добу, без жодних даних
 *  користувача. Вимикається в «Налаштуваннях». Описано в PRIVACY.md.
 * ========================================================================== */

const updateAppInfo = require('./app-info.js');
const { LS: updateKeys } = require('./storage-keys.js');

const CHECK_EVERY_MS = 24 * 60 * 60 * 1000;
const TIMEOUT_MS = 8000;
// curl іде через ExtendScript-міст і опитування файла: на свіжому старті
// Photoshop виміряно 14 с на один GET, тому запасному шляху — більше часу.
const FALLBACK_TIMEOUT_MS = 30000;

/** owner/repo з URL репозиторію — щоб адреса API не жила в коді двічі. */
function apiUrl(repository = updateAppInfo.repository) {
    const m = String(repository).match(/github\.com\/([^/]+\/[^/]+?)(?:\.git)?\/?$/);
    if (!m) throw new Error(`not a GitHub repository URL: ${repository}`);
    return `https://api.github.com/repos/${m[1]}/releases/latest`;
}

/** «v1.10.0» > «1.9.3». Нечислові хвости (-beta) відкидаємо: релізи без них. */
function compareVersions(a, b) {
    const parse = v => String(v || '').replace(/^v/i, '').split(/[.-]/).slice(0, 3)
        .map(part => parseInt(part, 10) || 0);
    const x = parse(a), y = parse(b);
    for (let i = 0; i < 3; i++) {
        if ((x[i] || 0) !== (y[i] || 0)) return (x[i] || 0) > (y[i] || 0) ? 1 : -1;
    }
    return 0;
}

function store() {
    try { return typeof localStorage === 'undefined' ? null : localStorage; } catch (e) { return null; }
}

function readJson(key) {
    try { return JSON.parse(store()?.getItem(key) || 'null'); } catch (e) { return null; }
}

function isAutoEnabled() {
    return store()?.getItem(updateKeys.updateAuto) !== 'false';
}

function setAutoEnabled(on) {
    store()?.setItem(updateKeys.updateAuto, on ? 'true' : 'false');
}

/** Знімок останньої відповіді → що показати. */
function describe(snapshot, current = updateAppInfo.version) {
    if (!snapshot || !snapshot.version) return null;
    const dismissed = store()?.getItem(updateKeys.updateDismissed);
    const newer = compareVersions(snapshot.version, current) > 0;
    return {
        version: snapshot.version,
        url: snapshot.url || `${updateAppInfo.repository}/releases/latest`,
        newer,
        // банер ховаємо для конкретної версії: наступний реліз покажеться знову
        showBanner: newer && dismissed !== snapshot.version,
        showPopup: newer && store()?.getItem(updateKeys.updatePopup) !== snapshot.version,
        asset: snapshot.asset || '',
        notes: snapshot.notes || '',
        checkedAt: snapshot.at,
    };
}

async function fetchRelease(doFetch, timeoutMs = TIMEOUT_MS) {
    const ctrl = typeof AbortController === 'function' ? new AbortController() : null;
    const timer = ctrl ? setTimeout(() => ctrl.abort(), timeoutMs) : null;
    try {
        const res = await doFetch(apiUrl(), {
            method: 'GET',
            headers: { Accept: 'application/vnd.github+json' },
            signal: ctrl ? ctrl.signal : undefined,
            timeoutMs,
        });
        if (!res.ok) {
            const err = new Error(`HTTP ${res.status}`);
            err.http = true;
            throw err;
        }
        // curl-транспорт віддає лише text(), не json()
        return res.json ? await res.json() : JSON.parse(await res.text());
    } catch (e) {
        if (e && e.name === 'AbortError') throw new Error('timeout');
        throw e;
    } finally {
        if (timer) clearTimeout(timer);
    }
}

/**
 * Питає GitHub про останній реліз.
 * force=false — не частіше разу на добу й лише коли автоперевірку не вимкнено.
 * ⚠️ Таймаут обов'язковий: заблокований фаєрволом fetch у Photoshop не падає,
 * а висить (див. PLATFORM.md → «Мережа»).
 * fallbackFetch — запасний шлях (curl-транспорт) для РУЧНОЇ перевірки, коли
 * фаєрвол ріже сам Photoshop. Глобальний маршрут провайдерів він не чіпає:
 * блок GitHub не має перемикати на curl запити до OpenAI.
 */
async function check({ force = false, fetchImpl, fallbackFetch, now = Date.now() } = {}) {
    const cached = readJson(updateKeys.updateCheck);
    if (!force) {
        if (!isAutoEnabled()) return describe(cached);
        if (cached && now - (cached.at || 0) < CHECK_EVERY_MS) return describe(cached);
    }
    const doFetch = fetchImpl || (typeof fetch === 'function' ? fetch : null);
    if (!doFetch) throw new Error('fetch is unavailable');

    let data;
    try {
        data = await fetchRelease(doFetch);
    } catch (e) {
        if (!fallbackFetch || (e && e.http)) throw e;
        console.log('[update] прямий запит не дійшов, пробую curl:', e && e.message);
        data = await fetchRelease(fallbackFetch, FALLBACK_TIMEOUT_MS);
    }
    const version = String(data.tag_name || '').replace(/^v/i, '');
    if (!/^\d+\.\d+/.test(version)) throw new Error(`unexpected tag: ${data.tag_name}`);
    const snapshot = {
        at: now, version, url: data.html_url || '',
        asset: pickAsset(data.assets), notes: shortNotes(data.body),
    };
    store()?.setItem(updateKeys.updateCheck, JSON.stringify(snapshot));
    return describe(snapshot);
}

/**
 * Пряме посилання на архів релізу — кнопка «Завантажити» одразу качає zip,
 * а не відкриває сторінку, де його ще треба знайти. Беремо ЛИШЕ з нашого
 * репозиторію: адреса з відповіді API не має відкриватися, якщо вона чужа.
 */
function pickAsset(assets, repository = updateAppInfo.repository) {
    const base = `${String(repository).replace(/\.git$/, '').replace(/\/$/, '')}/releases/download/`;
    for (const a of Array.isArray(assets) ? assets : []) {
        const url = String(a && a.browser_download_url || '');
        if (/^ExactFill-[\d.]+\.zip$/.test(String(a && a.name)) && url.startsWith(base)) return url;
    }
    return '';
}

/**
 * Перший абзац опису релізу і пункти розділу «New» — без розмітки, ≤ 700 знаків.
 * Показується як звичайний текст (textContent), HTML з відповіді не рендеримо.
 */
function shortNotes(body, max = 700) {
    const plain = String(body || '')
        .replace(/\r/g, '')
        .replace(/\*\*|`/g, '')
        .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
        .replace(/^#+\s*/gm, '')
        .replace(/^[ \t]*[-*][ \t]+/gm, '• ')
        .replace(/\n\n(?=• )/g, '\n')           // пункти — щільним списком під заголовком
        .replace(/\n{3,}/g, '\n\n')
        .trim();
    return plain.length > max ? `${plain.slice(0, max).replace(/\s+\S*$/, '')}…` : plain;
}

/** Спливне вікно — один раз на версію; банер лишається, доки його не сховають. */
function markPopupShown(version) {
    store()?.setItem(updateKeys.updatePopup, String(version || ''));
}

function dismiss(version) {
    store()?.setItem(updateKeys.updateDismissed, String(version || ''));
}

module.exports = {
    apiUrl, compareVersions, describe, check, dismiss, isAutoEnabled, setAutoEnabled,
    markPopupShown, pickAsset, shortNotes,
    CHECK_EVERY_MS, TIMEOUT_MS, FALLBACK_TIMEOUT_MS,
};
