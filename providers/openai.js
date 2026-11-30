/* ============================================================================
 *  providers/openai.js — провайдер OpenAI (gpt-image-*).
 *
 *  Викинуто проти старого openAiSdk.js:
 *    • generateImageWithContext + увесь шлях /v1/responses — імпортувався, але
 *      не викликався НІДЕ (rg давав одне попадання — сам import). Повернувся
 *      2026-09-09 як `refine` — уже з викликом і з єдиною причиною існувати:
 *      пам'ять про попередній кадр, якої images/edits не має принципово.
 *    • refinePrompt, generateChat — мертві фічі, які користувач не використовує
 *    • OPENAI_IMAGE2_SIZES / OPENAI_IMAGE1_SIZES — декларації, що нічого
 *      не валідували; тепер обмеження живуть у caps і споживаються geometry.js
 *
 *  Ключове: gpt-image-2 приймає ДОВІЛЬНИЙ розмір (кратний 16, edge ≤3840,
 *  ratio ≤3:1, сума пікселів 655 360…8 294 400). Тому просимо рівно розмір
 *  виділення — і ресемпл при вставці стає косметичним замість масштабування
 *  всього кадру. Старий код сам відмовлявся це робити: поріг «≥1 MP» був
 *  хибний, а на quality=high preferLarge свідомо брав найбільший кандидат.
 * ========================================================================== */

const { buildMultipart, blobToBase64, request, requestStream, withRetry, HttpError } = require('./http.js');
const openAiI18n = require('../i18n.js');
const { mimeOfB64 } = require('../png.js');

const BASE = 'https://api.openai.com/v1/';
const PARTIAL_IMAGES = 3;

/**
 * Формат відповіді. НЕ налаштування — несуча конструкція.
 *
 * ⚠️ Точна вставка тримається на тому, що place.js вписує в отриманий файл
 * чанк pHYs (png.setPngResolution) з роздільністю документа: без нього
 * placeEvent вважає растр 72 ppi і Smart Object приїжджає іншого розміру.
 *   • WebP поля роздільності НЕ МАЄ ВЗАГАЛІ — там цієї опори не існує;
 *   • JPEG має JFIF density, але це окремий записувач плюс парсер SOF замість
 *     readPngSize, тобто другий формат наскрізь: place.js, кеш, прев'ю.
 * Тому webp/jpeg тут не «ще одне значення в списку», а окрема робота. Поки її
 * нема — формат один, і гейт у test/platform.test.js стереже цю зв'язку.
 */
const OUTPUT_FORMAT = 'png';

/* ── Можливості моделей ────────────────────────────────────────────────────── *
 * ⚠️ caps — ЄДИНА декларація того, що модель уміє. Її читають geometry.js
 * (розмір запиту), main.js (які кнопки якості малювати) і editImage нижче (які
 * поля класти в multipart). Раніше частина цього знання жила рядковими
 * винятками на кшталт `if (model !== 'gpt-image-2')`, і кожна нова модель
 * вимагала правок у чотирьох файлах. Тепер нова модель — це один рядок MODELS.
 * ────────────────────────────────────────────────────────────────────────── */

/**
 * Геометричні можливості — читає geometry.js, не хардкодить сам.
 *
 * `stablePx` — межа, вище якої документація OpenAI називає результат
 * експериментальним (понад 2560×1440). Запит проходить, але саме тут і
 * найдорожче, і найменш передбачувано, тому картка плану про це попереджає.
 */
const ARBITRARY = {
    arbitrary: true, step: 16, maxEdge: 3840,
    minPx: 655360, maxPx: 8294400, maxRatio: 3,
    stablePx: 2560 * 1440,
};
const FIXED = {
    arbitrary: false,
    sizes: ['1024x1024', '1536x1024', '1024x1536'],
};

/**
 * Рівні якості. Порядок = зростання витрат; UI малює саме в ньому.
 * ⚠️ xhigh і max приймає ЛИШЕ gpt-image-2.5. Надіслати їх старій моделі — це
 * HTTP 400, тому список обов'язково їде разом із моделлю, а не глобально.
 */
const Q_CLASSIC  = ['low', 'medium', 'high', 'auto'];
const Q_EXTENDED = ['low', 'medium', 'high', 'xhigh', 'max', 'auto'];

const caps = (geometry, extra) => ({ ...geometry, ...extra });

