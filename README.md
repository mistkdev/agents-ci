# agents-ci

**Turn your repository's `AGENTS.md` guidelines into automated, repeatable diff & PR checks** — built for **Grok Build**, the **xAI API**, and local or CI workflows.

Modern coding agents like **Grok Build** read `AGENTS.md` to understand your project's conventions. `agents-ci` closes the loop by turning that same `AGENTS.md` into an executable gate you can run locally, in headless scripts, or inside GitHub Actions.

- **Zero dependencies, zero build step** — runs directly on Node.js >= 20 using built-in modules only, with bundled TypeScript declarations (`types/index.d.ts`).
- **Two-layer review**:
  1. **Deterministic static checks** (instant, free, works offline): catches leaked keys, sensitive files, merge conflict markers, and custom `<!-- agents-ci: ... -->` directives embedded directly in `AGENTS.md`.
  2. **Semantic LLM review** (optional, xAI / Grok API compatible): sends `AGENTS.md` + your budgeted diff to `https://api.x.ai/v1/chat/completions` (defaults to `grok-4.7`) and returns structured findings.
- **Built-in `AGENTS.md` linter**: validates directive syntax, structure, duplicate rules, and context-window bloat.
- **Multiple output formats**: `terminal`, PR-ready `markdown`, and machine-readable `json`.

---

## Architecture

```text
  AGENTS.md  +  git diff (--staged | --base | --diff-file)
       │
       ├──► Deterministic Static Checker (zero API calls)
       │      • Built-in safety: secrets, .env/key files, conflict markers
       │      • Inline directives: forbid, forbid-file, max-diff-lines, require-test-for
       │
       └──► Semantic Reviewer (optional xAI / Grok API, --dry-run supported)
              • Budgeted diff + AGENTS.md -> structured JSON findings
       │
       ▼
  Reporter (terminal | markdown PR comment | json) + CI exit code
```

---

## Quick Start

No `npm install` or build step required:

```bash
# 1. Clone the repository
git clone https://github.com/mistkdev/agents-ci.git
cd agents-ci

# 2. Run the test suite
npm test

# 3. Validate this repository's AGENTS.md
npm run lint:spec

# 4. Run the built-in sample diff demo (no API key needed)
npm run demo

# 5. Preview the exact LLM prompt & token estimate without calling an API
node src/cli.js review --diff-file examples/sample.diff --dry-run --fail-on none
```

### Reviewing a Real Git Repository

```bash
# Scaffold a starter AGENTS.md in any repo
node src/cli.js init

# Review unstaged (or staged) local changes using static checks only
node src/cli.js review --no-llm

# Review staged changes before committing
node src/cli.js review --staged --no-llm

# Review a branch against main and emit a GitHub PR Markdown report
node src/cli.js review --base origin/main --format markdown --out review.md
```

---

## Using with Grok Build & the xAI API

`agents-ci` defaults to the official xAI API endpoint (`https://api.x.ai/v1`) and model `grok-4.7` (configurable via `--model` or `XAI_MODEL`, e.g. `latest` or any model returned by `GET https://api.x.ai/v1/models`).

```bash
export XAI_API_KEY="your-xai-api-key"

# Run both static directives and Grok semantic review
node src/cli.js review --base origin/main --llm --model grok-4.7
```

Because `agents-ci` outputs structured JSON (`--format json`) and clean exit codes (`0` pass / `1` fail), it pairs cleanly with **Grok Build** hooks and headless CI pipelines:

```bash
# Example pre-PR check inside a Grok Build / CI workflow
node src/cli.js lint && node src/cli.js review --base origin/main --format json
```

---

## `AGENTS.md` Directive Reference

Embed optional deterministic checks directly inside `AGENTS.md` using HTML comments. Coding agents read the Markdown prose; `agents-ci` enforces the directives automatically:

| Directive | Example | Purpose |
| :--- | :--- | :--- |
| `forbid` | `<!-- agents-ci: forbid /console\.log\(/ in src/*.js severity=warn -->` | Block regex patterns in added lines matching file globs |
| `forbid-file` | `<!-- agents-ci: forbid-file .env,.env.local,*.pem severity=error -->` | Block committing sensitive or disallowed files |
| `max-diff-lines` | `<!-- agents-ci: max-diff-lines 600 severity=warn -->` | Flag oversized diffs that should be split |
| `require-test-for` | `<!-- agents-ci: require-test-for src/ in test/ severity=warn -->` | Remind authors to update tests when source files change |

Severity defaults: `forbid` (`warn`), `forbid-file` (`error`), `max-diff-lines` (`warn`), `require-test-for` (`warn`). Valid severities: `error`, `warn`, `info`.

---

## GitHub Action Usage

Add `.github/workflows/agents-ci.yml` to your repository:

```yaml
name: agents-ci PR Review

on:
  pull_request:

jobs:
  review:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
        with:
          fetch-depth: 0

      - name: Run agents-ci
        uses: mistkdev/agents-ci@v0.1.1
        with:
          spec: AGENTS.md
          base: origin/${{ github.base_ref }}
          fail-on: error
          enable-llm: "true"
          model: grok-4.7
          xai-api-key: ${{ secrets.XAI_API_KEY }}
          format: markdown
          out: agents-ci-report.md
```

---

## CLI Reference

```text
agents-ci review [options]
  --spec <path>            Path to AGENTS.md (default: AGENTS.md)
  --staged                 Review staged git changes (--cached)
  --base <ref>             Review diff from <ref>...HEAD
  --diff-file <path>       Read unified diff from a file instead of git
  --format <fmt>           terminal | markdown | json (default: terminal)
  --llm / --no-llm         Force or disable LLM semantic review
  --dry-run                Build LLM prompt & token estimate without API call
  --model <id>             Model ID (default: XAI_MODEL or grok-4.7)
  --base-url <url>         API base URL (default: XAI_BASE_URL or https://api.x.ai/v1)
  --max-diff-chars <n>     Max diff characters sent to LLM (default: 24000)
  --fail-on <level>        error | warn | none (default: error)
  --no-builtins            Disable built-in secret/conflict/sensitive-file checks
  --out <path>             Write report to a file

agents-ci lint [--spec AGENTS.md] [--format terminal|json]
agents-ci init [--out AGENTS.md] [--force]
```

---

## Roadmap

- [ ] Native Grok Build hook preset (`agents-ci init --grok-build`)
- [ ] Optional SARIF output for GitHub Code Scanning
- [ ] Automatic PR inline review comment posting via GitHub REST API
- [ ] Multi-file `AGENTS.md` hierarchy resolution for monorepos

## License

MIT
