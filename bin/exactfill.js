#!/usr/bin/env -S node --no-warnings
/* ============================================================================
 *  bin/exactfill.js — ExactFill without Photoshop: one CLI for agents and scripts.
 *
 *  Reuses the plugin's provider modules, so the CLI and the panel never drift.
 *  stdout = ONE JSON object (machine-readable); everything else goes to stderr.
 *
 *  Routing (measured 2026-12-08, see providers/google-interactions.js):
 *    exact pixel size (WxH, --print) → generateContent  (Interactions has tiers only)
 *    tiers / refine / upscale / cutout / layers / mask edits → Interactions API
 *    OpenAI models (gpt-image-*) → providers/openai.js
 *
 *  Config only from the environment (12-factor):
 *    GEMINI_API_KEY, OPENAI_API_KEY — keys; or EXACTFILL_ENV_FILE — a .env to read them from
 *    EXACTFILL_HOME        — ledger and defaults (default ~/.local/state/exactfill)
 *    EXACTFILL_BUDGET_USD  — daily spend cap; a request that would exceed it is refused
 * ========================================================================== */
'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const zlib = require('node:zlib');
const { spawn, execFileSync } = require('node:child_process');

const ROOT = path.join(__dirname, '..');

/* Provider modules log in Ukrainian to console.log for the panel; keep stdout clean. */
const VERBOSE = process.argv.includes('--verbose');
const realLog = console.log;
console.log = VERBOSE ? (...a) => console.error(...a) : () => {};
console.warn = VERBOSE ? console.warn : () => {};
const out = obj => realLog(JSON.stringify(obj, null, 2));

require(path.join(ROOT, 'providers/curl-transport.js')).setMode('direct');
const google = require(path.join(ROOT, 'providers/google.js'));
const gia = require(path.join(ROOT, 'providers/google-interactions.js'));
const openai = require(path.join(ROOT, 'providers/openai.js'));
const geometry = require(path.join(ROOT, 'geometry.js'));
const usage = require(path.join(ROOT, 'usage.js'));
const png = require(path.join(ROOT, 'png.js'));

const DEFAULT_MODEL = 'gemini-nano-banana-3';
const HOME = process.env.EXACTFILL_HOME || path.join(os.homedir(), '.local', 'state', 'exactfill');
const LEDGER = path.join(HOME, 'ledger.jsonl');

/* ── args ──────────────────────────────────────────────────────────────── */

const MULTI = new Set(['ref']);
const FLAGS = new Set(['transparent', 'search', 'dry-run', 'bg', 'verbose', 'no-store', 'json', 'help', 'opaque', 'full', 'center']);

function parseArgs(argv) {
    const a = { _: [], ref: [] };
    for (let i = 0; i < argv.length; i++) {
        const t = argv[i];
        if (!t.startsWith('--')) { a._.push(t); continue; }
        const [k, inline] = t.slice(2).split(/=(.*)/s);
        if (FLAGS.has(k)) { a[k] = true; continue; }
        const v = inline !== undefined ? inline : argv[++i];
        if (v === undefined) fail('usage', `--${k} needs a value`);
        if (MULTI.has(k)) a[k].push(v); else a[k] = v;
    }
    return a;
}

class CliError extends Error {
    constructor(kind, message, extra = {}) { super(message); this.kind = kind; this.extra = extra; }
}
function fail(kind, message, extra) { throw new CliError(kind, message, extra); }

/* ── keys ──────────────────────────────────────────────────────────────── */

function envKey(name) {
    if (process.env[name]) return process.env[name].trim();
    const file = process.env.EXACTFILL_ENV_FILE;
    if (file && fs.existsSync(file)) {
        const m = fs.readFileSync(file, 'utf8').match(new RegExp(`^${name}=["']?([^"'\\n]+)`, 'm'));
        if (m) return m[1].trim();
    }
    fail('config', `${name} is not set (env or EXACTFILL_ENV_FILE)`);
}

const isOpenAI = model => /^gpt-|^chatgpt-/i.test(model);

/* ── images on disk ────────────────────────────────────────────────────── */

const mimeOf = buf => (buf[0] === 0x89 ? 'image/png' : buf[0] === 0xFF ? 'image/jpeg'
    : buf.slice(8, 12).toString() === 'WEBP' ? 'image/webp' : 'application/octet-stream');

function sizeOf(buf) {
    try {
        const s = buf[0] === 0x89 ? png.readPngSize(buf) : png.readJpegSize(buf);
        return { width: s.w, height: s.h };
    } catch (e) { fail('input', 'cannot read image size (PNG/JPEG only)'); }
}

