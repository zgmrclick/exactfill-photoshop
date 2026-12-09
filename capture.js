/* ============================================================================
 *  capture.js — ЄДИНИЙ конвейєр захоплення пікселів. Більше ніде в плагіні
 *  imaging.getPixels не викликається.
 *
 *  Головне правило: ДОКУМЕНТ КОРИСТУВАЧА НЕ ТОРКАЄМО НІКОЛИ.
 *  Старий плагін робив convertMode CMYK→RGB і 16→8 на живому документі, а в
 *  pastePhase ще й повертав назад — необоротно для всього макета: плашка
 *  0/0/0/100 ставала чотириколірним rich black, а сепарацію назад робив робочий
 *  профіль із Color Settings, а не профіль документа. На екрані майже не видно,
 *  вилізає на плівці.
 *
 *  Два шляхи:
 *    RGB / Grayscale / Lab → imaging.getPixels із colorSpace + componentSize.
 *        getPixels документовано КОНВЕРТУЄ («If omitted, then the color space of
 *        the source document is used to convert colors»), а componentSize
 *        (-1|8|16|32) замінює convertMode depth:8 одним полем.
 *    CMYK та решта режимів → через ДУБЛІКАТ документа.
 *        Причина: getPixels/getData() у CMYK ВАЛИТЬ Photoshop (баг-репорт 26.9;
 *        Grayscale/RGB/Lab працюють, Bitmap/Indexed/Multichannel падають
 *        gracefully, CMYK — крашем). Документованого CMYK у imaging немає
 *        взагалі: createImageDataFromBuffer.colorSpace перелічує лише
 *        RGB/Grayscale/Lab.
 * ========================================================================== */

const { app, core, imaging } = require('photoshop');
const { batchPlay } = require('photoshop').action;
const uxpStorage = require('uxp').storage;

const { withPixels } = require('./place.js');
const { buildRectMaskPng, buildShapeMaskPng, encodePng, readPngSize } = require('./png.js');
const { isolateLayerTree, hideMarkupLayers, findMarkupLayer } = require('./layer-tree.js');
const captureI18n = require('./i18n.js');

/** Режими, які imaging API обслуговує безпечно. Решта — через дублікат. */
const SAFE_MODES = ['RGBColorMode', 'grayscaleMode', 'GrayscaleMode', 'labColorMode', 'LabColorMode'];

const isSafeMode = mode => SAFE_MODES.some(m => String(mode).toLowerCase() === m.toLowerCase());

/**
 * Поріг для входу без втрат.
 *
 * Навіщо поріг: JPEG q12 з'їдає дрібний шрифт і контури — модель сумлінно
 * відтворює артефакти, які ми самі й створили. PNG цього не робить. Але наш
 * deflate — fixed-Huffman із RLE лише на distance 1 і rowStride: на однорідній
 * масці це стиснення в сотні разів, на фотографії — майже літерали. Тобто
 * 2000×1500 RGB дасть ~9 МБ і кілька секунд роботи в JS.
 *
 * 2 МП — межа, де це ще швидко. Вище неї PNG пише сам Photoshop через дублікат
 * документа: формат від порогу НЕ залежить, залежить лише виконавець.
 */
const LOSSLESS_MAX_PX = 2_000_000;

/**
 * Складає JPEG із ImageData.
 * encodeImageData вимагає colorSpace === 'RGB', тому 4 компоненти (RGBA) треба
 * звести до 3. Арифметики бітності тут НЕМА свідомо: ми просимо componentSize:8
 * у getPixels, тому старий баг (16→8 через >>8 при діапазоні [0..32768], що
 * давало вдвічі темніше зображення) неможливий за побудовою.
 */
async function imageDataToJpegBlob(imageData) {
    let toEncode = imageData;
    let temp = null;

    if (imageData.components === 4) {
        const src = await imageData.getData();
        const count = imageData.width * imageData.height;
        const rgb = new Uint8Array(count * 3);
        for (let i = 0; i < count; i++) {
            rgb[i * 3]     = src[i * 4];
            rgb[i * 3 + 1] = src[i * 4 + 1];
            rgb[i * 3 + 2] = src[i * 4 + 2];
        }
        temp = await imaging.createImageDataFromBuffer(rgb, {
            width: imageData.width,
            height: imageData.height,
            components: 3,
            componentSize: 8,
            colorSpace: 'RGB',
            chunky: true,
        });
        toEncode = temp;
    }

    try {
        const encoded = await imaging.encodeImageData({ imageData: toEncode });
        const bytes = encoded instanceof Uint8Array ? encoded : Uint8Array.from(encoded);
        return new Blob([bytes], { type: 'image/jpeg' });
    } finally {
        if (temp) { try { temp.dispose(); } catch (e) {} }
    }
}

