# Платформа: граблі Photoshop/UXP і рішення

Що не видно з коду: чому так зроблено, що пробували й відкинули, що виміряно в хості всупереч
документації. Сигнатури модулів — `CONTRACTS.md`, сирі виміри — `verify/README.md`.
Виміри — Photoshop 27.5 (2026), macOS, якщо не сказано інше.

## ⚠️ Головне: imaging API не працює поза RGB

- `imaging.getPixels` / `putPixels` / `createImageDataFromBuffer` / `getSelection` — **лише RGB,
  Grayscale, Lab**. У CMYK `getData()` **валить Photoshop** (SIGSEGV); Bitmap/Indexed/Multichannel
  падають gracefully. У `putPixels` немає `colorSpace`, а `createImageDataFromBuffer.colorSpace` CMYK
  не приймає → CMYK-`imageData` не сконструювати → будь-який маршрут через `putPixels` змушує
  конвертувати весь документ.
- **Читати не-RGB:** `doc.duplicate()` → `convertMode` на **копії** → `saveAs.jpg` → закрити копію.
  Перед `convertMode` перевіряти `app.activeDocument.id === dup.id`: без `_target` команда діє на
  активний документ.
- **Вставляти:** `placeEvent` із session token файлу — Photoshop сам конвертує колір, документ лишається
  CMYK/16-біт. Далі виміряти рамку → масштаб → `move`.
- `componentSize: 8` у `getPixels` замінює `convertMode depth:8`, але з 16-бітного документа буває
  «Photoshop Error. Code: -1» (регресія з PS 26.3) — завжди мати фолбек на дублікат.
- Діапазон 16-біт в UXP — `[0..32768]`, не `[0..65535]`: ручне `>>8` дає вдвічі темніше. Не конвертувати
  вручну — просити `componentSize: 8`.

## Пробували і відкинули

| Що | Чому |
|---|---|
| Лікувати зсув вставки `Math.round` | Округлення центру саме дало детермінований зсув +1 px при непарній ширині. Контур був розімкнутий: код не читав, де шар опинився. Лікування — виміряти after-стан |
| `putPixels` + `newPlacedLayer` + `transform` | Вимагає RGB 8-біт → конвертація CMYK→RGB→CMYK необоротна (100 %K стає rich black), SO зберігає дробову геометрію → напівпрозорі краї |
| `convertMode` на живому документі + відкат історії | На етапі вставки відкат зняв би й саму вставку |
| PNG зі stored-deflate | Маска 1024² = рівно 4 MiB при ліміті OpenAI <4 MB. Потрібен справжній deflate (fixed-Huffman + RLE) |
| `transform` `rectangle`→`quadrilateral` для абсолютної рамки SO | **Не робить нічого й повертає успіх** — у всіх варіантах одиниць. Ловиться лише виміром |
| `transform` з `offset` + percent | `offset` рахується не від центру рамки — шар їхав на 1200–1800 px. Позицію — окремим `move` |
| `batchPlay({_obj:'feather'})` | Системний діалог «команда недоступна». Брати DOM `selection.feather(radius, true)` (PS 25+) |
| descriptor `{_ref:'channel', _enum:'channel', _value:'selection'}` | Хибний (selection — property reference): канал і резервна маска тихо не створювались. Брати `selection.save/load/selectRectangle` |
| Фільтр/позначка моделей за `/v1/models` OpenAI | Каталог ≠ доступ (див. «Моделі») |
| `chatgpt-image-latest` | Лише фіксовані розміри (вбиває точну вставку), рухома ціль і рухома ціна при статичних `caps`/`usage.js` |
| Windows one-click скрипти (`deploy.ps1`, `.cmd`) | Прив'язка до версії Photoshop і PowerShell/UAC — крихко. Канон — один ZIP |

## Виміряно в хості — чого документація не каже

- **`smartObjectMore.transform` — координати документа**, 8 чисел TL→TR→BR→BL, `double`.
  `layer.bounds` для виміру не годиться: лише непрозорі пікселі в межах канви.
