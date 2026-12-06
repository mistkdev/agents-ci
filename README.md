# agents-ci

**Turn your repository's `AGENTS.md` guidelines into automated, repeatable diff & PR checks** — built for **Grok Build**, the **xAI API**, and local or CI workflows.

Modern coding agents like **Grok Build** read `AGENTS.md` to understand your project's conventions. `agents-ci` closes the loop by turning that same `AGENTS.md` into an executable gate you can run locally, in headless scripts, or inside GitHub Actions.

- **Zero dependencies, zero build step** — runs directly on Node.js >= 20 using built-in modules only, with bundled TypeScript declarations (`types/index.d.ts`).
- **Two-layer review**:
  1. **Deterministic static checks** (instant, free, works offline): catches leaked keys, sensitive files, merge conflict markers, and custom `<!-- agents-ci: ... -->` directives embedded directly in `AGENTS.md`.
  2. **Semantic LLM review** (opt-in with `--llm`, xAI / Grok API compatible): sends `AGENTS.md` + your budgeted, redacted diff to `https://api.x.ai/v1/chat/completions` (defaults to `grok-4.7`) and returns structured findings. Sensitive files are never sent.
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

# 5. Preview the LLM prompt(s) & token estimate without calling an API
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

The LLM review only runs when you pass `--llm`; an API key in the environment is not enough. Each key is only sent to its own provider:

| Variable | Sent to |
| :--- | :--- |
| `XAI_API_KEY` | `*.x.ai` only |
| `OPENAI_API_KEY` | `*.openai.com` only |
| `AGENTS_CI_API_KEY` | whatever `--base-url` / `XAI_BASE_URL` points at (use this for gateways or local models) |

