/* ============================================================================
 *  providers/google.js — провайдер Google (Gemini image).
 *
 *  Викинуто проти старого googleAiSdk.js:
 *    • увесь Imagen (imagen-3.0-generate-001 / -fast-) — вимкнений 2026-08-17
 *    • gemini-1.5-pro/flash-latest, gemini-2.0-flash-exp — мертві
 *    • ключ у query-рядку URL (`?key=…`) — це витік у логи проксі й у
 *      діагностику; тепер заголовок x-goog-api-key
 *
 *  Повернуто: generationConfig.imageConfig.{aspectRatio,imageSize}. Коментар у
 *  старому коді «не документоване поле Gemini API, прибрано» — хибний: поле
 *  живе, imageSize пише ВЕЛИКУ «K» ('1K'|'2K'|'4K'). 400-ку в минулому давала
 *  або мала «k», або модель, що тримає лише 1K.
 *
 *  Оскільки форма конфігу в Gemini API рухається (imageConfig → responseFormat),
 *  тут НЕ вгадуємо: пробуємо з конфігом, і при 400 про нього повторюємо без
 *  нього. Краще втратити керування розміром, ніж усю генерацію.
 * ========================================================================== */

const { blobToBase64, request, withRetry, HttpError } = require('./http.js');
const googleI18n = require('../i18n.js');
const interactions = require('./google-interactions.js');

const BASE = 'https://generativelanguage.googleapis.com/v1beta/';

/** Gemini не приймає пікселі — лише співвідношення сторін і рівень розміру. */
const ASPECTS = ['1:1', '2:3', '3:2', '3:4', '4:3', '4:5', '5:4', '9:16', '16:9', '21:9'];

/**
 * `qualities` тут не їде в запит — Gemini рівня якості не приймає взагалі.
 * Але той самий перемикач у панелі обирає imageSize (див. geometry.planRequest),
 * тому список має бути оголошений: main.js малює кнопки з caps, а не з
 * глобальної константи. `xhigh`/`max` — суто OpenAI 2.5, тут їх немає.
 */
const Q_CLASSIC = ['low', 'medium', 'high', 'auto'];

/**
 * Панорамні формати модель-сторінка 2.1 називає прямо (там виправлено
 * артефакти тайлінгу на 2K/4K). Старшим моделям їх не додаємо: якщо API
 * відкине формат, callWithFallback повторить запит уже БЕЗ керування розміром.
 */
const ASPECTS_WIDE = ASPECTS.concat(['1:4', '4:1', '1:8', '8:1']);

const CAPS_PRO   = { arbitrary: false, aspects: ASPECTS, imageSizes: ['1K', '2K', '4K'], qualities: Q_CLASSIC };
const CAPS_FLASH = { arbitrary: false, aspects: ASPECTS, imageSizes: ['1K', '2K'], qualities: Q_CLASSIC };
const CAPS_NB21  = { arbitrary: false, aspects: ASPECTS_WIDE, imageSizes: ['1K', '2K', '4K'], qualities: Q_CLASSIC };
// «only supports 1K resolution» — документація image-generation, 2026-10
const CAPS_LITE  = { arbitrary: false, aspects: ASPECTS, imageSizes: ['1K'], qualities: Q_CLASSIC };

/**
 * Nano Banana 3 (gemini-nano-banana-3, 2026-12-08). Поля `generateContent`
 * перевірено 400-пробами без оплати (2026-12-08): imageConfig.background,
 * imageConfig.task, imageSize '1K'|'2K'|'4K'|'8K'|'<W>x<H>',
 * thinkingConfig.thinkingLevel, Part.imageMetadata.referenceType (MASK /
 * BASE_IMAGE — лише на частинах із зображенням), responseFormat.image.mimeType
 * IMAGE_PNG. Список форматів 1:8…8:1 — дослівно з відповіді API.
 *
 *   exact    — просимо ТОЧНИЙ розмір 'WxH' замість пари формат+рівень.
 *              Межі з документації: ≈512² (0.26 МП) … ≈2048² (4.2 МП), до 8:1;
 *              до ≈1024² оплата як 1K, до ≈2048² — як 2K.
 *   mask     — маска: БІЛЕ = змінити, ЧОРНЕ = лишити (навпаки від OpenAI),
 *              лише PNG того самого розміру, основа непрозора й ≤ 2K.
 *   transparent — background TRANSPARENT, лише з PNG у відповіді.
 *   thinking — рівні якості панелі керують thinkingLevel (minimal/medium/high).
 */
