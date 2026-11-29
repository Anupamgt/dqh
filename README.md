# design-quality-harness

An open-source harness that keeps UI built with AI tools within a design standard **you** set. Licensed under MIT.

> Status: early. M0 (scaffold, settings, schemas, CLI), M1 (`dqh init`), M2 (`dqh check`: measured checks), M3 (`dqh review`: model ratings, overrides, cost cap, PR comment), M4 (`dqh analytics`: usage per screen, ranked beside design scores), M5 (`dqh loop`: capped self-check loop for coding agents) M6 (`dqh capture-set`, `calibrate`, `audit`: how far to trust the ratings) and M7 (`dqh init-ci`, `--from-deployment`: Vercel previews checked in GitHub CI) are in place.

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

## Self-check loop for a coding agent (`dqh loop`)

`dqh loop` is the optional local loop. It measures the page, hands back a short fix list, and ends when the page passes or a cap is hit. It does not write code: your coding agent (or you) makes the fixes. Only measured, blocking findings drive it. Ratings never do.

```
dqh loop --url http://localhost:3000 --base main           # one check; run it again after each fix
dqh loop --url http://localhost:3000 --run 'my-agent --task-file "$DQH_BRIEF"'   # dqh runs the fixer between checks
```

- **Two ways to drive it.** Without `--run`, each call is one check and the exit code says what to do: `0` passed, `2` fix and run again, `3` could not check, `4` stopped with findings left, `1` bad input. With `--run <command>` (run through your shell; `my-agent` above stands for any coding-agent command that accepts a task file), dqh runs it between checks, with `DQH_BRIEF` set to the fix list file and `DQH_ROUND` to the attempt number, and stops when the page passes or a cap is hit.
- **Caps:** `maxIterations` is the number of fix attempts after the first check, so a loop with 2 can check three times. `mode fast` means 0 and is refused. The loop ends early when a fix attempt changes nothing (no progress) or brings back the findings from two checks ago (oscillation). Caps are saved when the loop starts, in `.dqh/loop.json`, so flags passed on later runs cannot raise them. Delete the file or pass `--restart` to start again.
- **Cost:** checks are free. `--ratings` asks the model for advisory ratings once, on the last check, within `costCapUsd` and counted in the saved state.
- **A check that cannot complete** (for example the preview server is down) is reported as could-not-check. It does not use a fix attempt and does not end the loop.
- **Guarding the standard:** the fix list tells the agent not to edit `dqh.overrides.json` or the design-system folder. dqh fingerprints both when the loop starts. If either changes, the result carries a REVIEW line, because a pass may then come from a changed rule rather than a fix. This detects the change; it cannot stop an agent that deletes `.dqh/loop.json`.
- **Added code:** with `--base`, the loop counts uncommitted edits and new untracked files as added code, so work in progress is judged. (`check` and `review` still use committed changes only.)
- **Preview:** the preview URL must show the agent's edits, for example a dev server with hot reload.
- Add `.dqh/` to `.gitignore`.
- `effort` is not used by the loop yet.

## Vercel previews and GitHub CI (`dqh init-ci`)

If Vercel is connected to your GitHub repository, every pull request gets a preview deployment. dqh can check each one and keep one comment on the pull request up to date.

```
dqh init                          # once: create and commit design-system/
dqh init-ci --ref <commit>        # writes .github/workflows/dqh.yml
```