/**
 * `inputFidelity` — чи класти в запит `input_fidelity: high`.
 * gpt-image-2 і 2.5 обробляють вхід на високій точності самі, а параметр їм
 * невідомий і валить запит. Старі моделі без нього гірше тримають вхідні
 * пікселі, тому там він потрібен.
 */
/*
 * `hintKey` — ключ i18n, який main.js кладе в title пікера. Самі назви
 * «Sunburst» і «Flare» нічого не кажуть про різницю, а перекладати їх не можна:
 * це офіційні ідентифікатори, які користувач бачить у панелі OpenAI.
 */
const MODELS = [
    // 2.6 (2026-11-04): xhigh/max документація називає лише для 2.5. Невідомий
    // рівень = HTTP 400 після того, як людина вже чекала, тому до живого виміру
    // (verify/check-models.sh --paid) 2.6 отримує класичні рівні.
    { id: 'gpt-image-2.6-sunburst', label: 'GPT Image 2.6 Sunburst', hintKey: 'model.sunburst26',
      caps: caps(ARBITRARY, { qualities: Q_CLASSIC, inputFidelity: false, markup: true }) },
    { id: 'gpt-image-2.6-flare',    label: 'GPT Image 2.6 Flare',    hintKey: 'model.flare26',
      caps: caps(ARBITRARY, { qualities: Q_CLASSIC, inputFidelity: false, markup: true }) },
    { id: 'gpt-image-2.5-sunburst', label: 'GPT Image 2.5 Sunburst', hintKey: 'model.sunburst',
      caps: caps(ARBITRARY, { qualities: Q_EXTENDED, inputFidelity: false, markup: true }) },
    { id: 'gpt-image-2.5-flare',    label: 'GPT Image 2.5 Flare',    hintKey: 'model.flare',
      caps: caps(ARBITRARY, { qualities: Q_EXTENDED, inputFidelity: false, markup: true }) },
    { id: 'gpt-image-2',            label: 'GPT Image 2',
      caps: caps(ARBITRARY, { qualities: Q_CLASSIC,  inputFidelity: false }) },
    { id: 'gpt-image-1.5',          label: 'GPT Image 1.5',
      caps: caps(FIXED,     { qualities: Q_CLASSIC,  inputFidelity: true }) },
    { id: 'gpt-image-1',            label: 'GPT Image 1',
      caps: caps(FIXED,     { qualities: Q_CLASSIC,  inputFidelity: true }) },
    { id: 'gpt-image-1-mini',       label: 'GPT Image 1 mini',
      caps: caps(FIXED,     { qualities: Q_CLASSIC,  inputFidelity: true }) },
];

/** Незнайома модель: найобережніші припущення, а не найзручніші. */
const UNKNOWN_CAPS = caps(FIXED, { qualities: Q_CLASSIC, inputFidelity: false });

/**
 * Моделі, які OpenAI вимикає. Звірено 2026-10-12 зі сторінкою
 * developers.openai.com/api/docs/deprecations (заміна там — «sunburst або flare»).
 *
 * ⚠️ Фільтр ЗА ДАТОЮ, а не просте викреслення з MODELS, — і це навмисно.
 * Реліз лишається в користувачів місяцями: викреслена зараз 1-mini зникла б на
 * сім тижнів раніше, ніж перестала працювати, а невикреслена 1.5 після 1 грудня
 * давала б помилку до наступного релізу. Дата ховає модель рівно тоді, коли
 * OpenAI її вимикає, — без нового релізу.
 *
 * `replacement` — куди перейде збережений вибір. Не list[0]: mini — найдешевша
 * лінійка, і її користувач має опинитися на малій Flare, а не на базовій моделі.
 * chatgpt-image-latest у MODELS свідомо немає (лише фіксовані розміри, рухома
 * ціль); вона тут, щоб її не додали назад до вимкнення.
 */
const RETIRED = new Map([
    // Звірено 2026-11-30 з developers.openai.com/api/docs/deprecations:
    // заміною там тепер названо 2.6 (sunburst або flare), а не 2.5.
    ['gpt-image-1',          { shutdown: '2026-10-23', replacement: 'gpt-image-2.6-sunburst' }],
    ['gpt-image-1.5',        { shutdown: '2026-12-01', replacement: 'gpt-image-2.6-sunburst' }],
    ['gpt-image-1-mini',     { shutdown: '2026-12-01', replacement: 'gpt-image-2.6-flare' }],
    ['chatgpt-image-latest', { shutdown: '2026-12-01', replacement: 'gpt-image-2.6-sunburst' }],
    ['gpt-image-2',          { shutdown: '2027-02-10', replacement: 'gpt-image-2.6-sunburst' }],
]);