/**
 * Складає PNG із ImageData нашим кодером — вхід без втрат.
 * Альфу відкидаємо: провайдеру вона не потрібна, а 3 компоненти замість 4 —
 * на чверть менше байтів у deflate.
 */
async function imageDataToPngBlob(imageData) {
    const src = await imageData.getData();
    const w = imageData.width, h = imageData.height;
    const comps = imageData.components;
    let rgb;
    if (comps === 3) {
        rgb = src instanceof Uint8Array ? src : Uint8Array.from(src);
    } else if (comps === 4) {
        const count = w * h;
        rgb = new Uint8Array(count * 3);
        for (let i = 0; i < count; i++) {
            rgb[i * 3]     = src[i * 4];
            rgb[i * 3 + 1] = src[i * 4 + 1];
            rgb[i * 3 + 2] = src[i * 4 + 2];
        }
    } else if (comps === 1) {
        // Grayscale-документ: розгортаємо в RGB, бо провайдери чекають колір
        const count = w * h;
        rgb = new Uint8Array(count * 3);
        for (let i = 0; i < count; i++) {
            const v = src[i];
            rgb[i * 3] = v; rgb[i * 3 + 1] = v; rgb[i * 3 + 2] = v;
        }
    } else {
        throw new Error(captureI18n.t('capture.components', { count: comps }));
    }
    const t0 = Date.now();
    const png = encodePng(rgb, w, h, 3);
    console.log(`[capture] PNG ${w}×${h}: ${(png.length / 1048576).toFixed(2)} МБ ` +
                `за ${Date.now() - t0} мс`);
    return new Blob([png], { type: 'image/png' });
}

/** 16 біт на канал? У UXP bitsPerChannel — і число, і рядок «bitDepth16». */
const is16bit = bpc => /16/.test(String(bpc));

/**
 * Будь-які пікселі getPixels → 8-бітний RGB (3 канали) без альфи.
 *
 * ⚠️ 16 біт у Photoshop — це діапазон 0..32768, а НЕ 0..65535. Старий баг
 * «удвічі темніше» був саме з `>> 8` на цьому діапазоні. Тут ділимо на 32768
 * явно; гейт — test/capture-pixels.test.js.
 * Чиста функція: перевіряється в node.
 */
function toRgb8(raw, comps, max = 255) {
    const count = Math.floor(raw.length / comps);
    const rgb = new Uint8Array(count * 3);
    const k = 255 / max;
    const q = v => {
        const x = Math.round(v * k);
        return x < 0 ? 0 : x > 255 ? 255 : x;
    };
    for (let i = 0; i < count; i++) {
        const si = i * comps;
        if (comps >= 3) {
            rgb[i * 3] = q(raw[si]); rgb[i * 3 + 1] = q(raw[si + 1]); rgb[i * 3 + 2] = q(raw[si + 2]);
        } else {
            const v = q(raw[si]);
            rgb[i * 3] = v; rgb[i * 3 + 1] = v; rgb[i * 3 + 2] = v;
        }
    }
    return rgb;
}

async function rgbToJpegBlob(rgb, width, height) {
    const temp = await imaging.createImageDataFromBuffer(rgb, {
        width, height, components: 3, componentSize: 8, colorSpace: 'RGB', chunky: true,
    });
    try {
        const encoded = await imaging.encodeImageData({ imageData: temp });
        const bytes = encoded instanceof Uint8Array ? encoded : Uint8Array.from(encoded);
        return new Blob([bytes], { type: 'image/jpeg' });
    } finally {
        try { temp.dispose(); } catch (e) {}
    }
}

/**
 * Прямий шлях — без копії документа, тому екран не перемикається.
 *
 * ⚠️ 16-БІТНІ ДОКУМЕНТИ (2026-11-30): componentSize:8 із 16 біт кидає
 * «Code: -1» (регресія з PS 26.3), тому раніше вони ЗАВЖДИ йшли через
 * дублікат — і кожна генерація на мить відкривала нову вкладку: «картинка
 * скаче». Тепер просимо рідні 16 біт і зводимо до 8 самі (toRgb8).
 *
 * outSize — зменшення силами Photoshop (targetSize), а не нашим JS.
 */