function readImage(file) {
    if (!file || !fs.existsSync(file)) fail('input', `no such image: ${file}`);
    const buf = fs.readFileSync(file);
    return { buf, mime: mimeOf(buf), size: sizeOf(buf), file };
}

const toBlob = img => new Blob([img.buf], { type: img.mime });

/** macOS sips: resize to exact pixels (and optional dpi). Returns new buffer. */
function sipsResize(buf, w, h, { dpi = null, format = null } = {}) {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'exactfill-'));
    const src = path.join(tmp, 'in' + (buf[0] === 0x89 ? '.png' : '.jpg'));
    const dst = path.join(tmp, 'out' + (format === 'jpeg' ? '.jpg' : '.png'));
    fs.writeFileSync(src, buf);
    const args = ['-z', String(h), String(w)];
    if (dpi) args.push('-s', 'dpiWidth', String(dpi), '-s', 'dpiHeight', String(dpi));
    args.push('-s', 'format', format === 'jpeg' ? 'jpeg' : 'png', src, '--out', dst);
    try { execFileSync('sips', args, { stdio: 'ignore' }); }
    catch (e) { fail('tool', 'sips failed (macOS only) — resize the image yourself'); }
    const res = fs.readFileSync(dst);
    fs.rmSync(tmp, { recursive: true, force: true });
    return res;
}

/** Minimal PNG decoder (8-bit, non-interlaced) — only to re-polarize masks. */
function decodePng(buf) {
    const w = buf.readUInt32BE(16), h = buf.readUInt32BE(20), depth = buf[24], ct = buf[25];
    if (depth !== 8 || buf[28] !== 0) fail('input', 'mask PNG must be 8-bit, non-interlaced');
    const comps = { 0: 1, 2: 3, 4: 2, 6: 4 }[ct];
    if (!comps) fail('input', 'palette PNG masks are not supported — save as grayscale');
    const chunks = [];
    for (let o = 8; o < buf.length;) {
        const len = buf.readUInt32BE(o), type = buf.toString('ascii', o + 4, o + 8);
        if (type === 'IDAT') chunks.push(buf.subarray(o + 8, o + 8 + len));
        o += 12 + len;
    }
    const raw = zlib.inflateSync(Buffer.concat(chunks));
    const st = w * comps, px = Buffer.alloc(h * st);
    for (let y = 0; y < h; y++) {
        const f = raw[y * (st + 1)];
        for (let x = 0; x < st; x++) {
            const r = raw[y * (st + 1) + 1 + x];
            const a = x >= comps ? px[y * st + x - comps] : 0;
            const b = y ? px[(y - 1) * st + x] : 0;
            const c = x >= comps && y ? px[(y - 1) * st + x - comps] : 0;
            let v = r;
            if (f === 1) v = r + a; else if (f === 2) v = r + b; else if (f === 3) v = r + ((a + b) >> 1);
            else if (f === 4) { const p = a + b - c, pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c);
                v = r + (pa <= pb && pa <= pc ? a : pb <= pc ? b : c); }
            px[y * st + x] = v & 255;
        }
    }
    return { w, h, comps, px };
}

/**
 * Any mask → "keep" plane (0 = edit, 255 = keep), then encoded for the target provider.
 * polarity of the INPUT file: 'white-edit' (Gemini), 'black-edit', 'alpha' (OpenAI: transparent = edit).
 */
function maskKeepPlane(file, polarity) {
    const { w, h, comps, px } = decodePng(fs.readFileSync(file));
    const keep = new Uint8Array(w * h);
    for (let i = 0; i < w * h; i++) {
        const o = i * comps;
        const lum = comps >= 3 ? (px[o] * 0.299 + px[o + 1] * 0.587 + px[o + 2] * 0.114) : px[o];
        const alpha = comps === 4 ? px[o + 3] : comps === 2 ? px[o + 1] : 255;
        keep[i] = polarity === 'alpha' ? alpha : polarity === 'black-edit' ? lum : 255 - lum;
    }
    return { w, h, keep };
}

function encodeKeep({ w, h, keep }, polarity) {
    if (polarity === 'white-edit') {
        const g = new Uint8Array(w * h);
        for (let i = 0; i < g.length; i++) g[i] = keep[i] < 128 ? 255 : 0;
        return Buffer.from(png.encodePng(g, w, h, 1));
    }
    const rgba = new Uint8Array(w * h * 4);
    for (let i = 0; i < keep.length; i++) rgba.fill(keep[i], i * 4, i * 4 + 4);
    return Buffer.from(png.encodePng(rgba, w, h, 4));
}

