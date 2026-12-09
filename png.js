/* ============================================================================
 *  png.js — мінімальний PNG-кодер із СПРАВЖНІМ deflate.
 *
 *  Чому не взяти старий encodeMaskPNG: він писав deflate STORED-блоками, тобто
 *  без стиснення. Маска 1024×1024 RGBA виходила 4 195 659 B ≈ 4.00 MiB, а ліміт
 *  OpenAI на маску — «less than 4MB». Тобто робоче вікно було ≈655 360…1 040 000
 *  пікселів і все; для 2048×1536 маска важила ~12 МБ і запит гарантовано падав.
 *
 *  Тут fixed-Huffman deflate з RLE-матчами. Для маски (величезні однорідні
 *  області) дає стиснення в сотні разів. Жодних залежностей.
 *
 *  Чистий модуль: без require('photoshop'), тестується в node через
 *  zlib.inflateSync.
 * ========================================================================== */

const pngI18n = require('./i18n.js');

/* ── CRC32 / біти ──────────────────────────────────────────────────────────── */

const CRC_TABLE = (() => {
    const t = new Uint32Array(256);
    for (let n = 0; n < 256; n++) {
        let c = n;
        for (let k = 0; k < 8; k++) c = (c & 1) ? (0xEDB88320 ^ (c >>> 1)) : (c >>> 1);
        t[n] = c >>> 0;
    }
    return t;
})();

function crc32(buf) {
    let c = 0xFFFFFFFF;
    for (let i = 0; i < buf.length; i++) c = (CRC_TABLE[(c ^ buf[i]) & 0xFF] ^ (c >>> 8)) >>> 0;
    return (c ^ 0xFFFFFFFF) >>> 0;
}

function adler32(buf) {
    let s1 = 1, s2 = 0;
    for (let i = 0; i < buf.length; i++) {
        s1 = (s1 + buf[i]) % 65521;
        s2 = (s2 + s1) % 65521;
    }
    return ((s2 << 16) | s1) >>> 0;
}

function w32(a, o, v) {
    a[o] = (v >>> 24) & 255; a[o + 1] = (v >>> 16) & 255;
    a[o + 2] = (v >>> 8) & 255; a[o + 3] = v & 255;
}

/**
 * Бітовий письменник для deflate.
 * Тонкість, на якій легко зламатися: у deflate службові біти пишуться
 * LSB-first, а Huffman-коди — MSB-first («packed starting with the most
 * significant bit of the code»). Тому два різні методи.
 */
class BitWriter {
    constructor() { this.bytes = []; this.cur = 0; this.n = 0; }
    /** Службові поля: молодшим бітом уперед. */
    bits(value, count) {
        for (let i = 0; i < count; i++) {
            this.cur |= ((value >>> i) & 1) << this.n;
            if (++this.n === 8) { this.bytes.push(this.cur); this.cur = 0; this.n = 0; }
        }
    }
    /** Huffman-код: старшим бітом уперед. */
    code(value, count) {
        for (let i = count - 1; i >= 0; i--) {
            this.cur |= ((value >>> i) & 1) << this.n;
            if (++this.n === 8) { this.bytes.push(this.cur); this.cur = 0; this.n = 0; }
        }
    }
    align() { if (this.n) { this.bytes.push(this.cur); this.cur = 0; this.n = 0; } }
    out() { this.align(); return Uint8Array.from(this.bytes); }
}

/* ── Таблиці fixed Huffman (RFC 1951, §3.2.5-3.2.6) ────────────────────────── */

// Довжини 3..258 → код 257..285 + додаткові біти
const LEN_BASE  = [3,4,5,6,7,8,9,10,11,13,15,17,19,23,27,31,35,43,51,59,67,83,99,115,131,163,195,227,258];
const LEN_EXTRA = [0,0,0,0,0,0,0,0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4,  4,  5,  5,  5,  5,  0];
// Дистанції 1..32768 → код 0..29 + додаткові біти
const DIST_BASE  = [1,2,3,4,5,7,9,13,17,25,33,49,65,97,129,193,257,385,513,769,1025,1537,2049,3073,4097,6145,8193,12289,16385,24577];
const DIST_EXTRA = [0,0,0,0,1,1,2, 2, 3, 3, 4, 4, 5, 5,  6,  6,  7,  7,  8,  8,   9,   9,  10,  10,  11,  11,  12,   12,   13,   13];