async function captureDirect(bounds, useLayerOnly, lossless, { bpc = 8, outSize = null } = {}) {
    const cs = is16bit(bpc) ? 16 : 8;
    const params = {
        sourceBounds: {
            left: bounds.left, top: bounds.top,
            right: bounds.right, bottom: bounds.bottom,
        },
        applyAlpha: false,
        colorSpace: 'RGB',
        // без явного профілю конверсія недетермінована — відомий симптом
        // «black or negative type of image colors»
        colorProfile: 'sRGB IEC61966-2.1',
        componentSize: cs,
    };
    if (outSize) params.targetSize = { width: outSize.w, height: outSize.h };
    if (useLayerOnly) {
        const layer = app.activeDocument.activeLayers[0];
        if (layer) params.layerID = layer.id;
    }
    return withPixels(params, async d => {
        if (outSize && (d.width !== outSize.w || d.height !== outSize.h)) {
            // Вхід і позначки мусять бути одного розміру — інакше OpenAI відмовить.
            throw new Error(`targetSize дав ${d.width}×${d.height}, а просили ${outSize.w}×${outSize.h}`);
        }
        if (cs === 8) return lossless ? imageDataToPngBlob(d) : imageDataToJpegBlob(d);
        const rgb = toRgb8(await d.getData(), d.components, 32768);
        if (!lossless) return rgbToJpegBlob(rgb, d.width, d.height);
        return new Blob([encodePng(rgb, d.width, d.height, 3)], { type: 'image/png' });
    });
}

/**
 * Шлях через дублікат: конвертуємо КОПІЮ, зберігаємо JPEG, копію закриваємо.
 * imaging тут не задіяний узагалі, тому CMYK не має де впасти.
 */
async function captureViaDuplicate(bounds, useLayerOnly, lossless, hideMarkup = false, outSize = null) {
    const doc = app.activeDocument;
    let dup = null;
    let file = null;
    try {
        dup = await doc.duplicate();

        // Позначки для markup їдуть окремим PNG — у сам вхід їм не можна:
        // модель побачила б стрілки як частину зображення й намалювала б їх.
        if (hideMarkup) {
            const n = hideMarkupLayers(dup.layers);
            console.log(`[capture] шарів позначок сховано на копії: ${n}`);
        }

        if (useLayerOnly) {
            // Не видаляємо верхньорівневі шари: активний шар може бути
            // вкладений у групу. Ізолюємо його гілку видимістю на копії.
            const keep = dup.activeLayers[0];
            if (!keep || !isolateLayerTree(dup.layers, keep.id)) {
                throw new Error(captureI18n.t('capture.layerMissing'));
            }
        }

        // ЗАПОБІЖНИК. convertMode без _target діє на АКТИВНИЙ документ. Якщо
        // duplicate() чомусь не зробив копію активною, ми б сконвертували
        // документ користувача — той самий необоротний CMYK→RGB, від якого
        // тікали. Тому перевіряємо явно і краще відмовимось, ніж зіпсуємо макет.
        if (!app.activeDocument || app.activeDocument.id !== dup.id) {
            throw new Error(captureI18n.t('capture.copyInactive'));
        }
        const onDup = [{ _ref: 'document', _id: dup.id }];

        // Спершу режим і бітність, потім кроп: convertMode на меншому полотні
        // дешевший, але кроп ДО конверсії міняє bounds, тому порядок саме такий.
        if (!isSafeMode(dup.mode)) {
            await batchPlay([{
                _obj: 'convertMode',
                _target: onDup,
                to: { _class: 'RGBColorMode' },
                merge: false, flatten: false,
                _options: { dialogOptions: 'dontDisplay' },
            }], {});
        }
        if (dup.bitsPerChannel !== 8) {
            await batchPlay([{ _obj: 'convertMode', _target: onDup, depth: 8,
                _options: { dialogOptions: 'dontDisplay' } }], {});
        }

        await dup.crop({
            left: bounds.left, top: bounds.top,
            right: bounds.right, bottom: bounds.bottom,
        });
        if (outSize) await resizeDup(dup, outSize);

        const folder = await uxpStorage.localFileSystem.getTemporaryFolder();
        // PNG пише сам Photoshop — наш кодер тут не задіяний, тому поріг
        // швидкості на цей шлях не поширюється взагалі.
        if (lossless) {
            file = await folder.createFile(`cap_${Date.now()}.png`, { overwrite: true });
            await dup.saveAs.png(file, { compression: 6, interlaced: false }, true);
            const buf = await file.read({ format: uxpStorage.formats.binary });
            return new Blob([buf], { type: 'image/png' });
        }
        file = await folder.createFile(`cap_${Date.now()}.jpg`, { overwrite: true });
        await dup.saveAs.jpg(file, { quality: 12 }, true);

        const buf = await file.read({ format: uxpStorage.formats.binary });
        return new Blob([buf], { type: 'image/jpeg' });

    } finally {
        if (dup) { try { await dup.closeWithoutSaving(); } catch (e) {
            console.error('[capture] копія документа не закрилась:', e.message);
        } }
        if (file) { try { await file.delete(); } catch (e) {} }
    }
}