/** Дата вимкнення й заміна, або null для моделі без оголошеного вимкнення. */
function retirement(modelId) {
    return RETIRED.get(modelId) || null;
}

/**
 * Модель уже вимкнена? Межа — початок дня вимкнення за UTC: година вимкнення
 * не оголошена, і краще сховати модель на кілька годин раніше, ніж віддати
 * помилку замість картинки.
 */
function isRetired(modelId, now = Date.now()) {
    const r = RETIRED.get(modelId);
    return Boolean(r) && now >= Date.parse(`${r.shutdown}T00:00:00Z`);
}

function authHeader(apiKey) {
    // ключ ніде не логуємо — навіть частково
    return { Authorization: `Bearer ${apiKey}` };
}

/**
 * Перелік моделей.
 *
 * CAPS СТАТИЧНІ І ЛИШАЮТЬСЯ ТАКИМИ: /v1/models віддає сотні записів, у яких
 * немає ні розмірів, ні рівнів якості, а вгадувати їх за назвою — гадання.
 * Нову модель усе одно треба вписати в MODELS разом із caps.
 *
 * ⚠️ І КАТАЛОГ /v1/models ТУТ НЕ ПИТАЄМО — ЦЕ ВИСНОВОК З ВИМІРУ (2026-09-09).
 * Того дня тут побували дві версії перевірки доступності: спершу фільтр (чого
 * немає в каталозі — прибрати з пікера), потім помʼякшена позначка `listed`.
 * Обидві прибрані, бо проба самого ендпоінта генерації показала, що
 * gpt-image-2.5-sunburst і -flare ПРАЦЮЮТЬ на ключі, якого немає в каталозі.
 * Фільтр сховав би дві робочі моделі; позначка попереджала б про вигадану
 * проблему. /v1/models відповідає на питання «що OpenAI перелічує», а не «що
 * цьому ключу дозволено» — це різні речі, і друге питання має рівно одну
 * авторитетну адресу: той ендпоінт, яким ти справді користуєшся.
 *
 * Що лишилось замість перевірки: explainModelError() нижче робить справжню
 * відмову зрозумілою. Діагностика доступу — verify/check-models.sh, крок 2
 * (безкоштовна проба з контролями).
 *
 * @param {string|null} _apiKey — не використовується; параметр є заради
 *        єдиного інтерфейсу з google.js, де ListModels справді залежить
 *        від ключа і є там джерелом правди.
 */
async function models(_apiKey) {
    return availableModels(Date.now());
}

/**
 * Перелік на момент `now`: вимкнені відкинуто, а ті, що ще працюють, але мають
 * дату вимкнення, отримують підказку в пікері — інакше користувач дізнався б
 * про вимкнення лише з того, що модель сама змінилась.
 */
function availableModels(now) {
    return MODELS.filter(m => !isRetired(m.id, now)).map(m => {
        const r = retirement(m.id);
        if (!r) return { ...m };
        const next = MODELS.find(x => x.id === r.replacement);
        return {
            ...m,
            hintKey: 'model.retiring',
            hintParams: { date: r.shutdown, replacement: next ? next.label : r.replacement },
        };
    });
}

/**
 * Перетворює «404 model_not_found» на пояснення українською/англійською.
 *
 * ⚠️ Друга половина рішення «не ховати, а пояснювати» (2026-09-09). Прибрати
 * модель із пікера легко — але тоді разом із пунктом зникає й причина, і
 * користувач не має ЖОДНОГО способу дізнатись, що сталося. Тому пункт лишаємо,
 * а натомість зобовʼязані зробити відмову зрозумілою: ID правильний, модель
 * існує, бракує саме доступу для цього ключа.
 *
 * Чужі помилки повертаються тим самим обʼєктом — і це перевіряє тест: обгортка,
 * що «на всяк випадок» переписує все підряд, ховає справжню причину так само
 * надійно, як прибраний пункт пікера.
 */
