/* ============================================================================
 *  main.js — збирає панель: вкладки, ініціалізація, події.
 *
 *  Логіка живе в модулях, тут лише проводка:
 *    panel-ui.js     — спільний стан і помічники DOM
 *    panel-plan.js   — виділення, контекст, картка плану
 *    panel-models.js — моделі, якість, мережевий маршрут
 *    panel-lists.js  — витрати, референси, пресети, історія, кеш
 *    run.js          — сам запуск генерації і вставка
 *  Старий main.js мав 2797 рядків, з яких на сценарій працювало ~850; до
 *  розділу 2026-11-30 — 1423 рядки в одному файлі.
 * ========================================================================== */

const { action } = require('photoshop');

const providers      = require('./providers/index.js');
const cache          = require('./cache.js');
const presetManager  = require('./presets.js');
const historyManager = require('./history.js');
const dom            = require('./ui-dom.js');
const mainI18n       = require('./i18n.js');

/* Ключі сховища й читання налаштувань живуть окремо: перший — щоб не було
   пʼяти копій рядка 'ai_provider' по файлах, друге — щоб зведення якості до
   можливостей моделі можна було перевірити в node, а не лише в Photoshop. */
const { LEGACY } = require('./storage-keys.js');
const { LS, readSettings } = require('./panel-settings.js');
const {
    $, state, setStatus, setBusy, updateCharCount, ensureNumericControl,
} = require('./panel-ui.js');
const { schedulePlanLine, refreshPlanLine } = require('./panel-plan.js');
const {
    refreshModels, applyProviderCapabilities, initQuality, initTransport,
} = require('./panel-models.js');
const lists = require('./panel-lists.js');
const {
    renderUsage, renderRefs, pickReferences, renderPresets, renderHistory, renderCache,
} = lists;
const { onGenerate, reinsert, cancelRun } = require('./run.js');

const fillPicker = (id, items, selectedValue) => dom.fillPicker(id, items, selectedValue);

/* ── Вкладки ───────────────────────────────────────────────────────────────── */

/**
 * Три вкладки замість одного довгого стовпця з восьми секцій. На «Створити»
 * лишається лише те, що змінює запит; історія й налаштування не відсувають
 * кнопку «Генерувати» за межі вузької панелі.
 */
const TABS = ['create', 'history', 'settings'];

function showTab(name) {
    const target = TABS.includes(name) ? name : 'create';
    for (const t of TABS) {
        const on = t === target;
        const tab = $(`tab-${t}`), view = $(`view-${t}`);
        if (tab) {
            tab.classList.toggle('active', on);
            tab.setAttribute('aria-selected', on ? 'true' : 'false');
        }
        if (view) view.classList.toggle('hidden', !on);
    }
    try { localStorage.setItem(LS.tab, target); } catch (e) { /* не критично */ }
    const scroller = $('panel-scroll');
    if (scroller) scroller.scrollTop = 0;
}

function initTabs() {
    for (const t of TABS) dom.button($(`tab-${t}`), () => showTab(t));
    // Повертаємось туди, де користувач був; але без ключа — завжди на «Створити»,
    // бо саме там форма ключа.
    showTab(localStorage.getItem(LS.tab) || 'create');
}

/** Підсумок згорнутої секції «Область і краї»: видно, що там вибрано. */
function refreshOptsSummary() {
    const out = $('opts-summary');
    if (!out) return;
    const s = readSettings();
    const flags = [s.layerOnly && mainI18n.t('options.layerShort'),
                   s.transparent && mainI18n.t('options.transparentShort'),
                   s.ignorePixels && mainI18n.t('options.ignoreShort')].filter(Boolean);
    out.textContent = [`${s.padPercent}%`, `${s.feather} px`, ...flags].join(' · ');
}

/**
 * Ініціалізація UI. Кожен блок в окремому try: у старому плагіні
 * ReferenceError у initializeModels обривав ініціалізацію, і разом із ним
 * тихо вмирали refine-пікер та вкладка чату.
 */