const CAPS_NB3 = {
    arbitrary: false, aspects: ASPECTS_WIDE, imageSizes: ['1K', '2K', '4K'], qualities: Q_CLASSIC,
    exact: { step: 16, minPx: 512 * 512, maxPx: 2048 * 2048, maxEdge: 8192, maxRatio: 8 },
    mask: true, maskMinEdge: 512, maskMaxPx: 2048 * 2048,
    transparent: true,
    thinking: true,
    ultraInput: true,   // mediaResolution ULTRA_HIGH для входу (поле перевірено 400-пробою)
};

/**
 * Порядок — це вибір за замовчуванням: main.js бере list[0], коли збереженої
 * моделі в переліку немає. Тому найновіша рекомендована модель стоїть першою.
 * Підписи збігаються з displayName у ListModels, щоб пункт не перейменовувався,
 * коли перелік приходить із мережі замість вбудованого.
 *
 * gemini-3.1-flash-image (Nano Banana 2): дати вимкнення НЕМАЄ — сторінка
 * deprecations 2026-10-12 пише «No shutdown date announced» і лише радить 2.1
 * як заміну. (До 1.7.1 тут стояло «2026-10-29» — без джерела.) Коли модель
 * колись зникне з ListModels, збережений вибір сам перескочить на list[0], тобто 2.1.
 */
const FALLBACK_MODELS = [
    { id: 'models/gemini-nano-banana-3',        label: 'Nano Banana 3',       caps: CAPS_NB3 },
    { id: 'models/gemini-nano-banana-2.1',      label: 'Nano Banana 2.1',     caps: CAPS_NB21 },
    { id: 'models/gemini-3-pro-image',          label: 'Nano Banana Pro',     caps: CAPS_PRO },
    { id: 'models/gemini-3.1-flash-image',      label: 'Nano Banana 2',       caps: CAPS_FLASH },
    { id: 'models/gemini-3.1-flash-lite-image', label: 'Nano Banana 2 Lite',  caps: CAPS_LITE },
];

/**
 * Вимкнені Google, але ListModels їх ще перелічує (виміряно 2026-10-08).
 * gemini-2.5-flash-image — shutdown 2026-10-02 за сторінкою цін; стояла першою
 * в каталозі, тобто ставала моделлю за замовчуванням для нового ключа.
 * ⚠️ Сторінка deprecations (2026-10-12) для неї пише 2027-03-15 — сторінки Google
 * розходяться. Тримаємось ранішої дати: старша модель, заміна вже в пікері.
 */
const RETIRED = new Set(['models/gemini-2.5-flash-image']);

const authHeaders = apiKey => ({
    'x-goog-api-key': apiKey,          // НЕ в query-рядку — щоб не текло в логи
    'Content-Type': 'application/json',
});

/**
 * Динамічний перелік — корисна ідея зі старого плагіна: моделі Google
 * змінюються швидко, і статичний список старіє. При збої тихо падаємо на
 * FALLBACK_MODELS, бо без переліку UI просто порожній.
 */
async function models(apiKey) {
    if (!apiKey) return FALLBACK_MODELS.map(m => ({ ...m }));
    try {
        const json = await request(`${BASE}models`, { headers: authHeaders(apiKey), timeoutMs: 20000 });
        const found = pickImageModels((json && json.models) || []);
        if (found.length) return found;
    } catch (e) {
        console.warn('[google] перелік моделей не отримано, беремо вбудований:', e.message);
    }
    return FALLBACK_MODELS.map(m => ({ ...m }));
}