function explainModelError(e, model, now = Date.now()) {
    if (!e || e.status !== 404) return e;
    const looksLikeModel = e.code === 'model_not_found'
        || /does not exist or you do not have access/i.test(e.message || '');
    if (!looksLikeModel) return e;
    // Панель, відкрита ДО дня вимкнення, тримає стару модель до перезапуску:
    // список перечитується лише на старті. Тоді «бракує доступу» — неправда.
    const r = isRetired(model, now) ? retirement(model) : null;
    const replacement = r && (MODELS.find(x => x.id === r.replacement) || {}).label;
    const out = new HttpError(404, r
        ? openAiI18n.t('error.modelRetired', { model, date: r.shutdown, replacement: replacement || r.replacement })
        : openAiI18n.t('error.modelNotOpen', { model }));
    out.code = 'model_not_found';
    return out;
}

function capsFor(modelId) {
    const m = MODELS.find(x => x.id === modelId);
    return m ? m.caps : UNKNOWN_CAPS;
}

/** Витягує base64 PNG із відповіді, або кидає читабельну помилку. */
function extractImages(json, n) {
    if (!json || !Array.isArray(json.data)) {
        throw new HttpError(0, openAiI18n.t('provider.openaiNoData'));
    }
    const out = [];
    for (const item of json.data) {
        if (item && typeof item.b64_json === 'string') out.push(item.b64_json);
        else if (item && item.url) {
            throw new HttpError(0, openAiI18n.t('provider.openaiUrl'));
        }
    }
    if (!out.length) {
        const refusal = json.data[0]?.revised_prompt ? openAiI18n.t('provider.openaiRewritten') : '';
        throw new HttpError(0, openAiI18n.t('provider.openaiNoImages', { refusal }));
    }
    return out.slice(0, n);
}

const blobName = (blob, i) => {
    const t = (blob && blob.type) || 'image/png';
    const ext = t.includes('jpeg') ? 'jpg' : t.includes('webp') ? 'webp' : 'png';
    return { filename: `img${i}.${ext}`, contentType: t };
};

/**
 * Спільний читач SSE для /images/edits і /images/generations.
 * OpenAI віддає до трьох partial-подій, потім одну completed-подію.
 */
async function readImageStream({ url, headers, body, signal, onPartial,
                                 partialType, completedType }) {
    let done = null;
    const last = await requestStream(url, { method: 'POST', headers, body, signal }, ev => {
        if (!ev || !ev.type) return;
        if (ev.type === partialType && ev.b64_json) {
            onPartial(ev.b64_json, ev.partial_image_index);
        } else if (ev.type === completedType) {
            done = ev;
        } else if (ev.type === 'error' || ev.error) {
            throw new HttpError(0, ev.error?.message || openAiI18n.t('provider.openaiStreamError'));
        }
    });
    const fin = done || last;
    if (!fin || fin.type !== completedType || !fin.b64_json) {
        throw new HttpError(0, openAiI18n.t('provider.openaiStreamIncomplete'));
    }
    return { images: [fin.b64_json], usage: fin.usage || null };
}

/**
 * Редагування наявних пікселів — основний шлях плагіна.
 *
 * imageBlob — захоплена область (PNG без втрат або JPEG, див. capture.js).
 * references — додаткові зображення-референси; API приймає масив `image[]`
 * (задокументований приклад — кошик подарунків із чотирьох файлів). Маска
 * застосовується до ПЕРШОГО зображення, тому наша область іде першою.
 * onPartial — якщо задано, просимо stream:true і віддаємо проміжні кадри
 * (події `image_edit.partial_image`).
 */