/** --rect x,y,w,h (pixels of the base) → keep plane. */
function rectKeep(spec, w, h) {
    const [x, y, rw, rh] = String(spec).split(',').map(Number);
    if ([x, y, rw, rh].some(n => !Number.isFinite(n))) fail('usage', '--rect expects x,y,w,h');
    const keep = new Uint8Array(w * h).fill(255);
    for (let yy = Math.max(0, y); yy < Math.min(h, y + rh); yy++) {
        keep.fill(0, yy * w + Math.max(0, x), yy * w + Math.min(w, x + rw));
    }
    return { w, h, keep };
}

/* ── geometry ──────────────────────────────────────────────────────────── */

/** "210x297mm@300", "2480x3508", "16:9" → target. */
function parsePrint(spec) {
    const m = /^(\d+(?:\.\d+)?)x(\d+(?:\.\d+)?)(mm|cm|in)?(?:@(\d+))?$/i.exec(String(spec || ''));
    if (!m) fail('usage', '--print expects WxHmm@DPI, e.g. 210x297mm@300');
    const unit = (m[3] || 'mm').toLowerCase(), dpi = Number(m[4] || 300);
    const perInch = { mm: 25.4, cm: 2.54, in: 1 }[unit];
    return { w: Math.round(Number(m[1]) / perInch * dpi), h: Math.round(Number(m[2]) / perInch * dpi), dpi };
}

const TIERS = ['512', '1K', '2K', '4K', '8K'];

/* ── ledger and budget ─────────────────────────────────────────────────── */

function ledgerEntries() {
    if (!fs.existsSync(LEDGER)) return [];
    return fs.readFileSync(LEDGER, 'utf8').split('\n').filter(Boolean)
        .map(l => { try { return JSON.parse(l); } catch (e) { return null; } }).filter(Boolean);
}

function ledgerToday() {
    const day = new Date().toISOString().slice(0, 10);
    return ledgerEntries()
        .filter(e => String(e.at).startsWith(day))
        .reduce((s, e) => s + (Number(e.usd) || 0), 0);
}

function ledgerAdd(entry) {
    fs.mkdirSync(HOME, { recursive: true });
    fs.appendFileSync(LEDGER, JSON.stringify(entry) + '\n');
}

function checkBudget(estimate) {
    const cap = Number(process.env.EXACTFILL_BUDGET_USD || 0);
    if (!cap) return;
    const spent = ledgerToday();
    if (spent + estimate > cap) {
        fail('budget', `daily budget $${cap} would be exceeded: spent $${spent.toFixed(3)}, ` +
             `this request ≈ $${estimate.toFixed(3)}`);
    }
}

/** Rough per-image estimate BEFORE the call (flat tier prices from usage.js). */
function estimateUsd(model, plan, n = 1, extraCalls = []) {
    const one = p => usage.forecastCost({ provider: isOpenAI(model) ? 'openai' : 'google', model,
                                          quality: p.quality || 'high', plan: p, history: ledgerEntries() }).usd;
    let total = (one(plan) || 0) * n;
    for (const p of extraCalls) total += (one(p) || 0) * n;
    return total;
}

/* ── output files ──────────────────────────────────────────────────────── */

function slug(text) {
    return String(text || 'image').toLowerCase().replace(/[^a-z0-9а-яіїєґ]+/gi, '-').replace(/^-|-$/g, '').slice(0, 40) || 'image';
}

function outPaths(a, count, ext) {
    const base = a.out || path.join(process.cwd(), 'exactfill-out',
        `${new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19)}-${slug(a.prompt || a._[1] || a._[0])}.${ext}`);
    const dir = path.dirname(base);
    fs.mkdirSync(dir, { recursive: true });
    if (count === 1) return [base];
    const { name, ext: e } = path.parse(base);
    return Array.from({ length: count }, (_, i) => path.join(dir, `${name}-${i + 1}${e}`));
}

const extFor = mime => (mime === 'image/jpeg' ? 'jpg' : mime === 'image/svg+xml' ? 'svg' : 'png');

function writeSidecar(file, meta) {
    fs.writeFileSync(file.replace(/\.[^.]+$/, '') + '.json', JSON.stringify(meta, null, 2));
}

/* ── errors → kinds agents can act on ──────────────────────────────────── */

function classify(e) {
    if (e instanceof CliError) return e;
    const msg = String(e && e.message || e);
    const kind = /RECITATION/i.test(msg) ? 'recitation'
        : /SAFETY|PROHIBITED|BLOCK/i.test(msg) ? 'safety'
        : e && e.status === 429 ? 'rate_limit'
        : e && e.status === 400 ? 'invalid_request'
        : e && e.status >= 500 ? 'server'
        : /timeout|timed out/i.test(msg) ? 'timeout' : 'error';
    const hint = {
        recitation: 'Model refused to reproduce a known work. Rephrase as "restore/recreate in the style of", '
            + 'describe the content instead of naming the source, or crop less of the original.',
        safety: 'Blocked by the provider safety filter. Rephrase; do not retry the same prompt.',
        rate_limit: 'Rate limited. Wait and retry, or lower --n.',
        invalid_request: 'Check sizes: mask base 512px..2K, mask PNG same size, no text for upscale.',
    }[kind];
    return new CliError(kind, msg, hint ? { hint } : {});
}

