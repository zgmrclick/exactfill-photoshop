# ExactFill for Photoshop

[Українська версія](README.uk.md)

Exact AI edits, placed exactly where you selected them.

ExactFill is a free, open-source Photoshop plugin that connects directly to
OpenAI and Google Gemini with your own API keys. Select an area, describe the
change, and get the result back as a precisely positioned Smart Object with a
Photoshop layer mask.

> No account, no ExactFill server, no credit packs. You pay the AI provider
> directly and can see estimated API costs inside the plugin.

## Demo

[![ExactFill adding a saddle and rider inside Photoshop](docs/assets/demo-after.jpg)](https://zgmrclick.github.io/exactfill-photoshop/)

Try the [interactive before/after comparison](https://zgmrclick.github.io/exactfill-photoshop/)
or watch the [22-second Photoshop recording](docs/assets/exactfill-demo.mp4). The demo
uses a real selection and shows the generated result returned as a precisely placed layer.

## Why ExactFill

- Precise placement in the original selection, including odd and fractional bounds.
- Non-destructive Smart Object output and Photoshop-native layer masks.
- RGB, CMYK, Grayscale and Lab workflows; 8/16/32-bit documents stay unchanged.
- OpenAI GPT Image (including GPT Image 2.6) and Google Gemini image models in one panel.
- Markup: draw arrows and circles on a layer named `markup` to show OpenAI what to change.
- Edge blending, context control, references, transparent output and lossless input.
- OpenAI intermediate preview frames when the API and UXP runtime support streaming.
- Persistent cost statistics, recent history, presets and a local result cache.
- English and Ukrainian interface.

## Install

Download `ExactFill-1.9.0.zip` from [Releases](https://github.com/zgmrclick/exactfill-photoshop/releases),
extract it completely, and close Photoshop before copying the folder.

### Windows

Copy the entire `ExactFill` folder to the `Plug-ins` folder of your Photoshop,
for example:

```text
C:\Program Files\Adobe\Adobe Photoshop 2026\Plug-ins\ExactFill
```

### macOS

Copy the entire `ExactFill` folder to the `Plug-ins` folder of your Photoshop,
for example:

```text
/Applications/Adobe Photoshop 2026/Plug-ins/ExactFill
```

Start Photoshop and open **Plugins → ExactFill**. The final `ExactFill` folder
must contain `manifest.json` directly inside it. If you are upgrading from the
private **AI Image** build, replace its old `AiImagePS` folder instead of keeping
both copies.

The archive also contains the same instructions in English and Ukrainian.

## First use

1. Open a document and make a selection.
2. Choose OpenAI or Google Gemini and paste that provider's API key.
3. Describe what should change and select **Generate**.
4. Review the new Smart Object and adjust its layer mask if needed.

### Show the change with markup (OpenAI GPT Image 2.5 and 2.6)

1. Add a new layer and name it `markup` (or `позначки`).
2. Draw on it over the area: circle the object, draw an arrow, write a short word.
3. Select the area and write the prompt, for example "remove what is circled".

ExactFill sends the drawing as a separate transparent image, so the model sees
where to change but does not paint your arrows into the result. The markup layer
is never part of the input image. With markup, ExactFill sends no mask: OpenAI
does not accept both. Hide the layer to generate without markup. Markup is read
in RGB, Grayscale and Lab documents; in CMYK the request goes with a mask instead.

API keys are stored with Photoshop UXP `secureStorage`. The selected pixels,
prompt and optional references are sent directly from Photoshop to the provider
you selected. See [Privacy](PRIVACY.md) for details.

## Cost and model availability

ExactFill itself is free. OpenAI and Google may charge for API use according to
their own pricing. The plugin keeps a local request ledger and shows an estimated
USD cost whenever the API response provides enough usage information. Pricing
and model availability can change; the provider's bill is authoritative.

## Compatibility

- Adobe Photoshop 2024 or newer (`25.0+`).
- Windows and macOS use the same plugin files.
- A network connection and an API key for the selected provider are required.
- Final Windows behavior should be verified on a real Windows Photoshop setup.

### Firewalls and proxies

ExactFill connects directly from Photoshop/UXP over HTTPS. If Photoshop is
restricted by a firewall, proxy or endpoint-security policy, allow outbound TCP
port 443 to the provider you use:

- OpenAI: `api.openai.com`
- Google Gemini: `generativelanguage.googleapis.com`

The network permission in `manifest.json` is only a UXP sandbox permission; the
plugin cannot override an operating-system firewall. On macOS, add these hosts
to the allow rules for Photoshop/Adobe UXP in your network-filtering tool. On
Windows, check **Windows Defender Firewall with Advanced Security → Outbound
Rules** and any third-party firewall. [Microsoft documents](https://learn.microsoft.com/en-us/windows/security/operating-system-security/network-security/windows-firewall/rules#rule-precedence-for-inbound-and-outbound-rules)
that an explicit Block rule takes priority over a conflicting Allow rule, so a
broad Photoshop block must be disabled or replaced with a policy that supports
the required domain exceptions. Do not use fixed IP addresses because provider
addresses can change.

The same bilingual guidance is included in `INSTALL.txt` inside every release.

## Reporting problems

Use **Report a bug** inside the panel or open a
[GitHub issue](https://github.com/zgmrclick/exactfill-photoshop/issues/new/choose).
The in-plugin form can include version, OS, provider, model and settings; it does
not include API keys, prompts, document names, paths, images or usage history.

See [Support](SUPPORT.md), [Security](SECURITY.md), and
[Contributing](CONTRIBUTING.md) before sharing sensitive details or submitting code.

## Support the project

ExactFill is free and open source. If it saves you time, you can
[support its development on Ko-fi](https://ko-fi.com/havryil89140). A star, a useful
bug report, a short demo, or sharing ExactFill with another Photoshop user also helps.

## Command line (scripts and AI agents)

`bin/exactfill.js` runs the same providers without Photoshop (Node.js 20+). It prints
one JSON object, writes a `.json` sidecar next to each image and keeps a local
spend ledger.

```bash
export GEMINI_API_KEY=…            # or OPENAI_API_KEY
bin/exactfill.js gen "ornate gold frame on deep blue, no text" --print 210x297mm@300 --dry-run
bin/exactfill.js gen "ornate gold frame on deep blue, no text" --print 210x297mm@300 --out cover.png
bin/exactfill.js edit photo.png "replace the sky with dawn" --rect 0,0,2400,700
bin/exactfill.js refine --from cover.json "make the gold warmer"
bin/exactfill.js upscale cover.png --to 4K
bin/exactfill.js cutout photo.png "the censer"
bin/exactfill.js layers poster.png "the title; the icon"
bin/exactfill.js --help
```

`--print` sizes are exact in pixels and dpi without stretching: the image is made in the
right aspect, upscaled by the model if needed, then resized (macOS `sips`).
`EXACTFILL_BUDGET_USD` sets a daily spending cap.

## Development

No package install is required. Run the Node.js test suite and build the universal
release archive with:

```bash
npm test
npm run build
```

The release script writes `dist/ExactFill-<version>.zip`. Development measurements
behind the placement algorithm are kept in [`verify/`](verify/README.md).
Photoshop/UXP platform pitfalls and design decisions (in Ukrainian) are in
[`PLATFORM.md`](PLATFORM.md).

## License

[MIT](LICENSE) © 2026 Havryil Zahorodnii
