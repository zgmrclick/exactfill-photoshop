# ExactFill privacy

Effective: 8 December 2026

ExactFill has no account system, analytics, telemetry or application server.

## Data stored locally

- API keys are stored by Adobe Photoshop UXP `secureStorage`.
- Settings, prompt presets, request history and estimated costs are stored in
  Photoshop's local plugin storage.
- Recent generated images may be kept in the local result cache until you clear
  it or ExactFill rotates old entries.

## Data sent to AI providers

When you generate an image, ExactFill sends the prompt, selected image pixels,
optional surrounding context and any reference images directly to the provider
you selected: OpenAI or Google. Their privacy policies and API data controls apply.

**Refine** (continuing the last result with a short text) keeps the conversation
on the provider's side so that only your new text is sent: OpenAI stores the
response as usual for its Responses API, and Google stores the Gemini interaction
for up to 55 days. Ordinary generation with Gemini at an exact size stores nothing.
The command-line tool (`bin/exactfill.js`) has `--no-store` and a `forget` command
that deletes a stored Gemini interaction.

ExactFill does not send API keys, prompts, documents or images to its developer.
The plugin does not add hidden tracking requests.

## Update check

Once a day ExactFill asks the public GitHub API
(`api.github.com/repos/zgmrclick/exactfill-photoshop/releases/latest`) for the
number of the latest release. The request carries no prompt, image, key, setting
or identifier; GitHub sees an ordinary anonymous request from your network. You
can turn it off under **Settings → Updates**; **Check now** still works on demand.
When a new version exists, ExactFill shows a notice once with a **Download**
button: it opens the release archive in your browser. ExactFill never downloads
or installs anything by itself; you replace the plugin folder as during install.

## Bug reports

The optional in-plugin report form opens a GitHub issue that you review before
submitting. Its diagnostics can include ExactFill and Photoshop versions, OS,
interface locale, provider, model, quality and selected feature settings. It does
not include API keys, prompts, document names, file paths, images or usage history.

Do not paste API keys, confidential prompts or client artwork into a public issue.

Questions can be filed in the
[ExactFill issue tracker](https://github.com/zgmrclick/exactfill-photoshop/issues).
