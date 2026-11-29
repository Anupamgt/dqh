import { ConfigError } from "./settings.js";

export const DEFAULT_DQH_REPO = "Anupamgt/dqh";

/**
 * The GitHub Actions workflow that checks every Vercel preview. It has not been run on a real
 * runner yet: treat the first run as a test. dqh is not on npm, so the job builds it from source.
 */
export function vercelWorkflow(options: { ref?: string; repo?: string } = {}): string {
  const ref = options.ref ?? "main";
  const repo = options.repo ?? DEFAULT_DQH_REPO;
  // These go into a shell line, so only plain characters are allowed.
  if (!/^[\w./-]{1,100}$/.test(ref)) throw new ConfigError(`--ref "${ref}" is not a plain branch, tag or commit`);
  if (!/^[\w-][\w.-]*\/[\w-][\w.-]*$/.test(repo)) throw new ConfigError(`--dqh-repo "${repo}" must look like "owner/name"`);

  return `# Design check on every Vercel preview deployment. Written by \`dqh init-ci\`.
#
# Needs these repository secrets (Settings > Secrets and variables > Actions):
#   VERCEL_AUTOMATION_BYPASS_SECRET  only if the project has Deployment Protection on (Vercel > Settings > Deployment Protection > Protection Bypass for Automation)
#   ANTHROPIC_API_KEY                optional: adds advisory model ratings. Without it only the measured checks run.
# GITHUB_TOKEN is provided by GitHub.
name: Design check

on:
  deployment_status:

permissions:
  contents: read
  pull-requests: write

jobs:
  design-check:
    # Only a finished, successful deployment is worth checking.
    if: github.event.deployment_status.state == 'success'
    runs-on: ubuntu-latest
    timeout-minutes: 15
    steps:
      - uses: actions/checkout@v4
        with:
          ref: \${{ github.event.deployment.sha }}
          fetch-depth: 0
          persist-credentials: false

      - uses: actions/setup-node@v4
        with:
          node-version: 20

      # dqh is not on npm yet, so it is built from source. Pin DQH_REF to a commit you have reviewed:
      # this job runs with your secrets.
      - name: Install dqh
        env:
          DQH_REF: ${ref}
        run: |
          git clone https://github.com/${repo}.git "$RUNNER_TEMP/dqh"
          git -C "$RUNNER_TEMP/dqh" checkout --detach "$DQH_REF"
          corepack enable
          cd "$RUNNER_TEMP/dqh"
          pnpm install --frozen-lockfile
          pnpm -r build

      - name: Design check
        env:
          GITHUB_TOKEN: \${{ secrets.GITHUB_TOKEN }}
          ANTHROPIC_API_KEY: \${{ secrets.ANTHROPIC_API_KEY }}
          VERCEL_AUTOMATION_BYPASS_SECRET: \${{ secrets.VERCEL_AUTOMATION_BYPASS_SECRET }}
          DQH_BROWSER_CHANNEL: chrome
        run: |
          set +e
          node "$RUNNER_TEMP/dqh/packages/cli/dist/index.js" review --from-deployment --comment --out dqh-report.json
          code=$?
          # Exit 3 means the check could not complete. Say so, but do not block a merge on a tool failure.
          if [ "$code" -eq 3 ]; then
            echo "::warning::The design check could not complete (neutral). Nothing is claimed either way."
            exit 0
          fi
          exit "$code"

      - uses: actions/upload-artifact@v4
        if: always()
        with:
          name: dqh-report
          path: dqh-report.json
          if-no-files-found: ignore
`;
}
