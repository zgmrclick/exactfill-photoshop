/* ============================================================================
 *  Позначки (OpenAI `markup`, 2026-11-30): шар «markup» / «позначки» їде
 *  окремим прозорим PNG поверх входу, і тоді без маски.
 *
 *  Живим запитом це НЕ перевірено (ключ лише в Photoshop) — тому тут уся
 *  частина, яку можна перевірити без мережі: пошук шару, складання кадру,
 *  форма тіла запиту і правило «позначки або маска».
 * ========================================================================== */

const assert = require('node:assert/strict');
const test = require('node:test');

require('./stubs/dom.js').install();
const capture = require('../capture.js');
const openai = require('../providers/openai.js');
const { findMarkupLayer, hideMarkupLayers, isMarkupName } = require('../layer-tree.js');
const { inputPlan } = require('../panel-plan.js');

const layer = (name, extra = {}) => ({ name, visible: true, id: Math.random(), ...extra });

test('шар позначок знаходиться за назвою, також у групі', () => {
    for (const n of ['markup', 'Markup', 'позначки', 'Позначки 2', 'ExactFill markup', 'exactfill-позначки']) {
        assert.ok(isMarkupName(n), n);
    }
    for (const n of ['markups', 'Layer 1', 'позначкиX', 'my markup']) {
        assert.ok(!isMarkupName(n), n);
    }
    const inner = layer('позначки');
    const tree = [layer('Фон'), layer('Група', { layers: [layer('текст'), inner] })];
    assert.equal(findMarkupLayer(tree), inner);
});

test('прихований шар або шар у прихованій групі не береться', () => {
    assert.equal(findMarkupLayer([layer('markup', { visible: false })]), null);
    const hiddenGroup = layer('Група', { visible: false, layers: [layer('markup')] });
    assert.equal(findMarkupLayer([hiddenGroup]), null);
    // група з назвою «markup» — не шар позначок, береться лише її вміст
    assert.equal(findMarkupLayer([layer('markup', { layers: [layer('стрілки')] })]), null);
});

test('на копії ховаються всі шари позначок, решта лишається', () => {
    const a = layer('markup'), b = layer('позначки'), keep = layer('Фон');
    const tree = [keep, layer('Група', { layers: [a] }), b];
    assert.equal(hideMarkupLayers(tree), 2);
    assert.equal(a.visible, false);
    assert.equal(b.visible, false);
    assert.equal(keep.visible, true);
});

/* ── Кадр позначок ─────────────────────────────────────────────────────────── */

const CTX = { left: 100, top: 100, right: 110, bottom: 108, w: 10, h: 8 };

/** Шар 4×2 RGBA, перший піксель червоний, решта прозора. */
function rawLayer(alphaAll = 0) {
    const raw = new Uint8Array(4 * 2 * 4).fill(0);
    for (let i = 0; i < 8; i++) raw[i * 4 + 3] = alphaAll;
    raw[0] = 255; raw[3] = 255;
    return raw;
}

test('пікселі шару лягають у кадр ctx за зсувом', () => {
    const out = capture.composeMarkupRgba({
        ctx: CTX, box: { left: 103, top: 102, right: 107, bottom: 104 },
        width: 4, height: 2, comps: 4, raw: rawLayer(),
    });
    assert.equal(out.reason, '');
    assert.equal(out.painted, 1);
    assert.equal(out.rgba.length, CTX.w * CTX.h * 4);
    const i = ((102 - 100) * CTX.w + (103 - 100)) * 4;
    assert.deepEqual(Array.from(out.rgba.subarray(i, i + 4)), [255, 0, 0, 255]);
    assert.equal(out.rgba[3], 0, 'поза шаром кадр прозорий');
});

test('шар частково поза кадром обрізається, а не зсуває малюнок', () => {
    const out = capture.composeMarkupRgba({
        ctx: CTX, box: { left: 98, top: 99, right: 102, bottom: 101 },
        width: 4, height: 2, comps: 4, raw: rawLayer(),
    });
    // червоний піксель (98,99) поза кадром — малюнку в кадрі нема
    assert.equal(out.painted, 0);
    assert.match(out.reason, /нічого не намальовано/);
});

test('порожній, суцільний або непрозорий шар не їде як позначки', () => {
    const empty = new Uint8Array(4 * 2 * 4);
    const box = { left: 100, top: 100, right: 104, bottom: 102 };
    assert.match(capture.composeMarkupRgba({ ctx: CTX, box, width: 4, height: 2, comps: 4, raw: empty }).reason,
        /нічого не намальовано/);
    assert.match(capture.composeMarkupRgba({ ctx: CTX, box, width: 4, height: 2, comps: 3, raw: empty }).reason,
        /без прозорості/);
    const full = new Uint8Array(CTX.w * CTX.h * 4).fill(255);
    assert.match(capture.composeMarkupRgba({
        ctx: CTX, box: { left: 100, top: 100, right: 110, bottom: 108 },
        width: CTX.w, height: CTX.h, comps: 4, raw: full,
    }).reason, /весь кадр/, 'OpenAI вимагає прозорі пікселі в markup');
});

