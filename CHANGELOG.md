# Changelog

## 1.9.0 — 2026-12-09

- **Nano Banana 3** (Google, December 2026) is the new default Gemini model. It is the first Gemini
  model that takes an exact pixel size, so the generated area now matches your selection's shape
  exactly instead of the nearest of 14 aspect ratios. 1K $0.034, 2K $0.050, 4K $0.113 per image.
- **Masks with Gemini.** With Nano Banana 3, surrounding context works like with OpenAI: the model
  sees the area around your selection but changes only the selection. Gemini wants a mask base of at
  least 512 px, so small selections are scaled up for the request and placed back at full size.
- **Transparent background with Gemini** (Nano Banana 3): real transparency in a PNG, not a
  white backdrop.
- **Refine with Gemini.** "Refine" now works for Gemini too. It continues the same picture through
  Google's new Interactions API, so only your new text is sent. Google keeps that conversation for up
  to 55 days (see PRIVACY.md).
- **Quality controls thinking.** With Nano Banana 3, Low asks for minimal thinking (faster, cheaper),
  High for full thinking (better composition and lettering).
- **Update notice with a button.** When a new version is out, ExactFill shows it once with a short
  "what's new" and a **Download** button that opens the release archive. Install stays the same:
  replace the plugin folder. ExactFill never installs anything by itself.
- **Command line for scripts and AI agents** (`bin/exactfill.js`, not part of the plugin archive):
  generate at print size in mm/dpi without stretching, edit by rectangle or mask, refine, upscale to
  4K/8K, cut out, split into layers, see the price before and after, set a daily budget.

## 1.8.0 — 2026-11-30

- **GPT Image 2.6 Sunburst and Flare** (OpenAI, released 2026-11-04) are available, and Sunburst
  is the default OpenAI model. Billed per token like 2.5 ($5 text in / $8 image in / $30 image
  out per 1M). For now 2.6 offers the classic quality levels (Low, Medium, High, Auto): OpenAI's
  reference names X-high and Max only for 2.5, and an unsupported level would fail after you
  waited. 2.5 keeps all six levels.
- **OpenAI shuts down GPT Image 1.5, 1 mini and `chatgpt-image-latest` on 2026-12-01.** A saved
  choice of a retired model now moves to 2.6 (1 mini → 2.6 Flare, the others → 2.6 Sunburst), as
  OpenAI's deprecations page recommends. **GPT Image 2 shuts down on 2027-02-10**: until then it
  shows the date on hover, and on that day it leaves the list by itself.
