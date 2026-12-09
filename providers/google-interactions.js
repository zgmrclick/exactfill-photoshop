/* ============================================================================
 *  providers/google-interactions.js — Gemini Interactions API (/v1beta/interactions).
 *
 *  Спільний для панелі (уточнення) і для роботи без Photoshop (bin/exactfill.js).
 *
 *  ЧОМУ ДВА ТРАНСПОРТИ, А НЕ ОДИН (виміряно 400-пробами і платно 2026-12-08):
 *    • Interactions приймає image_size лише рівнями '512'|'1K'|'2K'|'4K'|'8K' —
 *      точного 'WxH' немає ("The value '960x576' is not supported"). Точний кадр
 *      ExactFill дає лише generateContent → основна генерація панелі лишається там.
 *    • Batch API (−50 %) є лише в generateContent («not yet available» в Interactions).
 *    • Interactions дає те, чого немає в generateContent: розмову на сервері
 *      (previous_interaction_id — наступний хід шле лише текст), кілька зображень
 *      у відповіді (шари), кроки з підписом міркувань, і саме сюди Google обіцяє
 *      нові моделі й інструменти.
 *    • background / annotations (маска) — лише v1beta; у v1 → 400 «only available
 *      in v1beta». Тому BASE саме v1beta.
 *
 *  ⚠️ Хід розмови без зберігання (store:false) мусить повертати крок `thought` з
 *  підписом: без нього 400 «Model turns with images must start with a thought
 *  block». Підпис важить ~4.8 МБ (більше за картинку) — на мобільному інтернеті
 *  це дорого, тому розмова йде через store:true + previous_interaction_id, а
 *  закінчену розмову можна стерти remove().
 * ========================================================================== */

const { blobToBase64, request, HttpError } = require('./http.js');
const { mimeOfB64 } = require('../png.js');

const BASE = 'https://generativelanguage.googleapis.com/v1beta/';

const headers = apiKey => ({ 'x-goog-api-key': apiKey, 'Content-Type': 'application/json' });

