/* ============================================================================
 *  panel-plan.js — виділення, контекст і картка «що саме буде запрошено».
 * ============================================================================ */

/*  Тут живе inputPlan — одне рішення «чи буде маска і в якому форматі вхід»
 *  на двох споживачів: картку плану і захоплення в run.js. Гейт у
 *  test/platform.test.js стежить, щоб формула існувала рівно один раз. */

const { app } = require('photoshop');
const { batchPlay } = require('photoshop').action;

const geometry     = require('./geometry.js');
const capture      = require('./capture.js');
const usageTracker = require('./usage.js');
const ledger       = require('./ledger.js');
const mainI18n     = require('./i18n.js');
const { LS, currentProvider, readSettings } = require('./panel-settings.js');
const { $, state } = require('./panel-ui.js');
const { findMarkupLayer } = require('./layer-tree.js');
const providers    = require('./providers/index.js');

/* ── Виділення ─────────────────────────────────────────────────────────────── */

/**
 * Межі виділення БЕЗ imaging.getSelection.
 * Причина: getSelection/getData() валить Photoshop у CMYK-документі, а нам
 * потрібні лише чотири числа. doc.selection.bounds їх і дає (PS 25.0+);
 * для старіших — той самий descriptor через batchPlay.
 */
async function readSelectionBounds(doc) {
    try {
        const sel = doc.selection;
        if (sel && sel.bounds) {
            return { bounds: sel.bounds, solid: sel.solid !== false };
        }
    } catch (e) { /* падаємо на batchPlay */ }

    const r = await batchPlay([{
        _obj: 'get',
        _target: [{ _property: 'selection' }, { _ref: 'document', _enum: 'ordinal', _value: 'targetEnum' }],
    }], {});
    const s = r && r[0] && r[0].selection;
    if (!s) return null;
    const v = x => (x && typeof x === 'object' && '_value' in x) ? x._value : x;
    if (v(s.left) === undefined) return null;
    return {
        bounds: { left: v(s.left), top: v(s.top), right: v(s.right), bottom: v(s.bottom) },
        solid: true,   // через batchPlay форму не визначити — вважаємо прямокутником
    };
}

/**
 * Шар позначок, який поїде як OpenAI `markup`, або null.
 * Лише коли модель їх приймає і пікселі взагалі їдуть у запит.
 */
function markupLayerFor(doc, provider, model, s) {
    if (s.ignorePixels) return null;
    const caps = provider.capsFor ? provider.capsFor(model) : null;
    if (!caps || !caps.markup) return null;
    try { return findMarkupLayer(doc.layers); }
    catch (e) { console.warn('[ui] шари не прочитались:', e.message); return null; }
}

/** Розширює цільову область контекстом і зажимає канвою. */
function expandForContext(target, doc, padPercent) {
    if (!padPercent) return { ...target };
    /* ⚠️ Відсоток рахуємо ПО КОЖНІЙ ОСІ ОКРЕМО. Раніше тут був один відступ від
       довшої сторони — і на смузі 1011×423 «15%» означало +30% ширини, але
       +72% висоти, ще й асиметрично після зажиму об канву (виміряно 2026-09-09:
       ctx 1315×611 замість очікуваних 1315×549). Користувач бачив у картці
       вдвічі більший кадр, ніж просив, і платив за нього. */
    const padX = Math.round(target.w * (padPercent / 100));
    const padY = Math.round(target.h * (padPercent / 100));
    const left   = Math.max(0, target.left - padX);
    const top    = Math.max(0, target.top - padY);
    const right  = Math.min(doc.width, target.right + padX);
    const bottom = Math.min(doc.height, target.bottom + padY);
    return { left, top, right, bottom, w: right - left, h: bottom - top };
}


/**
 * Що поїде в тілі запиту: чи буде маска і в якому форматі вхід.
 *
 * ⚠️ ОДНЕ МІСЦЕ НА ДВОХ СПОЖИВАЧІВ НАВМИСНО. Доки це рішення жило двічі — у
 * картці плану й у capturePayload — вони розійшлись: картка дивилась лише на
 * галку «вхід без втрат» і обіцяла «вхід JPEG», тоді як маска мовчки змушувала
 * PNG. Виміряно на живому хості 2026-09-09: картка казала 58 КБ JPEG, полетіло
 * 1227 КБ PNG. Формула формату — та сама, що в capture.captureRegion:
 * lossless = wantLossless || requirePng.
 */
function inputPlan(s, provider, ctx, withMarkup = false, model = null) {
    // Позначки й маска разом — HTTP 400 (довідник OpenAI): позначки самі кажуть «де».
    // Маску дає МОДЕЛЬ: у Google — лише Nano Banana 3.
    const wantMask = providers.supports(provider, model, 'mask') &&
        s.padPercent > 0 && !s.ignorePixels && !withMarkup;
    const lossless = s.lossless || wantMask;
    return {
        wantMask,
        withMarkup,
        lossless,
        sendsPixels: !s.ignorePixels,
        viaDuplicate: lossless && ctx.w * ctx.h > capture.LOSSLESS_MAX_PX,
    };
}

/* ── Рядок «що саме буде запрошено» ────────────────────────────────────────── */

/**
 * Показує розмір запиту ДО натискання кнопки. Це і є відповідь на «побільше для
 * якості, поменше для економії»: рівень якості видно в мегапікселях, а не на
 * віру. Читання виділення тут поза executeAsModal — це лише `get`, документ не
 * змінюється.
 */