/* ── core calls ────────────────────────────────────────────────────────── */

async function callGoogle({ a, model, prompt, images = [], mask = null, refs = [], plan, background,
                            task = null, previousId = null, wantStore }) {
    const exact = plan && /^\d+x\d+$/.test(String(plan.imageSize || ''));
    const apiKey = envKey('GEMINI_API_KEY');
    if (exact && !task && !previousId) {
        // generateContent: the only route that takes an exact pixel size
        const res = await google.generate({
            apiKey, model, prompt, plan, quality: a.quality || 'medium', background,
            imageBlob: images[0] ? toBlob(images[0]) : null,
            maskBlob: mask ? new Blob([mask], { type: 'image/png' }) : null,
            references: refs.map(toBlob),
        });
        return { route: 'generateContent', images: res.images.map(d => ({ data: d, mime: null })), usage: res.usage, id: null };
    }
    const res = await gia.create(apiKey, {
        model, prompt, task,
        images: images.map(i => ({ data: i.buf.toString('base64'), mime: i.mime })),
        mask: mask ? { data: mask.toString('base64'), mime: 'image/png' } : null,
        references: refs.map(i => ({ data: i.buf.toString('base64'), mime: i.mime })),
        aspectRatio: plan && plan.aspectRatio || null,
        imageSize: plan && TIERS.includes(String(plan.imageSize)) ? plan.imageSize : null,
        background: background || null,
        mimeType: a.mime || 'image/png',
        thinking: a.thinking || a.quality || null,
        inputResolution: a['input-res'] || 'ultra_high',
        previousInteractionId: previousId,
        store: wantStore,
        search: Boolean(a.search),
    });
    gia.requireImages(res);
    return { route: 'interactions', images: res.images, usage: res.usage, id: res.id, text: res.text };
}

async function callOpenAI({ a, model, prompt, base = null, maskBuf = null, markup = null, refs = [], plan, background }) {
    const res = await openai.generate({
        apiKey: envKey('OPENAI_API_KEY'), model, prompt, plan, background,
        imageBlob: base ? toBlob(base) : null,
        maskBlob: maskBuf ? new Blob([maskBuf], { type: 'image/png' }) : null,
        markupBlob: markup ? toBlob(markup) : null,
        references: refs.map(toBlob),
    });
    return { route: 'openai', images: res.images.map(d => ({ data: d, mime: null })), usage: res.usage, id: res.responseId || null };
}

/** Save images, fix size/dpi if asked, write sidecar + ledger. */
function finish({ a, cmd, model, route, results, plan, files, prompt, started, fit = null, dpi = null, extra = {} }) {
    const saved = [];
    let usdTotal = 0;
    results.forEach((r, i) => {
        r.images.forEach((img, j) => {
            let buf = Buffer.from(img.data, 'base64');
            const file = r.images.length > 1
                ? files[i].replace(/(\.[^.]+)$/, `-layer${j}$1`) : files[i];
            let finalFile = file.replace(/\.[^.]+$/, '.' + extFor(img.mime || mimeOf(buf)));
            if (fit && img.mime !== 'image/svg+xml') {
                buf = sipsResize(buf, fit.w, fit.h, { dpi, format: mimeOf(buf) === 'image/jpeg' ? 'jpeg' : 'png' });
                finalFile = finalFile.replace(/\.[^.]+$/, mimeOf(buf) === 'image/jpeg' ? '.jpg' : '.png');
            }
            fs.writeFileSync(finalFile, buf);
            const size = img.mime === 'image/svg+xml' ? null : sizeOf(buf);
            saved.push({ file: finalFile, width: size && size.width, height: size && size.height });
        });
        const est = usage.estimateCost({ provider: route === 'openai' ? 'openai' : 'google', model, plan }, r.usage);
        let usd = Number(est.usd) || 0;
        if (r.upscaleUsage) {
            usd += Number(usage.estimateCost({ provider: 'google', model, plan: { imageSize: extra.upscaled_to } },
                                             r.upscaleUsage).usd) || 0;
        }
        r.usd = usd;
        usdTotal += usd;
    });
    const seconds = Number(((Date.now() - started) / 1000).toFixed(1));
    const meta = {
        ok: true, cmd, model, route, prompt: prompt || null, plan, seconds,
        usd: Number(usdTotal.toFixed(4)), files: saved,
        interaction_id: results[0] && results[0].id || null,
        stored_on_server: Boolean(results[0] && results[0].id && !a['no-store']),
        args: Object.fromEntries(Object.entries(a).filter(([k]) => !['_'].includes(k))),
        usage: results.map(r => r.upscaleUsage ? [r.usage, r.upscaleUsage] : r.usage), ...extra,
    };
    for (const f of new Set(saved.map(s => s.file.replace(/-layer\d+(\.[^.]+)$/, '$1')))) writeSidecar(f, meta);
    ledgerAdd({ at: new Date().toISOString(), cmd, model, route, usd: meta.usd, files: saved.map(s => s.file), seconds });
    meta.spent_today_usd = Number(ledgerToday().toFixed(4));
    // stdout stays short for agents; the full record (args, usage) is in the sidecar .json
    const { args, usage: u, ...brief } = meta;
    return a.full ? meta : brief;
}

