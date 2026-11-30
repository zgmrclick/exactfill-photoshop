/* ============================================================================
 *  panel-ui.js — спільний стан панелі й дрібні помічники DOM.
 * ============================================================================ */

/*  Стан один на панель і живе тут, а не в main.js: його читають і пишуть
 *  запуск генерації (run.js), списки (panel-lists.js) і кнопки. Змінна в
 *  main.js означала б передачу через параметри в кожен модуль або цикл require.
 *  Об'єкт, а не окремі let: модулі тримають посилання на нього, тож присвоєння
 *  `state.lastRun = …` видно всім без геттерів. */

const dom = require('./ui-dom.js');
const mainI18n = require('./i18n.js');
const { mimeOfB64 } = require('./png.js');
const { currentProvider } = require('./panel-settings.js');

const $ = id => document.getElementById(id);

const state = {
    busy: false,
    abortCtrl: null,
    references: [],     // [{ name, blob }]
    lastRun: null,      // { prompt, provider, model, ctx, target, ... }
};

function setStatus(text) {
    const el = $('status-text');
    if (el) {
        el.textContent = text || '';
        el.classList.toggle('has-content', Boolean(text));
    }
}

function setBusy(on) {
    state.busy = on;
    const btn = $('generate-btn');
    if (btn) {
        dom.setDisabled(btn, on);          // захист від подвійного кліку — у старому його не було
        btn.setAttribute('aria-busy', on ? 'true' : 'false');
        // Під час запиту на місці «Генерувати» стоїть «Скасувати»: дві великі
        // кнопки поруч у 230-піксельній панелі — це шум, а дія в цю мить одна.
        btn.classList.toggle('hidden', on);
    }
    const regen = $('regen-btn');
    if (regen) dom.setDisabled(regen, on || !state.lastRun);
    const refine = $('refine-btn');
    // Уточнення потребує не лише минулого запуску, а й провайдера, який уміє
    // розмову: у Gemini такого маршруту немає, і кнопка мусить це показувати.
    if (refine) {
        dom.setDisabled(refine, on || !canRefine());
        /* Хід розмови видно лише тут. Різниця між першим ходом (їдуть пікселі)
           і продовженням (їде id) — це різна ціна й різна поведінка моделі,
           тому вона мусить бути написана, а не вгадуватись. */
        const turn = !canRefine() ? ''
            : state.lastRun.responseId
                ? mainI18n.t('plan.refineTurn', { number: (state.lastRun.turn || 1) + 1 })
                : mainI18n.t('plan.refineFirst');
        refine.setAttribute('title', turn
            ? `${mainI18n.t('action.refineTitle')} — ${mainI18n.t('plan.refine', { turn })}`
            : mainI18n.t('action.refineTitle'));
    }
    const cancel = $('cancel-btn');
    if (cancel) cancel.classList.toggle('hidden', !on);
    const sp = $('spinner');
    if (sp) sp.classList.toggle('hidden', !on);
}

function showPreview(b64) {
    const wrap = $('preview-wrap'), img = $('preview-img');
    if (!wrap || !img) return;
    if (!b64) { wrap.classList.add('hidden'); img.removeAttribute('src'); return; }
    img.src = `data:${mimeOfB64(b64)};base64,` + b64;
    wrap.classList.remove('hidden');
}

/**
 * Бейдж-лічильник біля заголовка секції.
 * ⚠️ НЕ через CSS `.badge:empty` — UXP цей псевдоклас не підтримує, і порожній
 * бейдж малювався як синій кружечок біля кожної секції.
 */
function setBadge(id, text) {
    const el = $(id);
    if (!el) return;
    el.textContent = text || '';
    el.classList.toggle('hidden', !text);
}

