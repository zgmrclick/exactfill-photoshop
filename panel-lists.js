/* ============================================================================
 *  panel-lists.js — журнал витрат, референси, пресети, історія, кеш.
 * ============================================================================ */

/*  Дві дії приходять ззовні через hooks: повторна вставка з кешу (run.js) і
 *  перемикання вкладки (main.js). Прямий require дав би цикл
 *  run.js → panel-lists.js → run.js. */

const uxpStorage = require('uxp').storage;

const dom            = require('./ui-dom.js');
const mainI18n       = require('./i18n.js');
const cache          = require('./cache.js');
const presetManager  = require('./presets.js');
const historyManager = require('./history.js');
const usageTracker   = require('./usage.js');
const ledger         = require('./ledger.js');
const { LS } = require('./panel-settings.js');
const { $, state, setStatus, setBadge, setBusy, updateCharCount } = require('./panel-ui.js');
const { refreshPlanLine } = require('./panel-plan.js');

const hooks = {
    reinsert: async () => {},
    showTab: () => {},
};

/** main.js підключає дії, яких цей модуль не може імпортувати сам. */
function setHooks(next) { Object.assign(hooks, next); }

/* ── Постійний журнал витрат ───────────────────────────────────────────────── */

function recordUsage(meta, usage) {
    ledger.record(meta, usage);
    renderUsage();
}

function amountWithUnknown(summary) {
    const amount = `≈${usageTracker.formatUsd(summary.usd)}`;
    return summary.unknownCost
        ? mainI18n.t('usage.unknown', { amount, count: summary.unknownCost }) : amount;
}

/** Один рядок зведення: сьогодні / 7 днів / усього. */
function usageCard(label, data) {
    const card = dom.el('div', 'usage-card');
    card.append(
        dom.el('span', 'usage-card-label', label),
        dom.el('strong', '', amountWithUnknown(data)),
        dom.el('span', 'usage-card-meta',
            `${data.requests} ${mainI18n.t('usage.requestsShort')} · ` +
            `${usageTracker.formatTokens(data.inputTokens)} ${mainI18n.t('usage.inputShort')} / ` +
            `${usageTracker.formatTokens(data.outputTokens)} ${mainI18n.t('usage.outputShort')}`),
    );
    return card;
}

/** Один запит у переліку останніх. */
function usageRow(entry) {
    const when = new Date(entry.at);
    const date = when.toLocaleDateString(mainI18n.dateLocale(), { day: '2-digit', month: '2-digit' });
    const time = when.toLocaleTimeString(mainI18n.dateLocale(), { hour: '2-digit', minute: '2-digit' });
    const shape = [entry.quality, entry.size, entry.aspectRatio].filter(Boolean).join(' · ');

    const info = dom.el('div', 'usage-info');
    info.append(
        dom.el('div', 'usage-main', `${entry.providerLabel || entry.provider} · ${entry.model}`),
        dom.el('div', 'usage-meta',
            `${date} ${time}${shape ? ` · ${shape}` : ''} · ` +
            `${usageTracker.formatTokens(entry.inputTokens)} ${mainI18n.t('usage.inputShort')} / ` +
            `${usageTracker.formatTokens(entry.outputTokens)} ${mainI18n.t('usage.outputShort')}`),
    );
    const row = dom.el('div', 'usage-row');
    row.append(info, dom.el('div', 'usage-amount',
        Number.isFinite(entry.costUsd) ? `≈${usageTracker.formatUsd(entry.costUsd)}` : '—'));
    return row;
}

/** Компактний рядок під кнопкою — єдине, що видно без розгортання секції. */
function usageCompactLine(stats) {
    const lastAmount = Number.isFinite(stats.last.costUsd)
        ? `≈${usageTracker.formatUsd(stats.last.costUsd)}` : mainI18n.t('usage.costUnknown');
    return `${mainI18n.t('usage.last')}: ${lastAmount} · ` +
        `${mainI18n.t('usage.today').toLowerCase()}: ${amountWithUnknown(stats.today)} ` +
        `(${stats.today.requests}) · ${mainI18n.t('usage.sevenDays')}: ${amountWithUnknown(stats.sevenDays)} ` +
        `(${stats.sevenDays.requests})`;
}

function renderUsage() {
    const compact = $('cost-line');
    const summaryEl = $('usage-summary');
    const listEl = $('usage-list');
    const stats = ledger.summarize();

    if (!stats.last) {
        if (compact) { compact.textContent = ''; compact.classList.add('hidden'); }
        if (summaryEl) summaryEl.textContent = mainI18n.t('usage.empty');
        dom.clear(listEl);
        setBadge('usage-badge', '');
        return;
    }

    if (compact) {
        compact.textContent = usageCompactLine(stats);
        compact.classList.remove('hidden');
    }
    setBadge('usage-badge', `${usageTracker.formatUsd(stats.today.usd)} · ${stats.today.requests}`);

    dom.fill(summaryEl, [
        [mainI18n.t('usage.today'), stats.today],
        [mainI18n.t('usage.sevenDays'), stats.sevenDays],
        [mainI18n.t('usage.all'), stats.all],
    ].map(([label, data]) => usageCard(label, data)));

    dom.fill(listEl, stats.recent.map(usageRow));
}

/* ── Референси ─────────────────────────────────────────────────────────────── */