/* ── commands ──────────────────────────────────────────────────────────── */

function promptOf(a, pos = 1) {
    if (a['prompt-file']) return fs.readFileSync(a['prompt-file'], 'utf8').trim();
    return a.prompt || a._.slice(pos).join(' ').trim();
}

/**
 * gen / edit share planning. Priority: --print (exact px + dpi) > --size WxH > --size tier
 * > input image size > 1K square. Exact pixel targets go through planRequest (NB3 → 'WxH').
 */
function planFor(a, model, inputSize = null) {
    const caps = isOpenAI(model) ? openai.capsFor(model) : google.capsFor(`models/${model}`);
    const quality = a.quality || 'high';
    let target = null, fit = null, dpi = null;
    if (a.print) { const p = parsePrint(a.print); target = { w: p.w, h: p.h }; fit = target; dpi = p.dpi; }
    else if (/^\d+x\d+$/.test(a.size || '')) { const [w, h] = a.size.split('x').map(Number); target = { w, h }; fit = target; }
    else if (inputSize) target = { w: inputSize.width, h: inputSize.height };

    let plan;
    if (TIERS.includes(a.size)) {
        plan = { imageSize: a.size, aspectRatio: a.aspect || (target ? bestAspectFor(caps, target) : '1:1') };
    } else if (target && caps.arbitrary && /^\d+x\d+$/.test(a.size || '')) {
        plan = { size: a.size, quality };          // OpenAI: an explicit size is taken as is
    } else if (target) {
        plan = geometry.planRequest(caps, target, quality);
    } else {
        plan = isOpenAI(model) ? geometry.planRequest(caps, { w: 1024, h: 1024 }, quality)
                               : { aspectRatio: a.aspect || '1:1', imageSize: '1K' };
    }
    if (a.aspect && !target) plan.aspectRatio = a.aspect;
    return { plan, target, fit, dpi, caps };
}

function bestAspectFor(caps, t) {
    return geometry.bestAspect(t, caps.aspects) || null;
}

/** Print sizes above the model's native exact limit: generate exact, then upscale, then fit. */
function needsUpscale(plan, target) {
    if (!target || !plan || !/^\d+x\d+$/.test(String(plan.imageSize || ''))) return null;
    const [w, h] = plan.imageSize.split('x').map(Number);
    const k = Math.max(target.w / w, target.h / h);
    if (k <= 1.05) return null;
    return k <= 2 ? '4K' : '8K';
}