- `place` **не конвертує документ** (CMYK 8/16, RGB 16/32, Gray 16) — один крок в історії.
- **`distanceUnit` у `move` — пункти (1/72″)**, не пікселі. Правильно — `pixelsUnit`.
- `nonAffineTransform` присутній завжди й після чистого `place` дублює `transform`; перекіс — це розбіжність, не присутність.
- Дробового зсуву нема (`move(0.25, −0.75)` → `(0, −1)`); після масштабу Photoshop сам прилипає до цілого.
- Smart Object тримає нативний растр — повторні масштабування не деградують.
- **`pHYs` усуває PPI-масштабування Place** (без нього 1024 px у 300-ppi стає 4266.667). Тому
  **`output_format` OpenAI мусить лишатись `png`**: у WebP поля роздільності нема. JPEG Gemini ставиться
  рівно незалежно від JFIF density.
- Fit-to-canvas реальний (1024 у канві 800×600 → 600×600), але при «виміряти → діяти» це лише ресемпл.
- **`getSelection` ігнорує `sourceBounds`** — повертає рамку самого виділення. Читати `res.sourceBounds` і
  блітити у свій буфер за зсувом. Node-стаб цього не показує.
- Adobe не документує batchPlay-ID — відсутність у довіднику не ознака ризику; перевіряти записом дії
  (Alchemist) або `.psjs`.

## 16 біт без копії документа (2026-11-30)

- Копія документа (`doc.duplicate()`) **видна людині**: Photoshop на мить перемикає вкладку — «картинка
  скаче». Раніше 16-бітні документи йшли через копію ЗАВЖДИ (`componentSize:8` → `Code: -1`/`-32005`).
- Тепер прямий шлях просить рідні `componentSize:16` (діапазон **0..32768**) і зводить до 8 біт у JS
  (`capture.toRgb8`, гейт `test/capture-pixels.test.js`); зменшення — `targetSize` (розмір перевіряється).
- Шари позначок для композиту ховаються на оригіналі під `hostControl.suspendHistory` і
  `resumeHistory(id, false)` — відкат без запису в історії. Копія лишається запасним шляхом (CMYK, 32 біт,
  PNG > `LOSSLESS_MAX_PX`). Виміряно наживо 2026-11-30: 7093×4734 16 біт → без копії, 1 с, кольори вірні.

## Дві маски, і вони різні

- **Маска запиту** (`png.js:buildRectMaskPng`) — завжди прямокутник bbox виділення; alpha 0 = змінити.
  Йде лише при контексті > 0 (при 0 кадр = виділенню). Відступ — від довшої сторони (`expandForContext`).
- **Маска шару** (`place.js:applySelectionMask`) — справжня форма через канал (`selection.save` → `load` →
  reveal). Ласо захищає документ, але не запит: модель отримує прямокутну дірку й платимо за bbox.
  Змінили виділення під час генерації → фолбек на прямокутну маску, видно в `residual.rectMask`.
- **Маска PNG + вхід JPEG = маска мовчки не діє** (OpenAI вимагає однаковий формат і розмір, сервер не
  сварить). Вище `LOSSLESS_MAX_PX` вхід деградує в JPEG → баг «модель не бачить виділення» плаває.
  Рішення про маску й формат — одна функція `inputPlan()`; гейт рахує кількість копій формули.
- М'який край шару: UI = повна ширина переходу; `radius = width/2`, `selection.contract(radius)` і
  `feather(radius)` — перехід усередині виділення (симетричний feather обривався лінією на краю SO).
  Радіус ≤ чверть меншої сторони − 1. Діапазон UI 0–256 px.