- **Markup.** Name a layer `markup` (or `позначки`), draw arrows or circles on it, and ExactFill
  sends the drawing to OpenAI as a separate transparent image (the API's new `markup` field) with
  GPT Image 2.5 and 2.6. The model sees where to change, and the arrows do not end up in the input
  image. With markup there is no mask, because OpenAI does not accept both. The plan card says
  "with your markup layer". If the markup cannot be read, ExactFill now stops before the request
  and says why, instead of sending it without markup. In 16-bit documents the layer is read through
  a temporary 8-bit copy (Photoshop refuses to read it directly). OpenAI accepts markup edits up to
  16.7 MP per image, so with markup the area is sent scaled down to at most 4 MP (the result is still
  placed at full size); smaller areas are sent as they are.
- **The image no longer jumps when you press Generate on 16-bit documents.** ExactFill used to read
  16-bit pixels through a temporary copy of the document, and Photoshop briefly switched to that copy's
  tab. Now it reads them directly; the copy remains only as a fallback (CMYK, 32-bit, large lossless input).
- **Gemini refusals explain themselves.** "Gemini blocked the request: OTHER" now adds what usually
  causes it (a real person's face, a logo, a prompt that changes a person) and what to try. The same
  for safety, prohibited content and copyright stops.
- Internal: the panel code is split into modules (`run.js`, `panel-*.js`); `main.js` only wires
  them together.

- **The panel is rebuilt for Photoshop 27.11.** Since that update Photoshop draws plain HTML buttons
  and text areas as its own native widgets and ignores ExactFill's styling: **Generate** turned grey,
  the selected quality level looked like the others, and the prompt showed white text on a light grey
  field. All custom controls are now drawn by ExactFill itself, and the prompt uses Adobe's Spectrum
  text area, so it follows the Photoshop theme.
- **Three tabs instead of one long column.** *Create* keeps only what changes the request: provider and
  model in one row, the prompt, quality, area and edge settings, and **Generate**. *History* holds cost
  statistics, the result cache and earlier prompts. *Settings* holds the API key, prompt presets,
  input defaults, network route, language, updates and bug reports. The panel remembers the last tab.
- Prompt presets and reference images are now chips right under the prompt, so an active preset is
  always visible. Presets are created and deleted in *Settings*.
- The area and edge section shows its values in the collapsed header (for example `15% · 16 px`).
- While a request runs, **Cancel** takes the place of **Generate**.
- Switching to a provider without a key no longer hides the provider list: the key form appears under
  it, and you can switch back.
- The panel no longer waits for the network model list before it draws. When a firewall blocks
  Photoshop, that list can take 20 s through curl; the built-in list is shown first.
- **Update check.** Once a day ExactFill asks GitHub for the latest release and shows a banner with a
  download link when a newer version exists. It can be turned off in *Settings → Updates*. See
  PRIVACY.md. ExactFill does not install anything by itself.
- The cache size badge uses KB/MB in every language, and cache rows show the date as well as the time.

## 1.7.1 — 2026-10-12

- **OpenAI is retiring four image models, and ExactFill now steps around them by itself.** Per
  OpenAI's deprecations page, `gpt-image-1` shuts down on 2026-10-23, and `gpt-image-1.5`,
  `gpt-image-1-mini` and `chatgpt-image-latest` on 2026-12-01. Each model disappears from the list
  on its shutdown date — not earlier, so GPT Image 1.5 and 1 mini keep working until December, and
  not later, so you do not need another update to avoid errors. Until then, with one of these models
  selected, hovering over the model list shows its shutdown date.
- A saved choice of a retired model moves to its successor, and the panel says so in the status line:
  GPT Image 1 mini → GPT Image 2.5 Flare (the small model), the others → GPT Image 2.5 Sunburst.
  Note that GPT Image 2.5 is billed at a higher rate than 1 mini.
- If the panel was opened before a shutdown date and used after it, the error now says the model
  was retired and names the replacement, instead of claiming that your key lacks access.
- Correction to 1.7.0: Nano Banana 2 (`gemini-3.1-flash-image`) has **no** announced shutdown date —
  Google's deprecations page says "No shutdown date announced". The 2026-10-29 date in the 1.7.0
  notes was wrong; nothing changes for that model.

## 1.7.0 — 2026-10-08

- **Gemini results that arrive as JPEG are now inserted.** Gemini's `generateContent` returns JPEG only — the API's
  output format setting accepts nothing but `IMAGE_JPEG` — while the insertion step accepted PNG
  alone and failed with "invalid PNG" after the image had already been paid for. ExactFill now reads
  the size and writes the document resolution into JPEG as well as PNG, and names the temporary file
  by the actual format. Verified in Photoshop 2026: a 2928×352 Gemini JPEG lands as a Smart Object
  at exactly 2928×352. The preview and "Refine" also label JPEG correctly.
- **Nano Banana 2.1 (`gemini-nano-banana-2.1`) is available and is the default Gemini model.** Its ID
  has no `-image` suffix, so the model list fetched from Google silently dropped it. It supports
  1K/2K/4K output and the panoramic 1:4, 4:1, 1:8 and 8:1 ratios; priced at $0.0336 / $0.0504 /
  $0.113 per 1K / 2K / 4K image.
- The retired Nano Banana (`gemini-2.5-flash-image`, shut down 2026-10-02) no longer appears, and it
  no longer becomes the default just because Google lists it first. Preview aliases that share a
  name with a GA model ("Nano Banana Pro" ×3) are collapsed into one entry.
- Nano Banana 2 Lite requests 1K only, matching Google's documentation.
- Nano Banana 2 (`gemini-3.1-flash-image`) shuts down on 2026-10-29; after that a saved selection
  falls back to Nano Banana 2.1 automatically.

## 1.6.0 — 2026-09-09

- **The mask sent to the API now follows the shape of your selection, not its bounding box.** This
  is the difference between inpainting and repainting: everything fully transparent in the mask is
  where the model may draw, so a rectangular mask around a lasso selection told it that the whole
  rectangle was free canvas — measured on a sky selection, the model happily replaced a person
  standing inside that rectangle. Only the layer mask kept the damage out of the document. The
  request mask is now built from the real selection channel and feathered with a separable box
  blur; the plan card says "with shaped mask" when it will be. Measured 2026-09-09: for a sky
  selection tracing bare tree branches the mask grew from 18.6 KB to 454.6 KB, which is the
  geometry that used to be thrown away. Outside RGB/Grayscale/Lab the shape is not read at all
  (`imaging.getSelection` crashes Photoshop in CMYK); there the request falls back to a rectangle
  and the panel now says so under the result instead of only in the console.
- **The plan card forecasts the price before you press the button.** GPT Image 2 and 2.5 are billed
  by output tokens, so there is no per-image price to look up — the estimate is a median of your
  own past requests at that model and quality level, seeded with measured medians so it works from
  the first run and self-calibrates afterwards. It shows a range, because the spread of output
  tokens at a fixed quality level is roughly ±40%, and it shows nothing at all when there is
  nothing to base a number on. Validated against 80 real ledger entries to within 3%.
- **"Refine" — change the last result by describing what to fix.** It reworks the frame that was
  already generated instead of starting from the original pixels, and it goes through the Responses
  API so the model keeps the previous frame in mind: "now make the shadow softer" is read against
  its own earlier intent. The first press sends the finished tile; every press after that sends
  only the conversation link. Refine is pinned to the geometry of the run it refines — a context
  slider moved in between cannot make the tile land in a frame it does not depict — and it does not
  overwrite your prompt, so "Regenerate" still means the original request. OpenAI only; the button
  stays greyed out for providers without that route.
- The context percentage is now applied per axis. On a 1011×423 strip "15%" used to mean +30% of
  the width but +72% of the height, because the padding came from the longer side: the card showed
  a frame twice the size of the one requested, and you paid for it.
- The plan card warns about a hard edge (edge blend 0) when a mask is being sent, since that is a
  visible seam at the join rather than a matter of taste.
- `output_format` stays PNG, and that is now written down as a dependency rather than a default:
  exact placement works by writing a pHYs chunk with the document's resolution into the returned
  file, and WebP has no resolution field at all. A test fails the build if a second format is
  requested without teaching the placement path to carry the DPI.


## 1.5.0 — 2026-09-09

- **Added GPT Image 2.5** in both variants: `gpt-image-2.5-sunburst` (base model, best quality) and
  `gpt-image-2.5-flare` (small model, fastest and cheapest of the family). Both accept arbitrary
  output resolutions, so the plugin keeps asking for the exact proportions of your selection. The
  model picker explains which is which on hover; existing installs keep the model they already use.
- **The model picker no longer hides models based on the `/v1/models` catalogue.** That catalogue
  lists what OpenAI chose to enumerate, not what a key is allowed to call: measured on 2026-09-09,
  both 2.5 variants generate images on a key whose catalogue does not list them. Filtering by it
  would have hidden models that work. When a model genuinely is not open to your account, the
  request now fails with a sentence that says so, instead of a bare `HTTP 404`.
- **Added the X-high and Max effort levels** that 2.5 introduces. They do not request more pixels —
  `High` already reaches the model's ceiling — they buy more rendering effort at the same
  resolution, and you pay for that in output tokens. The plan card therefore shows the same
  megapixels for High, X-high and Max, which is the truth rather than a rounding error.
- **Quality levels now belong to the model, not to the panel.** Only 2.5 accepts X-high and Max;
  sending them to GPT Image 1 is an HTTP 400 instead of a picture. Switching to a model that lacks
  the level you picked steps *down* to the nearest one it does accept — never up, so a model switch
  can never silently raise your bill — and your preference returns as soon as it is available again.
- **A prompt longer than about 256 characters silently stopped accepting new text.** This was never
  a limit anyone set: a Photoshop UXP text field applies an undocumented default unless the markup
  declares one, and prompts were being quietly cut short with no error, no truncated tail and no
  event. Every text field in the panel — prompt, bug report, prompt presets and the API key box —
  now declares an explicit limit, and the prompt shows a character counter once it nears that limit
  so the ceiling can never be invisible again. A regression test fails the build if any field is
  added without one.
- **The "Lossless input" checkbox now always holds.** Above 2 MP it used to quietly fall back to
  JPEG — but only when no mask was being sent, so the very same checkbox worked or not depending on
  an unrelated setting (the context percentage). The 2 MP threshold only ever applied to the
  plugin's own PNG encoder; above it Photoshop writes the PNG itself, which it could do all along.
- **The plan card now names the request that will actually be sent.** With a context percentage
  above 0 the plugin has to send PNG, because OpenAI requires the input and the mask to share a
  format — but the card read only the "Lossless input" checkbox and promised JPEG. Measured in
  Photoshop on 2026-09-09: the card said 58 KB JPEG while 1227 KB of PNG went out. The card now
  also says "with mask", because a mask changes what the model does — it regenerates the masked
  area rather than editing what is already there — and that is worth knowing before you pay for it.
- **"Regenerate" now honours a changed context percentage.** It reused the stored context frame
  along with the area, so moving the slider before pressing it changed nothing: same frame, same
  price, no hint anywhere in the panel.
- `input_fidelity` is now decided by the model's declared capabilities instead of a hard-coded name
  check, so a future model cannot inherit a parameter it does not accept.
- The plan card warns when a request exceeds 2560×1440, which OpenAI documents as experimental —
  that is also the most expensive thing the panel can ask for.
- Prices verified 2026-09-09; GPT Image 2.5 is billed at the same rate as GPT Image 2. A new test
  fails the build if a model is added to the picker without a matching entry in the price table.
- Removed `rows` from every textarea: UXP ignores it (documented known issue) and the height has
  always come from CSS, so the attribute only misled whoever read the markup next.


## 1.4.0 — 2026-08-14

- Added a network route option: when a firewall blocks Photoshop itself, requests can be made by the
  system `curl` tool instead, which is a separate program and therefore not covered by a rule that
  blocks Photoshop. `curl` ships with macOS and with Windows 10 and newer, so nothing is installed.
- Auto mode decides the route with one short keyless preflight instead of waiting out the request
  timeout: a firewall-blocked connection hangs rather than failing, so the old behaviour would have
  shown "Generating…" for up to five minutes before trying anything else.
- The API key is never passed on the command line — it lives only in a `curl --config` file, so it
  does not appear in the process list. Live preview is preserved: the response file is polled while
  `curl` is still writing it.
- Fixed a silent mask failure: OpenAI requires the input image and the mask to share the same
  format, but above 2 MP the plugin quietly captured JPEG while still sending a PNG mask. The
  server accepts that combination and ignores the mask, so the model repainted the whole frame
  instead of the selection — which looked like the selected area never reached the model, and
  looked random because the trigger was the selection size, not a setting. When a mask is sent
  the input is now always PNG, written by Photoshop itself for large areas; the mask is RGBA;
  and a mismatched pair drops the mask with an explicit log line instead of failing silently.
- Verified on macOS with Photoshop actually blocked (Gemini model list and a full OpenAI generation
  both completed through curl). The Windows route is not verified yet; Auto falls back to the direct
  request whenever the curl route is unavailable, including when the plugin work path is not ASCII.

## 1.3.2 — 2026-08-12

- Added direct Ko-fi support links to the Photoshop panel, project website, README files and GitHub Sponsor button.

## 1.3.1 — 2026-08-12

- Added theme-aware 23 px and 46 px PNG panel icons so minimized Photoshop toolbars show the ExactFill mark instead of the generic fallback.
- Removed the non-functional Cmd/Ctrl+Enter prompt shortcut and its misleading UI hint.

## 1.3.0 — 2026-08-12

- Added a dedicated vertical scroll region that keeps the ExactFill header visible.
- Redesigned the primary workflow for clearer prompt, provider, model, quality and action hierarchy.
- Improved narrow-panel behavior down to the 230 px manifest minimum without horizontal overflow.
- Added keyboard-accessible accordions, explicit focus states and accessible busy/selection state metadata.
- Increased the preferred docked and floating panel sizes while preserving the existing minimum size.
- Replaced fragile grid-dependent layout and oversized Spectrum actions with deterministic UXP-safe controls.
- Added a readiness card, compact bordered accordion stack, consistent inline icons and collapsed-by-default advanced settings.
- Added an optimized real-world demo video, release screenshots and an interactive before/after page.

## 1.2.1 — 2026-08-11

- Added bilingual firewall and proxy guidance for Windows and macOS.
- Network errors now identify the blocked API host and required outbound HTTPS access.
- Documented the Windows Firewall rule-precedence limitation for explicit Block rules.

## 1.2.0 — 2026-08-11

- Public release under the ExactFill name.
- Added English and Ukrainian interface localization.
- Added in-panel privacy information and a safe GitHub bug-report form.
- Added persistent API cost statistics and recent request history.
- Improved selection masks and adjustable edge blending.
- Added OpenAI intermediate preview frames with a non-streaming fallback.
- Added one universal manual-install package for Windows and macOS.

## 1.1.0

- Added references, presets, result cache, cancellation and regeneration.
- Added OpenAI and Gemini providers in one panel.

## 1.0.0

- Initial precise Smart Object placement workflow.