/* ── Тіло запиту ───────────────────────────────────────────────────────────── */

const { markupEditPayload, DATA_URL_MAX } = openai._markupParts;

test('позначки їдуть JSON-ом: images[] і markup як data URL, без mask', () => {
    const p = markupEditPayload({
        model: 'gpt-image-2.6-sunburst', prompt: 'прибери стрілку',
        images: ['data:image/png;base64,AAA', 'data:image/jpeg;base64,BBB'],
        markup: 'data:image/png;base64,CCC',
        plan: { size: '1024x1024', quality: 'high' }, background: null, stream: true,
    });
    assert.deepEqual(p.images, [{ image_url: 'data:image/png;base64,AAA' },
                                { image_url: 'data:image/jpeg;base64,BBB' }]);
    assert.deepEqual(p.markup, { image_url: 'data:image/png;base64,CCC' });
    assert.equal(p.mask, undefined, 'markup разом із mask — HTTP 400');
    assert.equal(p.output_format, openai.OUTPUT_FORMAT);
    assert.equal(p.size, '1024x1024');
    assert.equal(p.quality, 'high');
    assert.equal(p.stream, true);
    assert.ok(p.partial_images > 0);
});

test('рівень auto не надсилається, як і в multipart-шляху', () => {
    const p = markupEditPayload({ model: 'm', prompt: 'p', images: ['data:,a'], markup: 'data:,b',
                                  plan: { quality: 'auto' }, stream: false });
    assert.equal(p.quality, undefined);
    assert.equal(p.stream, undefined);
});

test('data URL понад ліміт OpenAI зупиняється до запиту, з поясненням', () => {
    const big = 'x'.repeat(DATA_URL_MAX + 1);
    assert.throws(() => markupEditPayload({ model: 'm', prompt: 'p', images: [big], markup: 'data:,b', plan: {} }),
        /20/);
});

test('позначки оголошують лише моделі 2.5 і 2.6', () => {
    for (const m of openai.availableModels(Date.parse('2026-11-01T00:00:00Z'))) {
        assert.equal(Boolean(openai.capsFor(m.id).markup), /^gpt-image-2\.[56]-/.test(m.id), m.id);
    }
});

/* ── Позначки або маска ────────────────────────────────────────────────────── */

test('з позначками маски немає, без них — як раніше', () => {
    const s = { padPercent: 15, ignorePixels: false, lossless: false };
    const provider = { supportsMask: true };
    const ctx = { w: 100, h: 100 };
    assert.equal(inputPlan(s, provider, ctx).wantMask, true);
    const withMarkup = inputPlan(s, provider, ctx, true);
    assert.equal(withMarkup.wantMask, false);
    assert.equal(withMarkup.withMarkup, true);
    assert.equal(withMarkup.lossless, false, 'без маски PNG не обовʼязковий');
});

test('позначки не прочитано — запит не йде, людина бачить причину', () => {
    /* ⚠️ Виміряно 2026-11-30: у 16-бітному документі getPixels шару впав, і
       запит мовчки пішов без позначок — гроші списано, стрілок модель не бачила.
       Гейт текстовий: шлях потребує Photoshop, якого стенд не має. */
    const fs = require('node:fs');
    const path = require('node:path');
    const run = fs.readFileSync(path.join(__dirname, '..', 'run.js'), 'utf8');
    assert.match(run, /alert\.markupFailed[\s\S]{0,200}return null;/);
    assert.match(run, /if \(!payload\) \{[^}]*return; \}/);
    const cap = fs.readFileSync(path.join(__dirname, '..', 'capture.js'), 'utf8');
    assert.match(cap, /return await captureMarkupViaDuplicate\(ctx[,)]/,
        'прямий getPixels відмовив — мусить бути запасний шлях через копію');
});

test('кадр для позначок зменшується в межу пікселів зі збереженням пропорцій', () => {
    const { fitPixels } = require('../geometry.js');
    const MAX = 2048 * 2048;
    assert.equal(fitPixels(1000, 800, MAX), null, 'малий кадр не чіпаємо');
    // реальний випадок 2026-11-30: 7093×4734 → 400 «at most 16,777,216 pixels»
    const f = fitPixels(7093, 4734, MAX);
    assert.ok(f.w * f.h <= MAX, `${f.w}×${f.h}`);
    assert.ok(f.w * f.h > MAX * 0.99, 'не різати більше, ніж треба');
    assert.ok(Math.abs(f.w / f.h - 7093 / 4734) < 0.002, 'пропорції');
    assert.ok(7093 * 4734 > 16777216 && f.w * f.h <= 16777216);
    const thin = fitPixels(100000, 100, MAX);
    assert.ok(thin.w >= 1 && thin.h >= 1 && thin.w * thin.h <= MAX);
});