- **Позначки (OpenAI `markup`, 2026-11-30) замінюють маску запиту, а не доповнюють**: разом із `mask` —
  400. Шар за назвою `markup`/`позначки` (`layer-tree.findMarkupLayer`), пікселі — `getPixels` з `layerID`
  (**16-біт RGB: `Code: -32005`, виміряно 2026-11-30** → запасний шлях через дублікат 8 біт, він же для
  CMYK; не прочитано — стоп до запиту з alert, а не запит без позначок), кадр збирається вручну за `sourceBounds`, як у
  `selectionShape`. Вхід тоді — лише через дублікат зі схованими шарами позначок (композит `getPixels`
  шар не виключає, а документ користувача не чіпаємо). **Ліміт OpenAI для markup — 16 777 216 пікс. на
  зображення** (400, виміряно 2026-11-30 на 7093×4734); беремо `MARKUP_MAX_PX` = 4 МП, вхід і позначки
  зменшує копія (`imageSize`) до одного `outSize`. Запит — JSON `/v1/images/edits` з data URL
  (`images[]`, `markup.image_url`, ≤20 971 520 символів), не multipart. **Наживо не перевірено.**
- Режим «лише активний шар»: на дублікаті рекурсивно лишати видимою гілку активного шару (видалення
  top-level сусідів знищить вкладений шар разом із групою).

## Моделі

- **Усе знання — у `caps` моделі** (розмір, рівні якості, `inputFidelity`, `stablePx`). Рядкові винятки за
  назвою ламали чотири файли частково. Нова модель — `MODELS` + ціна в `usage.js`; гейт — `test/models.test.js`.
- Рівні `xhigh`/`max` приймає лише 2.5 (інші → 400). **2.6 (2026-11-04) поки має класичні рівні**: довідник
  OpenAI називає `xhigh`/`max` лише для 2.5; живий вимір — `verify/check-models.sh --paid`, крок 4. `coerceQuality` зводить **лише вниз**, і зведене
  не пишеться в localStorage (там побажання користувача).
- `xhigh`/`max` не дають більше пікселів за `high` — купують зусилля рендера. **Вихідні токени не ростуть
  із площею** (3.6 МП max = ~5400 токенів).
- **OpenAI `/v1/models` — каталог, а не право доступу**: нові моделі працювали, хоча в каталозі їх не
  було. `models()` OpenAI у мережу не ходить (гейт-тест). Для Google навпаки — ListModels є правдою.
- Безкоштовна проба доступу: навмисно невалідний запит (`size=1x1`), читати причину відмови
  (`model_not_found` vs скарга на `size`). **Завжди з контролями** (реальна й неіснуюча модель). Скрипт —
  `verify/check-models.sh`. Gemini: `countTokens` з контролем; порожнє тіло `generateContent` не розрізняє.
  Розвідка полів Gemini: `contents: []` + поле → `Unknown name` / `Invalid value` / валідне.
- **Вимкнення — `RETIRED` за датою** (`Map id → {shutdown, replacement}`): реліз живе в користувачів
  місяцями. Ховається з 00:00 UTC дня вимкнення; заміна — явна (mini → Flare, не `list[0]`, щоб не
  підняти рахунок мовчки); 404 на вимкненій → `error.modelRetired`. Ціни вимкнених лишаються в `usage.js`.
  Тести не прив'язувати до моделі, що вимикається.
- Google: ID нових моделей може не містити `-image` → розбір каталогу — `pickImageModels()`; **порядок
  `FALLBACK_MODELS` = дефолт**. ListModels перелічує й вимкнені. Дати вимкнення звіряти на обох сторінках
  Google (pricing і deprecations суперечать).
- **Gemini `generateContent` віддає JPEG**; з Nano Banana 3 (2026-12-08) приймається `responseFormat.image.mimeType:
  IMAGE_PNG` — плагін просить його лише з прозорим фоном. `png.prepareForPlace()` визначає формат за байтами.
- **Nano Banana 3 у `generateContent`** (поля — 400-проби, поведінка — платні виміри 2026-12-08, ≈$0.11):
  `imageConfig.imageSize: 'WxH'` без `aspectRatio` → рівно 960×576 на запит 960×576 (оплата 1K, 7 с);
  `imageConfig.background: TRANSPARENT` + PNG → RGBA, 65 % пікселів α=0; маска: `Part.imageMetadata.referenceType`
  `BASE_IMAGE`/`MASK` на частинах-зображеннях, маска — сірий PNG, **біле = змінити** (у OpenAI навпаки) —
  поза маскою кадр не змінився. Основа 600×360 → 400 «invalid argument»: плагін тягне меншу сторону до 512
  і площу ≤ 2048² (`geometry.fitPixelRange`, маска будується одразу в цьому розмірі).
  `thinkingConfig.thinkingLevel` ← рівень якості (low→MINIMAL, high→HIGH). Маску чи прозорість при 400
  на `imageConfig` **не** відкидаємо мовчки — чесна помилка.