/**
 * Відповідь ListModels → пункти пікера. Чиста функція, щоб тест годував її
 * справжнім знімком каталогу без підміни мережі.
 *
 * ⚠️ Ознака «-image» в ID більше не достатня: Nano Banana 2.1 має ID
 * `gemini-nano-banana-2.1` без цього суфікса, і старий фільтр ховав її мовчки.
 */
function pickImageModels(list) {
    const found = [];
    for (const m of list) {
        const name = String(m.name || '');
        const low = name.toLowerCase();
        // лише генератори зображень; Imagen свідомо не беремо — вимкнений
        if (!low.includes('-image') && !low.includes('nano-banana')) continue;
        if (low.includes('imagen')) continue;
        if (RETIRED.has(name)) continue;
        const methods = m.supportedGenerationMethods || m.supported_generation_methods;
        if (Array.isArray(methods) && !methods.includes('generateContent')) continue;
        found.push({
            id: name,
            label: (m.displayName || name.replace(/^models\//, '')),
            caps: capsFor(name),
        });
    }
    // Каталог дублює GA-моделі preview-аліасами з ТІЄЮ САМОЮ назвою
    // (три пункти «Nano Banana Pro»). Розрізнити їх у пікері неможливо — лишаємо GA.
    const gaLabels = new Set(found.filter(m => !isPreview(m.id)).map(m => m.label));
    const unique = found.filter(m => !(isPreview(m.id) && gaLabels.has(m.label)));
    // Відомі — у порядку FALLBACK_MODELS (перша = за замовчуванням), невідомі — за ними.
    const rank = id => {
        const i = FALLBACK_MODELS.findIndex(x => x.id === id);
        return i < 0 ? FALLBACK_MODELS.length : i;
    };
    return unique
        .map((m, i) => ({ m, i }))
        .sort((a, b) => (rank(a.m.id) - rank(b.m.id)) || (a.i - b.i))
        .map(x => x.m);
}

const isPreview = id => /-preview$/i.test(id);

function capsFor(modelId) {
    const id = String(modelId);
    const m = FALLBACK_MODELS.find(x => x.id === id || x.id === `models/${id}`);
    if (m) return m.caps;
    // Невідома модель — найобережніші припущення; 4K лише в Pro-лінійки.
    return id.toLowerCase().includes('-pro-') ? CAPS_PRO : CAPS_FLASH;
}

/**
 * Що робити далі з кожною причиною відмови. Сам код (`OTHER`) нічого не каже
 * людині: Google не пояснює, і без підказки лишалось лише гадати.
 * Причини з довідника Gemini API (BlockReason, FinishReason).
 */
const REFUSAL_HINTS = {
    OTHER: 'provider.googleHintOther',
    PROHIBITED_CONTENT: 'provider.googleHintProhibited',
    SAFETY: 'provider.googleHintSafety',
    IMAGE_SAFETY: 'provider.googleHintSafety',
    IMAGE_PROHIBITED_CONTENT: 'provider.googleHintProhibited',
    BLOCKLIST: 'provider.googleHintProhibited',
    RECITATION: 'provider.googleHintRecitation',
    IMAGE_RECITATION: 'provider.googleHintRecitation',
};

const hintFor = reason => (REFUSAL_HINTS[reason] ? ` ${googleI18n.t(REFUSAL_HINTS[reason])}` : '');

/** Пояснює причину, коли модель нічого не віддала. */
function describeRefusal(json) {
    const fb = json && json.promptFeedback;
    if (fb && fb.blockReason) {
        return googleI18n.t('provider.googleBlocked', {
            reason: `${fb.blockReason}${fb.blockReasonMessage ? ` — ${fb.blockReasonMessage}` : ''}`,
        }) + hintFor(fb.blockReason);
    }
    const cand = json && json.candidates && json.candidates[0];
    if (cand && cand.finishReason && cand.finishReason !== 'STOP') {
        return googleI18n.t('provider.googleFinish', {
            reason: cand.finishReason,
            detail: '',
        }) + hintFor(cand.finishReason);
    }
    // інколи модель відповідає текстом замість картинки — покажемо його
    const parts = (cand && cand.content && cand.content.parts) || [];
    const text = parts.map(p => p.text).filter(Boolean).join(' ').trim();
    if (text) return googleI18n.t('provider.googleText', { text: text.slice(0, 300) });
    return googleI18n.t('provider.googleNoImage');
}

function extractImage(json) {
    const parts = json?.candidates?.[0]?.content?.parts || [];
    for (const p of parts) {
        const inline = p.inline_data || p.inlineData;
        if (inline && inline.data) return inline.data;
    }
    throw new HttpError(0, describeRefusal(json));
}

/** Gemini називає облік інакше, ніж OpenAI — зводимо до однієї форми. */
function normalizeUsage(json) {
    const u = json && (json.usageMetadata || json.usage_metadata);
    if (!u) return null;
    return {
        input_tokens: u.promptTokenCount ?? u.prompt_token_count ?? null,
        output_tokens: u.candidatesTokenCount ?? u.candidates_token_count ?? null,
        total_tokens: u.totalTokenCount ?? u.total_token_count ?? null,
        thought_tokens: u.thoughtsTokenCount ?? u.thoughts_token_count ?? null,
        // Для вартості важливо відрізнити TEXT від IMAGE: у Gemini вони мають
        // різні ставки, а candidatesTokenCount містить обидві модальності.
        input_tokens_details: u.promptTokensDetails ?? u.prompt_tokens_details ?? null,
        output_tokens_details: u.candidatesTokensDetails ?? u.candidates_tokens_details ?? null,
    };
}

/** Рівень якості панелі → thinkingLevel. medium — типове значення API, його не шлемо. */
const THINKING = { low: 'MINIMAL', high: 'HIGH' };

/**
 * ⚠️ Без mediaResolution модель бачить вхід лише ~258 токенами (виміряно в
 * логах сесій обкладинок 2026-12-08) — дрібні обличчя й написи на іконі
 * «плили». ULTRA_HIGH = 2240 токенів ≈ $0.003 за картинку: найдешевший спосіб
 * зробити правку вірною оригіналу. Маску не чіпаємо — вона двоколірна.
 */
const imagePart = async (blob, referenceType, ultra = false) => {
    const part = {
        inline_data: {
            mime_type: blob.type || 'image/png',
            data: await blobToBase64(blob),
        },
    };
    if (referenceType) part.imageMetadata = { referenceType };
    if (ultra && referenceType !== 'MASK') part.mediaResolution = { level: 'MEDIA_RESOLUTION_ULTRA_HIGH' };
    return part;
};

/**
 * Тіло запиту generateContent. Чиста (крім base64) і окрема від транспорту:
 * якщо колись перейдемо на Interactions API, міняється лише цей будівник.
 */
async function buildPayload({ prompt, imageBlob, maskBlob, references, plan, background,
                              quality, caps, withImageConfig = true }) {
    const payload = {
        contents: [{ parts: [{ text: prompt }] }],
        generationConfig: {
            candidateCount: 1,
            responseModalities: ['TEXT', 'IMAGE'],   // без цього картинки не буде
        },
    };
    const gc = payload.generationConfig;
    const ic = {};
    if (withImageConfig) {
        if (plan && plan.aspectRatio) ic.aspectRatio = plan.aspectRatio;
        if (plan && plan.imageSize)   ic.imageSize   = plan.imageSize;
    }
    const transparent = background === 'transparent' && caps && caps.transparent;
    if (transparent) {
        ic.background = 'TRANSPARENT';
        // прозорість можлива лише в PNG; JPEG з TRANSPARENT — HTTP 400
        gc.responseFormat = { image: { mimeType: 'IMAGE_PNG' } };
    }
    if (Object.keys(ic).length) gc.imageConfig = ic;
    if (caps && caps.thinking && THINKING[quality]) {
        gc.thinkingConfig = { thinkingLevel: THINKING[quality] };
    }

    // Порядок важливий: спершу область, яку правимо, потім референси —
    // модель трактує перше зображення як основне.
    const useMask = Boolean(maskBlob && imageBlob && caps && caps.mask);
    const ultra = Boolean(caps && caps.ultraInput);
    if (imageBlob) {
        payload.contents[0].parts.push(await imagePart(imageBlob, useMask ? 'BASE_IMAGE' : null, ultra));
    }
    if (useMask) payload.contents[0].parts.push(await imagePart(maskBlob, 'MASK'));
    for (const blob of (references || []).filter(Boolean)) {
        payload.contents[0].parts.push(await imagePart(blob, null, ultra));
    }
    return { payload, useMask, transparent };
}

async function callOnce({ apiKey, model, signal, ...rest }) {
    const { payload } = await buildPayload({ ...rest, caps: capsFor(model) });
    let path = String(model).replace(/^\/+/, '');
    if (!path.startsWith('models/')) path = 'models/' + path;
    const json = await request(`${BASE}${path}:generateContent`, {
        method: 'POST',
        headers: authHeaders(apiKey),
        body: JSON.stringify(payload),
        signal,
    });
    return { images: [extractImage(json)], usage: normalizeUsage(json) };
}

/**
 * Одна спроба з imageConfig; якщо API його не приймає — повтор без нього.
 * Форма цього конфігу в Gemini рухалась (imageConfig → responseFormat.image),
 * тому не вгадуємо, а деградуємо: краще згенерувати без керування розміром,
 * ніж не згенерувати нічого.
 */
async function callWithFallback(args) {
    try {
        return await callOnce({ ...args, withImageConfig: true });
    } catch (e) {
        if (!isConfigReject(e)) throw e;
        const caps = capsFor(args.model);
        // Точний розмір не прийнято — спершу пробуємо пару формат+рівень тієї ж моделі.
        if (args.plan && args.plan.fallback) {
            console.warn('[google] точний розмір не прийнято — повтор із форматом і рівнем:',
                         JSON.stringify(args.plan.fallback));
            try {
                return await callOnce({ ...args, plan: args.plan.fallback, withImageConfig: true });
            } catch (e2) {
                if (!isConfigReject(e2)) throw e2;
            }
        }
        /* ⚠️ Маску чи прозорий фон мовчки НЕ відкидаємо: без них модель
           перемалювала б усе або дала б непрозоре тло — людина отримала б не те,
           що просила, і заплатила б за це. Краще чесна помилка. */
        if ((args.maskBlob && caps.mask) || (args.background === 'transparent' && caps.transparent)) throw e;
        console.warn('[google] imageConfig не прийнято — повтор без керування розміром');
        return callOnce({ ...args, withImageConfig: false });
    }
}

function isConfigReject(e) {
    const msg = String(e && e.message).toLowerCase();
    return Boolean(e && e.status === 400 &&
        (msg.includes('imageconfig') || msg.includes('image_config') ||
         msg.includes('imagesize') || msg.includes('image_size') ||
         msg.includes('aspectratio') || msg.includes('aspect_ratio') ||
         msg.includes('unknown name')));
}

async function generate({ apiKey, model, prompt, imageBlob, maskBlob, references, plan,
                          background, quality, ignorePixels, signal, onProgress }) {
    if (!apiKey) throw new Error(googleI18n.t('provider.noKey', { provider: 'Google' }));
    if (!prompt || !prompt.trim()) throw new Error(googleI18n.t('provider.emptyPrompt'));

    if (onProgress) onProgress(googleI18n.t('provider.generating'));
    // те саме, що в openai.js: інакше «щось геть не те» не діагностується здалеку
    console.log(`[google] ${imageBlob && !ignorePixels
        ? `область іде в запит, вхід ${(imageBlob.size / 1024).toFixed(0)} КБ`
        : 'БЕЗ пікселів області'}${ignorePixels ? ', «ігнорувати пікселі» увімкнено' : ''}` +
        `${maskBlob && !ignorePixels && capsFor(model).mask ? ', маска є' : ''}` +
        `${background === 'transparent' && capsFor(model).transparent ? ', прозорий фон' : ''}`);
    const res = await withRetry(() => callWithFallback({
        apiKey, model, prompt,
        imageBlob: ignorePixels ? null : imageBlob,
        maskBlob: ignorePixels ? null : maskBlob,
        references, plan, background, quality, signal,
    }), { signal });
    if (onProgress) onProgress(googleI18n.t('provider.done'));
    return res;
}

/**
 * Уточнення попереднього результату — через Interactions API.
 *
 * Перший хід: пікселі останнього результату + репліка, store:true → id розмови.
 * Наступні: лише репліка + previous_interaction_id (так само, як OpenAI з
 * previous_response_id). Без зберігання кожен хід віз би ~4.8 МБ підпису
 * міркувань назад на сервер — див. google-interactions.js.
 *
 * Точного 'WxH' Interactions не приймає — беремо запасну пару формат+рівень.
 */
async function refine({ apiKey, model, prompt, previousResponseId, previousImage, plan,
                        quality, signal, onProgress }) {
    if (!apiKey) throw new Error(googleI18n.t('provider.noKey', { provider: 'Google' }));
    if (!prompt || !prompt.trim()) throw new Error(googleI18n.t('provider.emptyPrompt'));
    if (!previousResponseId && !previousImage) throw new Error(googleI18n.t('provider.refineNoSource'));
    const tierPlan = plan && plan.fallback ? plan.fallback : (plan || {});
    if (onProgress) onProgress(googleI18n.t('provider.refining'));
    console.log(`[google] interactions, ${previousResponseId
        ? `продовження (${previousResponseId})` : 'перший хід (з пікселями)'}`);
    const res = await withRetry(() => interactions.create(apiKey, {
        model, prompt,
        images: previousResponseId ? [] : [previousImage],
        previousInteractionId: previousResponseId || null,
        store: true,
        aspectRatio: tierPlan.aspectRatio || null,
        imageSize: tierPlan.imageSize || null,
        thinking: capsFor(model).thinking ? quality : null,
        inputResolution: capsFor(model).ultraInput ? 'ultra_high' : null,
    }, { signal }), { signal });
    interactions.requireImages(res, googleI18n);
    if (onProgress) onProgress(googleI18n.t('provider.done'));
    return { images: [res.images[0].data], responseId: res.id, usage: res.usage };
}

module.exports = {
    id: 'google',
    label: 'Google Gemini',
    keyName: 'googleApiKey',
    // Маска й прозорий фон — лише в Nano Banana 3 (caps.mask / caps.transparent).
    // Старші моделі маски не мають: область правки вони бачать із того, що ми
    // надсилаємо саме виділену область (плюс контекст навколо). Тому на рівні
    // провайдера — false, а модель вмикає їх своїми caps (див. providers.supports).
    supportsMask: false,
    supportsReferences: true,
    supportsTransparent: false,
    // Пікселі маски: біле = змінити (у OpenAI навпаки — прозоре = змінити).
    maskPolarity: 'white-edit',
    // Проміжні кадри є лише в новому Interactions API (/v1beta/interactions);
    // цей файл ходить у generateContent, тому потоку тут поки немає.
    supportsStream: false,
    // Уточнення — через Interactions API (розмова на сервері Google, як у OpenAI).
    supportsRefine: true,
    keyPage: 'https://aistudio.google.com/apikey',
    models,
    pickImageModels,
    capsFor,
    generate,
    refine,
    forget: (apiKey, id) => interactions.remove(apiKey, id),
    _describeRefusal: describeRefusal,
    _buildPayload: buildPayload,
};