`--base-url` must be `https`; plain `http` is only accepted for `localhost`.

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
| `require-test-for … per-file` | `<!-- agents-ci: require-test-for src/ in test/ per-file -->` | Each changed source file needs a changed test named after it, judged by its path inside the test folder: `src/foo.js` → `test/foo.test.js`, `test/foo.spec.js`, `test/foo_test.js`, `test/FooTest.js`, `test/foo.js`, `test/test_foo.js` (these last two need the source's extension) or anything in `test/foo/`. `-` and `_` count as the same character |
| `require-change` | `<!-- agents-ci: require-change src/index.js with types/index.d.ts -->` | Files that must change together (exports and type declarations, schema and migrations, …). A rename counts for both its old and new path |
| `protect` | `<!-- agents-ci: protect dist/**,package-lock.json severity=error -->` | Files a change must not add, edit, rename or delete (generated output, lock files, vendored code) |

Severity defaults: `forbid` (`warn`), `forbid-file` (`error`), `max-diff-lines` (`warn`), `require-test-for` (`warn`), `require-change` (`warn`), `protect` (`error`). Valid severities: `error`, `warn`, `info`. `forbid-file` and `protect` globs match case-insensitively.

Deleted test files never satisfy `require-test-for`. A directive with a syntax error is not silently skipped: `review` reports it as an error (`spec/directive-syntax`) until it is fixed, and `lint` shows the details.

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
    permissions:
      contents: read
      pull-requests: write # only needed for comment: "true"
    steps:
      - uses: actions/checkout@11d5960a326750d5838078e36cf38b85af677262 # v4.4.0
        with:
          fetch-depth: 0
          persist-credentials: false

      - name: Run agents-ci
        # Pin to the full commit SHA of the release you reviewed, not a movable tag.
        uses: mistkdev/agents-ci@<commit-sha> # v0.2.0
        with:
          spec: AGENTS.md
          base: origin/${{ github.base_ref }}
          spec-from-base: "true"
          fail-on: error
          enable-llm: "true"
          model: grok-4.7
          xai-api-key: ${{ secrets.XAI_API_KEY }}
          max-llm-requests: "3"
          format: markdown
          out: agents-ci-report.md
          comment: "true"
```

`spec-from-base` (default `true`) reads `AGENTS.md` from the base branch, so a pull request cannot delete or relax the rules it is being checked against. Edits to `AGENTS.md` are reported and take effect after merge. If `AGENTS.md` does not exist on the base branch, the review fails (`builtin/spec-untrusted`) rather than trust the pull request's own copy; for the pull request that first adds `AGENTS.md`, set `spec-from-base: "false"` once, or merge `AGENTS.md` first. Use `pull_request`, not `pull_request_target`, so fork PRs never see your secrets.

Fork pull requests get no secrets, so `xai-api-key` is empty for them: the step then logs a warning and runs the static checks only, instead of failing.

The report is written to a new file in `RUNNER_TEMP`, outside the checkout, and exposed as the `report` output. `out` receives a copy, written by the CLI in one step (a finished temporary file renamed into place). If `out`, or a folder on its way inside the checkout, is a symlink, the copy is refused and the step fails; the report in `RUNNER_TEMP` is still posted.

With `comment: "true"` the report from this run is posted to the pull request and the same comment is updated on later pushes. Only a comment written by `comment-author` (default `github-actions[bot]`, the account `github.token` posts as) whose first line is the agents-ci marker is ever edited; set `comment-author` if you pass a GitHub App token as `github-token`. If the review step stopped before writing a report, nothing is posted. The earlier comment is looked for among the first 1000 comments of the pull request; on a busier pull request a second report comment may be posted, and the step logs a warning. Pull requests from forks get a read-only token, so for them the step logs a warning instead of failing.

`max-llm-requests` splits a large diff over several LLM requests (each up to `--max-diff-chars`). Anything that still does not fit, and any file withheld as sensitive or binary, is listed in the report as `llm/partial-coverage`, so a short LLM report is never mistaken for a full review.

---

## CLI Reference

```text
agents-ci review [options]
  --spec <path>            Path to AGENTS.md (default: AGENTS.md)
  --spec-ref <ref>         Read AGENTS.md from a git ref (e.g. origin/main) instead of the working tree;
                           the review fails (and sends nothing to an LLM) if it does not exist
                           there. An empty value is an error
  --staged                 Review staged git changes (--cached)
  --base <ref>             Review diff from <ref>...HEAD
  --diff-file <path>       Read unified diff from a file instead of git
  --format <fmt>           terminal | markdown | json (default: terminal)
  --llm / --no-llm         Opt in to / disable the LLM semantic review (off by default)
  --dry-run                Preview the LLM prompt(s) on stderr (control characters shown
                           escaped); no API call
  --model <id>             Model ID (default: XAI_MODEL or grok-4.7)
  --base-url <url>         API base URL (default: XAI_BASE_URL or https://api.x.ai/v1; https, or http for localhost)
  --max-diff-chars <n>     Max diff characters per LLM request (default: 24000)
  --max-llm-requests <n>   Max LLM requests per review, 1-20 (default: 1)
  --fail-on <level>        error | warn | none (default: error)
  --no-builtins            Disable built-in secret/conflict/sensitive-file checks
  --out <path>             Write the report to a file; repeat for more copies. Replaced in one
                           step; refuses symlinks, non-regular files and linked folders under
                           the current directory

agents-ci lint [--spec AGENTS.md] [--format terminal|json]
agents-ci init [--out AGENTS.md] [--force]
agents-ci comment --file <report.md> [--repo owner/name] [--pr <n>] [--author <login>]
  Post or update the report on a pull request (uses GITHUB_TOKEN,
  GITHUB_REPOSITORY, GITHUB_EVENT_PATH and GITHUB_API_URL from Actions).
  Only <login>'s earlier report comment is updated (default github-actions[bot]).
  The token is sent to GITHUB_API_URL (default https://api.github.com).
```

---

## Security Model

`agents-ci` is a guardrail, not a complete secret scanner. What it does to stay trustworthy:

- **No silent uploads.** Code leaves the machine only with `--llm`. Files that are sensitive (built-in list or your `forbid-file` rules, by old or new name) and binary files (marked binary by git, or with NUL bytes, bytes that are not UTF-8 or control characters in the diff) are withheld from the prompt; the rest is redacted (known token formats, private keys, JWTs, URL credentials, `password = "..."` style assignments, `SECRET=...` lines, and `key: value` pairs in config files, by old or new name). Nothing is sent when `AGENTS.md` is missing at `--spec-ref`, or when git is older than 2.40 (it diffs binary files as text; reported as `llm/unsupported-git`).
- **Rules come from a trusted revision.** In CI, `--spec-ref` / `spec-from-base` loads `AGENTS.md` from the base branch, and the review fails if it is not there. Without it, a change that edits `AGENTS.md` gets a warning. A broken directive fails the review instead of being skipped.
- **The diff cannot hide from the scanner.** `git diff` runs with repository `.gitattributes`, the global attributes file and the system attributes file ignored, external diff drivers and textconv disabled, colour off, fixed `a/` `b/` prefixes, fixed submodule output, rename detection without copies, and fixed hunk merging, so neither the change nor git config can change what is parsed. (`.git/info/attributes` cannot be overridden; keep it clean on CI runners.) Files git still treats as binary are reported as not scanned. A `--diff-file` whose hunks cannot be parsed is an error, not an empty review.
- **`forbid` regexes cannot hang CI.** Each `forbid` regex runs under a time limit; a timeout is reported as an error. Globs come from the trusted spec and are not time-limited, so keep them simple.
- **Reports are inert.** Markdown output escapes HTML, links, autolinks, `@mentions` and line-start Markdown in the LLM summary; terminal output neutralises control characters, bidi controls and invisible characters, whether they come from file names or the LLM; JSON output writes U+2028/U+2029 as escapes.
- **Reports cannot be swapped.** The Action writes its report outside the checkout and posts only that file. The CLI writes a report by renaming a finished temporary file into place, never through a symlink or a linked folder under the current directory, and posts only a regular file. API error messages never contain the token or API key, and API responses are size-capped while they stream in.
- **The LLM's verdict is advisory input.** Instructions inside the diff are fenced with a random boundary and the model is told to ignore them, but prompt injection cannot be ruled out: keep secret blocking on the static checks, and treat LLM findings as review hints.

`agents-ci` deliberately stays an **AGENTS.md rule enforcer**. Its built-in secret patterns catch common mistakes in a diff; for thorough secret scanning (more token types, entropy checks, full history), run a dedicated scanner such as [gitleaks](https://github.com/gitleaks/gitleaks) alongside it.

---

## Roadmap

- [ ] Native Grok Build hook preset (`agents-ci init --grok-build`)
- [ ] Optional SARIF output for GitHub Code Scanning
- [x] Post the report as a pull request comment (`comment: "true"`)
- [ ] Inline review comments on the changed lines
- [ ] Multi-file `AGENTS.md` hierarchy resolution for monorepos

## License

MIT
