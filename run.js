/* ============================================================================
 *  run.js — головний потік: область → захоплення → провайдер → Smart Object.
 * ============================================================================ */

/*  Тут НЕМА геометрії (geometry.js), НЕМА роботи з пікселями (capture.js),
 *  НЕМА вставки (place.js) і НЕМА знання про провайдерів (providers/).
 *
 *  Варіацій тут свідомо немає. Вони вставляли N шарів один поверх одного з
 *  однаковою маскою: заплатив за чотири, а порівнювати доводилось кліканням
 *  видимості в палітрі шарів. Замість них — «Перегенерувати» (та сама область,
 *  без нового виділення) і кеш результатів (повторна вставка безкоштовна). */

const { app, core } = require('photoshop');

/** Найбільший кадр запиту з позначками — див. capturePayload. */
const MARKUP_MAX_PX = 2048 * 2048;

const geometry       = require('./geometry.js');
const place          = require('./place.js');
const providers      = require('./providers/index.js');
const capture        = require('./capture.js');
const cache          = require('./cache.js');
const historyManager = require('./history.js');
const mainI18n       = require('./i18n.js');
const { LS, currentProvider, readSettings } = require('./panel-settings.js');
const { $, state, setStatus, setBusy, showPreview, canRefine } = require('./panel-ui.js');
const {
    readSelectionBounds, expandForContext, inputPlan, markupLayerFor,
} = require('./panel-plan.js');
const { recordUsage, renderCache, renderHistory, buildPrompt } = require('./panel-lists.js');
const { refreshTransportBadge } = require('./panel-models.js');

/* ── Вставка ───────────────────────────────────────────────────────────────── */

/**
 * Один шлях вставки для НОВОЇ генерації і для повтору з кешу — щоб маска,
 * канал і залишок рахувались однаково і не розходились між двома копіями коду.
 */
async function insertImage(b64, ctx, target, feather) {
    await core.executeAsModal(async () => {
        const channelName = 'AiSel_' + Date.now();
        let haveChannel = false;
        try {
            // Під час довгої генерації користувач може змінити виділення. Не
            // застосовуємо чужу маску до старої області: канал зберігаємо лише
            // коли поточні bounds усе ще збігаються з цільовими.
            const current = await readSelectionBounds(app.activeDocument).catch(() => null);
            const currentTarget = current && current.bounds ? geometry.integerTarget(current.bounds) : null;
            const sameTarget = currentTarget && ['left', 'top', 'right', 'bottom']
                .every(k => currentTarget[k] === target[k]);
            if (!sameTarget) throw new Error('активне виділення змінилося — використовую цільовий прямокутник');
            // Офіційний DOM Selection API (PS 25+). Попередній batchPlay
            // помилково кодував selection як enum і тому не створював канал.
            await app.activeDocument.selection.save(channelName);
            haveChannel = true;
        } catch (e) {
            // Немає активного виділення (типовий випадок повтору з кешу) —
            // place.js побудує маску з прямокутника target.
            console.log('[main] виділення в канал не збережено:', e.message);
        }
        try {
            const report = await place.placeGeneratedSmartObject(
                b64, ctx, haveChannel ? channelName : null,
                { maskFeather: feather, maskBounds: target });
            const r = report.residual || {};
            const el = $('residual-text');
            if (el) {
                const zero = [r.dx, r.dy, r.dw, r.dh].every(v => Math.abs(Number(v) || 0) < 0.01);
                /* ⚠️ Відкат на прямокутну маску був ЛИШЕ в консолі. А це саме той
                   випадок, коли форма виділення переставала різати шар: усе, що
                   ділить з ціллю bounding box, лишалось перемальованим. Мовчати
                   про це не можна — користувач дивиться на результат, а не в лог. */
                const fallback = haveChannel ? '' : ` · ${mainI18n.t('residual.rectMask')}`;
                el.textContent = (zero
                    ? mainI18n.t('residual.exact')
                    : mainI18n.t('residual.value', r)) + fallback;
                el.className = 'residual' + (zero && haveChannel ? ' ok' : ' warn');
            }
            console.log('[main] residual', JSON.stringify(report.residual),
                report.warnings.length ? 'warnings: ' + report.warnings.join('; ') : '');
        } finally {
            if (haveChannel) {
                try {
                    await app.activeDocument.channels.getByName(channelName).remove();
                } catch (e) {}
            }
        }
    }, { commandName: mainI18n.t('command.insert') });
}