/**
 * Захоплює виділену область як JPEG.
 * Викликати ВСЕРЕДИНІ core.executeAsModal.
 *
 * @param {{left,top,right,bottom}} bounds — цілі межі (geometry.integerTarget)
 * @param {boolean} useLayerOnly — лише активний шар замість зведеного
 * @param {boolean} wantLossless — просити PNG замість JPEG. Вище LOSSLESS_MAX_PX
 *        це означає шлях через дублікат, а НЕ мовчазне повернення до JPEG.
 * @param {boolean} requirePng — PNG обов'язковий: у запит іде маска, а OpenAI вимагає
 *        однаковий формат входу й маски. Практично рівносильний wantLossless;
 *        лишається окремим, бо це вимога протоколу, а не побажання користувача.
 * @param {{hideMarkup?: boolean}} [opts] — hideMarkup: сховати шари позначок. Тоді
 *        лише через дублікат: прямий getPixels бере композит, і прибрати з нього
 *        шар без зміни документа користувача нема як.
 * @returns {Promise<{blob:Blob, docMode:string, bpc:number, viaDuplicate:boolean, lossless:boolean}>}
 */
async function captureRegion(bounds, useLayerOnly = false, wantLossless = true,
                             requirePng = false,
                             { hideMarkup = false, outSize = null, hostControl = null } = {}) {
    const doc = app.activeDocument;
    if (!doc) throw new Error(captureI18n.t('capture.noDocument'));

    const docMode = String(doc.mode);
    const bpc = doc.bitsPerChannel;
    const w = bounds.right - bounds.left;
    const h = bounds.bottom - bounds.top;
    if (w < 1 || h < 1) {
        throw new Error(captureI18n.t('capture.emptyArea', { width: w, height: h }));
    }

    const lossless = wantLossless || requirePng;
    /* Поріг стосується лише НАШОГО JS-кодера (fixed-Huffman без справжнього
       deflate): на фотографії 2000×1500 він дає ~9 МБ і кілька секунд у JS.
       Photoshop свій PNG пише сам і жодного порогу не потребує.

       ⚠️ РАНІШЕ ТУТ БУЛА ТИХА ВТРАТА ФУНКЦІЇ: вище порогу галка «вхід без втрат»
       мовчки ставала JPEG — але лише коли маска не потрібна. Тобто той самий
       перемикач працював чи ні залежно від зовсім іншого налаштування (відсотка
       контексту). Тепер поріг не скасовує вибір користувача, а лише перемикає
       ВИКОНАВЦЯ: вище нього PNG пише Photoshop через дублікат документа. */
    const outPx = outSize ? outSize.w * outSize.h : w * h;
    const viaDuplicateOnly = lossless && outPx > LOSSLESS_MAX_PX;
    if (viaDuplicateOnly) {
        console.log(`[capture] ${w}×${h} = ${(outPx / 1e6).toFixed(1)} МП — вище порогу ` +
                    `${LOSSLESS_MAX_PX / 1e6} МП для власного кодера: PNG пише Photoshop ` +
                    'через дублікат документа');
    }

    /* Шари позначок ховаємо на ОРИГІНАЛІ, але під suspendHistory і з відкатом
       (resumeHistory(…, false)): документ повертається точно в той стан, історія
       не отримує запису. Без hostControl такої гарантії нема — тоді копія. */
    const canHide = !hideMarkup || Boolean(hostControl);
    if (!viaDuplicateOnly && canHide && isSafeMode(docMode)) {
        let suspension = null;
        try {
            if (hideMarkup) {
                suspension = await hostControl.suspendHistory({ documentID: doc.id, name: 'ExactFill' });
                const n = hideMarkupLayers(doc.layers);
                console.log(`[capture] шарів позначок тимчасово сховано: ${n} (з відкатом)`);
            }
            const blob = await captureDirect(bounds, useLayerOnly, lossless, { bpc, outSize });
            return { blob, docMode, bpc, viaDuplicate: false, lossless };
        } catch (e) {
            console.warn(`[capture] прямий шлях не вдався (${e.message}) — через дублікат`);
        } finally {
            if (suspension) {
                try { await hostControl.resumeHistory(suspension, false); }
                catch (e) { console.error('[capture] відкат схованих позначок не вдався:', e.message); }
            }
        }
    }

    const blob = await captureViaDuplicate(bounds, useLayerOnly, lossless, hideMarkup, outSize);
    return { blob, docMode, bpc, viaDuplicate: true, lossless };
}