let planTimer = null;
function schedulePlanLine() {
    if (planTimer) clearTimeout(planTimer);
    planTimer = setTimeout(refreshPlanLine, 250);
}

function setPlanCard(titleKey, body, ready) {
    const card = $('plan-card');
    const title = $('plan-title');
    const line = $('plan-line');
    if (!card || !title || !line) return;
    title.textContent = mainI18n.t(titleKey);
    line.textContent = body || '';
    card.classList.toggle('dim', !ready);
}

/**
 * Рядок ціни для картки плану. Порожній, коли спостережень нема — вигадана
 * цифра тут гірша за її відсутність: за нею ухвалюють рішення натискати.
 */
function forecastNote({ provider, model, quality, plan }) {
    try {
        const f = usageTracker.forecastCost({
            provider: provider.id, model, quality, plan, history: ledger.load(),
        });
        if (f.usd === null) return '';
        const usd = usageTracker.formatUsd(f.usd);
        return f.low === f.high
            ? ` · ${mainI18n.t('plan.cost', { usd })}`
            : ` · ${mainI18n.t('plan.costRange', {
                usd,
                low: usageTracker.formatUsd(f.low),
                high: usageTracker.formatUsd(f.high),
            })}`;
    } catch (e) {
        console.warn('[ui] прогноз ціни не порахувався:', e.message);
        return '';
    }
}

async function refreshPlanLine() {
    const el = $('plan-line');
    if (!el) return;
    try {
        const doc = app.activeDocument;
        if (!doc) { setPlanCard('plan.notReadyTitle', mainI18n.t('plan.noDocument'), false); return; }

        const sel = await readSelectionBounds(doc).catch(() => null);
        if (!sel || !sel.bounds) {
            setPlanCard('plan.selectTitle', mainI18n.t('plan.selectArea'), false);
            return;
        }
        const target = geometry.integerTarget(sel.bounds);
        if (target.w < 1 || target.h < 1) {
            setPlanCard('plan.selectTitle', mainI18n.t('plan.emptySelection'), false);
            return;
        }
        const s = readSettings();
        const ctx = expandForContext(target, doc, s.padPercent);
        const provider = currentProvider();
        const model = localStorage.getItem(LS.model);
        const plan = geometry.planRequest(provider.capsFor(model), ctx, s.quality);

        let what;
        if (plan.size) {
            const [w, h] = String(plan.size).split('x').map(Number);
            what = `${w}×${h} · ${(w * h / 1e6).toFixed(2)} ${mainI18n.t('unit.megapixels')}`;
            // Найдорожчий і найменш передбачуваний режим має називатись до
            // натискання кнопки, а не з'ясовуватись за рахунком.
            const caps = provider.capsFor(model);
            if (caps.stablePx && w * h > caps.stablePx) {
                what += ` · ${mainI18n.t('plan.experimental')}`;
            }
        } else if (plan.aspectRatio) {
            what = `${plan.aspectRatio} · ${plan.imageSize}`;
        } else if (/^\d+x\d+$/.test(String(plan.imageSize || ''))) {
            // Gemini з точним розміром (Nano Banana 3)
            const [w, h] = String(plan.imageSize).split('x').map(Number);
            what = `${w}×${h} · ${(w * h / 1e6).toFixed(2)} ${mainI18n.t('unit.megapixels')}`;
        } else {
            what = mainI18n.t('plan.defaultSize');
        }
        const io = inputPlan(s, provider, ctx, Boolean(markupLayerFor(doc, provider, model, s)), model);
        const inputNote = !io.sendsPixels
            ? ` · ${mainI18n.t('plan.inputNone')}`
            : ` · ${mainI18n.t(io.viaDuplicate ? 'plan.inputPngLarge'
                             : io.lossless ? 'plan.inputPng' : 'plan.inputJpeg')}`
              /* Форма важить: за нею модель отримує сусідні пікселі як контекст,
                 а не як дозвіл малювати. Обіцяємо її лише там, де справді
                 зможемо прочитати — у CMYK getSelection не викликаємо взагалі. */
              + (io.withMarkup ? ` · ${mainI18n.t('plan.withMarkup')}` : '')
              + (io.wantMask ? ` · ${mainI18n.t(
                    !sel.solid && capture.isSafeMode(String(doc.mode))
                        ? 'plan.withShapeMask' : 'plan.withMask')}` : '')
              // Жорсткий край при масці — це видимий рубець на стику. Дефолт 16 px
              // ставився не з естетики: див. коментар до buildRectMaskPng.
              + (io.wantMask && !s.feather ? ` · ${mainI18n.t('plan.hardEdge')}` : '');
        setPlanCard('plan.readyTitle', mainI18n.t('plan.request', {
            what,
            cost: forecastNote({ provider, model, quality: s.quality, plan }),
            input: inputNote,
            width: target.w,
            height: target.h,
            context: s.padPercent ? mainI18n.t('plan.context', { width: ctx.w, height: ctx.h }) : '',
            refs: state.references.length ? mainI18n.t('plan.refs', { count: state.references.length }) : '',
        }), true);
    } catch (e) {
        setPlanCard('plan.notReadyTitle', '', false);
        console.warn('[ui] план не порахувався:', e.message);
    }
}

module.exports = {
    readSelectionBounds, expandForContext, inputPlan, markupLayerFor, schedulePlanLine, refreshPlanLine,
};