async function editImage({ apiKey, model, prompt, imageBlob, maskBlob, references,
                          plan, background, signal, onPartial }) {
    const modelCaps = capsFor(model);
    const fields = [
        { name: 'model',  data: model },
        { name: 'prompt', data: prompt },
        { name: 'output_format', data: OUTPUT_FORMAT },
    ];

    const imgs = [imageBlob].concat(references || []).filter(Boolean);
    if (imgs.length === 1) {
        const meta = blobName(imgs[0], 0);
        fields.push({ name: 'image', data: imgs[0], ...meta });
    } else {
        // масив лишаємо лише коли він справді потрібен: одиночний `image`
        // працює давно й перевірено, а `image[]` — новіша форма
        imgs.forEach((b, i) => fields.push({ name: 'image[]', data: b, ...blobName(b, i) }));
    }

    if (plan.size)  fields.push({ name: 'size', data: plan.size });
    if (plan.quality && plan.quality !== 'auto') {
        fields.push({ name: 'quality', data: plan.quality });
    }
    if (maskBlob) {
        fields.push({ name: 'mask', data: maskBlob, filename: 'mask.png', contentType: 'image/png' });
    }
    if (background) fields.push({ name: 'background', data: background });
    // input_fidelity знають лише моделі покоління 1.x. gpt-image-2 і 2.5 і так
    // тримають вхід на високій точності, а сам параметр їм невідомий і валить
    // запит — тому рішення живе в caps моделі, а не в перевірці її назви.
    if (modelCaps.inputFidelity) {
        fields.push({ name: 'input_fidelity', data: 'high' });
    }
    if (onPartial) {
        fields.push({ name: 'stream', data: 'true' });
        // За замовчуванням partial_images=0: сервер тоді надсилає лише completed.
        fields.push({ name: 'partial_images', data: String(PARTIAL_IMAGES) });
    }

    const { body, contentType } = await buildMultipart(fields);
    const headers = { ...authHeader(apiKey), 'Content-Type': contentType };
    const url = `${BASE}images/edits`;

    if (onPartial) {
        return readImageStream({
            url, headers, body, signal, onPartial,
            partialType: 'image_edit.partial_image',
            completedType: 'image_edit.completed',
        });
    }

    const json = await request(url, { method: 'POST', headers, body, signal });
    return { images: extractImages(json, 1), usage: json.usage || null };
}

/* ── Позначки (markup): JSON-форма /v1/images/edits ────────────────────────── *
 * OpenAI (2026-11): `markup` — прозорий PNG поверх ПЕРШОГО зображення, де
 * людина намалювала, що й де змінити. Довідник API описує його лише в
 * JSON-тілі: `markup: { image_url | file_id }`, зображення — `images: [{…}]`.
 * Тому з позначками запит іде JSON, а не multipart, і картинки — data URL.
 *
 * Обмеження з довідника:
 *   • markup мусить мати ТОЙ САМИЙ розмір, що й перше зображення, і містити
 *     прозорі пікселі (обидва гарантує capture.composeMarkupRgba);
 *   • разом із `mask` не можна — тому run.js маску тоді не будує;
 *   • data URL ≤ 20 971 520 символів.
 * Що 2.6 приймає markup, довідник прямо не каже (пише «GPT Image 2.5»); анонс
 * 2.6 від OpenAI позначки згадує. Живий запит — verify/check-models.sh.
 * ────────────────────────────────────────────────────────────────────────── */

const DATA_URL_MAX = 20971520;

const dataUrl = (b64, mime) => `data:${mime};base64,${b64}`;

/** Тіло JSON-запиту з позначками. Чисте: на вході вже base64, тому тест без мережі. */
function markupEditPayload({ model, prompt, images, markup, plan, background, stream }) {
    for (const u of images.concat(markup)) {
        if (u.length > DATA_URL_MAX) {
            throw new HttpError(0, openAiI18n.t('provider.openaiTooLarge', {
                mb: (u.length / 1048576).toFixed(1),
            }));
        }
    }
    const payload = {
        model, prompt,
        images: images.map(image_url => ({ image_url })),
        markup: { image_url: markup },
        output_format: OUTPUT_FORMAT,
    };
    if (plan && plan.size) payload.size = plan.size;
    if (plan && plan.quality && plan.quality !== 'auto') payload.quality = plan.quality;
    if (background) payload.background = background;
    if (stream) {
        payload.stream = true;
        payload.partial_images = PARTIAL_IMAGES;
    }
    return payload;
}

async function editWithMarkup({ apiKey, model, prompt, imageBlob, markupBlob, references,
                                plan, background, signal, onPartial }) {
    const blobs = [imageBlob].concat(references || []).filter(Boolean);
    const images = [];
    for (const b of blobs) images.push(dataUrl(await blobToBase64(b), b.type || 'image/png'));
    const markup = dataUrl(await blobToBase64(markupBlob), 'image/png');

    const body = JSON.stringify(markupEditPayload({
        model, prompt, images, markup, plan, background, stream: !!onPartial,
    }));
    const headers = { ...authHeader(apiKey), 'Content-Type': 'application/json' };
    const url = `${BASE}images/edits`;
    if (onPartial) {
        return readImageStream({
            url, headers, body, signal, onPartial,
            partialType: 'image_edit.partial_image',
            completedType: 'image_edit.completed',
        });
    }
    const json = await request(url, { method: 'POST', headers, body, signal });
    return { images: extractImages(json, 1), usage: json.usage || null };
}