/**
 * Маска для запиту — або null із поясненням, ЧОМУ її нема.
 *
 * ⚠️ ІНВАРІАНТ, ЗАРАДИ ЯКОГО ЦЕ ОКРЕМА ФУНКЦІЯ: маска їде ЛИШЕ разом із
 * PNG-входом. OpenAI вимагає, щоб вхід і маска були одного формату, і
 * розбіжність сервер НЕ відхиляє — він мовчки ігнорує маску, а модель
 * перемальовує весь кадр. Симптом у користувача: «модель не бачить виділення».
 * Тому краще свідомо втратити маску й записати причину, ніж відправити запит,
 * який тихо зробить не те.
 *
 * Раніше це жило рядками всередині onGenerate, і єдиним гейтом був регекс по
 * тексту main.js у platform.test.js. Тепер інваріант перевіряється як функція.
 *
 * @returns {{blob: Blob|null, bytes: number, reason: string}} reason непорожній
 *          рівно тоді, коли маски не буде
 */
/**
 * Форма активного виділення в пікселях кадру ctx: 255 = «змінити тут».
 * Викликати ВСЕРЕДИНІ core.executeAsModal.
 *
 * ⚠️ ЧОМУ ЦЕ МОЖЕ ПОВЕРНУТИ null І ЧОМУ ЦЕ НОРМАЛЬНО. `imaging.getSelection`
 * у CMYK-документі валить Photoshop (той самий SIGSEGV, що й getPixels —
 * див. коментар про imaging вгорі файлу), тому поза RGB/Grayscale/Lab ми до
 * нього не торкаємось узагалі. Немає форми — маска буде прямокутна, тобто
 * рівно та поведінка, що була до 2026-09-09. Деградація, не поломка.
 *
 * @returns {Promise<{data: Uint8Array|null, reason: string}>}
 */
async function selectionShape(ctx, target, docMode) {
    if (!isSafeMode(docMode)) {
        return { data: null, reason: `${docMode}: getSelection поза RGB/Grayscale/Lab не чіпаємо` };
    }
    let res = null;
    try {
        res = await imaging.getSelection({ documentID: app.activeDocument.id });
        const d = res.imageData;

        /* ⚠️ sourceBounds У getSelection НЕ ПРАЦЮЄ ЯК КАДРУВАННЯ (виміряно в
           PS 27.5, 2026-09-09): попросили кадр ctx 1920×391 — повернувся
           растр 1920×340, тобто рівно рамка самого виділення. Тому кадр
           складаємо самі: беремо, що дали, і кладемо у ctx за зсувом. */
        const box = res.sourceBounds || target;
        const bw = box.right - box.left, bh = box.bottom - box.top;
        if (d.width !== bw || d.height !== bh) {
            return { data: null, reason: `віддав ${d.width}×${d.height}, а рамка ${bw}×${bh}` };
        }

        const raw = await d.getData();
        const comps = d.components || 1;
        const out = new Uint8Array(ctx.w * ctx.h);   // 0 = «зберегти», поза виділенням
        const dx = box.left - ctx.left, dy = box.top - ctx.top;
        for (let y = 0; y < d.height; y++) {
            const ty = y + dy;
            if (ty < 0 || ty >= ctx.h) continue;
            for (let x = 0; x < d.width; x++) {
                const tx = x + dx;
                if (tx < 0 || tx >= ctx.w) continue;
                out[ty * ctx.w + tx] = raw[(y * d.width + x) * comps];
            }
        }
        return { data: out, reason: '' };
    } catch (e) {
        return { data: null, reason: `getSelection: ${e.message}` };
    } finally {
        if (res && res.imageData) { try { res.imageData.dispose(); } catch (e) {} }
    }
}