function renderRefs() {
    dom.fill($('ref-list'), state.references.map((r, i) => {
        const chip = dom.el('span', 'chip chip-ref', r.name);
        chip.appendChild(dom.iconButton({
            title: mainI18n.t('common.delete'),
            className: 'chip-x',
            onClick: () => { state.references.splice(i, 1); renderRefs(); refreshPlanLine(); },
        }));
        return chip;
    }));
}

async function pickReferences() {
    try {
        const files = await uxpStorage.localFileSystem.getFileForOpening({
            allowMultiple: true,
            types: ['png', 'jpg', 'jpeg', 'webp'],
        });
        const arr = Array.isArray(files) ? files : (files ? [files] : []);
        for (const f of arr) {
            const buf = await f.read({ format: uxpStorage.formats.binary });
            const lower = String(f.name).toLowerCase();
            const type = lower.endsWith('.jpg') || lower.endsWith('.jpeg') ? 'image/jpeg'
                       : lower.endsWith('.webp') ? 'image/webp' : 'image/png';
            state.references.push({ name: f.name, blob: new Blob([buf], { type }) });
        }
        renderRefs();
        refreshPlanLine();
    } catch (e) {
        if (e && /cancel/i.test(String(e.message))) return;
        console.error('[ui] референси не додались:', e.message);
        setStatus(mainI18n.t('refs.addError', { error: e.message }));
    }
}

/* ── Пресети, історія, кеш ─────────────────────────────────────────────────── */

/**
 * Пресети в двох місцях: перемикачі-чипи під промптом (увімкнути на цей
 * запит) і перелік у «Налаштуваннях» (створити, видалити). Раніше обидва
 * жили в згорнутій секції внизу, і про активний пресет легко було забути —
 * а він дописується до кожного промпта.
 */
function renderPresets() {
    const all = presetManager.getAll();
    dom.fill($('preset-chips'), all.map(p => {
        const chip = dom.el('div', 'chip' + (p.active ? ' on' : ''), p.name);
        chip.setAttribute('aria-pressed', p.active ? 'true' : 'false');
        chip.title = String(p.content || p.name).trim().slice(0, 300);
        return dom.button(chip, () => {
            presetManager.toggleActive(p.id, !p.active);
            renderPresets();
            refreshPlanLine();
        });
    }));
    dom.fill($('preset-list'), all.map(p => {
        const row = dom.el('div', 'preset-row');
        row.append(dom.el('span', 'preset-name', p.name), dom.iconButton({
            title: mainI18n.t('common.delete'),
            onClick: () => { presetManager.delete(p.id); renderPresets(); refreshPlanLine(); },
        }));
        return row;
    }));
    const active = all.filter(p => p.active).length;
    setBadge('preset-count', active ? String(active) : '');
}

function renderHistory() {
    dom.fill($('history-list'), historyManager.getAll().map(h => {
        const txt = dom.el('span', 'history-prompt',
            (h.prompt || '').slice(0, 90) || mainI18n.t('common.noPrompt'));
        txt.title = mainI18n.t('history.restore');
        txt.addEventListener('click', () => {
            const input = $('prompt-input');
            if (input) {
                input.value = h.prompt || '';
                localStorage.setItem(LS.prompt, input.value);
                // ⚠️ Без цього рядка лічильник лишався від попереднього тексту:
                // відновлений із історії промпт міг бути будь-якої довжини, а
                // подія input при програмній зміні value не спрацьовує.
                updateCharCount('prompt-input', 'prompt-count');
            }
            if (h.ctx) { state.lastRun = { ...h, references: [] }; setBusy(false); }
            hooks.showTab('create');
            refreshPlanLine();
        });
        const row = dom.el('div', 'history-row');
        row.append(txt, dom.iconButton({
            title: mainI18n.t('common.delete'),
            onClick: () => { historyManager.delete(h.id); renderHistory(); },
        }));
        return row;
    }));
}

function renderCache() {
    const entries = cache.list();
    dom.fill($('cache-list'), entries.map(entry => {
        const meta = entry.meta || {};
        // Кеш живе днями: сама година без дати не каже, котрий це результат.
        const at = new Date(entry.at);
        const when = `${at.toLocaleDateString(mainI18n.dateLocale(), { day: '2-digit', month: '2-digit' })} ` +
            at.toLocaleTimeString(mainI18n.dateLocale(), { hour: '2-digit', minute: '2-digit' });
        const txt = dom.el('span', 'cache-info',
            `${when} · ${(entry.size / 1024).toFixed(0)} KB · ` +
            `${(meta.prompt || '').slice(0, 40) || mainI18n.t('common.noPrompt')}`);

        const insert = dom.textButton({
            text: mainI18n.t('cache.insert'),
            title: mainI18n.t('cache.insertTitle'),
            onClick: () => hooks.reinsert(entry.id),
        });

        const row = dom.el('div', 'cache-row');
        row.append(txt, insert, dom.iconButton({
            title: mainI18n.t('common.delete'),
            onClick: async () => { await cache.remove(entry.id); renderCache(); },
        }));
        return row;
    }));
    setBadge('cache-badge', entries.length ? `${entries.length} · ${cache.human()}` : '');
}

function buildPrompt() {
    let text = ($('prompt-input')?.value || '').trim();
    for (const p of presetManager.getAll()) {
        if (p.active && p.content) text += ' ' + p.content;
    }
    return text.trim();
}

module.exports = {
    setHooks, recordUsage, renderUsage, renderRefs, pickReferences,
    renderPresets, renderHistory, renderCache, buildPrompt,
};