/* ── Уточнення: /v1/responses з інструментом image_generation ──────────────── *
 * ⚠️ НЕ заміна images/edits, а доповнення. Головний шлях лишається головним: він
 * знає наші моделі поіменно, розширені рівні якості (xhigh/max) і дає usage, з
 * якого рахується точна ціна. Responses додає рівно одне, чого images/edits не
 * вміє принципово — ПАМ'ЯТЬ ПРО ПОПЕРЕДНІЙ КАДР: «а тепер тінь м'якшу» модель
 * тлумачить відносно власного минулого наміру, а не з голих пікселів.
 *
 * Ланцюг починається ліниво, і це навмисно: звичайна генерація не змінює
 * маршрут і не змінює ціну. Перше «Уточнити» відкриває розмову вже готовим
 * результатом як input_image — data-URI, повз Files API. Маска тут не потрібна:
 * уточнюємо цілу згенеровану плитку, а до документа вона повертається крізь ту
 * саму маску шару, що й завжди. З другого ходу передаємо лише id виклику.
 * ────────────────────────────────────────────────────────────────────────── */

/**
 * Модель-господар: image_generation — інструмент, а не модель, і /v1/responses
 * вимагає в полі `model` саме чат-модель. Це протокольна константа, як BASE.
 */
const RESPONSES_HOST = 'gpt-5.6';

/**
 * Поля інструмента. `model` задокументовано не було, тому воно тут опційне:
 * див. rejectsToolModel — перевіряємо на живому API, а не здогадкою.
 */
function refineTool({ plan, model, withModel, partials }) {
    // Формат просимо явно: у Responses він за замовчуванням не png, а вставка
    // без pHYs розсипається — див. OUTPUT_FORMAT.
    const tool = { type: 'image_generation', output_format: OUTPUT_FORMAT };
    if (withModel) tool.model = model;
    if (plan && plan.size) tool.size = plan.size;
    if (plan && plan.quality && plan.quality !== 'auto') tool.quality = plan.quality;
    if (partials) tool.partial_images = PARTIAL_IMAGES;
    return tool;
}

/**
 * ⚠️ ХІД ≥2 ЙДЕ previous_response_id, А НЕ ЗІБРАНИМ РУКАМИ input — І ЦЕ ВИМІР,
 * А НЕ СМАК. Приклад із документації подає назад сам `image_generation_call`
 * за id. З міркувальною моделлю-господарем це 400 (виміряно 2026-09-09):
 *   Item 'ig_…' of type 'image_generation_call' was provided without its
 *   required 'reasoning' item: 'rs_…'
 * Вихідні елементи утворюють граф (reasoning → image_generation_call), і вузол
 * не можна вставити назад без батька. previous_response_id для того й існує:
 * ланцюг тягне сервер, а клієнт не моделює чужу структуру.
 */
function refineInput({ prompt, previousResponseId, previousImage }) {
    const content = [{ type: 'input_text', text: prompt }];
    if (!previousResponseId) {
        // Перший хід: посилатись нема на що, тому даємо пікселі попереднього
        // результату — саме вони і є предметом уточнення.
        content.push({
            type: 'input_image',
            // кешований кадр міг прийти від Gemini — а той віддає лише JPEG
            image_url: `data:${mimeOfB64(previousImage)};base64,${previousImage}`,
            detail: 'auto',
        });
    }
    return [{ role: 'user', content }];
}

/**
 * Витягує картинку й id відповіді. responseId критичний: без нього наступне
 * «Уточнити» почне ланцюг спочатку й розмова втратить пам'ять. callId лишається
 * заради логу — за ним видно, що інструмент справді малював.
 */
function extractResponseImage(json) {
    const output = json && Array.isArray(json.output) ? json.output : [];
    const call = output.find(o => o && o.type === 'image_generation_call'
                                && typeof o.result === 'string' && o.result);
    if (!call) {
        // Модель могла відповісти текстом замість картинки — показуємо цей
        // текст, бо саме він пояснює відмову.
        const said = output
            .filter(o => o && o.type === 'message')
            .flatMap(o => (o.content || []).map(c => c && c.text).filter(Boolean))
            .join(' ').slice(0, 300);
        throw new HttpError(0, openAiI18n.t('provider.openaiNoImages', { refusal: said }));
    }
    return {
        images: [call.result],
        responseId: json.id || null,
        callId: call.id || null,
        usage: json.usage || null,
    };
}