- **Interactions API (`/v1beta/interactions`, GA 06.2026) — гібрид, не повний перехід** (400-проби + платно
  2026-12-08). Там: уточнення Gemini (`store:true` + `previous_interaction_id`, як `previous_response_id` в OpenAI),
  `task:upscale|svg_layering`, кілька зображень у відповіді (шари), `google_search`, нові моделі. Лишається
  в `generateContent`: **точний `imageSize:'WxH'`** (Interactions бере лише `512|1K|2K|4K|8K` → 400) — це
  ядро ExactFill; і **Batch API (−50 %)**, якого в Interactions немає. `background`/`annotations` — лише v1beta.
  Хід без зберігання мусить нести крок `thought` з підписом ≈4.8 МБ (інакше 400 «must start with a thought
  block») — тому розмова на сервері, а не в клієнті; `remove()` стирає її. Збільшення: лише зображення
  (текст → 400), без `aspect_ratio`, 8K — з входу ≥2K. `resolution:'ultra_high'` на вхідних (не на масці):
  інакше ~258 токенів на картинку й деталі «пливуть».
- Багатохідне уточнення в `/v1/responses` — лише `previous_response_id`: подати `image_generation_call`
  за id з міркувальною моделлю-господарем → 400 (бракує `reasoning`-предка). Інструмент приймає своє поле `model`.
- Preview лише в OpenAI-потоці: обов'язково `partial_images:3` (типово 0 = лише фінал); SSE може йти з CRLF.
  Gemini — без проміжних (ні `generateContent`, ні Interactions їх не дають).

## Мережа і транспорт через curl

- `network.domains` не обходить фаєрвол: запит іде з процесу Photoshop. Потрібен лише вихідний HTTPS
  до `api.openai.com` / `generativelanguage.googleapis.com`. У Windows Defender `Block Photoshop`
  сильніший за `Allow`.
- **Заблокований fetch не падає, а висить.** Тому `auto` робить **keyless preflight на 6 с** до першого
  запиту (будь-яка HTTP-відповідь = шлях живий) і вміє відкотитися назад.
- Маршрут curl (`providers/curl-transport.js`): UXP → session token → `batchPlay` `AdobeScriptAutomation Scripts`
  → ExtendScript `app.system("curl … &")` → пулінг файла. Виміряно: **блок фаєрвола на Photoshop дочірній
  curl не накриває** (macOS, правила per-binary); файл `-o` росте під час завантаження → SSE-preview живий.
  Доменне/шлюзове блокування цим не обходиться.
- Форми, що не працюють: `{_path: '/abs'}` → `invalid file token`; `javaScript: '<рядок>'` → `-128`;
  `.psjs` цією подією не запускається; `createPersistentToken` не потрібен. Результат batchPlay містить
  `javaScriptMessage` — двосторонній канал. У UXP `fs` немає `unlinkSync`.
- **Ключ API — лише у файлі `--config`** (не argv, видно в `ps`) → прибирання тимчасових файлів — єдине,
  що прибирає ключ: `try/finally` у `curlFetch`, прибирання стріму навіть при винятку в обробнику.
- Код виходу — з `-w "%{http_code} %{exitcode}"` у файл (після `start /b` коду нема). curl exit 6 —
  адресу не визначено (свіжий блок фаєрвола), 7 — відкинуто, 28 — таймаут або фаєрвол ще питає.
  Фаєрвол без рішення (LuLu-алерт) дає **зависання**, не відмову — 20 с ≠ блок; повторити після правила.
