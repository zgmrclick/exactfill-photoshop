/* ============================================================================
 *  panel-models.js — перелік моделей, рівні якості, мережевий маршрут.
 * ============================================================================ */

const dom      = require('./ui-dom.js');
const mainI18n = require('./i18n.js');
const httpTransport = require('./providers/http.js').transport;
const {
    LS, currentProvider, allowedQualities, currentQuality,
} = require('./panel-settings.js');
const { $, setStatus, setBadge } = require('./panel-ui.js');
const { refreshPlanLine } = require('./panel-plan.js');
const providers = require('./providers/index.js');

const TRANSPORTS = ['auto', 'direct', 'curl'];
let modelRefreshSeq = 0;    // захист від перегонів при швидкій зміні провайдера

/** Збирає sp-picker поза DOM і підміняє готовим — див. ui-dom.js. */
const fillPicker = (id, items, selectedValue) => dom.fillPicker(id, items, selectedValue);

function bindModelPicker(picker, items) {
    if (!picker) return;
    picker.addEventListener('change', e => {
        localStorage.setItem(LS.model, e.target.value);
        // Набір рівнів якості належить МОДЕЛІ: у gpt-image-2.5 є xhigh і max,
        // у решти їх немає. Без цього рядка в панелі лишились би кнопки, які
        // нова модель відхилить чи стара не зрозуміє.
        initQuality();
        const picked = (items || []).find(it => it.value === e.target.value);
        // Без else підказка попередньої моделі («вимикається 2026-12-01»)
        // лишалась би на моделі, якої це не стосується.
        if (picked && picked.title) picker.setAttribute('title', picked.title);
        else picker.removeAttribute('title');
        applyProviderCapabilities();
        refreshPlanLine();
    });
}

/**
 * Яку модель показати вибраною. Збережена — якщо вона ще є в переліку; для
 * вимкненої — її заміна від провайдера (mini → Flare, а не найдорожча list[0]);
 * інакше перша в переліку.
 */
function pickSavedModel(list, saved, provider) {
    if (list.some(m => m.id === saved)) return saved;
    const gone = saved && provider.retirement ? provider.retirement(saved) : null;
    if (gone && list.some(m => m.id === gone.replacement)) return gone.replacement;
    return list[0].id;
}

/**
 * Заповнює перелік моделей.
 *
 * ⚠️ Два await РОЗДІЛЕНІ свідомо. Раніше `getKey` і `p.models` стояли в одному
 * try — і коли getKey кидав (secureStorage.getItem на відсутньому ключі саме
 * кидає), ми не доходили до p.models, тобто вбудований резервний список навіть
 * не питали. Picker лишався БЕЗ ЖОДНОГО пункту, а причина — лише в консолі.
 */
async function refreshModels({ offline = false } = {}) {
    const p = currentProvider();
    const refreshSeq = ++modelRefreshSeq;

    let list = [];
    if (!offline) {
        let apiKey = null;
        try { apiKey = await window.aiAuth.getKey(p.keyName); }
        catch (e) { console.log('[ui] ключ ще не введено — беру перелік без нього'); }
        try { list = (await p.models(apiKey)) || []; }
        catch (e) { console.warn('[ui] перелік моделей не отримано:', e.message); }
    }

    // Остання лінія: у провайдерів є вбудований список, який не потребує мережі.
    if (!list.length) {
        try { list = (await p.models(null)) || []; }
        catch (e) { console.warn('[ui] і вбудований перелік не вдався:', e.message); }
    }
    if (!list.length) {
        setStatus(mainI18n.t('status.noModels', { provider: p.label }));
        return;
    }
    // без цього рядка неможливо відрізнити «мережа не дала переліку» від
    // «перелік прийшов, але pickerʼа не перемалювало»
    console.log(`[ui] моделі: ${p.id} → ${list.length} (${list.slice(0, 3).map(m => m.id).join(', ')})`);

    // Поки мережевий перелік завантажувався, користувач міг уже вибрати іншого
    // провайдера. Старий результат не має права перезаписати новий picker.
    if (refreshSeq !== modelRefreshSeq || currentProvider().id !== p.id) return;

    const saved = localStorage.getItem(LS.model);
    const pick = pickSavedModel(list, saved, p);
    localStorage.setItem(LS.model, pick);
    // Вимкнену модель замінено мовчки — а з нею могла змінитись і ціна. Кажемо.
    const gone = saved && pick !== saved && p.retirement ? p.retirement(saved) : null;
    if (gone) {
        const next = list.find(m => m.id === pick);
        setStatus(mainI18n.t('status.modelRetired', {
            model: saved, date: gone.shutdown, replacement: next ? next.label : pick,
        }));
    }
    const items = list.map(m => ({
        value: m.id,
        label: m.label,
        title: m.hintKey ? mainI18n.t(m.hintKey, m.hintParams) : '',
    }));
    const picker = fillPicker('model-select', items, pick);
    bindModelPicker(picker, items);
    // Модель щойно могла змінитись (інший провайдер, інший перелік) — рівні
    // якості треба перемалювати під неї, поки користувач нічого не натиснув.
    initQuality();
}