/** SSE Responses має власні імена подій — форма b64 інша, ніж у images/*. */
async function readResponsesStream({ url, headers, body, signal, onPartial }) {
    let done = null;
    const last = await requestStream(url, { method: 'POST', headers, body, signal }, ev => {
        if (!ev || !ev.type) return;
        if (ev.type === 'response.image_generation_call.partial_image' && ev.partial_image_b64) {
            onPartial(ev.partial_image_b64, ev.partial_image_index);
        } else if (ev.type === 'response.completed' && ev.response) {
            done = ev.response;
        } else if (ev.type === 'error' || ev.error) {
            throw new HttpError(0, ev.error?.message || openAiI18n.t('provider.openaiStreamError'));
        }
    });
    const fin = done || (last && last.response);
    if (!fin) throw new HttpError(0, openAiI18n.t('provider.openaiStreamIncomplete'));
    return extractResponseImage(fin);
}

/**
 * Відмова саме через поле `model` в інструменті — єдиний випадок, коли є що
 * зробити далі. Формулювання навмисно вузьке: «model not found» для
 * моделі-господаря сюди потрапити НЕ повинно, інакше ми б мовчки підмінили
 * зрозумілу помилку другим таким самим запитом.
 */
function rejectsToolModel(e) {
    if (!e || e.status !== 400) return false;
    const msg = String(e.message || '');
    return /tools\[\d+\]\.model/.test(msg)
        || (/unknown|unsupported|unrecognized|not permitted/i.test(msg) && /\bmodel\b/i.test(msg));
}

/**
 * Уточнення попереднього результату.
 * @returns {{images:string[], callId:string|null, usage:object|null}}
 */
async function refine({ apiKey, model, prompt, previousResponseId, previousImage,
                        plan, signal, onPartial, onProgress }) {
    if (!apiKey) throw new Error(openAiI18n.t('provider.noKey', { provider: 'OpenAI' }));
    if (!prompt || !prompt.trim()) throw new Error(openAiI18n.t('provider.emptyPrompt'));
    if (!previousResponseId && !previousImage) throw new Error(openAiI18n.t('provider.refineNoSource'));

    const url = `${BASE}responses`;
    const headers = { ...authHeader(apiKey), 'Content-Type': 'application/json' };
    const input = refineInput({ prompt, previousResponseId, previousImage });

    const send = withModel => {
        const payload = {
            model: RESPONSES_HOST,
            input,
            tools: [refineTool({ plan, model, withModel, partials: !!onPartial })],
        };
        if (previousResponseId) payload.previous_response_id = previousResponseId;
        if (onPartial) payload.stream = true;
        const body = JSON.stringify(payload);
        return onPartial
            ? readResponsesStream({ url, headers, body, signal, onPartial })
            : request(url, { method: 'POST', headers, body, signal }).then(extractResponseImage);
    };

    if (onProgress) onProgress(openAiI18n.t('provider.refining'));
    // Без цього рядка неможливо відрізнити перший хід від продовження розмови.
    console.log(`[openai] responses/${RESPONSES_HOST} + image_generation, ` +
                (previousResponseId ? `продовження (${previousResponseId})` : 'перший хід (з пікселями)'));

    let res;
    try {
        res = await withRetry(() => send(true), { signal });
    } catch (e) {
        if (!rejectsToolModel(e)) throw explainModelError(e, model);
        console.warn('[openai] інструмент не приймає model — уточнюю моделлю API за замовчуванням');
        res = await withRetry(() => send(false), { signal });
    }
    if (onProgress) onProgress(openAiI18n.t('provider.done'));
    return res;
}

/** Генерація з нуля — коли пікселі свідомо ігноруються. */
async function generateFresh({ apiKey, model, prompt, plan, background, signal, onPartial }) {
    const payload = { model, prompt, n: 1, output_format: OUTPUT_FORMAT };
    if (plan.size) payload.size = plan.size;
    if (plan.quality && plan.quality !== 'auto') payload.quality = plan.quality;
    if (background) payload.background = background;

    if (onPartial) {
        payload.stream = true;
        payload.partial_images = PARTIAL_IMAGES;
    }

    const url = `${BASE}images/generations`;
    const headers = { ...authHeader(apiKey), 'Content-Type': 'application/json' };
    const body = JSON.stringify(payload);

    if (onPartial) {
        return readImageStream({
            url, headers, body, signal, onPartial,
            partialType: 'image_generation.partial_image',
            completedType: 'image_generation.completed',
        });
    }

    const json = await request(url, {
        method: 'POST',
        headers,
        body,
        signal,
    });
    return { images: extractImages(json, 1), usage: json.usage || null };
}