- **How it fires:** Vercel reports deployments to GitHub as `deployment_status` events by default. The workflow runs when one succeeds and calls `dqh review --from-deployment --comment`. That reads the preview URL and commit from the event, finds the open pull request for the commit through the GitHub API, and posts the comment there. A `repository_dispatch` event of type `vercel.deployment.success` is read too, but the generated workflow does not use it. Production deployments and unfinished ones are skipped with exit 0.
- **Merging is gated only by measured findings.** Exit 1 (blocking findings) fails the job. Exit 3 (the check could not complete) is turned into a warning, so a tool failure never blocks a merge. Ratings stay advisory.
- **Deployment Protection:** previews are often behind Vercel login. Create a Protection Bypass for Automation secret in the Vercel project, and add the same value as the GitHub secret `VERCEL_AUTOMATION_BYPASS_SECRET`. dqh sends it as the `x-vercel-protection-bypass` header, **only to the preview's own origin**, never to fonts, analytics or other third parties the page loads. Without it a protected preview returns HTTP 401 and the check is neutral, with a message saying so. Other headers can be added with `--header "Name: value"` (repeatable). Header values are never printed.
- **Added code:** when the pull request is found and `design-system/components.json` exists, `--base origin/<the branch it targets>` is used, so design-system coverage is measured on the code the pull request adds. The workflow checks out the full history for this. If that diff cannot be read, the result is neutral rather than a failure.
- **Secrets and untrusted code:** the job runs with your secrets, so it never installs or runs the pull request's own packages. It builds dqh from a separate clone and only reads your source as text. Pin `--ref` to a commit you have reviewed. `deployment_status` workflows run from the default branch, so merge the workflow there first, and pull requests from forks will not have your secrets.
- **Not yet verified:** the workflow has not run on a real GitHub runner or against a live Vercel project. Facts taken from Vercel's and GitHub's documentation: the `x-vercel-protection-bypass` header, `VERCEL_AUTOMATION_BYPASS_SECRET`, and `deployment_status` as the default notification. Assumed, not confirmed: the field names read from the event (`environment_url`, `target_url`, `deployment.sha`), the name Vercel gives preview environments (anything not named production is treated as a preview), and Google Chrome being preinstalled on `ubuntu-latest`. dqh is not on npm yet, so the job builds it from source.

## How far to trust the ratings (`dqh capture-set`, `calibrate`, `audit`)

Ratings are a model's opinion and never block anything. These three commands tell you how much weight they deserve.

```
dqh capture-set --url http://localhost:3000     # screenshots of your screens + an empty calibration/set.json
# rate each screenshot yourself, 1 to 5 per dimension, in set.json under "labels"
dqh calibrate                                   # does the model agree with you?
dqh audit --runs 5                              # does it agree with itself?
```

- **`capture-set`** saves a JPEG per screen and viewport and a `set.json` to fill in. It prints the rubric and its 1, 3 and 5 anchors so you rate by the same scale as the model. It refuses to overwrite a `set.json` that may hold your ratings unless you pass `--force`.
- **`calibrate`** rates your labelled screenshots and compares per dimension: average miss in points, exact and within-one-point agreement, and whether the model leans generous or harsh. With five or more items labelled on every dimension it adds a rank correlation of totals. Screenshots you have not rated are skipped and cost nothing.
- **`audit`** rates the same screenshots several times and reports, per dimension, the average spread and the worst swing between runs. A dimension is NOISY when one screenshot moved two points or more. Labels are not needed. If the cost cap ends it early, only screenshots rated in every run are used.
- **Both spend model money** inside `costCapUsd`, and say how much they spent.
- **Read the numbers carefully.** Under 10 labelled screenshots a calibration is marked directional. The cut-offs for close, stable and noisy are placeholders to tune, not standards. Agreeing with you means consistent with your taste, not right. Stable does not mean correct. Your own labels also vary from day to day, so re-rating a few later is worth doing.
- The model, rubric and prompt are part of what you are measuring: rerun after changing any of them.

## Usage beside design (`dqh analytics`)

Which screens lose people, and do they look worse? `dqh analytics` reads per-screen usage, ranks screens by users lost along your flows, and puts each screen's design score beside it.

```
export GOOGLE_ACCESS_TOKEN=$(gcloud auth print-access-token)
dqh analytics --ga4-property 123456789 --days 28 --design-report report.json
dqh analytics --from stats.csv        # no GA4 access needed
```

