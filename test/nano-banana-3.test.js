/* Nano Banana 3: тіло запиту generateContent, точний розмір, маска «біле = змінити».
 * Назви полів перевірено 400-пробами Gemini API без оплати (2026-12-08). */
const assert = require('node:assert/strict');
const test = require('node:test');
const zlib = require('node:zlib');

const google = require('../providers/google.js');
const providers = require('../providers/index.js');
const openai = require('../providers/openai.js');
const geometry = require('../geometry.js');
const usage = require('../usage.js');
const { buildRectMaskPng } = require('../png.js');

const NB3 = 'models/gemini-nano-banana-3';
const caps = google.capsFor(NB3);
const png = (bytes = [1, 2, 3]) => new Blob([new Uint8Array(bytes)], { type: 'image/png' });

/** IHDR + перший рядок пікселів (фільтр None) з нашого PNG. */
function decode(buf) {
    const b = Buffer.from(buf);
    const w = b.readUInt32BE(16), h = b.readUInt32BE(20), colorType = b[25];
    let off = 8, idat = [];
    while (off < b.length) {
        const len = b.readUInt32BE(off), type = b.toString('ascii', off + 4, off + 8);
        if (type === 'IDAT') idat.push(b.subarray(off + 8, off + 8 + len));
        off += 12 + len;
    }
    return { w, h, colorType, raw: zlib.inflateSync(Buffer.concat(idat)) };
}

test('NB3 — перша в переліку й у каталозі, з маскою та прозорим фоном', async () => {
    const list = await google.models(null);
    assert.equal(list[0].id, NB3);
    const picked = google.pickImageModels([
        { name: 'models/gemini-nano-banana-2.1', displayName: 'Nano Banana 2.1', supportedGenerationMethods: ['generateContent'] },
        { name: NB3, displayName: 'Nano Banana 3', supportedGenerationMethods: ['generateContent'] },
    ]);
    assert.equal(picked[0].id, NB3);
    assert.equal(providers.supports(google, NB3, 'mask'), true);
    assert.equal(providers.supports(google, NB3, 'transparent'), true);
    // старші моделі Google маски не мають
    assert.equal(providers.supports(google, 'models/gemini-nano-banana-2.1', 'mask'), false);
    assert.equal(providers.supports(google, 'models/gemini-nano-banana-2.1', 'transparent'), false);
    // OpenAI — як і було
    assert.equal(providers.supports(openai, 'gpt-image-2', 'mask'), true);
});

test('точний розмір іде в imageSize без aspectRatio, із запасом формат+рівень', () => {
    const plan = geometry.planRequest(caps, { w: 1000, h: 600 }, 'medium');
    assert.match(plan.imageSize, /^\d+x\d+$/);
    assert.equal(plan.aspectRatio, undefined);
    const [w, h] = plan.imageSize.split('x').map(Number);
    assert.ok(w * h <= 2048 * 2048 && w * h >= 512 * 512);
    assert.ok(Math.abs(w / h - 1000 / 600) < 0.02);
    assert.deepEqual(plan.fallback, { aspectRatio: '16:9', imageSize: '2K' });
    // смуга, ширша за 8:1, — точного розміру нема, лише формат
    assert.equal(geometry.planRequest(caps, { w: 200, h: 1800 }, 'low').aspectRatio, '1:8');
});

test('тіло запиту: маска з referenceType, прозорість лише з PNG, thinkingLevel', async () => {
    const { payload, useMask, transparent } = await google._buildPayload({
        prompt: 'p', imageBlob: png(), maskBlob: png(), references: [png()],
        plan: { imageSize: '1440x864' }, background: 'transparent', quality: 'high', caps,
    });
    assert.ok(useMask && transparent);
    const parts = payload.contents[0].parts;
    assert.equal(parts[1].imageMetadata.referenceType, 'BASE_IMAGE');
    assert.equal(parts[2].imageMetadata.referenceType, 'MASK');
    assert.equal(parts[3].imageMetadata, undefined);
    const gc = payload.generationConfig;
    assert.deepEqual(gc.imageConfig, { imageSize: '1440x864', background: 'TRANSPARENT' });
    assert.deepEqual(gc.responseFormat, { image: { mimeType: 'IMAGE_PNG' } });
    assert.deepEqual(gc.thinkingConfig, { thinkingLevel: 'HIGH' });
});

test('стара модель не отримує полів, яких не знає', async () => {
    const { payload, useMask } = await google._buildPayload({
        prompt: 'p', imageBlob: png(), maskBlob: png(),
        plan: { aspectRatio: '16:9', imageSize: '2K' }, background: 'transparent', quality: 'high',
        caps: google.capsFor('models/gemini-nano-banana-2.1'),
    });
    assert.equal(useMask, false);
    assert.equal(payload.contents[0].parts.length, 2);
    assert.equal(payload.contents[0].parts[1].imageMetadata, undefined);
    const gc = payload.generationConfig;
    assert.deepEqual(gc.imageConfig, { aspectRatio: '16:9', imageSize: '2K' });
    assert.equal(gc.responseFormat, undefined);
    assert.equal(gc.thinkingConfig, undefined);
});

test('маска Gemini: сірий PNG без альфи, біле = змінити', () => {
    const rect = { left: 2, top: 2, right: 6, bottom: 6 };
    const g = decode(buildRectMaskPng(8, 8, rect, 0, 'white-edit'));
    assert.equal(g.colorType, 0);
    const at = (x, y) => g.raw[y * (8 + 1) + 1 + x];
    assert.equal(at(3, 3), 255);   // усередині — змінити
    assert.equal(at(0, 0), 0);     // поза — зберегти
    const o = decode(buildRectMaskPng(8, 8, rect, 0));
    assert.equal(o.colorType, 6);  // OpenAI — RGBA, як і було
});

test('межі основи для маски: збільшення малого кадру й зменшення великого', () => {
    assert.deepEqual(geometry.fitPixelRange(300, 200, 512, 2048 * 2048), { w: 768, h: 512 });
    const big = geometry.fitPixelRange(4000, 3000, 512, 2048 * 2048);
    assert.ok(big.w * big.h <= 2048 * 2048);
    assert.equal(geometry.fitPixelRange(1000, 800, 512, 2048 * 2048), null);
});

test('ціна точного розміру рахується за рівнем 1K/2K', () => {
    const cost = imageSize => usage.estimateCost(
        { provider: 'google', model: NB3, plan: { imageSize } }, null).usd;
    assert.equal(cost('960x576'), 0.0336);
    assert.equal(cost('1440x864'), 0.0504);
    assert.equal(cost('8K'), 0.3402);
});