/**
 * Форма виділення ctx → кадр out (найближчий сусід). Потрібна, коли вхід
 * зменшено чи збільшено під межі провайдера: маска мусить мати ТОЙ САМИЙ розмір.
 */
function resampleShape(shape, w, h, W, H) {
    const out = new Uint8Array(W * H);
    for (let y = 0; y < H; y++) {
        const sy = Math.min(h - 1, Math.floor((y + 0.5) * h / H));
        for (let x = 0; x < W; x++) {
            out[y * W + x] = shape[sy * w + Math.min(w - 1, Math.floor((x + 0.5) * w / W))];
        }
    }
    return out;
}

function maskForRequest({ ctx, target, feather = 0, input, shape = null,
                          polarity = 'alpha', out = null }) {
    if (!input) return { blob: null, bytes: 0, source: '', reason: 'входу нема — маска ні до чого' };
    if (input.type !== 'image/png') {
        return { blob: null, bytes: 0, source: '',
                 reason: `вхід ${input.type}, а не PNG: OpenAI вимагає однаковий формат входу й маски` };
    }
    /* out — розмір, до якого зменшено/збільшено вхід (Gemini: 512²…2K).
       Маска мусить мати ТОЧНО розмір основи, інакше HTTP 400. */
    const W = out ? out.w : ctx.w, H = out ? out.h : ctx.h;
    const kx = W / ctx.w, ky = H / ctx.h;
    /* Форма справжнього виділення краща за його рамку: все, що ділить із ціллю
       bounding box, лишається для моделі КОНТЕКСТОМ, а не дозволом малювати. */
    try {
        const png = shape
            ? buildShapeMaskPng(W, H, out ? resampleShape(shape, ctx.w, ctx.h, W, H) : shape,
                                feather * Math.min(kx, ky), polarity)
            : buildRectMaskPng(W, H, {
                left: (target.left - ctx.left) * kx, top: (target.top - ctx.top) * ky,
                right: (target.right - ctx.left) * kx, bottom: (target.bottom - ctx.top) * ky,
            }, feather * Math.min(kx, ky), polarity);
        return {
            blob: new Blob([png], { type: 'image/png' }), bytes: png.length,
            source: shape ? 'selection' : 'rectangle', reason: '', width: W, height: H,
        };
    } catch (e) {
        return { blob: null, bytes: 0, source: '', reason: `маска не побудована: ${e.message}` };
    }
}

/**
 * Кладе пікселі шару позначок у прозорий RGBA-кадр розміру ctx.
 *
 * getPixels із layerID віддає лише ту частину шару, де він має пікселі, тому
 * зсув і обрізання рахуємо самі — так само, як у selectionShape.
 * Чиста функція: перевіряється в node без Photoshop.
 *
 * @param {{ctx, box:{left,top,right,bottom}, width:number, height:number,
 *          comps:number, raw:ArrayLike<number>}} p
 * @returns {{rgba: Uint8Array, painted: number, reason: string}}
 */