/**
 * Лічильник символів промпта.
 *
 * ⚠️ НАВІЩО ВІН ВЗАГАЛІ: поле UXP без явного `maxlength` мовчки припиняє
 * приймати введення приблизно на 256 символах — ні помилки, ні обрізаного
 * хвоста. Ліміт у розмітці цю стелю знімає, а лічильник робить нову межу
 * видимою, щоб історія «текст просто перестав вводитись» не повторилась із
 * іншим числом. Порогом 60 % тримаємо панель чистою у звичайній роботі.
 */
function updateCharCount(inputId, counterId, showFrom = 0.6) {
    const el = $(inputId), out = $(counterId);
    if (!el || !out) return;
    const limit = Number(el.getAttribute('maxlength')) || 0;
    const used = String(el.value || '').length;
    if (!limit || used < limit * showFrom) {
        out.classList.add('hidden');
        return;
    }
    out.textContent = `${used} / ${limit}`;
    out.classList.remove('hidden');
    out.classList.toggle('near', used >= limit * 0.9 && used < limit);
    out.classList.toggle('full', used >= limit);
}

/**
 * Гарантує, що керування числом видно.
 *
 * ⚠️ ЧОМУ ЦЕ ПОТРІБНО: UXP не малює компоненти, яких немає в його переліку, і
 * робить це МОЛЧА — `sp-number-field` залишав у панелі самі підписи без полів.
 * `sp-slider` задокументований, але страхуємось так само, як із потоковим
 * fetch: якщо після рендеру висота нульова, підміняємо сегментним перемикачем
 * зі звичайних <button>, які в цій панелі демонстративно працюють (якість).
 *
 * Підміна зберігає той самий id і властивість .value, тому решта коду читає
 * значення однаково і про підміну не знає.
 */
function ensureNumericControl(id, lsKey, values, unit, onChange = () => {}) {
    const el = $(id);
    if (!el) return;
    if (el.offsetHeight > 0) return;          // намалювався — нічого не робимо

    console.log(`[ui] ${id}: sp-slider не намалювався — ставлю сегментний перемикач`);
    const saved = Number(localStorage.getItem(lsKey));
    const initial = values.includes(saved) ? saved : values[Math.floor(values.length / 2)];

    const field = document.createElement('div');
    field.className = 'field';
    const label = document.createElement('label');
    label.className = 'field-title';
    label.textContent = el.querySelector('sp-label')?.textContent || id;
    const seg = document.createElement('div');
    seg.className = 'seg numeric-seg';
    seg.setAttribute('role', 'group');

    const holder = document.createElement('div');
    holder.id = id;                            // той самий id
    holder.value = String(initial);
    holder.style.display = 'none';

    values.forEach((v, i) => {
        const btn = dom.el('div', 'seg-btn numeric-seg-btn' + (v === initial ? ' active' : '') +
            (i === values.length - 1 ? ' seg-last' : ''), v + unit);
        btn.dataset.value = String(v);
        btn.setAttribute('aria-pressed', v === initial ? 'true' : 'false');
        dom.button(btn, () => {
            holder.value = String(v);
            localStorage.setItem(lsKey, String(v));
            seg.querySelectorAll('.seg-btn').forEach(b => {
                const active = b.dataset.value === String(v);
                b.classList.toggle('active', active);
                b.setAttribute('aria-pressed', active ? 'true' : 'false');
            });
            onChange();
        });
        seg.appendChild(btn);
    });

    field.append(label, seg, holder);
    el.replaceWith(field);
}


/**
 * Чи є що уточнювати. Три умови, і кожна вміє відмовити окремо: був запуск,
 * від нього лишились пікселі або id розмови, і провайдер узагалі вміє маршрут.
 */
function canRefine() {
    if (!state.lastRun || !state.lastRun.ctx) return false;
    if (currentProvider().supportsRefine !== true) return false;
    return Boolean(state.lastRun.responseId || state.lastRun.cacheId);
}

module.exports = {
    $, state, setStatus, setBusy, showPreview, setBadge, updateCharCount,
    ensureNumericControl, canRefine,
};