async function initUI() {
    try {
        const list = providers.list();
        const stored = localStorage.getItem(LS.provider);
        const saved = list.some(p => p.id === stored) ? stored : list[0].id;
        localStorage.setItem(LS.provider, saved);
        fillPicker('provider-select', list.map(p => ({ value: p.id, label: p.label })), saved);
        const picker = $('provider-select');
        if (picker) picker.addEventListener('change', async e => {
            localStorage.setItem(LS.provider, e.target.value);
            localStorage.removeItem(LS.model);
            await window.aiAuth.refreshAuthUI();
            await refreshModels();
            applyProviderCapabilities();
            refreshPlanLine();
        });
    } catch (e) { console.error('[ui] провайдери:', e.message); }

    /* ⚠️ Спершу вбудований перелік, мережевий — у фоні. Коли фаєрвол ріже сам
       Photoshop, перелік їде через curl до 14 с (виміряно на PS 27.11), і весь
       цей час панель стояла напівнамальованою: без маршруту, пресетів і кнопок. */
    try { await refreshModels({ offline: true }); } catch (e) { console.error('[ui] моделі:', e.message); }
    const onlineModels = refreshModels()
        .then(() => { applyProviderCapabilities(); return refreshPlanLine(); })
        .catch(e => console.error('[ui] моделі з мережі:', e.message));

    try { initQuality(); } catch (e) { console.error('[ui] якість:', e.message); }
    try { initTransport(); } catch (e) { console.error('[ui] маршрут мережі:', e.message); }
    try { applyProviderCapabilities(); } catch (e) { console.error('[ui] можливості:', e.message); }

    try {
        const bind = (id, key, def, prop = 'value') => {
            const el = $(id);
            if (!el) return;
            const saved = localStorage.getItem(key);
            if (saved !== null) el[prop] = prop === 'checked' ? saved === 'true' : saved;
            else if (def !== undefined) el[prop] = def;
            el.addEventListener('change', () => {
                localStorage.setItem(key, String(prop === 'checked' ? el.checked : el.value));
                refreshPlanLine();
                refreshOptsSummary();
            });
        };
        bind('prompt-input', LS.prompt, '');
        bind('context-pad', LS.pad, '15');
        bind('edge-feather', LS.feather, '16');
        // sp-slider віддає значення подією input, а не лише change
        for (const id of ['context-pad', 'edge-feather']) {
            const el = $(id);
            if (el) el.addEventListener('input', () => {
                localStorage.setItem(id === 'context-pad' ? LS.pad : LS.feather, String(el.value));
                schedulePlanLine();
                refreshOptsSummary();
            });
        }
        bind('use-layer-only', LS.layerOnly, false, 'checked');
        bind('lossless-input', LS.lossless, true, 'checked');
        bind('transparent-bg', LS.transparent, false, 'checked');
        bind('ignore-pixels', LS.ignorePixels, false, 'checked');
        bind('live-preview', LS.preview, true, 'checked');
        const prompt = $('prompt-input');
        if (prompt) {
            prompt.addEventListener('input', () => {
                localStorage.setItem(LS.prompt, prompt.value);
                updateCharCount('prompt-input', 'prompt-count');
            });
            // відновлений із localStorage промпт теж може бути довгим
            updateCharCount('prompt-input', 'prompt-count');
        }
    } catch (e) { console.error('[ui] налаштування:', e.message); }

    // Перевірка рендеру — ПІСЛЯ біндингу, бо підміна забирає елемент із DOM.
    try {
        const changed = () => { refreshPlanLine(); refreshOptsSummary(); };
        ensureNumericControl('context-pad', LS.pad, [0, 5, 10, 15, 25, 40], '%', changed);
        ensureNumericControl('edge-feather', LS.feather, [0, 8, 16, 32, 64, 128, 256], '', changed);
    } catch (e) { console.error('[ui] контроли чисел:', e.message); }

    // ⚠️ load() ОБОВ'ЯЗКОВИЙ. Без нього presetManager стартує з порожнім масивом,
    // і перший же add() зберігав порожній список плюс новий пункт — тобто тихо
    // знищував усі раніше збережені пресети, а вбудований «Upscale & Enhance»
    // не з'являвся жодного разу. Гейт — тест «кожен менеджер зі станом справді
    // завантажується під час ініціалізації».
    try { await presetManager.load(); renderPresets(); } catch (e) { console.error('[ui] пресети:', e.message); }
    try { await historyManager.load(); renderHistory(); } catch (e) { console.error('[ui] історія:', e.message); }
    try { renderCache(); } catch (e) { console.error('[ui] кеш:', e.message); }
    try { renderRefs(); renderUsage(); } catch (e) { console.error('[ui] статистика:', e.message); }
    try { setBusy(false); refreshOptsSummary(); } catch (e) { console.error('[ui] кнопки:', e.message); }
    try { await refreshPlanLine(); } catch (e) {}
    await onlineModels;
}