async function reinsert(cacheId) {
    if (state.busy) return;
    const entry = cache.list().find(e => e.id === cacheId);
    if (!entry) { setStatus(mainI18n.t('cache.missing')); renderCache(); return; }
    const doc = app.activeDocument;
    if (!doc) { await core.showAlert(mainI18n.t('alert.openDocument')); return; }

    setBusy(true);
    try {
        setStatus(mainI18n.t('cache.reading'));
        const b64 = await cache.get(cacheId);
        if (!b64) { setStatus(mainI18n.t('cache.fileMissing')); renderCache(); return; }
        const m = entry.meta || {};
        // Якщо є активне виділення — вставляємо в НЬОГО; інакше в збережену область.
        const sel = await readSelectionBounds(doc).catch(() => null);
        let ctx = m.ctx, target = m.target;
        if (sel && sel.bounds) {
            target = geometry.integerTarget(sel.bounds);
            ctx = expandForContext(target, doc, Number(m.padPercent) || 0);
            setStatus(mainI18n.t('cache.insertCurrent'));
        } else if (!ctx) {
            setStatus(mainI18n.t('cache.noCoordinates'));
            return;
        } else {
            setStatus(mainI18n.t('cache.insertSaved'));
        }
        showPreview(b64);
        await insertImage(b64, ctx, target, readSettings().feather);
        setStatus(mainI18n.t('cache.inserted'));
    } catch (e) {
        console.error('[main] повтор із кешу:', e);
        setStatus(mainI18n.t('error.failed', { error: e.message || e }));
    } finally {
        setBusy(false);
    }
}

/* ── Головний потік ────────────────────────────────────────────────────────── */

/**
 * Передумови запуску. Кожна відмова — showAlert і null; тримати їх в onGenerate
 * означало б двадцять рядків guard-ів перед першою корисною дією.
 */
async function collectRunInputs(mode) {
    const doc = app.activeDocument;
    if (!doc) { await core.showAlert(mainI18n.t('alert.openDocument')); return null; }

    const model = localStorage.getItem(LS.model);
    if (!model) { await core.showAlert(mainI18n.t('alert.chooseModel')); return null; }

    /* Лише «Перегенерувати» бере старий промпт. «Уточнити» — навпаки: увесь
       його сенс у НОВОМУ тексті, тому він читає поле, як і звичайний запуск. */
    const prompt = mode === 'again' && state.lastRun ? state.lastRun.prompt : buildPrompt();
    if (!prompt) { await core.showAlert(mainI18n.t('alert.writePrompt')); return null; }

    const provider = currentProvider();
    const apiKey = await window.aiAuth.getKey(provider.keyName);
    if (!apiKey) {
        await core.showAlert(mainI18n.t('alert.noKey', { provider: provider.label }));
        return null;
    }
    return { doc, provider, model, prompt, apiKey, s: readSettings() };
}

/**
 * Область: або з живого виділення, або та сама, що минулого разу.
 * null означає «працювати нема з чим», alert уже показано.
 */
async function resolveRegion(reuse, doc, padPercent) {
    if (reuse && state.lastRun && state.lastRun.target) {
        setStatus(mainI18n.t('status.sameArea'));
        /* Область та сама, а відступ контексту читаємо ЗАРАЗ. ⚠️ Раніше сюди
           поверталось збережене state.lastRun.ctx — і зміна повзунка «контекст» перед
           «Перегенерувати» мовчки не діяла: той самий кадр, та сама ціна,
           жодного натяку в інтерфейсі (виміряно 2026-09-09). */
        return { target: state.lastRun.target, ctx: expandForContext(state.lastRun.target, doc, padPercent) };
    }
    setStatus(mainI18n.t('status.readSelection'));
    const sel = await core.executeAsModal(() => readSelectionBounds(app.activeDocument),
        { commandName: mainI18n.t('command.readSelection') });
    if (!sel || !sel.bounds) { await core.showAlert(mainI18n.t('alert.selectArea')); return null; }

    const target = geometry.integerTarget(sel.bounds);
    if (target.w < 1 || target.h < 1) {
        await core.showAlert(mainI18n.t('alert.emptySelection'));
        return null;
    }
    if (!sel.solid) {
        // Не проблема: маска шару робиться з каналу справжнього виділення,
        // тому ласо й еліпс обрізаються правильно. Запит іде по bounding box.
        console.log('[main] виділення не прямокутне — запит по bounding box, ' +
                    'маска шару по фактичній формі');
    }
    return { target, ctx: expandForContext(target, doc, padPercent) };
}

