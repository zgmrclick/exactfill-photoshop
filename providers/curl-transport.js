/* ============================================================================
 *  providers/curl-transport.js — мережа ПОЗА процесом Photoshop.
 *
 *  Задача: якщо фаєрвол блокує вихідні з'єднання Photoshop (правило по процесу),
 *  плагін усе одно працює. Запит робить окремий бінарник `curl`, який є штатно
 *  і в macOS, і у Windows 10+ — жодних встановлень і жодного sidecar.
 *
 *  Ланцюг (кожна ланка виміряна в PS 27.5.0, деталі — у пам'яті проєкту):
 *    UXP → session token → batchPlay 'AdobeScriptAutomation Scripts'
 *        → згенерований ES3-скрипт → app.system("curl … &")
 *        → пулінг файлів відповіді → Response-подібний об'єкт
 *
 *  ⚠️ ЧОМУ СКРИПТ ГЕНЕРУЄТЬСЯ, А НЕ ЛЕЖИТЬ ГОТОВИЙ: подія
 *  'AdobeScriptAutomation Scripts' не має каналу для аргументів. Єдиний спосіб
 *  передати команду — вбудувати її в текст скрипта. Ключ API у цей текст НЕ
 *  потрапляє: він живе лише у файлі `--config`, тому й у `ps` його не видно.
 *
 *  ⚠️ ЧОМУ nativePath: щоб зібрати команду для shell, потрібні справжні шляхи.
 *  Файли створює сам UXP у власній тимчасовій папці, тому читання й прибирання
 *  йдуть через ті ж Entry (`entry.delete()`), а не через здогадки про шляхи.
 *  Вставка результату в документ як раніше — через session token, не через шлях.
 * ========================================================================== */

const curlI18n = require('../i18n.js');

/** Стан транспорту: 'auto' | 'direct' | 'curl'. Рішення — у active(). */
let mode = 'auto';
/** Кеш результату перевірки можливостей: null | { ok, reason } */
let capability = null;
/** Синхронна копія capability.ok — active() не може бути async. */
let capabilityOk = false;
/** Чи впав прямий fetch через мережу — підстава для 'auto' піти в curl. */
let directFailed = false;
/** Результат preflight: чи вирішено маршрут і який саме. */
let routeDecided = false;
let routeUseCurl = false;
let seq = 0;

/**
 * Скільки чекати першого контакту, перш ніж визнати прямий шлях непрохідним.
 *
 * ⚠️ ЧОМУ ЦЕ ОКРЕМО ВІД timeoutMs ЗАПИТУ: заблокований фаєрволом потік не
 * відмовляється, а ВИСИТЬ (виміряно: 20–30 с у стані «правила ще нема»). Якщо
 * чекати таймаут генерації, користувач дивиться на «Generating…» до 300 с і
 * лише потім отримує перемикання. Preflight на дешевий keyless-запит вирішує
 * маршрут за секунди й лише раз на сесію.
 */
const PREFLIGHT_MS = 6000;

/**
 * Скільки curl може витратити на резолв + з'єднання, перш ніж здатися.
 *
 * ⚠️ ЧОМУ ОКРЕМО ВІД max-time: на macOS заблокований фаєрволом DNS-запит
 * Photoshop застрягає в mDNSResponder (~30 с), і всі, хто питає те саме ім'я
 * в цей час, чекають разом із ним — дочірній curl теж (виміряно 2026-10-16:
 * «Resolving timed out after 20005 milliseconds», а curl з термінала в те саме
 * вікно — exit 6 за 30 с). Короткий connect-timeout дає швидку відмову, яку
 * waitForCompletion повторює (RESOLVE_RETRIES), замість одного довгого
 * очікування, що з'їдає весь бюджет запиту.
 */
const CONNECT_TIMEOUT_SEC = 10;
/** Скільки разів перезапускати curl після збою резолву. */
const RESOLVE_RETRIES = 3;
/** Скільки чекати DNS-прогріву перед preflight: це не запит, а лише кеш. */
const WARM_DNS_MS = 1500;

function platform() {
    try { return require('os').platform(); } catch (e) { return 'unknown'; }
}

const isWindows = () => platform() === 'win32';