const modelName = model => String(model || '').replace(/^\/*(models\/)?/, '');

/** Рівень якості панелі → thinking_level. medium — типове, не шлемо. */
const THINKING = { low: 'minimal', high: 'high', xhigh: 'high', max: 'high' };

/** Частина input із зображенням. Blob (панель) або { data, mime } (CLI). */
async function imageInput(img, referenceType = null, resolution = null) {
    // ⚠️ Три форми: Blob (захоплення), { data, mime } (CLI) і рядок base64 — так
    // кеш панелі віддає попередній результат для «Уточнити» (виміряно наживо:
    // без цієї гілки «blob.arrayBuffer is not a function»).
    if (typeof img === 'string') img = { data: img, mime: mimeOfB64(img) };
    const data = img.data || await blobToBase64(img);
    const part = { type: 'image', mime_type: img.mime || img.type || 'image/png', data };
    if (referenceType) part.annotations = [{ type: 'image_metadata', reference_type: referenceType }];
    // 'ultra_high' = 2240 токенів (≈$0.003): без нього вхід ~258 токенів і деталі «пливуть»
    if (resolution && referenceType !== 'mask') part.resolution = resolution;
    return part;
}

/**
 * Тіло запиту. Чиста функція (крім base64), щоб тести дивились на форму.
 *
 * @param {object} o
 *   prompt, images[] (перше — основне), mask (Blob|{data}), references[],
 *   aspectRatio, imageSize ('512'|'1K'|'2K'|'4K'|'8K'), background
 *   ('auto'|'opaque'|'transparent'), mimeType ('image/png'|'image/jpeg'),
 *   thinking ('minimal'|'medium'|'high' або рівень якості панелі),
 *   task ('upscale'|'svg_layering'), previousInteractionId, store, search,
 *   inputResolution ('low'|'medium'|'high'|'ultra_high') — для вхідних зображень.
 */
async function buildRequest(o) {
    const input = [];
    const useMask = Boolean(o.mask && o.images && o.images[0]);
    for (let i = 0; i < (o.images || []).length; i++) {
        input.push(await imageInput(o.images[i], useMask && i === 0 ? 'base_image' : null, o.inputResolution));
    }
    if (useMask) input.push(await imageInput(o.mask, 'mask'));
    for (const r of o.references || []) input.push(await imageInput(r, null, o.inputResolution));
    // Збільшення приймає ЛИШЕ зображення: текст → 400 INVALID_ARGUMENT.
    if (o.prompt && o.task !== 'upscale') input.push({ type: 'text', text: o.prompt });

    const body = { model: modelName(o.model), input };
    if (o.previousInteractionId) body.previous_interaction_id = o.previousInteractionId;
    body.store = o.store === undefined ? false : Boolean(o.store);

    const rf = { type: 'image' };
    // Для збільшення формат задавати не можна (400): воно тримає пропорцію входу.
    if (o.aspectRatio && o.task !== 'upscale') rf.aspect_ratio = o.aspectRatio;
    if (o.imageSize) rf.image_size = o.imageSize;
    if (o.background && o.background !== 'auto') rf.background = o.background;
    // Прозорість — лише PNG (JPEG → 400); для шарів PNG потрібен і фону (шар 0).
    const mime = o.mimeType || (o.background === 'transparent' ? 'image/png' : null);
    if (mime) rf.mime_type = mime;
    body.response_format = rf;

    const gc = {};
    const level = THINKING[o.thinking] || (['minimal', 'medium', 'high'].includes(o.thinking) ? o.thinking : null);
    if (level && level !== 'medium' && o.task !== 'upscale') gc.thinking_level = level;
    if (o.task) gc.image_config = { task: o.task };
    if (Object.keys(gc).length) body.generation_config = gc;
    if (o.search) body.tools = [{ type: 'google_search' }];
    return body;
}

/** Відповідь → усі зображення по порядку (шари: 0 = фон), текст, id, облік. */
function parseResponse(json) {
    const steps = Array.isArray(json && json.steps) ? json.steps : [];
    const images = [];
    const texts = [];
    for (const s of steps) {
        if (s.type !== 'model_output') continue;
        for (const c of s.content || []) {
            if (c.type === 'image' && c.data) images.push({ data: c.data, mime: c.mime_type || 'image/png' });
            else if (c.type === 'text' && c.text) texts.push(c.text);
        }
    }
    return {
        id: json && json.id || null,
        status: json && json.status || null,
        images,
        text: texts.join('\n').trim(),
        usage: normalizeUsage(json && json.usage),
    };
}

/** Облік Interactions → форма, яку розуміє usage.js (та сама, що в generateContent). */
function normalizeUsage(u) {
    if (!u) return null;
    const mod = list => (Array.isArray(list) ? list : []).map(x => ({
        modality: String(x.modality || '').toUpperCase(), tokenCount: x.tokens ?? 0,
    }));
    return {
        input_tokens: u.total_input_tokens ?? null,
        output_tokens: u.total_output_tokens ?? null,
        total_tokens: u.total_tokens ?? null,
        thought_tokens: u.total_thought_tokens ?? null,
        cached_tokens: u.total_cached_tokens ?? null,
        input_tokens_details: mod(u.input_tokens_by_modality),
        output_tokens_details: mod(u.output_tokens_by_modality),
    };
}

/** Модель відповіла без картинки — пояснення з її тексту, а не «щось пішло не так». */
function requireImages(parsed, i18n) {
    if (parsed.images.length) return parsed;
    const said = parsed.text ? `: ${parsed.text.slice(0, 300)}` : '';
    throw new HttpError(0, i18n
        ? i18n.t('provider.googleText', { text: parsed.text.slice(0, 300) || parsed.status || '' })
        : `no image in response (${parsed.status || 'unknown'})${said}`);
}

async function create(apiKey, opts, { signal, timeoutMs = 300000 } = {}) {
    const body = await buildRequest(opts);
    const json = await request(`${BASE}interactions`, {
        method: 'POST', headers: headers(apiKey), body: JSON.stringify(body), signal, timeoutMs,
    });
    return parseResponse(json);
}

/**
 * Стерти збережену розмову (store:true). Помилки ковтаємо: стирання — прибирання,
 * а не умова роботи; порожнє тіло відповіді DELETE теж не помилка.
 */
async function remove(apiKey, id) {
    if (!apiKey || !id) return false;
    try {
        await request(`${BASE}interactions/${encodeURIComponent(id)}`, {
            method: 'DELETE', headers: headers(apiKey), timeoutMs: 20000,
        });
        return true;
    } catch (e) {
        if (e && e.status === 200) return true;
        console.warn('[google] розмову не стерто:', e && e.message);
        return false;
    }
}

module.exports = { BASE, buildRequest, parseResponse, normalizeUsage, requireImages, create, remove, THINKING };