/** Захоплення пікселів плюс маска запиту — те, що піде в тіло запиту. */
async function capturePayload({ s, provider, model, ctx, target }) {
    /* Позначки читаємо ПЕРШИМИ: від них залежить, чи буде маска (разом їх не
       можна), а від маски — формат входу.

       ⚠️ Не вдалось прочитати позначки — ЗУПИНЯЄМОСЬ до запиту. Раніше запит
       мовчки йшов без них (2026-11-30, 16-бітний документ): людина малювала
       стрілки, платила, а модель їх не бачила, і причина була лише в лозі. */
    const markupLayer = markupLayerFor(app.activeDocument, provider, model, s);
    /* ⚠️ OpenAI: «Markup edits support at most 16,777,216 pixels per image»
       (400, виміряно 2026-11-30 на кадрі 7093×4734). Беремо 4 МП, а не ліміт:
       модель однаково малює ~1–4 МП, а 16 МП — це 12+ МБ через мобільний
       інтернет і ризик перевищити 20 МБ data URL. Вхід і позначки зменшуються
       до ОДНОГО розміру — інакше OpenAI відхилить markup. */
    const outSize = markupLayer ? geometry.fitPixels(ctx.w, ctx.h, MARKUP_MAX_PX) : null;
    let markup = null;
    if (markupLayer) {
        setStatus(mainI18n.t('status.capturingMarkup'));
        const docMode = String(app.activeDocument.mode);
        const got = await core.executeAsModal(() => capture.captureMarkup(ctx, markupLayer.id, docMode, outSize),
            { commandName: mainI18n.t('command.capture') });
        if (got.reason) {
            console.warn('[main] позначки не прочитано:', got.reason);
            await core.showAlert(mainI18n.t('alert.markupFailed', {
                layer: markupLayer.name, reason: got.reason,
            }));
            return null;
        }
        markup = got.blob;
        if (outSize) console.log(`[main] кадр ${ctx.w}×${ctx.h} зменшено до ${outSize.w}×${outSize.h} (ліміт markup)`);
        console.log(`[main] позначки «${markupLayer.name}»: ` +
                    `${got.painted >= 0 ? `${got.painted} пікс.` : 'PNG від Photoshop'}, ` +
                    `${(markup.size / 1024).toFixed(1)} КБ`);
    }

    /* Рішення про маску ухвалюємо ДО захоплення: OpenAI вимагає, щоб вхід і
       маска були одного формату, тому наявність маски визначає формат входу. */
    const { wantMask } = inputPlan(s, provider, ctx, Boolean(markup), model);

    /* Gemini (Nano Banana 3): основа з маскою — від 512 по меншій стороні до 2K
       (≈4.2 МП), і маска того самого розміру. Тому кадр зменшуємо/збільшуємо
       силами Photoshop, а маску будуємо одразу в цьому розмірі. */
    const caps = provider.capsFor ? provider.capsFor(model) : {};
    const maskOut = wantMask && caps.maskMaxPx
        ? geometry.fitPixelRange(ctx.w, ctx.h, caps.maskMinEdge || 1, caps.maskMaxPx)
        : null;
    if (maskOut) console.log(`[main] кадр ${ctx.w}×${ctx.h} → ${maskOut.w}×${maskOut.h} (межі маски моделі)`);

    let cap = { blob: null, lossless: false };
    if (!s.ignorePixels) {
        setStatus(mainI18n.t('status.capturing'));
        cap = await core.executeAsModal(
            exec => capture.captureRegion(ctx, s.layerOnly, s.lossless, wantMask, {
                hideMarkup: Boolean(markupLayer), outSize: markup ? outSize : maskOut,
                hostControl: exec && exec.hostControl,
            }),
            { commandName: mainI18n.t('command.capture') });
        console.log(`[main] захоплено: ${cap.docMode} ${cap.bpc}біт` +
                    `${cap.viaDuplicate ? ' (через дублікат)' : ''}` +
                    `${cap.lossless ? ' PNG' : ' JPEG'}`);
    }

    /* Форму виділення читаємо ОКРЕМИМ модальним блоком, уже знаючи режим
       документа: у CMYK getSelection валить Photoshop, і туди ми не йдемо. */
    let shape = null;
    if (wantMask) {
        const got = await core.executeAsModal(() => capture.selectionShape(ctx, target, cap.docMode),
            { commandName: mainI18n.t('command.readSelection') });
        shape = got.data;
        if (got.reason) console.warn('[main] форма виділення недоступна, маска прямокутна:', got.reason);
    }

    const mask = wantMask
        ? capture.maskForRequest({ ctx, target, feather: s.feather, input: cap.blob, shape,
                                   polarity: provider.maskPolarity || 'alpha', out: maskOut })
        : { blob: null, bytes: 0, reason: '' };
    if (mask.reason) console.warn('[main] маски не буде:', mask.reason);
    else if (mask.blob) console.log(`[main] маска ${mask.width}×${mask.height} (${mask.source}), ` +
                                    `край ${s.feather} px: ${(mask.bytes / 1024).toFixed(1)} КБ`);

    return { input: cap.blob, mask: mask.blob, markup };
}