- **Screen manifest:** `design-system/screens.json` lists each screen's stable `id` and `route`, and optional `flows`, ordered lists of screen ids such as `["landing", "signup", "first-project"]`.
- **Sending the id:** log a `screen_view` (or `page_view`) event with a `screen_id` parameter, and register `screen_id` as an event-scoped custom dimension in GA4. Without a custom dimension, use `--dimension pagePath`: pages are matched to manifest routes, including `:param` routes like `/product/:id`.
- **Sources:** the GA4 Data API (`runReport`, v1beta; needs a bearer token with the `analytics.readonly` scope in `GOOGLE_ACCESS_TOKEN`, which is never printed or stored), or a CSV/JSON file with columns `screen`, `users`, and optionally `views`, `sessions`, `engagementSeconds`. Columns named like GA4 metrics (`Views`, `Active users`, `Sessions`, `User engagement duration`) are recognised, but the screen column must be called `screen`, `screen_id` or `id`. Firebase apps can export to GA4 or BigQuery; read BigQuery with a query that produces the same columns. The GA4 reader follows Google's documentation but has not been run against a live property here.
- **Drop-off is an approximation.** It is the share of users who reached the previous step who also reached this one, with a 95% range (Wilson interval). It counts people who reached each screen, not people who went through them in order, so a deep link can make a step larger than the one before it (shown as not strictly sequential). GA4's sequential funnel API is still alpha, so it is not used.
- **Small samples:** a rate with fewer than `--min-sample` users (default 100) at the previous step is marked directional.
- **Design versus usage:** pass the JSON from `dqh review --out report.json` to show design score and blocking findings beside each screen. A rank correlation between design score and the share of users who continue is computed only when at least 8 screens have both. Below that the report says no link is claimed, and even above it the figure is a hint, not proof.
- **Screen id checks:** screens that never reported, ids that are not in the manifest, and views with no id are listed. `--src <dir>` adds a rough scan of your source for each id and for analytics calls; it cannot prove an event is sent.
- Analytics never blocks anything. It only informs priorities.

Contrast pairs checked by default use these token names: `text`, `mutedText`, `primaryText`, `primary`, `background`, `surface`, `danger`. Override with `contrastPairs` in `system.json`.

## Settings

Layered, lowest to highest priority: `~/.dqh/settings.json`, `dqh.config.json` in the project, `DQH_*` environment variables, command-line flags.

| Setting | Flag | Env | Notes |
|---|---|---|---|
| `mode` | `--mode` | `DQH_MODE` | `fast`, `standard` or `deep`; sets defaults for the rest |
| `maxIterations` | `--max-iterations` | `DQH_MAX_ITERATIONS` | 0 means a single pass; fix attempts for `dqh loop` |
| `effort` | `--effort` | `DQH_EFFORT` | `low`, `medium` or `high` |
| `model` | `--model` | `DQH_MODEL` | model used for ratings |
| `costCapUsd` | `--cost-cap` | `DQH_COST_CAP_USD` | hard stop per run |
| `previewUrl` | `--preview-url` | `DQH_PREVIEW_URL` | any host works |
| `ga4PropertyId` | `--ga4-property` (analytics) | `DQH_GA4_PROPERTY_ID` | numeric GA4 property id |
| `modelPrices` | (file only) | (file only) | `{ "model-id": { "inputPerMTokUsd": 1, "outputPerMTokUsd": 5 } }` for models not in the built-in price table |

The mode presets are placeholders to calibrate against real runs.

## Roadmap

M1 design-system setup and steering (done), M2 deterministic measurer (done), M3 scorer, overrides, cost cap and PR comment (done), M4 analytics (done), M5 optional capped self-check loop (done), M6 calibration and variance tooling (done), M7 Vercel and GitHub CI integration (done). Web only for v1.

## Licence

[MIT](LICENSE)