function composeMarkupRgba({ ctx, box, width, height, comps, raw, max = 255, out = null }) {
    /* out — розмір, у який зменшити (ліміт пікселів markup). Кадр ctx на повну
       роздільність не створюємо: 7093×4734 RGBA — це 134 МБ. Кожен піксель шару
       одразу лягає в зменшену клітинку; лишається найнепрозоріший. */
    const W = out ? out.w : ctx.w, H = out ? out.h : ctx.h;
    const kx = W / ctx.w, ky = H / ctx.h;
    const rgba = new Uint8Array(W * H * 4);   // усе прозоре
    if (comps !== 4) {
        // Шар без альфи (фон) — суцільний: OpenAI вимагає прозорі пікселі.
        return { rgba, painted: 0, reason: `шар без прозорості (${comps} канали)` };
    }
    const k = 255 / max;
    const dx = box.left - ctx.left, dy = box.top - ctx.top;
    let painted = 0;
    for (let y = 0; y < height; y++) {
        const cy = y + dy;
        if (cy < 0 || cy >= ctx.h) continue;
        const ty = out ? Math.min(H - 1, Math.floor(cy * ky)) : cy;
        for (let x = 0; x < width; x++) {
            const cx = x + dx;
            if (cx < 0 || cx >= ctx.w) continue;
            const si = (y * width + x) * 4;
            const a = Math.min(255, Math.round(raw[si + 3] * k));
            if (!a) continue;
            const tx = out ? Math.min(W - 1, Math.floor(cx * kx)) : cx;
            const ti = (ty * W + tx) * 4;
            if (a <= rgba[ti + 3]) continue;
            if (!rgba[ti + 3]) painted++;
            rgba[ti] = Math.min(255, Math.round(raw[si] * k));
            rgba[ti + 1] = Math.min(255, Math.round(raw[si + 1] * k));
            rgba[ti + 2] = Math.min(255, Math.round(raw[si + 2] * k));
            rgba[ti + 3] = a;
        }
    }
    if (!painted) return { rgba, painted, reason: 'у кадрі на шарі позначок нічого не намальовано' };
    if (painted === W * H) return { rgba, painted, reason: 'шар позначок зафарбовує весь кадр' };
    return { rgba, painted, reason: '' };
}

/** Пікселі шару позначок через getPixels → результат composeMarkupRgba. */
async function readMarkupPixels(frame, ctxForCompose, layerId, { bpc = 8, out = null } = {}) {
    const cs = is16bit(bpc) ? 16 : 8;
    return withPixels({
        layerID: layerId,
        sourceBounds: { left: frame.left, top: frame.top, right: frame.right, bottom: frame.bottom },
        colorSpace: 'RGB',
        colorProfile: 'sRGB IEC61966-2.1',
        // componentSize:8 із 16 біт — «Code: -32005» (2026-11-30); просимо рідні
        componentSize: cs,
        applyAlpha: false,
    }, async (d, res) => {
        const box = (res && res.sourceBounds) || frame;
        return composeMarkupRgba({
            ctx: ctxForCompose, box, width: d.width, height: d.height,
            comps: d.components, raw: await d.getData(), max: cs === 16 ? 32768 : 255, out,
        });
    });
}

const markupResult = (out, w, h) => {
    if (out.reason) return { blob: null, painted: out.painted, reason: out.reason };
    const png = encodePng(out.rgba, w, h, 4);
    return { blob: new Blob([png], { type: 'image/png' }), painted: out.painted, reason: '' };
};

/**
 * Позначки через ДУБЛІКАТ: копію зводимо до 8 біт RGB, обрізаємо до ctx і
 * лишаємо видимою тільки гілку шару позначок.
 *
 * ⚠️ ЧОМУ ЦЕЙ ШЛЯХ ІСНУЄ (виміряно 2026-11-30, PS 27.11): getPixels з layerID
 * у 16-бітному RGB-документі кинув «Photoshop Error. Code: -32005» (текст —
 * чужий, про «Кисть»). Та сама регресія, що й componentSize:8 у 16 біт для
 * композиту. Запит тоді пішов без позначок, а людина про це не дізналась.
 *
 * На копії вже 8 біт RGB, тож getPixels працює; якщо ні — PNG пише Photoshop
 * (прозорість зберігається, бо фон сховано), а перевіряємо лише розмір.
 */
/**
 * Зменшує КОПІЮ документа до точного розміру в пікселях. Вхід і позначки
 * мусять мати однаковий розмір (вимога OpenAI до markup), тому обидва шляхи
 * кличуть саме цю функцію з тим самим outSize.
 */
async function resizeDup(dup, outSize) {
    await batchPlay([{
        _obj: 'imageSize',
        _target: [{ _ref: 'document', _id: dup.id }],
        width: { _unit: 'pixelsUnit', _value: outSize.w },
        height: { _unit: 'pixelsUnit', _value: outSize.h },
        constrainProportions: false,
        interfaceIconFrameDimmed: { _enum: 'interpolationType', _value: 'bicubicSharper' },
        _options: { dialogOptions: 'dontDisplay' },
    }], {});
    if (dup.width !== outSize.w || dup.height !== outSize.h) {
        throw new Error(`копія ${dup.width}×${dup.height}, а просили ${outSize.w}×${outSize.h}`);
    }
}