/** Пам'ять про запуск: кеш, історія і кнопки повтору. */
async function rememberRun(meta, image, s) {
    const cacheId = await cache.save(image, meta);
    renderCache();
    // cacheId у state.lastRun — щоб перший хід «Уточнити» мав звідки взяти пікселі,
    // не тримаючи мегабайти base64 у пам'яті панелі між запусками.
    state.lastRun = { ...meta, cacheId };
    historyManager.add({ ...meta, cacheId, settings: s });
    renderHistory();
}

/**
 * Уточнення: запит до провайдера плюс те, що треба знати вставці.
 *
 * ⚠️ ГЕОМЕТРІЯ БЕРЕТЬСЯ З ТОГО ЗАПУСКУ, ЯКИЙ УТОЧНЮЄМО, а не з поточних
 * налаштувань. Уточнюється вже намальована плитка; якби ми, як «Перегенерувати»,
 * перечитали повзунок контексту, картинка лягла б у кадр, якого не зображує.
 */
async function runRefine({ provider, model, prompt, apiKey, s }) {
    const previousImage = state.lastRun.responseId ? null : await cache.get(state.lastRun.cacheId);
    if (!state.lastRun.responseId && !previousImage) {
        await core.showAlert(mainI18n.t('cache.fileMissing'));
        return null;
    }
    setStatus(mainI18n.t('status.refining'));
    const plan = state.lastRun.plan || geometry.planRequest(provider.capsFor(model), state.lastRun.ctx, s.quality);
    console.log('[main] уточнення:', JSON.stringify(plan),
                'ctx', state.lastRun.ctx.w + '×' + state.lastRun.ctx.h,
                state.lastRun.responseId ? 'продовження розмови' : 'перший хід');

    const res = await provider.refine({
        apiKey, model, prompt, plan, quality: s.quality,
        previousResponseId: state.lastRun.responseId || null,
        previousImage,
        signal: state.abortCtrl ? state.abortCtrl.signal : undefined,
        onPartial: s.livePreview ? (b64, idx) => {
            showPreview(b64);
            setStatus(mainI18n.t('status.partial', { number: (idx ?? 0) + 1 }));
        } : null,
        onProgress: st => setStatus(st),
    });
    return { res, plan, ctx: state.lastRun.ctx, target: state.lastRun.target };
}