/**
 * Слухач подій Photoshop, щоб рядок «що буде запрошено» жив сам.
 * Форма API мінялась (масив рядків → масив об'єктів), тому пробуємо обидві й
 * тихо обходимось без цього, якщо жодна не пройшла: рядок тоді оновлюється на
 * зміну налаштувань і при кліку на панель.
 */
function watchSelection() {
    const events = ['set', 'historyStateChanged', 'select'];
    const cb = () => schedulePlanLine();
    try {
        action.addNotificationListener(events.map(event => ({ event })), cb);
        return;
    } catch (e) { /* друга форма нижче */ }
    try {
        action.addNotificationListener(events, cb);
    } catch (e) {
        console.log('[ui] подій виділення не слухаю:', e.message);
    }
}

lists.setHooks({ reinsert, showTab });

document.addEventListener('DOMContentLoaded', () => {
    // Лише в розробці: у релізному ZIP папки dev/ нема, require кидає — це штатно.
    try { require('./dev/live-css.js').start().catch(() => {}); } catch (e) { /* реліз */ }
    try { initTabs(); } catch (e) { console.error('[ui] вкладки:', e.message); }
    initUI();
    watchSelection();

    dom.button($('generate-btn'), () => onGenerate('new'));
    dom.button($('regen-btn'), () => onGenerate('again'));
    dom.button($('refine-btn'), () => onGenerate('refine'));
    dom.button($('cancel-btn'), () => { cancelRun(); });

    // «Змінити ключ» живе в «Налаштуваннях», а форма ключа — на «Створити».
    // Обробник самої зміни ставить auth.js; тут лише показуємо, куди дивитись.
    const signout = $('signout');
    if (signout) signout.addEventListener('click', () => showTab('create'));

    // Esc — скасувати активний запит.
    document.addEventListener('keydown', e => {
        if (e.key === 'Escape' && state.busy && state.abortCtrl) {
            e.preventDefault();
            cancelRun();
        }
    });

    dom.button($('add-ref-btn'), pickReferences);

    dom.button($('clear-cache-btn'), async () => {
        await cache.clear(); renderCache(); setStatus(mainI18n.t('status.cacheCleared'));
    });

    dom.button($('clear-usage-btn'), () => {
        localStorage.removeItem(LS.usage);
        // Старий безчасовий лічильник більше не читається; очищаємо його разом
        // із новим журналом, якщо він лишився від попередньої версії.
        localStorage.removeItem(LEGACY.sessionUsage);
        renderUsage();
        setStatus(mainI18n.t('status.usageCleared'));
    });

    const addPreset = $('add-preset-btn');
    if (addPreset) addPreset.addEventListener('click', () => {
        const name = $('new-preset-name')?.value?.trim();
        const content = $('new-preset-content')?.value?.trim();
        if (!name || !content) return;
        presetManager.add(name, content);
        $('new-preset-name').value = '';
        $('new-preset-content').value = '';
        renderPresets();
    });

    // Секції, що згортаються. Підтримуємо мишу й клавіатуру та синхронізуємо
    // aria-expanded — у вузькій панелі це ще й надійне джерело стану шеврона.
    for (const [head, body] of [['opts-header', 'opts-body'], ['usage-header', 'usage-body'],
                                ['report-header', 'report-body']]) {
        const h = $(head), b = $(body);
        if (!h || !b) continue;
        const sync = () => h.setAttribute('aria-expanded', b.classList.contains('hidden') ? 'false' : 'true');
        const toggle = () => { b.classList.toggle('hidden'); sync(); };
        sync();
        h.addEventListener('click', toggle);
        h.addEventListener('keydown', e => {
            if (e.key === 'Enter' || e.key === ' ') {
                e.preventDefault();
                toggle();
            }
        });
    }
});

/* Ключ змінився — перелік моделей міг змінитись разом із ним. */
document.addEventListener('exactfill:keychange', async () => {
    try { await refreshModels(); } catch (e) { console.error('[ui] моделі після ключа:', e.message); }
    try { applyProviderCapabilities(); refreshPlanLine(); } catch (e) {}
});

document.addEventListener('exactfill:localechange', () => {
    refreshOptsSummary();
    initQuality();
    initTransport();
    applyProviderCapabilities();
    renderPresets();
    renderHistory();
    renderCache();
    renderRefs();
    renderUsage();
    refreshPlanLine();
});