async function cmdGen(a, { editMode = false } = {}) {
    const model = a.model || DEFAULT_MODEL;
    const prompt = promptOf(a, editMode ? 2 : 1);
    if (!prompt) fail('usage', 'prompt is required');
    const base = editMode ? readImage(a._[1] || a.base) : null;
    const refs = a.ref.map(readImage);
    let { plan, target, fit, dpi } = planFor(a, model, base && !a.print && !a.size ? base.size : null);
    let fitBack = null;
    const background = a.transparent ? 'transparent' : a.opaque ? 'opaque' : null;
    const n = Math.max(1, Math.min(8, Number(a.n || 1)));
    const up = !isOpenAI(model) ? needsUpscale(plan, target) : null;

    /* Mask: from file (with declared polarity) or a rectangle on the base. */
    let mask = null, baseImg = base;
    if (editMode && (a.mask || a.rect)) {
        if (isOpenAI(model)) {
            const plane = a.mask ? maskKeepPlane(a.mask, a['mask-polarity'] || 'white-edit')
                                 : rectKeep(a.rect, base.size.width, base.size.height);
            mask = encodeKeep(plane, 'alpha');
        } else {
            // Gemini mask edits: base 512px (short side) .. 2048² px, mask same size.
            const fitTo = geometry.fitPixelRange(base.size.width, base.size.height, 512, 2048 * 2048);
            let plane = a.mask ? maskKeepPlane(a.mask, a['mask-polarity'] || 'white-edit')
                               : rectKeep(a.rect, base.size.width, base.size.height);
            if (plane.w !== base.size.width || plane.h !== base.size.height) {
                fail('input', `mask ${plane.w}x${plane.h} must match base ${base.size.width}x${base.size.height}`);
            }
            let maskBuf = encodeKeep(plane, 'white-edit');
            if (fitTo) {
                const resized = sipsResize(base.buf, fitTo.w, fitTo.h);
                baseImg = { ...base, buf: resized, mime: 'image/png', size: { width: fitTo.w, height: fitTo.h } };
                maskBuf = sipsResize(maskBuf, fitTo.w, fitTo.h);
                console.error(`[exactfill] base ${base.size.width}x${base.size.height} → ${fitTo.w}x${fitTo.h} for mask edit`);
            }
            mask = maskBuf;
            // Interactions takes tiers only; ask 2K in the base's aspect, then fit back to the base pixels.
            if (!a.size && !a.print) {
                plan = { imageSize: '2K', aspectRatio: bestAspectFor(google.capsFor(`models/${model}`),
                         { w: base.size.width, h: base.size.height }) };
                fitBack = { w: base.size.width, h: base.size.height };
            }
        }
    }
    const markup = a.markup ? readImage(a.markup) : null;

    const estimate = estimateUsd(model, plan, n, up ? [{ imageSize: up }] : []);
    if (a['dry-run']) return { ok: true, dry_run: true, model, plan, upscale: up, n, estimate_usd: Number(estimate.toFixed(4)), target };
    checkBudget(estimate);

    const files = outPaths(a, n, 'png');
    const started = Date.now();
    const wantStore = !a['no-store'];
    const one = async () => {
        let r = isOpenAI(model)
            ? await callOpenAI({ a, model, prompt, base: baseImg, maskBuf: mask, markup, refs, plan, background })
            : await callGoogle({ a, model, prompt, images: baseImg ? [baseImg] : [], mask, refs, plan, background, wantStore });
        if (up) {
            const first = { buf: Buffer.from(r.images[0].data, 'base64') };
            first.mime = mimeOf(first.buf);
            const u = await callGoogle({ a: { ...a, quality: null, thinking: null }, model, images: [first], plan: { imageSize: up }, task: 'upscale', wantStore: false });
            r = { ...r, images: u.images, upscaleUsage: u.usage };
        }
        return r;
    };
    const results = await Promise.all(Array.from({ length: n }, one));
    return finish({ a, cmd: editMode ? 'edit' : 'gen', model, route: results[0].route, results, plan, files, prompt, started,
                    fit: fit || fitBack || (editMode && target && !isOpenAI(model) ? target : null), dpi, extra: up ? { upscaled_to: up } : {} });
}

async function cmdRefine(a) {
    const from = a.from || a._[1];
    if (!from || !fs.existsSync(from)) fail('usage', 'refine needs --from <previous output .json>');
    const prev = JSON.parse(fs.readFileSync(from, 'utf8'));
    const prompt = promptOf(a, a.from ? 1 : 2);
    if (!prompt) fail('usage', 'what to change? (prompt)');
    const model = prev.model;
    if (isOpenAI(model)) fail('usage', 'refine is implemented for Gemini; for OpenAI use edit on the previous file');
    const plan = { ...(prev.plan && prev.plan.fallback ? prev.plan.fallback : prev.plan || {}) };
    if (/^\d+x\d+$/.test(String(plan.imageSize))) plan.imageSize = '2K';
    if (a.size && TIERS.includes(a.size)) plan.imageSize = a.size;
    const previousId = prev.stored_on_server ? prev.interaction_id : null;
    const images = previousId ? [] : [readImage(prev.files[0].file)];
    const estimate = estimateUsd(model, plan, 1);
    if (a['dry-run']) return { ok: true, dry_run: true, model, plan, continues: previousId || 'sends previous pixels', estimate_usd: estimate };
    checkBudget(estimate);
    const files = outPaths({ ...a, out: a.out || prev.files[0].file.replace(/(\.[^.]+)$/, `-r${Date.now() % 100000}$1`) }, 1, 'png');
    const started = Date.now();
    const r = await callGoogle({ a, model, prompt, images, plan, previousId, wantStore: !a['no-store'],
                                 background: prev.args && prev.args.transparent ? 'transparent' : null });
    const fit = prev.args && prev.args.print ? parsePrint(prev.args.print) : null;
    return finish({ a, cmd: 'refine', model, route: r.route, results: [r], plan, files, prompt, started,
                    fit, dpi: fit && fit.dpi, extra: { refined_from: from } });
}

