/* 16-бітні документи без копії (2026-11-30): рідні 16 біт → 8 біт у JS.
   Стара пастка — `>> 8` на діапазоні Photoshop 0..32768 давав удвічі темніше. */
const assert = require('node:assert/strict');
const test = require('node:test');

require('./stubs/dom.js').install();
const capture = require('../capture.js');

test('16 біт Photoshop (0..32768) переходять у 0..255 без затемнення', () => {
    const raw = Uint16Array.from([0, 16384, 32768, 32768, 32768, 32768]);
    const rgb = capture.toRgb8(raw, 3, 32768);
    assert.deepEqual(Array.from(rgb), [0, 128, 255, 255, 255, 255]);
});

test('альфа відкидається, сірий розгортається в RGB', () => {
    assert.deepEqual(Array.from(capture.toRgb8(Uint8Array.from([10, 20, 30, 255]), 4, 255)), [10, 20, 30]);
    assert.deepEqual(Array.from(capture.toRgb8(Uint8Array.from([7, 9]), 1, 255)), [7, 7, 7, 9, 9, 9]);
});

test('значення за межею діапазону не переповнюються', () => {
    assert.deepEqual(Array.from(capture.toRgb8(Uint16Array.from([40000, 0, 0]), 3, 32768)), [255, 0, 0]);
});

test('позначки 16 біт зменшуються одразу в малий кадр', () => {
    const ctx = { left: 0, top: 0, right: 100, bottom: 50, w: 100, h: 50 };
    // шар 2×1 у точці (60,20): червоний непрозорий і прозорий
    const raw = Uint16Array.from([32768, 0, 0, 32768, 0, 0, 0, 0]);
    const out = capture.composeMarkupRgba({
        ctx, box: { left: 60, top: 20, right: 62, bottom: 21 }, width: 2, height: 1,
        comps: 4, raw, max: 32768, out: { w: 10, h: 5 },
    });
    assert.equal(out.reason, '');
    assert.equal(out.rgba.length, 10 * 5 * 4);
    assert.equal(out.painted, 1);
    const i = (2 * 10 + 6) * 4;
    assert.deepEqual(Array.from(out.rgba.subarray(i, i + 4)), [255, 0, 0, 255]);
});