/** Літерал у fixed Huffman. */
function putLiteral(bw, b) {
    if (b <= 143) bw.code(0x30 + b, 8);           // 00110000..10111111
    else          bw.code(0x190 + (b - 144), 9);  // 110010000..111111111
}

/** Довжина match'у. */
function putLength(bw, len) {
    let i = LEN_BASE.length - 1;
    while (LEN_BASE[i] > len) i--;
    const sym = 257 + i;
    if (sym <= 279) bw.code(sym - 256, 7);        // 0000001..0010111
    else            bw.code(0xC0 + (sym - 280), 8);
    if (LEN_EXTRA[i]) bw.bits(len - LEN_BASE[i], LEN_EXTRA[i]);
}

/** Найбільша відстань, на яку дозволено посилатися: вікно deflate — 32 КіБ. */
const MAX_DIST = 32768;

/** Дистанція match'у — у fixed Huffman коди дистанцій рівно 5 біт. */
function putDistance(bw, dist) {
    // Не тиха деградація, а виняток: за вікном putDistance писав би обрізане
    // число, і потік ставав невалідним лише для розпаковувача — помилка
    // спливала аж на adler32, за кілометр від причини.
    if (dist < 1 || dist > MAX_DIST) throw new Error(`deflate: distance ${dist} поза вікном 1..${MAX_DIST}`);
    let i = DIST_BASE.length - 1;
    while (DIST_BASE[i] > dist) i--;
    bw.code(i, 5);
    if (DIST_EXTRA[i]) bw.bits(dist - DIST_BASE[i], DIST_EXTRA[i]);
}

/**
 * deflate у fixed-Huffman режимі з RLE-матчами.
 *
 * Свідоме обмеження: шукаємо повтори лише з distance = 1 (той самий байт) і
 * distance = rowStride (той самий байт у попередньому рядку). Для маски й
 * будь-якого зображення з однорідними рядками цього достатньо, а повний LZ77
 * із хеш-таблицею тут — зайвий ризик помилки. Дані завжди коректні: у
 * найгіршому разі виродиться в літерали, тобто в розмір stored + службові біти.
 *
 * @param {Uint8Array} data
 * @param {number} rowStride — довжина рядка в байтах разом із байтом фільтра
 */
function deflateRle(data, rowStride) {
    /* ⚠️ РЕГРЕСІЯ, ЯКУ ТУТ ЗАКРИТО: рядок ширший за вікно deflate (32 КіБ)
       посилатися на попередній рядок не може — це заборонено форматом, а не
       нашим вибором. Раніше ми все одно пробували, putDistance писав обрізану
       відстань, і PNG виходив побитим. Реально це ловилося на панорамних
       полотнах: маска від 8192 px завширшки (RGBA) і вхід від 10923 px (RGB).
       Тепер для таких рядків лишається лише match на відстані 1 — для маски
       з довгими однорідними прогонами він і дає майже все стиснення. */
    const rowDist = (rowStride > 0 && rowStride <= MAX_DIST) ? rowStride : 0;

    const bw = new BitWriter();
    bw.bits(1, 1);   // BFINAL = 1
    bw.bits(1, 2);   // BTYPE = 01 (fixed Huffman)

    const n = data.length;
    let i = 0;
    while (i < n) {
        let bestLen = 0, bestDist = 0;

        // повтор того самого байта
        if (i > 0 && i + 3 <= n && data[i] === data[i - 1]) {
            let l = 0;
            while (l < 258 && i + l < n && data[i + l] === data[i - 1]) l++;
            if (l >= 3) { bestLen = l; bestDist = 1; }
        }
        // повтор рядка вище — саме він дає основне стиснення на масках
        if (rowDist > 0 && i >= rowDist) {
            let l = 0;
            while (l < 258 && i + l < n && data[i + l] === data[i + l - rowDist]) l++;
            if (l >= 3 && l > bestLen) { bestLen = l; bestDist = rowDist; }
        }

        if (bestLen >= 3) {
            putLength(bw, bestLen);
            putDistance(bw, bestDist);
            i += bestLen;
        } else {
            putLiteral(bw, data[i]);
            i++;
        }
    }
    bw.code(0, 7);   // символ 256 = кінець блоку

    const body = bw.out();
    const out = new Uint8Array(2 + body.length + 4);
    out[0] = 0x78; out[1] = 0x01;            // zlib header (CMF/FLG, ділиться на 31)
    out.set(body, 2);
    w32(out, 2 + body.length, adler32(data));
    return out;
}

