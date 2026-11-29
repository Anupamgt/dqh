# design-quality-harness

An open-source harness that keeps UI built with AI tools within a design standard **you** set. Licensed under MIT.

> Status: early. M0 (scaffold, settings, schemas, CLI), M1 (`dqh init`), M2 (`dqh check`: measured checks) and M3 (`dqh review`: model ratings, overrides, cost cap, PR comment) are in place. Analytics, the self-check loop and calibration tooling are not built yet.

## Idea

1. **Define** a design system once (tokens, optional component map, written rules, screen manifest). It is stored as plain files in your repo and is the harness's memory.
2. **Check** every change against it. Code measures what is exact (contrast, tap size, overflow, design-system coverage). A model only gives 1-5 ratings for what needs judgement, and a program computes the scores. Only deterministic results may block a merge.
3. **Learn** from real usage (planned): join per-screen drop-off and session time from GA4 or Firebase to the design scores.

## Layout

```
design-system/      example design system (system.json, tokens.json, components.json, rules.md, screens.json)
packages/core       settings (layered) and design-system schemas
packages/cli        the `dqh` command
```

## Use

```
pnpm install
pnpm build
pnpm test
node packages/cli/dist/index.js config
node packages/cli/dist/index.js validate design-system
node packages/cli/dist/index.js init --name "My app" --primary "#0f766e" --offline --yes
```

## Create a design system (`dqh init`)

- **Offline:** `--offline --primary <hex>` builds a conventional palette around your brand colour. Text colours are chosen, and the brand colour is darkened if needed, so the contrast pairs pass.
- **With a model:** set `ANTHROPIC_API_KEY` and describe the look you want. The model's reply is schema-validated and contrast-checked, and is sent back for repair (up to two times) if it fails. Then you can steer it in plain language ("rounder corners, warmer greys") until you accept. Your brief and instructions are sent to the Anthropic API; nothing else is.
- **Preview:** `preview.html` is written next to the files and shows colours, contrast results, type, spacing, radius and a sample form, all built from your tokens.
- **Safety:** existing design systems are not overwritten without `--force`.

## Check a build (`dqh check`)

```
dqh check --url https://preview.example.com --base origin/main
```

- **Pages:** each screen in `screens.json` (or `/`) is loaded at every viewport in your settings (default desktop and phone) in an installed Edge or Chrome, so no browser download is needed. Set `browserChannel` or `--browser` to choose.
- **Measured by code:** text contrast against `minContrast`, tap targets against `minTapTargetPx` (touch viewports only), sideways page overflow, clipped text, and [axe-core](https://github.com/dequelabs/axe-core) accessibility violations. All of these are measurements, none is a model's opinion.
- **Added code:** with `--base <ref>`, JSX elements added since that ref are counted. Elements that a component in `components.json` replaces (for example a native `<button>` where `Button` exists) lower the design-system share, which must reach `systemCoverage` (default 90%). Only elements on added lines count, and whitespace-only changes are ignored.
- **Blocking:** failed contrast, tap-target, overflow, serious or critical axe findings, and a coverage share below the threshold block. Clipped text and minor axe findings only warn.
- **Neutral:** if the browser can't start, a page can't be loaded, or the git diff fails, the result is neutral (exit code 3), never a block. A blocking finding from a part that did complete still fails.
- **Exit codes:** 0 pass, 1 blocking findings or invalid input, 3 neutral.

## Review a build (`dqh review`)

`dqh review` runs everything `check` runs, then adds model ratings and can post the result to the pull request.

```
export ANTHROPIC_API_KEY=...
dqh review --url https://preview.example.com --base origin/main --comment
```

- **Ratings:** for each screen and viewport, a model sees a screenshot plus your design system's tone and rules and gives whole-number 1-5 ratings with a short reason for each of five judgement dimensions: visual hierarchy, consistency with the design system, spacing and alignment, clarity of content, fit with the intended tone. It is told not to estimate anything code measures. **Code computes every total** (0-100, weighted); any total a model supplies is discarded. Tall pages are cut at 3000px for the screenshot.
- **Ratings never block.** They are shown as advisory and cannot change the exit code. Only the measured findings from `check` can.
- **Cost cap:** `costCapUsd` is enforced. Before each call the worst case (estimated input plus the full output allowance) must fit under the cap, otherwise the remaining screens are skipped and the report says so. Real token usage is recorded after each call. Built-in prices cover the current Claude models; for any other model add `modelPrices` to settings, because an unpriced model is not run rather than guessed. Prices change, so check them.
- **Skipped, not zero:** a screen the model could not rate, or that was skipped by the cap, is listed as not rated and left out of the averages.
- **Overrides:** `dqh.overrides.json` waives a specific finding. Every entry needs a rule and a reason of at least 10 characters, can be narrowed by `screen`, `viewport`, `selector` or `file`, and can have an `expires` date (YYYY-MM-DD). Waived findings still appear in the report with their reason, expired ones stop applying, and overrides that match nothing are flagged for removal.
- **PR comment:** `--comment` posts one comment and updates it in place on later runs (it finds its own hidden marker). It needs `GITHUB_TOKEN` and a pull request: in GitHub Actions the repository and number are read from the environment, otherwise pass `--repo` and `--pr`. Posting is best effort: a failure prints a warning and never changes the result.
- **Privacy:** screenshots of your preview and your design system's tone and rules are sent to the Anthropic API when ratings are on. Use `--no-ratings` to keep everything local.

```json
{
  "overrides": [
    { "rule": "contrast", "screen": "home", "selector": "#caption", "reason": "Decorative caption, agreed with design", "expires": "2027-03-31" }
  ]
}
```

Contrast pairs checked by default use these token names: `text`, `mutedText`, `primaryText`, `primary`, `background`, `surface`, `danger`. Override with `contrastPairs` in `system.json`.

## Settings

Layered, lowest to highest priority: `~/.dqh/settings.json`, `dqh.config.json` in the project, `DQH_*` environment variables, command-line flags.

| Setting | Flag | Env | Notes |
|---|---|---|---|
| `mode` | `--mode` | `DQH_MODE` | `fast`, `standard` or `deep`; sets defaults for the rest |
| `maxIterations` | `--max-iterations` | `DQH_MAX_ITERATIONS` | 0 means a single pass |
| `effort` | `--effort` | `DQH_EFFORT` | `low`, `medium` or `high` |
| `model` | `--model` | `DQH_MODEL` | model used for ratings |
| `costCapUsd` | `--cost-cap` | `DQH_COST_CAP_USD` | hard stop per run |
| `previewUrl` | `--preview-url` | `DQH_PREVIEW_URL` | any host works |
| `modelPrices` | (file only) | (file only) | `{ "model-id": { "inputPerMTokUsd": 1, "outputPerMTokUsd": 5 } }` for models not in the built-in price table |

The mode presets are placeholders to calibrate against real runs.

## Roadmap

M1 design-system setup and steering (done), M2 deterministic measurer (done), M3 scorer, overrides, cost cap and PR comment (done), M4 analytics, M5 optional capped self-check loop, M6 calibration tooling. Web only for v1.

## Licence

[MIT](LICENSE)