async function onGenerate(mode) {
    if (state.busy) return;
    const refining = mode === 'refine';
    if (refining && !canRefine()) {
        await core.showAlert(mainI18n.t('plan.refineNoRun'));
        return;
    }

    const run = await collectRunInputs(mode);
    if (!run) return;
    const { doc, provider, model, prompt, apiKey, s } = run;

    const docId = doc.id;
    state.abortCtrl = typeof AbortController !== 'undefined' ? new AbortController() : null;
    setBusy(true);
    showPreview(null);
    const residual = $('residual-text');
    if (residual) residual.textContent = '';

    try {
        let res, plan, ctx, target, input = null, refBlobs = [];

        if (refining) {
            const done = await runRefine({ provider, model, prompt, apiKey, s });
            if (!done) return;
            ({ res, plan, ctx, target } = done);
        } else {
            /* 1. Область */
            const region = await resolveRegion(mode === 'again', doc, s.padPercent);
            if (!region) return;
            ({ target, ctx } = region);

            /* 2. Що просити в провайдера */
            plan = geometry.planRequest(provider.capsFor(model), ctx, s.quality);
            console.log('[main] план запиту:', JSON.stringify(plan), 'ctx', ctx.w + '×' + ctx.h);

            /* 3. Пікселі й маска — документ користувача не змінюється */
            const payload = await capturePayload({ s, provider, model, ctx, target });
            if (!payload) { setStatus(mainI18n.t('status.markupStopped')); return; }
            input = payload.input;

            /* 4. Генерація — поза модальним контекстом, щоб Photoshop не блокувався */
            setStatus(mainI18n.t('status.generating'));
            const wantPreview = s.livePreview && provider.supportsStream !== false;
            refBlobs = (provider.supportsReferences !== false)
                ? state.references.map(r => r.blob) : [];

            res = await provider.generate({
                apiKey, model, prompt,
                imageBlob: input, maskBlob: payload.mask, markupBlob: payload.markup,
                references: refBlobs,
                plan,
                background: s.transparent && providers.supports(provider, model, 'transparent')
                    ? 'transparent' : null,
                quality: s.quality,
                ignorePixels: s.ignorePixels,
                signal: state.abortCtrl ? state.abortCtrl.signal : undefined,
                onPartial: wantPreview ? (b64, idx) => {
                    showPreview(b64);
                    setStatus(mainI18n.t('status.partial', { number: (idx ?? 0) + 1 }));
                } : null,
                onProgress: st => setStatus(st),
            });
        }

        const images = (res && res.images) || [];
        if (!images.length) { await core.showAlert(mainI18n.t('alert.noImages')); return; }
        showPreview(images[0]);

        // Записуємо одразу після успішної відповіді API: гроші вже витрачені,
        // навіть якщо користувач перемкне документ і вставку доведеться скасувати.
        /* ⚠️ route у записі — не прикраса. Прогноз ціни бере медіану ВЛАСНИХ
           запитів користувача; токени розмови й токени images/edits — різні
           величини, і змішані в одну медіану вони зіпсували б обидві оцінки. */
        recordUsage({
            provider: provider.id,
            providerLabel: provider.label,
            model,
            quality: s.quality,
            plan,
            route: refining ? 'responses' : 'edits',
            imageCount: images.length,
            hasImageInput: refining || !!input || refBlobs.length > 0,
        }, res.usage);

        /* 5. Вставка */
        if (!app.activeDocument || app.activeDocument.id !== docId) {
            await core.showAlert(mainI18n.t('alert.documentChanged'));
            return;
        }
        setStatus(mainI18n.t('status.inserting'));
        await insertImage(images[0], ctx, target, s.feather);

        /* 6. Пам'ять про запуск.
           Уточнення НЕ переписує prompt: «Перегенерувати» після нього має
           означати «той самий початковий задум наново», а не повтор репліки
           «зроби тінь м'якшою» по вихідних пікселях. Змінюються лише ланка
           розмови (responseId) і кадр, який тепер уточнюємо (cacheId у rememberRun). */
        await rememberRun({
            prompt: refining ? state.lastRun.prompt : prompt,
            provider: provider.id, model, ctx, target, plan,
            padPercent: refining ? state.lastRun.padPercent : s.padPercent,
            quality: s.quality,
            responseId: res.responseId || null,
            turn: refining ? (state.lastRun.turn || 1) + 1 : 1,
            refinedWith: refining ? prompt : undefined,
        }, images[0], s);
        setStatus(mainI18n.t('status.done'));

    } catch (e) {
        if (e && e.cancelled) {
            setStatus(mainI18n.t('status.cancelled'));
        } else {
            console.error('[main]', e);
            await core.showAlert(mainI18n.t('error.failed', { error: e && e.message ? e.message : e }));
            setStatus(mainI18n.t('status.error'));
        }
    } finally {
        state.abortCtrl = null;
        setBusy(false);
        // 'auto' могло перемкнутися на curl усередині цього запуску — бейдж має
        // показувати фактичний маршрут, а не той, що був на старті
        try { refreshTransportBadge(); } catch (e) {}
    }
}

/** Скасувати активний запит. Повертає true, якщо було що скасовувати. */
function cancelRun() {
    if (!state.abortCtrl) return false;
    state.abortCtrl.abort();
    setStatus(mainI18n.t('status.cancelling'));
    return true;
}

module.exports = { onGenerate, reinsert, cancelRun };