- ⚠️ **DNS-застрягання (macOS, виміряно 2026-10-16, PS 27.11 + LuLu):** заблокований DNS-запит
  Photoshop до хоста висить у mDNSResponder ~30 с і закінчується відмовою, а **однакові запити
  зливаються** — curl-фолбек (і навіть curl з термінала) у це вікно чекає разом із ним: `Resolving timed
  out after 20005 milliseconds`, сокетів нема, `dig` (в обхід mDNSResponder) резолвить. З теплим кешем той
  самий curl — 200 за 0,4 с. Симптом у лозі: `spawned rc=0` без `[curl] ←`. Тому: (1) `decideRoute` на
  macOS перед preflight робить **DNS-прогрів** — фоновий `dscacheutil -q host` через місток (лише резолв,
  без з'єднання — фаєрвол не питає про новий процес; ~0,6 с раз на сесію); Photoshop бере ім'я з кешу, блок
  спрацьовує на connect, preflight падає швидко. (2) `connect-timeout` 10 с і до 3 повторів curl при збої
  **резолву** (exit 6 або 28 «Resolving») — повтор безпечний і для POST; страхує ручну перевірку оновлень
  і протухлий TTL. Не плутати з «curl не стартує»: спершу `pgrep -x curl` і `lsof -p` під час запиту.
- Windows: `curl.exe` штатно є, Defender `AllowOutbound` → без діалогу. ⚠️ Кодова сторінка 866 —
  робочі файли лише в ASCII-шляху (`%PROGRAMDATA%\ExactFill`); у cmd фон — `start /b ""`.
  **Паритет Windows не заявляти**, доки не перевірено в справжньому Photoshop на Windows.
- Окремий `.psjs` не має мережевих дозволів (sandbox без manifest) — це не фаєрвол.
- **Перевірка оновлень** (`update-check.js`): прямий GET до `api.github.com` з таймаутом 8 с; запасний
  curl — лише для ручної «Перевірити зараз» (30 с: міст ExtendScript повільний) і **не** через
  `netFetch`: блок GitHub не має перемикати глобальний маршрут провайдерів на curl. Фонова перевірка
  мовчить при відмові — без вікна консолі на Windows щодня. Самооновлення немає свідомо: `plugin:/`
  лише на читання, а писати в Plug-ins обхідним шляхом = плагін, що сам переписує свій код.
  Нова версія → спливне вікно (`<dialog>` + `uxpShowModal`) **раз на версію**: короткий опис релізу
  (лише `textContent`), кнопка «Завантажити» = пряме посилання на `ExactFill-*.zip` (лише з нашого
  `releases/download/`), кроки заміни теки. Creative Cloud / `.ccx` свідомо не використовуємо (рішення
  власника 2026-12-08): спосіб встановлення — копія теки в Plug-ins.

## UXP UI

- **Поле вводу без `maxlength` мовчки глушить ввід ~256 символів** — недокументований дефолт UXP.
  Не рендер і не бокс. Гейт: кожне поле оголошує `maxlength`. `rows`/`cols` у textarea ігноруються — висота CSS.
- Усі `<script src>` з `index.html` ділять **один lexical scope**: однакові top-level `const` валять панель
  (`Identifier … already declared`). Імпорт іменувати по-різному в кожному файлі. CommonJS — окремий scope.
- `display:grid` у PS 27 прибирав контроли без помилки → критична геометрія лише `flex`. `:empty` і
  `:nth-child` UXP ігнорує — класи ставить JS. `box-sizing` не глобальний: `flex-basis 33.333 %` + border
  дав 2 в ряд замість 3 → `border-box` + `flex: 1 1 30%`. **Браузерний стенд не міряє UXP-розкладку.**
- `sp-number-field` не малюється → `sp-slider` з фолбеком на сегменти (`[ui] sp-slider не намалювався` у
  лозі — штатно). `sp-picker` після асинхронного наповнення не перемальовує trigger → збирати новий picker
  поза DOM з готовими options і `value`, замінити, перевісити `change`.
- ⚠️ **PS 27.11 (UXP 25.2): рідні `<button>`, `<textarea>`, `<select>` малюються віджетами хоста** й
  ігнорують `background`/`border`/`border-radius`; `appearance: none` не допомагає (виміряно живим CSS).
  Наслідки були: «Генерувати» сіра, активний рівень якості не видно, промпт — білий текст на світлому.
  Канон: власні контроли — `div[role=button]` через `ui-dom.js` (`button()`, `setDisabled()` — у div нема
  рідного `disabled`, стан у властивості + `aria-disabled` + класі `is-disabled`); багаторядкові поля —
  `sp-textarea`; списки — `sp-picker`. `sp-button quiet` теж малюється заливкою → другорядні дії —
  посилання `.link-btn`. Гейт — тест «critical panel controls use deterministic UXP-safe markup».
- `gap` з двома значеннями (`6px 16px`) UXP не бере — елементи злипаються; відступ `margin`.
  `:first-child`/`:last-child` теж не покладатись: `dom.fill()` ставить `row-first`, сегменти — `seg-last`.
- Hybrid: Spectrum `sp-picker`/`sp-checkbox`/`sp-textarea` + власні div-кнопки з inline SVG. CSS-border
  chevron ламається; SVG logo без gradient/`defs`.
- Viewport-shell: `html/body` 100 % без скролу, нерухомі вкладки `.tabs`, скролить один `#panel-scroll`
  (`min-height:0; overflow-y:auto`). Мінімум 230 px без горизонтального overflow.
- Порядок старту: вбудований перелік моделей → решта панелі → мережевий перелік у фоні. Через curl
  мережевий перелік їде до 20 с; доки `initUI` чекав його першим, панель стояла без маршруту й пресетів.
- Іконка панелі — PNG RGBA 8-біт 23×23/46×46; у manifest `panel-dark.png`, на диску `@1x`/`@2x`, окремо
  light/dark з `species: "toolbar"`. Зміна іконок — нова patch-версія (кеш метаданих).
- Manifest: `localFileSystem: "request"`, домени, `launchProcess.schemes: ["https"]`. Promise від
  `openExternal` і secureStorage завжди обробляти.
- Runtime без абсолютних шляхів і `.nativePath`; регістр `require` — точний (Windows).
- Панель UXP не потрапляє в захоплення вікна (малюється окремим шаром) — лише повноекранний знімок;
  синтетичний `cmd+V` у поле не приймається.
- **Цикл розробки без перезапуску:** `./deploy.sh --dev` кладе `dev/live-css.js` — панель раз на секунду
  перечитує `style.css` із папки плагіна (правка CSS → `./deploy.sh --dev` → видно за секунду). Проба
  розкладки: `dev/probe.json` `{"measure": ["#generate-btn", ".seg-btn"]}` → розміри й обчислені стилі в
  `PluginData/dev-probe-out.txt`. `eval`/`new Function` в UXP заборонені — тому проба даними, не кодом.
  Розмітка й JS — лише перезапуск Photoshop. Без `--dev` папка `dev/` не деплоїться, у ZIP її нема.
- `.psjs` через `open -a Photoshop` питає «Виконати JavaScript?» — діалог малює не Photoshop,
  computer-use його не натисне. Для проб — `do javascript` (ExtendScript) або `dev/probe.json`.

## Сховище, витрати, збірка

- `secureStorage` і `localStorage` ізольовані **per manifest id** → id лишився `ai-image-ps` після
  перейменування на ExactFill, щоб не втратити ключі. Ключі localStorage — лише в `storage-keys.js`.
- Витрати — журнал `ai_usage_ledger_v1` (localStorage переживає перезапуск, «за сесію» хибне): ціна
  фіксується в записі на момент запиту, пишеться **до** вставки (оплата вже є). Токени: OpenAI
  `input_tokens_details` + `output_tokens`; Gemini — за модальностями (не множити `candidatesTokenCount`
  на текстову ставку — там і картинка). Джерела цін — поруч із таблицею в `usage.js`.
- Власний deflate: `distance ≤ 32768` (RFC 1951) — для широких полотен відстань «попередній рядок»
  вимикається; поріг площі `LOSSLESS_MAX_PX` вікно ширини не рятує.
- Новий кореневий `*.js` → `ROOT_FILES` у `scripts/build-release.sh`. Не-рантайм → `--exclude` у
  `deploy.sh` (Photoshop сканує `Plug-ins` на кожному старті; `--delete-excluded` обов'язковий —
  `--delete` виключене не прибирає). Git-репо в `Plug-ins` не тримати.

## ⚠️ Клас багу: тест зелений на тому, чого в бою немає

Траплялось у `presets.js` (тест кликав `load()` сам, панель — ніколи), `curl-transport.js` (тестували
`buildCommand`, у бою — інша функція без екранування), списку файлів ZIP (літеральний список у тесті),
довжині URL звіту (GitHub 414). **Правило:** перевіряєш функцію — перевір, що саме її викликають
(статичний тест по тексту джерела); списки файлів виводити з ФС. Те саме — «тихе зниження функції»
(`images/generations` замість `edits` без помилки): у провайдерах лог-рядок про фактичний ендпоінт.

## Як перевіряти без Photoshop і в Photoshop

- `node --test test/main-boot.test.js` — увесь `initUI` під node (`test/stubs/dom.js`, DOM з реального
  `index.html`). «Жодного `console.error`» = ініціалізація пройшла повністю. Розкладку не ловить.
- Живий Photoshop з термінала (macOS): `osascript -e 'tell application "Adobe Photoshop 2026" to do
  javascript "String($.evalFile(new File(\"/tmp/probe.jsx\")))"'`. Це ExtendScript (ES3, без `JSON`),
  але `executeAction` і `batchPlay` — один Action Manager. Скрипт в ASCII; `rulerUnits = PIXELS` і
  відновлення у `finally`; свої документи закривати `DONOTSAVECHANGES`. Форма `do javascript file` — 8800.
- Після деплою — новий `UXPLogs_*.log`: без `SyntaxError|ReferenceError|TypeError`. Метрика вставки —
  `report.residual` = 0.
- Завдання curl зсередини: файли живуть у `getTemporaryFolder()` (macOS:
  `$TMPDIR/Adobe/UXP/PluginsStorage/PHSP/27/External/ai-image-ps/PluginData/exactfill-*`) і зникають
  у `finally`. Щоб побачити `.code` після прибирання — **hardlink** (`ln`) під час запиту; `.cfg` не
  копіювати (там ключ). Мережевий стан дочірнього curl — `lsof -nP -a -p <pid> -i`. Перевіряти з
  **холодним** DNS-кешем (TTL імені ≤5 хв; `dig` показує залишок): теплий кеш ховає застрягання.

## CLI `bin/exactfill.js` (для агентів і скриптів)

- Той самий код провайдерів, що й панель — CLI не має власної копії API. stdout — один JSON, логи
  провайдерів — у stderr (`console.log` перехоплено), помилки — `error: recitation|safety|rate_limit|…`, код 2.
- Маршрут: точний розмір (`--print`, `--size WxH`) → `generateContent`; решта → Interactions.
  `--print 210x297mm@300`: точний кадр ≤2048², далі `upscale` до 4K/8K, далі `sips` до точних пікселів і dpi.
  Виміряно: A4 → 1584×2240 → 4K → рівно 2480×3508 @300.
- Маска з прямокутника (`--rect`) чи файла будь-якої полярності; основу тягне в 512…2048² і повертає
  результат у розмір основи. Виміряно: поза прямокутником середня різниця 0.68/765.
- `cutout` переміщує/масштабує об'єкт попри прохання «на місці»; `layers` тримає позиції — для
  вирізання «на місці» брати `layers`.
- Ключі й налаштування — лише з env (`GEMINI_API_KEY`, `OPENAI_API_KEY` або `EXACTFILL_ENV_FILE`,
  `EXACTFILL_HOME`, `EXACTFILL_BUDGET_USD`). У zip плагіна `bin/` не входить.