async function cmdUpscale(a) {
    const src = readImage(a._[1]);
    const model = a.model || DEFAULT_MODEL;
    const tier = a.to || '4K';
    if (!['2K', '4K', '8K'].includes(tier)) fail('usage', '--to must be 2K, 4K or 8K');
    const plan = { imageSize: tier };
    const estimate = estimateUsd(model, plan, 1);
    if (a['dry-run']) return { ok: true, dry_run: true, model, plan, estimate_usd: estimate };
    checkBudget(estimate);
    const started = Date.now();
    const r = await callGoogle({ a: { ...a, quality: null }, model, images: [src], plan, task: 'upscale', wantStore: false });
    const fit = a.print ? parsePrint(a.print) : null;
    const files = outPaths({ ...a, out: a.out || src.file.replace(/(\.[^.]+)$/, `-${tier}.png`) }, 1, 'png');
    return finish({ a, cmd: 'upscale', model, route: r.route, results: [r], plan, files, prompt: null, started, fit, dpi: fit && fit.dpi });
}

async function cmdCutout(a) {
    const src = readImage(a._[1]);
    const what = promptOf(a, 2);
    if (!what) fail('usage', 'what to cut out? e.g. "the censer"');
    const model = a.model || DEFAULT_MODEL;
    const prompt = `Segment and extract only ${what} onto a transparent background. ` +
        (a.center ? 'Center the isolated object on the canvas with even transparent margins and preserve all fine details.'
                  : 'Keep the object at its original canvas position, scale, lighting, and edge detail. Remove everything else, including shadows and background.');
    const plan = { imageSize: a.size && TIERS.includes(a.size) ? a.size : '2K' };
    const estimate = estimateUsd(model, plan, 1);
    if (a['dry-run']) return { ok: true, dry_run: true, model, plan, prompt, estimate_usd: estimate };
    checkBudget(estimate);
    const started = Date.now();
    const r = await callGoogle({ a, model, prompt, images: [src], plan, background: 'transparent', wantStore: !a['no-store'] });
    const files = outPaths({ ...a, out: a.out || src.file.replace(/(\.[^.]+)$/, '-cutout.png') }, 1, 'png');
    return finish({ a, cmd: 'cutout', model, route: r.route, results: [r], plan, files, prompt, started });
}

async function cmdLayers(a) {
    const src = readImage(a._[1]);
    const names = promptOf(a, 2);
    if (!names) fail('usage', 'name the layers, e.g. "background; the title lettering; the icon"');
    const model = a.model || DEFAULT_MODEL;
    const parts = names.split(/\s*;\s*/).filter(Boolean);
    const prompt = `Decompose this image into ${parts.length + 1} separate full-canvas registered layers, keeping every element ` +
        `at its EXACT original pixel coordinates and scale (do not re-center, enlarge, or crop any layer): ` +
        `(1) the clean, fully inpainted background with all foreground subjects removed, ` +
        parts.map((p, i) => `(${i + 2}) ${p} isolated at its exact original position and size on a transparent background`).join(', ') + '.';
    const caps = google.capsFor(`models/${model}`);
    const plan = { imageSize: a.size && TIERS.includes(a.size) ? a.size : '2K',
                   aspectRatio: bestAspectFor(caps, { w: src.size.width, h: src.size.height }) };
    const estimate = estimateUsd(model, plan, parts.length + 1);
    if (a['dry-run']) return { ok: true, dry_run: true, model, plan, prompt, estimate_usd: estimate };
    checkBudget(estimate);
    const started = Date.now();
    const r = await callGoogle({ a: { ...a, thinking: a.thinking || 'high' }, model, prompt, images: [src], plan,
                                 wantStore: !a['no-store'] });
    const files = outPaths({ ...a, out: a.out || src.file.replace(/(\.[^.]+)$/, '-layers.png') }, 1, 'png');
    return finish({ a, cmd: 'layers', model, route: r.route, results: [r], plan, files, prompt, started,
                    extra: { note: 'layer0 = background; stack layer1..N above it' } });
}

async function cmdForget(a) {
    const from = a.from || a._[1];
    const prev = JSON.parse(fs.readFileSync(from, 'utf8'));
    if (!prev.interaction_id) return { ok: true, deleted: false, reason: 'nothing stored' };
    const deleted = await gia.remove(envKey('GEMINI_API_KEY'), prev.interaction_id);
    if (deleted) { prev.stored_on_server = false; fs.writeFileSync(from, JSON.stringify(prev, null, 2)); }
    return { ok: true, deleted, interaction_id: prev.interaction_id };
}