/**
 * Єдиний вихід контракту: { images: [base64 PNG], usage }.
 * usage приходить від самого API (input_tokens / output_tokens / image_tokens),
 * а usage.js оцінює USD за версіонованою таблицею офіційних тарифів.
 */
async function generate({ apiKey, model, prompt, imageBlob, maskBlob, markupBlob, references,
                          plan, background, ignorePixels, signal, onPartial, onProgress }) {
    if (!apiKey) throw new Error(openAiI18n.t('provider.noKey', { provider: 'OpenAI' }));
    if (!prompt || !prompt.trim()) throw new Error(openAiI18n.t('provider.emptyPrompt'));

    // Запобіжник, а не основний механізм: рівень якості вже узгоджено з моделлю
    // в UI. Але між вибором і запитом користувач міг перемкнути модель, а
    // `xhigh`/`max` знає лише 2.5 — сервер відповів би 400 замість картинки.
    const allowed = capsFor(model).qualities;
    if (plan && plan.quality && allowed && !allowed.includes(plan.quality)) {
        console.warn(`[openai] ${model} не приймає quality=${plan.quality} — прошу без нього`);
        plan = { ...plan, quality: 'auto' };
    }

    if (onProgress) onProgress(openAiI18n.t('provider.generating'));
    const useEdit = imageBlob && !ignorePixels;
    // Позначки — лише там, де модель їх оголосила; інакше запит як раніше.
    const useMarkup = Boolean(useEdit && markupBlob && capsFor(model).markup);
    // «модель не бачить виділену область» діагностується лише цим рядком:
    // без нього неможливо відрізнити редагування від генерації з нуля
    console.log(`[openai] ${useEdit ? 'images/edits' : 'images/generations (БЕЗ пікселів області)'}` +
                `${imageBlob ? `, вхід ${(imageBlob.size / 1024).toFixed(0)} КБ` : ', входу немає'}` +
                `${useEdit && maskBlob && !useMarkup ? ', маска є' : ''}` +
                `${useMarkup ? `, позначки ${(markupBlob.size / 1024).toFixed(0)} КБ (JSON)` : ''}` +
                `${ignorePixels ? ', «ігнорувати пікселі» увімкнено' : ''}`);
    let res;
    try {
        res = await withRetry(() => (useMarkup
            ? editWithMarkup({ apiKey, model, prompt, imageBlob, markupBlob, references,
                               plan, background, signal, onPartial })
            : useEdit
            ? editImage({ apiKey, model, prompt, imageBlob, maskBlob, references,
                          plan, background, signal, onPartial })
            : generateFresh({ apiKey, model, prompt, plan, background, signal, onPartial })), { signal });
    } catch (e) {
        // Єдина точка, де відомі й модель, і помилка — тому пояснення саме тут.
        throw explainModelError(e, model);
    }
    if (onProgress) onProgress(openAiI18n.t('provider.done'));
    return res;
}

module.exports = {
    id: 'openai',
    label: 'OpenAI',
    keyName: 'openAiApiKey',
    supportsMask: true,
    supportsReferences: true,
    supportsTransparent: true,
    supportsStream: true,
    // Розмова про попередній кадр — лише в /v1/responses, і лише тут.
    supportsRefine: true,
    keyPage: 'https://platform.openai.com/api-keys',
    models,
    availableModels,
    retirement,
    isRetired,
    RETIRED,
    explainModelError,
    capsFor,
    generate,
    refine,
    RESPONSES_HOST,
    OUTPUT_FORMAT,
    /* Чисті частини маршруту уточнення, відкриті рівно заради тестів: зібрати
       тіло запиту й розібрати відповідь можна без мережі, а саме у формі тіла
       й ховаються помилки, які живий прогін показав би найдорожчим способом. */
    _refineParts: { refineTool, refineInput, extractResponseImage, rejectsToolModel },
    _markupParts: { markupEditPayload, DATA_URL_MAX },
};