/* ── PNG ───────────────────────────────────────────────────────────────────── */

function makeChunk(type, data) {
    const n = data.length;
    const out = new Uint8Array(12 + n);
    w32(out, 0, n);
    for (let k = 0; k < 4; k++) out[4 + k] = type.charCodeAt(k);
    if (n) out.set(data, 8);
    const crcBuf = new Uint8Array(4 + n);
    for (let k = 0; k < 4; k++) crcBuf[k] = type.charCodeAt(k);
    if (n) crcBuf.set(data, 4);
    w32(out, 8 + n, crc32(crcBuf));
    return out;
}

const PNG_SIG = [137, 80, 78, 71, 13, 10, 26, 10];

function concat(parts) {
    let len = 0;
    for (const p of parts) len += p.length;
    const out = new Uint8Array(len);
    let o = 0;
    for (const p of parts) { out.set(p, o); o += p.length; }
    return out;
}

/**
 * Кодує PNG із сирих компонент.
 * @param {Uint8Array} pixels — chunky, components байтів на піксель
 * @param {number} components 1=Grey, 2=Grey+A, 3=RGB, 4=RGBA
 */
function encodePng(pixels, width, height, components) {
    const COLOR_TYPE = { 1: 0, 2: 4, 3: 2, 4: 6 };
    const colorType = COLOR_TYPE[components];
    if (colorType === undefined) throw new Error(pngI18n.t('png.components', { count: components }));

    const rowBytes = width * components;
    const stride   = rowBytes + 1;
    const raw = new Uint8Array(height * stride);
    for (let y = 0; y < height; y++) {
        raw[y * stride] = 0;                    // фільтр None: RLE нижче й так ловить рядки
        raw.set(pixels.subarray(y * rowBytes, (y + 1) * rowBytes), y * stride + 1);
    }

    const ihdr = new Uint8Array(13);
    w32(ihdr, 0, width); w32(ihdr, 4, height);
    ihdr[8] = 8; ihdr[9] = colorType;           // bit depth 8

    return concat([
        Uint8Array.from(PNG_SIG),
        makeChunk('IHDR', ihdr),
        makeChunk('IDAT', deflateRle(raw, stride)),
        makeChunk('IEND', new Uint8Array(0)),
    ]);
}

/** Розміри з IHDR. Єдине джерело істини про пікселі відповіді провайдера. */
function readPngSize(png) {
    if (png.length < 24) throw new Error(pngI18n.t('png.tooShort'));
    for (let i = 0; i < 8; i++) {
        if (png[i] !== PNG_SIG[i]) throw new Error(pngI18n.t('png.invalid'));
    }
    const rd = o => ((png[o] << 24) | (png[o + 1] << 16) | (png[o + 2] << 8) | png[o + 3]) >>> 0;
    return { w: rd(16), h: rd(20) };
}

/**
 * Вписує роздільність у чанк pHYs.
 *
 * Навіщо: Place Embedded масштабує вміст на docPPI/filePPI — це задокументована
 * поведінка «by design». PNG від провайдера чанка pHYs не має, тому Photoshop
 * вважає його 72 ppi і в 300-ppi документі роздуває до 416.7 %. Рівна
 * роздільність робить коефіцієнт 1, і корекція геометрії стає косметичною.
 *
 * pHYs за спекою — один раз і ДО першого IDAT, тому існуючий перезаписуємо.
 */
function setPngResolution(png, ppi) {
    const ppm = Math.max(1, Math.round(ppi * 39.3700787));   // 300 ppi → 11811 px/m
    const data = new Uint8Array(9);
    w32(data, 0, ppm); w32(data, 4, ppm); data[8] = 1;       // unit = 1 (метр)

    const rd = o => ((png[o] << 24) | (png[o + 1] << 16) | (png[o + 2] << 8) | png[o + 3]) >>> 0;
    let off = 8, insertAt = -1;
    while (off + 8 <= png.length) {
        const len  = rd(off);
        const type = String.fromCharCode(png[off + 4], png[off + 5], png[off + 6], png[off + 7]);
        if (type === 'pHYs') {
            if (len !== 9) return png;                        // побитий чанк — не гіршаємо
            const out = png.slice();
            out.set(data, off + 8);
            w32(out, off + 8 + len, crc32(out.subarray(off + 4, off + 8 + len)));
            return out;
        }
        if (type === 'IHDR') insertAt = off + 12 + len;
        if (type === 'IDAT' || type === 'IEND') break;
        off += 12 + len;
    }
    if (insertAt < 0) return png;
    const chunk = makeChunk('pHYs', data);
    const out = new Uint8Array(png.length + chunk.length);
    out.set(png.subarray(0, insertAt), 0);
    out.set(chunk, insertAt);
    out.set(png.subarray(insertAt), insertAt + chunk.length);
    return out;
}