/* ── Чисті функції (тестуються під Node, без Photoshop) ────────────────────── */

/**
 * ASCII-перевірка шляху.
 *
 * ⚠️ Windows cmd працює в OEM-кодуванні (на нашій тестовій машині `chcp` = 866).
 * Шлях із кирилицею — а профіль користувача цілком може бути «C:\Users\Оксана» —
 * дійде до curl зіпсованим. Тому непридатний шлях краще виявити заздалегідь і
 * лишити прямий fetch, ніж дати незрозумілу помилку.
 */
function isAsciiPath(p) {
    return typeof p === 'string' && p.length > 0 && !/[^\x20-\x7E]/.test(p);
}

/** Значення для файлу `--config`: подвійні лапки, escape зворотних слешів. */
function quoteConfigValue(value) {
    return '"' + String(value).replace(/\\/g, '\\\\').replace(/"/g, '\\"') + '"';
}

/**
 * Файл `--config` для curl. Тут живуть URL, метод, заголовки (разом із
 * Authorization) і шляхи — тобто все чутливе лишається у файлі з правами
 * користувача, а не в аргументах процесу.
 */
function buildCurlConfig({ url, method = 'GET', headers = {}, bodyFile, outFile,
                           headerFile, timeoutSec = 300, stream = false }) {
    const lines = [
        'url = ' + quoteConfigValue(url),
        'request = ' + quoteConfigValue(method),
        'silent',
        'show-error',
        'max-time = ' + String(Math.max(1, Math.round(timeoutSec))),
        'connect-timeout = ' + String(Math.max(1, Math.min(CONNECT_TIMEOUT_SEC, Math.round(timeoutSec)))),
        'output = ' + quoteConfigValue(outFile),
        'dump-header = ' + quoteConfigValue(headerFile),
        // статус і код виходу забираємо з stdout, а не з коду app.system:
        // на Windows після `start /b` коду виходу немає взагалі
        'write-out = ' + quoteConfigValue('%{http_code} %{exitcode}'),
    ];
    if (stream) lines.push('no-buffer');
    for (const [name, value] of Object.entries(headers || {})) {
        if (value === undefined || value === null) continue;
        lines.push('header = ' + quoteConfigValue(`${name}: ${value}`));
    }
    if (bodyFile) lines.push('data-binary = ' + quoteConfigValue('@' + bodyFile));
    return lines.join('\n') + '\n';
}

/** Лапки для shell цільової платформи. */
function shellQuote(plat, value) {
    const s = String(value);
    if (plat === 'win32') return '"' + s.replace(/"/g, '""') + '"';
    return "'" + s.replace(/'/g, `'\\''`) + "'";
}

/**
 * Текст одноразового ES3-скрипта.
 *
 * ⚠️ ExtendScript тут — ES3: ні let, ні стрілок, ні JSON. І лише ASCII: кодування
 * `do javascript` / події не гарантоване, будь-яка кирилиця дає мойбейк.
 * Шлях до curl обчислюється всередині скрипта ($.getenv), щоб у runtime-коді
 * плагіна не з'явилось жодного абсолютного системного шляху.
 */
function buildJobJsx({ configFile, codeFile }) {
    /* ⚠️ ЛАПКУВАННЯ РОБИТЬ shellQuote — та сама функція, яку бачать тести.
       Раніше тут жила ДРУГА реалізація: ES3-функція q(), яка лапки всередині
       шляху не екранувала взагалі. Виходило найгірше поєднання — тести зеленіли
       на buildCommand, якої в бою не існувало, а в бою працювала неперевірена
       q(). Шлях з апострофом розривав команду, curl не стартував зовсім, і
       користувач бачив не помилку, а мовчазний таймаут пулінгу. */
    const lit = (plat, v) => JSON.stringify(shellQuote(plat, v));
    const jsx = [
        '// generated by ExactFill; disposable',
        'var win = $.os.indexOf("Windows") >= 0;',
        // шлях до curl обчислюється на місці: у коді плагіна не має бути
        // жодного абсолютного системного шляху (лапки прямі — SystemRoot
        // лапок містити не може)
        'var curl = win ? ("\\"" + $.getenv("SystemRoot") + "\\\\System32\\\\curl.exe\\"") : ' + lit('darwin', '/usr/bin/curl') + ';',
        'var cfg  = win ? ' + lit('win32', configFile) + ' : ' + lit('darwin', configFile) + ';',
        'var code = win ? ' + lit('win32', codeFile) + ' : ' + lit('darwin', codeFile) + ';',
        'var cmd = curl + " --config " + cfg + " > " + code + " 2>&1";',
        'cmd = win ? ("start \\"\\" /b " + cmd) : (cmd + " &");',
        'var rc = -1;',
        'try { rc = app.system(cmd); } catch (e) { rc = "threw:" + e; }',
        '"spawned rc=" + rc;',
    ].join('\n');
    if (/[^\x00-\x7F]/.test(jsx)) throw new Error('generated jsx must stay ASCII');
    return jsx;
}

/**
 * ES3-скрипт DNS-прогріву: питає системний резолвер про ім'я ВІД ІМЕНІ
 * dscacheutil, а не Photoshop, і пише маркер, коли відповідь у кеші.
 *
 * ⚠️ ЧОМУ ЦЕ ПОТРІБНО: preflight — перший запит Photoshop до хоста. Якщо
 * фаєрвол ріже Photoshop, його DNS-запит у mDNSResponder застрягає на ~30 с,
 * а mDNSResponder зливає однакові запити: curl-фолбек питає те саме ім'я і
 * чекає разом із ним (виміряно: перелік моделей Gemini падав на 20 с у кожному
 * запуску, хоча з теплим кешем той самий curl давав 200 за 0,4 с). Коли ім'я
 * вже в кеші, Photoshop запиту назовні не робить — блок спрацьовує на connect,
 * preflight відмовляє швидко, і curl одразу доходить.
 *
 * Лише DNS, без з'єднання: фаєрвол не бачить нового процесу, що лізе в мережу,
 * і не питає про curl там, де прямий шлях і так працює. Лише macOS: на Windows
 * явища не спостерігали, а app.system там — це ще й вікно консолі.
 */
function buildWarmDnsJsx({ host, doneFile }) {
    if (!/^[A-Za-z0-9.-]+$/.test(String(host || ''))) throw new Error('warm-up host must be a plain hostname');
    const lit = v => JSON.stringify(shellQuote('darwin', v));
    const jsx = [
        '// generated by ExactFill; disposable',
        'var rc = "skipped";',
        'if ($.os.indexOf("Windows") < 0) {',
        '  var cmd = "(/usr/bin/dscacheutil -q host -a name " + ' + lit(host) +
            ' + " > /dev/null 2>&1; echo ok > " + ' + lit(doneFile) + ' + ") > /dev/null 2>&1 &";',
        '  try { rc = "spawned rc=" + app.system(cmd); } catch (e) { rc = "threw:" + e; }',
        '}',
        'rc;',
    ].join('\n');
    if (/[^\x00-\x7F]/.test(jsx)) throw new Error('generated jsx must stay ASCII');
    return jsx;
}

/**
 * Чи впав curl ще ДО відправки запиту — на резолві імені. Лише такий збій
 * безпечно повторювати навіть для POST: на сервер не пішло жодного байта.
 * exit 6 — «не вдалось визначити адресу», 28 з «Resolving» — резолв не встиг
 * за connect-timeout (застряглий запит у mDNSResponder, див. CONNECT_TIMEOUT_SEC).
 */
function isResolveFailure(code) {
    if (!code) return false;
    if (code.curlExit === 6) return true;
    return code.curlExit === 28 && /resolv/i.test(code.note || '');
}

/** `-w` віддає «<http_code> <exitcode>»; помилка curl може дописати текст. */
function parseWriteOut(text) {
    const raw = String(text == null ? '' : text).trim();
    if (!raw) return null;
    const m = raw.match(/(\d{3})\s+(\d+)\s*$/);
    if (!m) return { status: 0, curlExit: -1, note: raw.slice(0, 300) };
    const note = raw.slice(0, m.index).trim();
    return { status: Number(m[1]), curlExit: Number(m[2]), note: note.slice(0, 300) };
}

/** Заголовки з `dump-header` → мінімальний headers.get(). */
function parseHeaderDump(text) {
    const map = new Map();
    for (const line of String(text || '').replace(/\r\n/g, '\n').split('\n')) {
        const idx = line.indexOf(':');
        if (idx <= 0) continue;
        map.set(line.slice(0, idx).trim().toLowerCase(), line.slice(idx + 1).trim());
    }
    return { get: name => (map.has(String(name).toLowerCase()) ? map.get(String(name).toLowerCase()) : null) };
}

/** Людське пояснення кодів виходу curl, які трапляються насправді. */
function describeCurlExit(code) {
    if (code === 6) return curlI18n.t('transport.curlDns');
    if (code === 7) return curlI18n.t('transport.curlRefused');
    if (code === 28) return curlI18n.t('transport.curlTimeout');
    if (code === 35 || code === 60) return curlI18n.t('transport.curlTls');
    return curlI18n.t('transport.curlFailed', { code: String(code) });
}

/* ── Рантайм ───────────────────────────────────────────────────────────────── */

function setMode(next) {
    mode = ['auto', 'direct', 'curl'].includes(next) ? next : 'auto';
    routeDecided = false;               // ручний вибір скасовує попередній вердикт
    routeUseCurl = false;
    return mode;
}
const getMode = () => mode;
const noteDirectFailure = () => { directFailed = true; };
const resetDirectFailure = () => { directFailed = false; };
const isRouteDecided = () => routeDecided;

/**
 * Preflight: один дешевий keyless-запит, щоб дізнатися, чи взагалі виходить
 * прямий шлях. Будь-яка HTTP-відповідь (навіть 401/403/404) означає «мережа
 * працює» — нас цікавить факт відповіді, не її код.
 */
async function decideRoute(origin, { fetchImpl, timeoutMs = PREFLIGHT_MS } = {}) {
    if (routeDecided) return routeUseCurl;
    const doFetch = fetchImpl || (typeof fetch === 'function' ? fetch : null);
    routeDecided = true;
    routeUseCurl = false;
    if (!doFetch) return routeUseCurl;
    // ДО першого запиту Photoshop до хоста — інакше його застряглий DNS-запит
    // потягне за собою і curl-фолбек (див. buildWarmDnsJsx)
    if (!isWindows()) await warmDns(origin);
    const ctrl = typeof AbortController !== 'undefined' ? new AbortController() : null;
    const timer = ctrl ? setTimeout(() => ctrl.abort(), timeoutMs) : null;
    try {
        await doFetch(origin + '/', { method: 'GET', signal: ctrl ? ctrl.signal : undefined });
        console.log('[curl] preflight: прямий шлях працює');
    } catch (e) {
        const cap = await probe();
        routeUseCurl = cap.ok;
        console.log(routeUseCurl
            ? `[curl] preflight: прямий шлях не відповів (${e && e.message}) — беру curl`
            : `[curl] preflight: прямий шлях не відповів, curl теж недоступний (${cap.reason})`);
    } finally {
        if (timer) clearTimeout(timer);
    }
    return routeUseCurl;
}

/**
 * Чи маємо зараз іти через curl.
 *
 * ⚠️ В 'auto' недостатньо факту відмови прямого шляху: якщо перевірка можливостей
 * не пройшла (немає містка, шлях із кирилицею), маршрут непридатний, і вертати тут
 * true означало б гнати кожен наступний запит у транспорт, який не працює.
 */
function active() {
    if (mode === 'direct') return false;
    if (mode === 'curl') return true;
    return routeUseCurl || (directFailed && capabilityOk);
}

async function tempFolder() {
    const lfs = require('uxp').storage.localFileSystem;
    return lfs.getTemporaryFolder();
}

/** Створює (перезаписує) файл у тимчасовій папці плагіна. */
async function makeFile(folder, name) {
    const { storage } = require('uxp');
    return folder.createFile(name, { overwrite: true });
}

async function writeText(entry, text) {
    const { formats } = require('uxp').storage;
    await entry.write(text, { format: formats.utf8 });
}

async function writeBinary(entry, data) {
    const { formats } = require('uxp').storage;
    await entry.write(data, { format: formats.binary });
}

async function readTextSafe(entry) {
    const { formats } = require('uxp').storage;
    try { return await entry.read({ format: formats.utf8 }); } catch (e) { return ''; }
}

async function removeQuietly(entries) {
    for (const entry of entries) {
        if (!entry) continue;
        try { await entry.delete(); } catch (e) { /* лишиться в temp, не критично */ }
    }
}

/**
 * Одноразова перевірка можливостей: тимчасова папка з ASCII-шляхом і робочий
 * місток до ExtendScript. Результат кешується — це не безкоштовно.
 */
async function probe() {
    if (capability) return capability;
    try {
        const folder = await tempFolder();
        if (!isAsciiPath(folder.nativePath)) {
            // шлях у лог свідомо: без нього неможливо зрозуміти, чому транспорт
            // відмовився на чужій машині (найімовірніша причина — імʼя користувача
            // не латиницею, а профіль Windows складається саме з нього)
            console.log(`[curl] робоча папка не ASCII, лишаю прямий шлях: ${folder.nativePath}`);
            capability = { ok: false, reason: curlI18n.t('transport.nonAsciiPath') };
            capabilityOk = false;
            return capability;
        }
        const probeJsx = await makeFile(folder, 'exactfill-probe.jsx');
        await writeText(probeJsx, '"exactfill-bridge-ok";');
        const answer = await runJsx(probeJsx);
        await removeQuietly([probeJsx]);
        capability = answer === 'exactfill-bridge-ok'
            ? { ok: true, reason: '' }
            : { ok: false, reason: curlI18n.t('transport.bridgeUnavailable') };
    } catch (e) {
        capability = { ok: false, reason: e && e.message ? e.message : String(e) };
    }
    capabilityOk = capability.ok === true;
    return capability;
}

/**
 * DNS-прогрів імені хоста поза процесом Photoshop. Найкраща спроба: будь-яка
 * невдача (немає містка, шлях не ASCII, маркер не з'явився) лише пишеться в
 * лог, а preflight іде далі як раніше.
 */
async function warmDns(origin) {
    const started = Date.now();
    let host = '';
    const created = [];
    try {
        host = new URL(origin).hostname;
        const cap = await probe();
        if (!cap.ok) return false;
        const folder = await tempFolder();
        const id = `exactfill-dns-${Date.now().toString(36)}-${++seq}`;
        const done = await makeFile(folder, id + '.done');
        created.push(done);
        const jsx = await makeFile(folder, id + '.jsx');
        created.push(jsx);
        if (!isAsciiPath(done.nativePath)) return false;
        await writeText(jsx, buildWarmDnsJsx({ host, doneFile: done.nativePath }));
        const spawned = await runJsx(jsx);
        for (;;) {
            if ((await readTextSafe(done)).trim()) {
                console.log(`[curl] DNS ${host} прогріто за ${Date.now() - started} мс (${spawned})`);
                return true;
            }
            if (Date.now() - started > WARM_DNS_MS) break;
            await sleep(50);
        }
        console.log(`[curl] DNS ${host} не прогрівся за ${WARM_DNS_MS} мс (${spawned})`);
        return false;
    } catch (e) {
        console.log(`[curl] DNS-прогрів ${host} не вдався: ${e && e.message ? e.message : e}`);
        return false;
    } finally {
        await removeQuietly(created);
    }
}

/**
 * Виконує ExtendScript-файл і повертає його результат.
 *
 * ⚠️ Нативний шлях подія НЕ приймає: `{_path:'/abs'}` дає «invalid file token
 * used». Працює лише session token, і лише всередині executeAsModal.
 * Значення, яке віддав скрипт, приходить у `javaScriptMessage` — це і є
 * зворотний канал, тому дрібні відповіді через файли гонити не треба.
 */
async function runJsx(entry) {
    const { action, core } = require('photoshop');
    const lfs = require('uxp').storage.localFileSystem;
    const token = lfs.createSessionToken(entry);
    const result = await core.executeAsModal(
        () => action.batchPlay([{
            _obj: 'AdobeScriptAutomation Scripts',
            javaScript: { _path: token, _kind: 'local' },
            _options: { dialogOptions: 'dontDisplay' },
        }], { synchronousExecution: false }),
        { commandName: 'ExactFill network request' });
    const first = result && result[0];
    if (first && first._obj === 'error') throw new Error(curlI18n.t('transport.bridgeRefused'));
    return first ? first.javaScriptMessage : undefined;
}

const sleep = ms => new Promise(r => setTimeout(r, ms));

/**
 * Response-подібний об'єкт над файлами curl: рівно те, що використовує http.js
 * (`ok`, `status`, `headers.get`, `text()`, `body.getReader()`), і нічого більше.
 * Завдяки цьому провайдери й розбір SSE лишаються без змін.
 */
async function curlFetch(url, { method = 'GET', headers = {}, body,
                                timeoutMs = 300000, signal, stream = false } = {}) {
    const cap = await probe();
    if (!cap.ok) throw new Error(cap.reason);

    const folder = await tempFolder();
    const id = `exactfill-${Date.now().toString(36)}-${++seq}`;
    const files = {};
    const created = [];
    /* ⚠️ ЦЕЙ try — НЕ ГІГІЄНА ДИСКУ. У .cfg лежить заголовок Authorization
       разом із ключем API: його свідомо винесли у файл, щоб він не світився в
       `ps`. Отже прибирання файлів — єдине, що прибирає ключ. Раніше будь-який
       throw після створення файлів (найімовірніший — runJsx, для якого в i18n
       є окремий transport.bridgeRefused) лишав ключ у temp назавжди. */
    try {
    for (const [key, suffix] of [['cfg', '.cfg'], ['out', '.out'], ['hdr', '.hdr'],
                                 ['code', '.code'], ['jsx', '.jsx']]) {
        files[key] = await makeFile(folder, id + suffix);
        created.push(files[key]);
    }
    let bodyEntry = null;
    if (body !== undefined && body !== null) {
        bodyEntry = await makeFile(folder, id + '.body');
        created.push(bodyEntry);
        if (typeof body === 'string') await writeText(bodyEntry, body);
        else await writeBinary(bodyEntry, body instanceof Uint8Array ? body.buffer : body);
    }

    for (const entry of created) {
        if (!isAsciiPath(entry.nativePath)) {
            await removeQuietly(created);
            throw new Error(curlI18n.t('transport.nonAsciiPath'));
        }
    }

    await writeText(files.cfg, buildCurlConfig({
        url, method, headers,
        bodyFile: bodyEntry ? bodyEntry.nativePath : null,
        outFile: files.out.nativePath,
        headerFile: files.hdr.nativePath,
        timeoutSec: Math.ceil(timeoutMs / 1000),
        stream,
    }));
    await writeText(files.jsx, buildJobJsx({
        configFile: files.cfg.nativePath,
        codeFile: files.code.nativePath,
    }));

    const spawn = async () => {
        const spawned = await runJsx(files.jsx);
        console.log(`[curl] ${method} ${new URL(url).host} — ${spawned}`);
    };
    await spawn();

    /** Пулінг: чекаємо, поки curl допише файл статусу. */
    async function waitForCompletion(onPartial) {
        const started = Date.now();
        let seen = 0;
        let retries = 0;
        for (;;) {
            if (signal && signal.aborted) throw Object.assign(new Error('aborted'), { name: 'AbortError' });
            const code = parseWriteOut(await readTextSafe(files.code));
            if (onPartial) {
                const text = await readTextSafe(files.out);
                if (text.length > seen) { onPartial(text.slice(seen)); seen = text.length; }
            }
            // збій резолву — запит ще не пішов, повтор безпечний навіть для POST;
            // застряглий DNS-запит Photoshop відпускає ім'я за ~30 с (CONNECT_TIMEOUT_SEC)
            if (code && isResolveFailure(code) && retries < RESOLVE_RETRIES
                && Date.now() - started + 1000 < timeoutMs) {
                retries++;
                console.log(`[curl] резолв не вдався (curl exit ${code.curlExit}) — повтор ${retries}/${RESOLVE_RETRIES}`);
                await writeText(files.code, '');     // інакше пулінг перечитає старий код
                await sleep(1000);
                if (signal && signal.aborted) continue;
                await spawn();
                continue;
            }
            if (code) return code;
            if (Date.now() - started > timeoutMs + 5000) {
                throw Object.assign(new Error('timeout'), { name: 'AbortError' });
            }
            await sleep(stream ? 250 : 400);
        }
    }

    return { files, created, waitForCompletion, removeQuietly, readTextSafe };
    } catch (e) {
        await removeQuietly(created);
        throw e;
    }
}

/**
 * Обгортка з інтерфейсом Response для неструмового запиту.
 * Помилки лишаються тими самими типами, що й у прямому шляху: розбір тіла,
 * retry-after і тексти повідомлень робить http.js.
 */
async function fetchLike(url, init = {}) {
    const run = await curlFetch(url, init);
    const started = Date.now();
    try {
        const code = await run.waitForCompletion(null);
        console.log(`[curl] ← ${code.status} (curl exit ${code.curlExit}) за ${Date.now() - started} мс`);
        if (code.curlExit !== 0 || code.status === 0) {
            const detail = describeCurlExit(code.curlExit);
            throw new Error(code.note ? `${detail} (${code.note})` : detail);
        }
        const text = await run.readTextSafe(run.files.out);
        const headers = parseHeaderDump(await run.readTextSafe(run.files.hdr));
        return {
            ok: code.status >= 200 && code.status < 300,
            status: code.status,
            headers,
            text: async () => text,
            body: null,
        };
    } finally {
        await run.removeQuietly(run.created);
    }
}

/**
 * Струмовий варіант: reader над зростаючим файлом. Проміжні кадри реальні —
 * файл curl росте під час запиту (виміряно: 50 КБ/с рівно посекундно).
 */
async function fetchLikeStream(url, init = {}) {
    const run = await curlFetch(url, { ...init, stream: true });
    const chunks = [];
    let done = false;
    let failure = null;
    let finalText = '';

    /* ⚠️ Раніше прибирання жило ЛИШЕ всередині read() під `if (done)`. Це
       працює, поки споживач дочитує до кінця, — але requestStream у http.js
       кличе onEvent прямо в циклі читання. Варто обробнику preview кинути
       виняток, і read() більше не покличуть: .cfg (ключ API) та .body
       (зображення користувача) лишаються в temp. Тепер прибирання висить на
       завершенні pump і виконується рівно один раз. */
    let cleaned = false;
    const cleanup = async () => {
        if (cleaned) return;
        cleaned = true;
        await run.removeQuietly(run.created);
    };

    const pump = run.waitForCompletion(part => chunks.push(part))
        .then(code => {
            console.log(`[curl] ← stream ${code.status} (curl exit ${code.curlExit})`);
            if (code.curlExit !== 0 || code.status === 0) {
                failure = new Error(code.note
                    ? `${describeCurlExit(code.curlExit)} (${code.note})`
                    : describeCurlExit(code.curlExit));
            }
            return code;
        })
        .catch(e => { failure = e; return null; })
        .then(async code => {
            // останнє читання ДО видалення: після delete файл не прочитати, а
            // text() — запасний шлях http.js, коли reader недоступний
            finalText = await run.readTextSafe(run.files.out);
            done = true;
            await cleanup();
            return code;
        });

    // статус відомий лише після завершення curl, тому для SSE віддаємо 200
    // оптимістично, а справжню помилку кидаємо в reader — саме там її ловить http.js
    return {
        ok: true,
        status: 200,
        headers: parseHeaderDump(''),
        text: async () => { await pump; return finalText; },
        body: {
            getReader() {
                return {
                    async read() {
                        for (;;) {
                            if (chunks.length) return { done: false, value: chunks.shift() };
                            if (done) {
                                await cleanup();
                                if (failure) throw failure;
                                return { done: true, value: undefined };
                            }
                            await sleep(200);
                        }
                    },
                };
            },
        },
    };
}

module.exports = {
    // чисте, для тестів
    isAsciiPath, quoteConfigValue, buildCurlConfig, shellQuote,
    buildJobJsx, buildWarmDnsJsx, isResolveFailure, parseWriteOut, parseHeaderDump, describeCurlExit,
    CONNECT_TIMEOUT_SEC, RESOLVE_RETRIES,
    // стан і рантайм
    setMode, getMode, active, noteDirectFailure, resetDirectFailure,
    isRouteDecided, decideRoute, PREFLIGHT_MS,
    probe, fetchLike, fetchLikeStream,
};
