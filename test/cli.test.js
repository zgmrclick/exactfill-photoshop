/* bin/exactfill.js — the offline parts: args, print geometry, masks, error kinds. */
const test = require('node:test');
const assert = require('node:assert');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const cli = require('../bin/exactfill.js');
const png = require('../png.js');
const gia = require('../providers/google-interactions.js');

test('parsePrint: mm@dpi → pixels', () => {
    assert.deepStrictEqual(cli.parsePrint('210x297mm@300'), { w: 2480, h: 3508, dpi: 300 });
    assert.deepStrictEqual(cli.parsePrint('8.5x11in@200'), { w: 1700, h: 2200, dpi: 200 });
    assert.throws(() => cli.parsePrint('A4'), /WxHmm@DPI/);
});

test('planFor: print on NB3 → exact WxH within 2K budget, then upscale to reach the target', () => {
    const a = cli.parseArgs(['gen', 'x', '--print', '210x297mm@300']);
    const { plan, fit, dpi } = cli.planFor(a, 'gemini-nano-banana-3');
    assert.match(plan.imageSize, /^\d+x\d+$/);
    const [w, h] = plan.imageSize.split('x').map(Number);
    assert.ok(w * h <= 2048 * 2048, 'exact size stays inside the 2K budget');
    assert.ok(Math.abs(w / h - 2480 / 3508) < 0.01, 'aspect is kept — never stretched');
    assert.deepStrictEqual(fit, { w: 2480, h: 3508 });
    assert.strictEqual(dpi, 300);
    assert.strictEqual(cli.needsUpscale(plan, fit), '4K');
});

test('planFor: tier size keeps tier + aspect (Interactions route)', () => {
    const a = cli.parseArgs(['gen', 'x', '--size', '2K', '--aspect', '16:9']);
    assert.deepStrictEqual(cli.planFor(a, 'gemini-nano-banana-3').plan, { imageSize: '2K', aspectRatio: '16:9' });
});

test('planFor: OpenAI explicit size is taken as is', () => {
    const a = cli.parseArgs(['gen', 'x', '--size', '1536x1024', '--quality', 'medium']);
    assert.deepStrictEqual(cli.planFor(a, 'gpt-image-2').plan, { size: '1536x1024', quality: 'medium' });
});

test('parseArgs: repeated --ref, flags, inline values', () => {
    const a = cli.parseArgs(['edit', 'b.png', 'do it', '--ref', 'a.png', '--ref=c.png', '--transparent', '--n', '3']);
    assert.deepStrictEqual(a.ref, ['a.png', 'c.png']);
    assert.strictEqual(a.transparent, true);
    assert.strictEqual(a.n, '3');
    assert.deepStrictEqual(a._, ['edit', 'b.png', 'do it']);
});

test('masks: rect → white-edit grayscale and alpha, PNG round-trip through decodePng', () => {
    const plane = cli.rectKeep('2,1,3,2', 8, 4);
    const white = cli.encodeKeep(plane, 'white-edit');
    const g = cli.decodePng(white);
    assert.strictEqual(g.comps, 1);
    assert.strictEqual(g.px[1 * 8 + 2], 255, 'inside rect = white = edit');
    assert.strictEqual(g.px[0], 0, 'outside = black = keep');
    const alpha = cli.decodePng(cli.encodeKeep(plane, 'alpha'));
    assert.strictEqual(alpha.comps, 4);
    assert.strictEqual(alpha.px[(1 * 8 + 2) * 4 + 3], 0, 'inside rect = transparent = edit (OpenAI)');
});

test('masks: a filtered PNG from elsewhere decodes (Sub/Up/Paeth rows)', () => {
    // encodePng writes filter 0 only; build rows with other filters by hand
    const zlib = require('node:zlib');
    const w = 4, h = 3, rows = [];
    rows.push(Buffer.from([1, 10, 10, 10, 10]));       // Sub: 10,20,30,40
    rows.push(Buffer.from([2, 1, 1, 1, 1]));           // Up: 11,21,31,41
    rows.push(Buffer.from([4, 0, 0, 0, 0]));           // Paeth: copies up → 11,21,31,41
    const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 0;
    const chunk = (t, d) => { const b = Buffer.alloc(12 + d.length); b.writeUInt32BE(d.length, 0); b.write(t, 4); d.copy(b, 8); return b; };
    const file = Buffer.concat([Buffer.from([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A]),
        chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(Buffer.concat(rows))), chunk('IEND', Buffer.alloc(0))]);
    const d = cli.decodePng(file);
    assert.deepStrictEqual([...d.px], [10, 20, 30, 40, 11, 21, 31, 41, 11, 21, 31, 41]);
});