/**
 * Маска inpainting для прямокутної області.
 * Домовленість OpenAI: alpha = 0 (прозорий) — «змінити тут»;
 * alpha = 255 (непрозорий) — «зберегти як контекст».
 *
 * Grey+Alpha (2 байти/піксель) замість RGBA — удвічі менше даних до deflate,
 * а сірий канал провайдером усе одно не читається.
 *
 * feather — ширина градієнта В ПІКСЕЛЯХ, симетрична навколо межі
 * (feather/2 назовні, feather/2 всередину). Жорсткий край дає видимий шов:
 * модель малює до самої лінії, і різниця в зерні/освітленні читається як рубець.
 * Плавний перехід змушує її змішувати з контекстом.
 *
 * Стиснення від градієнта майже не страждає: RLE ловить рядки, а неоднорідна
 * смуга — лише по периметру.
 *
 * @param {{left,top,right,bottom}} rect — у координатах маски, не документа
 * @param {number} feather — 0 = жорсткий край
 */
/**
 * Розмиття «коробкою», розділене по осях: три проходи наближають гаус, і все
 * це лишається O(n) — на масці 1.3 Мп це мілісекунди, тоді як чесна відстань
 * до контуру коштувала б секунди в JS.
 */
function blurAxis(src, dst, w, h, r, vertical) {
    const outer = vertical ? w : h;
    const inner = vertical ? h : w;
    const step = vertical ? w : 1;
    const win = 2 * r + 1;
    for (let o = 0; o < outer; o++) {
        const base = vertical ? o : o * w;
        const at = i => src[base + Math.min(inner - 1, Math.max(0, i)) * step];
        let sum = 0;
        for (let i = -r; i <= r; i++) sum += at(i);
        for (let i = 0; i < inner; i++) {
            dst[base + i * step] = (sum / win) + 0.5;
            sum += at(i + r + 1) - at(i - r);
        }
    }
}

function boxBlur(src, w, h, radius) {
    const r = Math.max(1, Math.round(radius));
    const a = new Uint8Array(w * h);
    const b = new Uint8Array(w * h);
    a.set(src);
    // три проходи коробкою ≈ гаус; кожен розділений на дві осі, разом O(n)
    for (let pass = 0; pass < 3; pass++) {
        blurAxis(a, b, w, h, r, false);
        blurAxis(b, a, w, h, r, true);
    }
    return a;
}

/**
 * Маска inpainting ДОВІЛЬНОЇ форми — з реального виділення, а не з його рамки.
 *
 * ⚠️ НАВІЩО ЦЕ ІСНУЄ ПОРЯД ІЗ buildRectMaskPng. До 2026-09-09 в API завжди
 * летів прямокутник, хоча Photoshop знав контур: маска ШАРУ різалася по формі,
 * а маска ЗАПИТУ — ні. Наслідок вимірювався в хості: усе, що ділило bounding
 * box із ціллю, модель мала право перемалювати, і людині, чия голова
 * потрапила в кут рамки, її стерло. Крім того, справжні пікселі всередині
 * рамки, але поза формою, віддавались моделі як «зітри» замість «ось контекст».
 *
 * @param {Uint8Array} sel — w*h, 255 = «змінити тут», 0 = «зберегти як контекст»
 * @param {number} feather — повна ширина переходу в пікселях, симетрична навколо контуру
 */
/**
 * Пікселі маски → PNG у потрібній провайдеру полярності.
 * keep[i]: 0 = змінити, 255 = зберегти (так рахують обидва будівники).
 *   'alpha'      — OpenAI: RGBA, альфа 0 = змінити.
 *   'white-edit' — Gemini (Nano Banana 3): сірий без альфи, БІЛЕ = змінити,
 *                  чорне = зберегти; сервер ріже поріг на 127.
 */