function cmdSpend() {
    const entries = ledgerEntries();
    const day = new Date().toISOString().slice(0, 10);
    const today = entries.filter(e => String(e.at).startsWith(day));
    return { ok: true, today_usd: Number(today.reduce((s, e) => s + (e.usd || 0), 0).toFixed(4)), today_calls: today.length,
             all_usd: Number(entries.reduce((s, e) => s + (e.usd || 0), 0).toFixed(4)),
             budget_usd: Number(process.env.EXACTFILL_BUDGET_USD || 0) || null, ledger: LEDGER };
}

/** Wait for --bg jobs: returns when every sidecar has a result, or after ~100 s with done:false. */
async function cmdWait(a) {
    const files = a._.slice(1);
    const deadline = Date.now() + Number(a.timeout || 100) * 1000;
    for (;;) {
        const states = files.map(f => {
            const j = f.endsWith('.json') ? f : f.replace(/\.[^.]+$/, '') + '.json';
            try { const m = JSON.parse(fs.readFileSync(j, 'utf8')); return { job: j, done: m.ok !== undefined && m.status !== 'running', ...m }; }
            catch (e) { return { job: j, done: false }; }
        });
        if (states.every(s => s.done) || Date.now() > deadline) {
            return { ok: true, done: states.every(s => s.done), jobs: states };
        }
        await new Promise(r => setTimeout(r, 2000));
    }
}

/** --bg: detach a copy of this command; the sidecar says "running" until it finishes. */
function runInBackground(argv, a) {
    const job = a.job || path.join(process.cwd(), 'exactfill-out', `job-${Date.now()}.json`);
    fs.mkdirSync(path.dirname(job), { recursive: true });
    fs.writeFileSync(job, JSON.stringify({ status: 'running', started: new Date().toISOString(), argv }, null, 2));
    const child = spawn(process.execPath, ['--no-warnings', __filename, ...argv.filter(x => x !== '--bg'), '--job', job],
                        { detached: true, stdio: 'ignore', env: process.env });
    child.unref();
    return { ok: true, background: true, job, pid: child.pid, next: `exactfill wait ${job}` };
}

const HELP = `exactfill — ExactFill image generation without Photoshop (JSON on stdout).

  exactfill gen "prompt" [--print 210x297mm@300 | --size 1536x2048 | --size 2K --aspect 3:4]
  exactfill edit base.png "prompt" [--rect x,y,w,h | --mask m.png --mask-polarity white-edit|black-edit|alpha]
                                   [--markup m.png (OpenAI)] [--ref a.png --ref b.png]
  exactfill refine --from out.json "what to change"     (continues the same conversation)
  exactfill upscale in.png --to 2K|4K|8K [--print 210x297mm@300]
  exactfill cutout in.png "the censer" [--center]
  exactfill layers in.png "the title lettering; the icon; the frame"
  exactfill forget --from out.json      delete the stored conversation at Google
  exactfill spend                       today's spend from the local ledger
  exactfill wait job.json [...]         wait for --bg jobs (≤100 s per call)

Common: --model gemini-nano-banana-3 (default) | gemini-3-pro-image | gpt-image-2.6-sunburst
        --quality low|medium|high (thinking + size) --n 4 --transparent --search --out file.png
        --dry-run (price only) --bg (run detached) --no-store --verbose
Env:    GEMINI_API_KEY / OPENAI_API_KEY or EXACTFILL_ENV_FILE, EXACTFILL_BUDGET_USD, EXACTFILL_HOME`;

async function main() {
    const argv = process.argv.slice(2);
    const a = parseArgs(argv);
    const cmd = a._[0];
    if (!cmd || a.help) { process.stderr.write(HELP + '\n'); process.exit(cmd ? 0 : 1); }
    if (a.bg) return out(runInBackground(argv, a));
    const run = { gen: cmdGen, edit: x => cmdGen(x, { editMode: true }), refine: cmdRefine, upscale: cmdUpscale,
                  cutout: cmdCutout, layers: cmdLayers, forget: cmdForget, spend: cmdSpend, wait: cmdWait }[cmd];
    if (!run) fail('usage', `unknown command: ${cmd}`);
    try {
        const res = await run(a);
        if (a.job) fs.writeFileSync(a.job, JSON.stringify({ status: 'done', ...res }, null, 2));
        out(res);
    } catch (e) {
        const err = classify(e);
        const body = { ok: false, error: err.kind, message: err.message, ...err.extra };
        if (a.job) fs.writeFileSync(a.job, JSON.stringify({ status: 'failed', ...body }, null, 2));
        out(body);
        process.exit(2);
    }
}

if (require.main === module) {
    main().catch(e => { const err = classify(e); out({ ok: false, error: err.kind, message: err.message, ...err.extra }); process.exit(2); });
}

module.exports = { parseArgs, parsePrint, planFor, needsUpscale, decodePng, maskKeepPlane, encodeKeep, rectKeep, classify };