/** Гасить елементи, яких провайдер не підтримує, замість тихого ігнорування. */
function applyProviderCapabilities() {
    const p = currentProvider();
    const dim = (id, ok, why) => {
        const el = $(id);
        if (!el) return;
        el.disabled = !ok;
        el.parentElement?.classList.toggle('unsupported', !ok);
        if (!ok) el.title = why;
    };
    // Прозорий фон — властивість МОДЕЛІ (у Google лише Nano Banana 3).
    const model = localStorage.getItem(LS.model);
    dim('transparent-bg', providers.supports(p, model, 'transparent'),
        mainI18n.t('cap.noTransparent', { provider: p.label }));
    dim('live-preview', p.supportsStream !== false,
        mainI18n.t('cap.noPreview', { provider: p.label }));
    dim('add-ref-btn', p.supportsReferences !== false,
        mainI18n.t('cap.noReferences', { provider: p.label }));
}

/**
 * Перемальовує перемикач якості під МОДЕЛЬ, а не під сталий список.
 * Викликати після кожної зміни моделі — інакше в панелі лишаться кнопки, яких
 * поточна модель не приймає.
 */
function initQuality() {
    const group = $('quality-toggle');
    if (!group) return;
    const list = allowedQualities();
    const saved = currentQuality();
    group.setAttribute('aria-label', mainI18n.t('field.quality'));
    group.innerHTML = '';

    /* ⚠️ ГЕОМЕТРІЯ, А НЕ СМАК: у gpt-image-2.5 рівнів шість. В одному рядку
       панелі 230 px кожна кнопка отримала б ~31 px і перетворилась на «…».
       Тому від п'яти рівнів перемикач іде у два ряди по три.

       Ряди й межі розставляє JS, а не CSS: :nth-child і :nth-last-child у цій
       панелі не перевірені, а UXP уже одного разу мовчки проігнорував
       псевдоклас (:empty малював порожні бейджі як кружечки). Індекс кнопки ми
       знаємо точно — тож рахуємо тут. */
    const perRow = 3;
    const wrap = list.length > 4;
    group.classList.toggle('seg-wrap', wrap);

    list.forEach((q, i) => {
        const btn = dom.el('div', 'seg-btn' + (q === saved ? ' active' : ''));
        if (i === list.length - 1) btn.classList.add('seg-last');
        if (wrap) {
            if ((i + 1) % perRow === 0) btn.classList.add('seg-row-end');
            if (i < list.length - (list.length % perRow || perRow)) btn.classList.add('seg-row-top');
        }
        btn.textContent = mainI18n.t(`quality.${q}`);
        btn.dataset.value = q;
        btn.setAttribute('aria-pressed', q === saved ? 'true' : 'false');
        dom.button(btn, () => {
            localStorage.setItem(LS.quality, q);
            group.querySelectorAll('.seg-btn').forEach(b => {
                const active = b.dataset.value === q;
                b.classList.toggle('active', active);
                b.setAttribute('aria-pressed', active ? 'true' : 'false');
            });
            refreshPlanLine();
        });
        group.appendChild(btn);
    });
}

/**
 * Вибір мережевого маршруту.
 *
 * ⚠️ ЩО ЦЕ ВЗАГАЛІ ЛІКУЄ: дозвіл `network.domains` у manifest не має влади над
 * системним фаєрволом — запит іде з процесу Photoshop, і правило «блокувати
 * Photoshop» його ріже. Дочірній `curl` — окремий бінарник, тому під те правило
 * не потрапляє. «Авто» не платить за це нічим, поки прямий шлях працює: воно
 * перемикається лише після реальної мережевої відмови.
 */
function initTransport() {
    const group = $('transport-toggle');
    if (!group) return;
    const saved = TRANSPORTS.includes(localStorage.getItem(LS.transport))
        ? localStorage.getItem(LS.transport) : 'auto';
    httpTransport.setMode(saved);
    group.setAttribute('aria-label', mainI18n.t('field.transport'));
    group.innerHTML = '';
    TRANSPORTS.forEach((value, i) => {
        const btn = dom.el('div', 'seg-btn' + (value === saved ? ' active' : '') +
            (i === TRANSPORTS.length - 1 ? ' seg-last' : ''), mainI18n.t(`transport.${value}`));
        btn.dataset.value = value;
        btn.setAttribute('aria-pressed', value === saved ? 'true' : 'false');
        dom.button(btn, () => {
            localStorage.setItem(LS.transport, value);
            httpTransport.setMode(value);
            // ручний вибір скидає пам'ять про відмову: інакше 'auto' лишалося б
            // назавжди в curl після однієї випадкової помилки мережі
            httpTransport.resetDirectFailure();
            group.querySelectorAll('.seg-btn').forEach(b => {
                const active = b.dataset.value === value;
                b.classList.toggle('active', active);
                b.setAttribute('aria-pressed', active ? 'true' : 'false');
            });
            refreshTransportBadge();
            if (value !== 'direct') setStatus(mainI18n.t('transport.firstApproval'));
        });
        group.appendChild(btn);
    });
    refreshTransportBadge();
}

/** Бейдж показує не вибір користувача, а фактичний маршрут просто зараз. */
function refreshTransportBadge() {
    setBadge('net-badge', httpTransport.active() ? mainI18n.t('transport.curl') : '');
}

module.exports = {
    refreshModels, applyProviderCapabilities, initQuality, initTransport, refreshTransportBadge,
    pickSavedModel,
};