function encodeMask(keep, width, height, polarity = 'alpha') {
    if (polarity === 'white-edit') {
        const g = new Uint8Array(width * height);
        for (let i = 0; i < g.length; i++) g[i] = 255 - keep[i];
        return encodePng(g, width, height, 1);
    }
    const px = new Uint8Array(width * height * 4);
    for (let i = 0, o = 0; i < keep.length; i++, o += 4) {
        px[o] = px[o + 1] = px[o + 2] = keep[i];  // RGB косметика, провайдер читає альфу
        px[o + 3] = keep[i];
    }
    return encodePng(px, width, height, 4);
}

function buildShapeMaskPng(width, height, sel, feather = 0, polarity = 'alpha') {
    if (!sel || sel.length !== width * height) {
        throw new Error(pngI18n.t('png.emptyMask'));
    }
    /* ⚠️ Три проходи коробкою дають видимий перехід шириною ≈3r, а не r —
       тому радіус беремо feather/3, інакше «край 16 px» розмивав би 48.
       І зажимаємо його половиною меншого боку самої форми: ширший градієнт
       з'їв би її серцевину, і повністю прозорих пікселів не лишилось би
       взагалі — модель повернула б вхід без змін. */
    let minX = width, minY = height, maxX = -1, maxY = -1;
    for (let y = 0; y < height; y++) {
        for (let x = 0; x < width; x++) {
            if (sel[y * width + x] > 127) {
                if (x < minX) minX = x;
                if (x > maxX) maxX = x;
                if (y < minY) minY = y;
                if (y > maxY) maxY = y;
            }
        }
    }
    if (maxX < 0) throw new Error(pngI18n.t('png.emptyMask'));
    const f = Math.min(feather, (maxX - minX) / 2, (maxY - minY) / 2);
    const soft = f >= 2 ? boxBlur(sel, width, height, f / 3) : sel;
    const keep = new Uint8Array(width * height);
    let editable = 0;
    for (let i = 0; i < width * height; i++) {
        keep[i] = 255 - soft[i];            // 0 = змінити, 255 = зберегти
        if (keep[i] < 128) editable++;
    }
    // Порожня маска означала б «нічого не міняти» — модель повернула б вхід.
    if (!editable) throw new Error(pngI18n.t('png.emptyMask'));
    return encodeMask(keep, width, height, polarity);
}

function buildRectMaskPng(width, height, rect, feather = 0, polarity = 'alpha') {
    const L = Math.max(0, Math.round(rect.left));
    const T = Math.max(0, Math.round(rect.top));
    const R = Math.min(width, Math.round(rect.right));
    const B = Math.min(height, Math.round(rect.bottom));
    if (R <= L || B <= T) throw new Error(pngI18n.t('png.emptyMask'));

    // ширший за півобласть градієнт з'їв би її цілком — тоді «змінити» не
    // залишиться взагалі, і модель повернула б вхід без змін
    const f = Math.max(0, Math.min(feather, (R - L) / 2 - 1, (B - T) / 2 - 1));
    const half = f / 2;

    // RGBA, а не «сірий + альфа»: приклад у документації OpenAI саме такий, і
    // формат маски не варто робити екзотичнішим за потрібне — альфа тут єдине,
    // що читає провайдер, але тип 4 уже одного разу коштував нам розслідування
    const keep = new Uint8Array(width * height);
    for (let y = 0; y < height; y++) {
        const dy = Math.min(y - T, B - 1 - y);
        let o = y * width;
        for (let x = 0; x < width; x++, o++) {
            const dx = Math.min(x - L, R - 1 - x);
            const d = Math.min(dx, dy);              // >0 усередині, <0 назовні
            let a;
            if (f < 1) {
                a = d >= 0 ? 0 : 255;
            } else {
                let t = (d + half) / f;              // 0 на зовнішньому краї смуги, 1 на внутрішньому
                t = t < 0 ? 0 : t > 1 ? 1 : t;
                t = t * t * (3 - 2 * t);             // smoothstep — без злому на краях смуги
                a = Math.round(255 * (1 - t));
            }
            keep[o] = a;                         // 0 = змінити, 255 = зберегти
        }
    }
    return encodeMask(keep, width, height, polarity);
}