async function captureMarkupViaDuplicate(ctx, outSize = null) {
    const doc = app.activeDocument;
    let dup = null, file = null;
    try {
        dup = await doc.duplicate();
        if (!app.activeDocument || app.activeDocument.id !== dup.id) {
            throw new Error(captureI18n.t('capture.copyInactive'));
        }
        // id шарів на копії не гарантовано ті самі — шукаємо за назвою знову
        const keep = findMarkupLayer(dup.layers);
        if (!keep) return { blob: null, painted: 0, reason: 'на копії документа шару позначок не знайдено' };
        if (!isolateLayerTree(dup.layers, keep.id)) {
            return { blob: null, painted: 0, reason: 'шар позначок не вдалось відокремити на копії' };
        }
        const onDup = [{ _ref: 'document', _id: dup.id }];
        if (!isSafeMode(dup.mode)) {
            await batchPlay([{
                _obj: 'convertMode', _target: onDup, to: { _class: 'RGBColorMode' },
                merge: false, flatten: false, _options: { dialogOptions: 'dontDisplay' },
            }], {});
        }
        if (dup.bitsPerChannel !== 8) {
            await batchPlay([{ _obj: 'convertMode', _target: onDup, depth: 8,
                _options: { dialogOptions: 'dontDisplay' } }], {});
        }
        await dup.crop({ left: ctx.left, top: ctx.top, right: ctx.right, bottom: ctx.bottom });
        if (outSize) await resizeDup(dup, outSize);

        const W = outSize ? outSize.w : ctx.w, H = outSize ? outSize.h : ctx.h;
        const frame = { left: 0, top: 0, right: W, bottom: H, w: W, h: H };
        try {
            return markupResult(await readMarkupPixels(frame, frame, keep.id), W, H);
        } catch (e) {
            console.warn(`[capture] getPixels позначок і на копії не вдався (${e.message}) — PNG пише Photoshop`);
        }
        const folder = await uxpStorage.localFileSystem.getTemporaryFolder();
        file = await folder.createFile(`markup_${Date.now()}.png`, { overwrite: true });
        await dup.saveAs.png(file, { compression: 6, interlaced: false }, true);
        const bytes = new Uint8Array(await file.read({ format: uxpStorage.formats.binary }));
        const size = readPngSize(bytes);
        if (size.w !== W || size.h !== H) {
            return { blob: null, painted: 0, reason: `PNG позначок ${size.w}×${size.h}, а кадр ${W}×${H}` };
        }
        // кількість намальованих пікселів тут невідома — PNG не розпаковуємо
        return { blob: new Blob([bytes], { type: 'image/png' }), painted: -1, reason: '' };
    } finally {
        if (dup) { try { await dup.closeWithoutSaving(); } catch (e) {
            console.error('[capture] копія документа не закрилась:', e.message);
        } }
        if (file) { try { await file.delete(); } catch (e) {} }
    }
}

/**
 * Позначки з шару → прозорий PNG розміру ctx, або null із причиною.
 * Викликати ВСЕРЕДИНІ core.executeAsModal.
 *
 * Спершу прямо (RGB/Grayscale/Lab, документ не змінюється). Прямий шлях
 * відмовив або режим інший (CMYK, 16 біт) — через дублікат.
 *
 * @returns {Promise<{blob: Blob|null, painted: number, reason: string}>}
 */
async function captureMarkup(ctx, layerId, docMode, outSize = null) {
    if (isSafeMode(docMode)) {
        try {
            const bpc = app.activeDocument.bitsPerChannel;
            const out = await readMarkupPixels(ctx, ctx, layerId, { bpc, out: outSize });
            // «нічого не намальовано» — це відповідь, а не збій: копія не допоможе
            return markupResult(out, outSize ? outSize.w : ctx.w, outSize ? outSize.h : ctx.h);
        } catch (e) {
            console.warn(`[capture] getPixels шару позначок: ${e.message} — читаю через копію`);
        }
    }
    try {
        return await captureMarkupViaDuplicate(ctx, outSize);
    } catch (e) {
        return { blob: null, painted: 0, reason: `позначки через копію: ${e.message}` };
    }
}

module.exports = { captureRegion, buildRectMaskPng, maskForRequest, selectionShape,
                   captureMarkup, composeMarkupRgba, toRgb8, isSafeMode, LOSSLESS_MAX_PX };