test('classify: provider failures become kinds an agent can act on', () => {
    assert.strictEqual(cli.classify(new Error('finishReason: IMAGE_RECITATION')).kind, 'recitation');
    assert.ok(cli.classify(new Error('IMAGE_RECITATION')).extra.hint);
    assert.strictEqual(cli.classify(Object.assign(new Error('x'), { status: 429 })).kind, 'rate_limit');
    assert.strictEqual(cli.classify(new Error('blocked: SAFETY')).kind, 'safety');
});

test('interactions request: mask edit marks base and mask, upscale sends no text/aspect', async () => {
    const body = await gia.buildRequest({
        model: 'gemini-nano-banana-3', prompt: 'p', images: [{ data: 'AA', mime: 'image/png' }],
        mask: { data: 'BB', mime: 'image/png' }, imageSize: '2K', aspectRatio: '3:2', inputResolution: 'ultra_high',
    });
    assert.strictEqual(body.input[0].annotations[0].reference_type, 'base_image');
    assert.strictEqual(body.input[0].resolution, 'ultra_high');
    assert.strictEqual(body.input[1].annotations[0].reference_type, 'mask');
    assert.strictEqual(body.input[1].resolution, undefined, 'mask never gets ultra resolution');
    assert.strictEqual(body.store, false);
    const up = await gia.buildRequest({ model: 'm', prompt: 'ignored', task: 'upscale', aspectRatio: '1:1',
                                        imageSize: '4K', thinking: 'high', images: [{ data: 'AA', mime: 'image/png' }] });
    assert.ok(!up.input.some(p => p.type === 'text'));
    assert.strictEqual(up.response_format.aspect_ratio, undefined);
    assert.strictEqual(up.generation_config.thinking_level, undefined);
    assert.deepStrictEqual(up.generation_config.image_config, { task: 'upscale' });
});

test('interactions response: every model_output image in order, usage normalized', () => {
    const r = gia.parseResponse({ id: 'i1', status: 'completed', steps: [
        { type: 'thought', signature: 'x' },
        { type: 'model_output', content: [{ type: 'image', data: 'L0', mime_type: 'image/png' }, { type: 'text', text: 'ok' }] },
        { type: 'model_output', content: [{ type: 'image', data: 'L1', mime_type: 'image/png' }] },
    ], usage: { total_input_tokens: 5, output_tokens_by_modality: [{ modality: 'image', tokens: 1120 }] } });
    assert.deepStrictEqual(r.images.map(i => i.data), ['L0', 'L1']);
    assert.strictEqual(r.text, 'ok');
    assert.deepStrictEqual(r.usage.output_tokens_details, [{ modality: 'IMAGE', tokenCount: 1120 }]);
});

test('CLI process: --dry-run prints one JSON object, unknown command exits 2 with a kind', () => {
    const bin = path.join(__dirname, '..', 'bin', 'exactfill.js');
    const env = { ...process.env, GEMINI_API_KEY: '', EXACTFILL_ENV_FILE: '', EXACTFILL_HOME: path.join(require('node:os').tmpdir(), 'xf-test') };
    const res = JSON.parse(execFileSync(process.execPath, ['--no-warnings', bin, 'gen', 'x', '--size', '1K', '--dry-run'], { env }));
    assert.strictEqual(res.dry_run, true);
    assert.ok(res.estimate_usd > 0);
    let code = 0, outText = '';
    try { execFileSync(process.execPath, ['--no-warnings', bin, 'nope'], { env }); }
    catch (e) { code = e.status; outText = String(e.stdout); }
    assert.strictEqual(code, 2);
    assert.strictEqual(JSON.parse(outText).error, 'usage');
});

test('interactions: a cached base64 string (panel refine) becomes an image part, not a Blob read', async () => {
    const body = await gia.buildRequest({ model: 'm', prompt: 'p', images: ['/9j/AAAA'] });
    assert.deepStrictEqual(body.input[0], { type: 'image', mime_type: 'image/jpeg', data: '/9j/AAAA' });
});