/* ── JPEG відповіді ─────────────────────────────────────────────────────────
 *
 * ⚠️ Gemini `generateContent` віддає JPEG (виміряно 2026-10-08: тоді enum
 * `responseFormat.image.mimeType` приймав лише `IMAGE_JPEG`). З Nano Banana 3
 * (2026-12-08) `IMAGE_PNG` приймається, і з прозорим фоном приходить RGBA PNG —
 * плагін просить PNG лише тоді. Тому вставка мусить знати обидва формати.
 *
 * Тут лише те, що потрібно place.js: розмір (з SOF) і роздільність (JFIF APP0,
 * аналог pHYs). Піксели не декодуємо — Photoshop робить це сам у placeEvent.
 */

const isJpeg = b => b.length > 3 && b[0] === 0xFF && b[1] === 0xD8 && b[2] === 0xFF;
const isPng = b => b.length > 8 && PNG_SIG.every((v, i) => b[i] === v);

/** Розміри з SOFn. Таблиці Хаффмана (C4), JPG (C8) і арифметики (CC) — не SOF. */
function readJpegSize(jpg) {
    let off = 2;
    while (off + 4 <= jpg.length) {
        if (jpg[off] !== 0xFF) break;
        const marker = jpg[off + 1];
        if (marker === 0xFF) { off++; continue; }            // заповнювач між сегментами
        if (marker === 0xD9 || marker === 0xDA) break;       // EOI / початок даних
        const len = (jpg[off + 2] << 8) | jpg[off + 3];
        if (marker >= 0xC0 && marker <= 0xCF && marker !== 0xC4 && marker !== 0xC8 && marker !== 0xCC) {
            if (off + 9 > jpg.length) break;
            return { h: (jpg[off + 5] << 8) | jpg[off + 6], w: (jpg[off + 7] << 8) | jpg[off + 8] };
        }
        off += 2 + len;
    }
    throw new Error(pngI18n.t('png.invalid'));
}

/**
 * Вписує роздільність у JFIF APP0 — навіщо, див. setPngResolution.
 * Gemini кладе APP0 одразу після SOI (300 dpi); якщо його немає — вставляємо.
 * Щільність у JFIF 16-бітна й ціла: дробові ppi округлюємо.
 */
function setJpegResolution(jpg, ppi) {
    const dpi = Math.min(65535, Math.max(1, Math.round(ppi)));
    const isJfif = jpg[2] === 0xFF && jpg[3] === 0xE0 &&
        String.fromCharCode(jpg[6], jpg[7], jpg[8], jpg[9], jpg[10]) === 'JFIF\0' &&
        ((jpg[4] << 8) | jpg[5]) >= 16;
    if (isJfif) {
        const out = jpg.slice();
        out[13] = 1;                                         // одиниці: dots per inch
        out[14] = dpi >> 8; out[15] = dpi & 0xFF;
        out[16] = dpi >> 8; out[17] = dpi & 0xFF;
        return out;
    }
    const app0 = Uint8Array.from([0xFF, 0xE0, 0x00, 0x10, 0x4A, 0x46, 0x49, 0x46, 0x00,
        0x01, 0x01, 1, dpi >> 8, dpi & 0xFF, dpi >> 8, dpi & 0xFF, 0x00, 0x00]);
    return concat([jpg.subarray(0, 2), app0, jpg.subarray(2)]);
}

/**
 * Результат провайдера → байти для placeEvent. Формат визначаємо за байтами, а не
 * за mimeType відповіді: він же потім лежить у кеші й історії без жодних метаданих.
 */
function prepareForPlace(bytes, ppi) {
    if (isPng(bytes)) {
        const out = setPngResolution(bytes, ppi);
        return { bytes: out, size: readPngSize(out), ext: 'png' };
    }
    if (isJpeg(bytes)) {
        const out = setJpegResolution(bytes, ppi);
        return { bytes: out, size: readJpegSize(out), ext: 'jpg' };
    }
    throw new Error(pngI18n.t('png.invalid'));
}

/** MIME за першими байтами base64: `/9j/` — це FF D8 FF, тобто JPEG. */
const mimeOfB64 = b64 => (String(b64).startsWith('/9j/') ? 'image/jpeg' : 'image/png');

module.exports = {
    crc32, adler32, w32, makeChunk, deflateRle, MAX_DIST,
    encodePng, readPngSize, setPngResolution, buildRectMaskPng, buildShapeMaskPng, boxBlur,
    isJpeg, readJpegSize, setJpegResolution, prepareForPlace, mimeOfB64,
};
