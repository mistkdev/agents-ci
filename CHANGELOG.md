# Changelog

## 0.2.0

### Added

- `--dry-run` now previews the prompt(s) that would be sent to the LLM (on stderr, with control characters shown escaped), as the README always promised.
- Large diffs can be reviewed in several LLM requests: `--max-llm-requests <n>` (Action input `max-llm-requests`, default 1). Files cut or left out are listed in an `llm/partial-coverage` finding.
- Directive `require-change <globs> with <globs>`: files that must change together.
- Directive `protect <globs>`: files a change must not add, edit, rename or delete.
- `require-test-for ... per-file`: each changed source file needs a changed test named after it (`foo.test.js`, `foo_test.go`, `FooTest.java`, `test_foo.py`, a `foo/` folder; see the README).
- `agents-ci comment` and Action inputs `comment` / `github-token` / `comment-author`: post the Markdown report to the pull request and update the same comment on later runs. Only a comment by the given author (default `github-actions[bot]`) whose first line is the agents-ci marker is edited.
- Action output `report`: path of the report this run wrote.
- `--out` may be given more than once, to write several copies of the report.
- `gitHasAttrSource()` in the library API.
- This repository's AGENTS.md now enforces that `types/index.d.ts` changes with `src/index.js`.

### Changed

- Control-character and bidi filtering lives in `src/text-safety.js`; the character class is built from code points so the source stays plain ASCII. `sanitizeMultiline` is exported.
- `require-test-for` no longer counts files under the test prefix as source files when the prefixes overlap, and deleted test files no longer satisfy it.
- **`--spec-ref` fails the review when the spec is missing at that ref** (`builtin/spec-untrusted` is now an error, and is reported even with `--no-builtins`). Before, the copy from the change under review was used with only a warning. For the pull request that first adds `AGENTS.md`, run once without `--spec-ref` (`spec-from-base: "false"`).
- **A directive with a syntax error fails `review`** (`spec/directive-syntax`, error). Before, only `lint` reported it and `review` skipped the rule.
- `require-change` counts both the old and the new path of a renamed file.
- The Action writes the report to a new file in `RUNNER_TEMP` and posts only that file; `out` gets a copy, written by the CLI. With `enable-llm: "true"` but no key (fork pull requests), it now runs the static checks with a warning instead of failing.
- With git older than 2.40, `--llm` sends nothing and reports `llm/unsupported-git` (warn): such git diffs binary files as text, and they cannot all be told apart. `--diff-file` input is not affected.
- An empty `--spec-ref` is an error. Before, it meant no ref at all.
- `comment` searches the first 1000 comments for its earlier report, as before, and now logs a warning when a pull request has more, since a second report comment may then be posted.

### Fixed

Found in an independent review of this release before it shipped:

- The Action's comment step posted whatever file was at `out` when the review step stopped early, so a pull request could commit its own `agents-ci-report.md` (or a symlink to a file such as `/proc/self/environ`) and have it posted as the bot. `--out` and `comment --file` now refuse symlinks and non-regular files too.
- `rename from` / `rename to` paths lost a real leading `a/` or `b/` directory, so `protect a/**` missed `a/notes.txt` being moved. Spaces in file names, including trailing ones, are now kept; only the tab git adds is dropped.
- `require-test-for ... per-file` accepted any changed file whose name merely contained the source name (`test/calculator-notes.txt` for `src/calc.js`). The test must now be named after the file by a common convention.
- LLM uploads: a file renamed away from a sensitive name (`.env` -> `notes.txt`) and diffs containing a NUL byte (binary files on git older than 2.40) were sent; both are withheld now, file names in withheld entries are redacted, and withheld files are listed in `llm/partial-coverage`. A cut-off file no longer overshoots `--max-diff-chars`.
- LLM and GitHub API responses were read fully before the size check; they are now cut off while streaming. API error messages never repeat the GitHub token.
- Redaction now covers short quoted values (`password = "demo"`) and config values that merely start with `[REDACTED]`.
- Terminal and Markdown output also escape the LRM, RLM and ALM bidi marks and invisible characters (zero-width space, word joiner, BOM); the LLM summary can no longer form headings or lists in the Markdown report.
- `git diff` also ignores the global and system gitattributes files and pins submodule output, rename detection (no copies) and hunk merging.
- A truncated PR comment no longer ends in half a surrogate pair.
- `**` in a glob did not match across a newline, carriage return or U+2028/U+2029 in a file name, all of which git allows. A file such as `dist/a<newline>b.js` therefore escaped `protect dist/**`, and the same trick worked against `forbid-file` and `forbid ... in` globs that use `**` (present since 0.1.x). Globs now match every character.
- Terminal and lint output also escape U+2028/U+2029, which some log viewers treat as line breaks.

Found in a second review of the fixes above:

- A plain unified diff (`---` / `+++` / `@@` with no `diff --git` line) given to `--diff-file` was read as no change and passed. It is parsed now, and a diff whose hunks cannot be parsed is an error.
- A copied file (`copy from` / `copy to`) counted as a change to its untouched source, so copying `types/index.d.ts` satisfied `require-change ... with types/**`. A copy is now only a new file.
- Quoted paths holding characters outside the Basic Multilingual Plane (emoji) were decoded wrongly, and `diff --git` headers with one quoted and one plain name lost the path.
- With `--llm`, a spec missing at `--spec-ref` failed the review but the change's own spec and diff were still sent to the LLM. Now nothing is sent.
- On git older than 2.40, a binary file whose changed bytes held no NUL was uploaded as text (see Changed). Patches with bytes that are not UTF-8 or with control characters are withheld too.
- Old values of a config file renamed to a plain name were redacted like code, not like config; an escaped quote inside a quoted secret (`"alpha\"tail"`) cut the redaction short.
- The HTTP status text of a failed API call could carry the GitHub token or the API key into the error message.
- `--out` and `comment --file` followed symlinked folders on the way to the file. Folders under the current directory must not be links now, the final file is opened without following a link where the OS allows it, and reports are written to a temporary file and renamed into place, so the Action never posts half a report.
- A cut-off error body could end in half a character, and a stream slow to cancel delayed the error. Successful GitHub API responses are size-capped too (32 MiB).
- `llmUsed` was true in the report when no request was sent (`--max-diff-chars` too small for any file).
- JSON reports write U+2028/U+2029 as escapes.
- `require-test-for ... per-file` matched the test folder's own name (`test/unrelated.test.js` for `src/test.js`) and any extension (`test/calc.txt` for `src/calc.js`). Test paths are now judged inside the test folder, a plain name needs the source's extension, and `-` and `_` count as the same character.

## 0.1.2 - security fixes

### Behaviour changes (please read before upgrading)

- **LLM review is opt-in.** The diff is only sent to an API when `--llm` is passed. Before, having `XAI_API_KEY` or `OPENAI_API_KEY` in the environment was enough to upload code.
- **API keys are bound to their provider.** `XAI_API_KEY` is only sent to `*.x.ai`, `OPENAI_API_KEY` only to `*.openai.com`. Before, `OPENAI_API_KEY` was sent to `api.x.ai` when `XAI_API_KEY` was unset. For gateways or local models use the new `AGENTS_CI_API_KEY`.
- **`--base-url` must use https** (plain http only for `localhost`) and may not contain credentials. Redirects are not followed.
- **GitHub Action reads `AGENTS.md` from the base branch** (new input `spec-from-base`, default `true`). Set it to `false` to keep the old behaviour.
- `--base ""` is now an error instead of silently falling back to the working tree.

### Fixed

- Sensitive files (built-in list and `forbid-file` matches) and binary files are no longer included in the LLM prompt.
- Redaction before the LLM call now also covers AWS, Google, Slack, Stripe and GitHub fine-grained tokens, all private key block types, JWTs, credentials in URLs, `password = "..."` style assignments, `SECRET=...` lines and `key: value` pairs in config files, in added and removed lines.
- A pull request could remove `AGENTS.md` rules and be checked against its own edited copy. New `--spec-ref <ref>`; edits to the spec are reported (`builtin/spec-modified`), and a missing spec at the ref is reported (`builtin/spec-untrusted`).
- A `.gitattributes` in the change (`*.js -diff`, `binary`, diff drivers) could hide file content from the scanner. Repository attributes are now ignored (`--attr-source` on git >= 2.40, `--text` on older git), external diff and textconv are disabled, and files git still treats as binary are reported (`builtin/unscanned-binary`).
- Local git config (`color.diff=always`, `diff.noprefix`, `diff.mnemonicPrefix`, `diff.suppressBlankEmpty`, `diff.external`) could break diff parsing and let changes pass unchecked.
- Added lines whose content starts with `++` (and removed lines starting with `--`) were skipped, and later line numbers were off. Hunks are now parsed by their line counts.
- A line containing words such as `example` or `dummy` anywhere skipped the secret check. Placeholders are now judged on the matched token only.
- The built-in sensitive-file list now also covers `.env.*` (except `.example` / `.sample` / `.template` / `.dist`), `*.p12`, `*.pfx`, `*.jks`, `*.keystore`, `*.ppk`, SSH private keys, `.netrc` and `.pypirc`, matched case-insensitively. `forbid-file` globs are matched case-insensitively too.
- Markdown reports escape HTML, links, images, autolinks and `@mentions` coming from file names or LLM output; terminal reports and error messages neutralise control characters and bidi overrides.
- A catastrophic-backtracking `forbid` regex could hang CI. Regexes now run under a time limit (`directive/forbid-timeout`), and `lint` warns about nested quantifiers (`spec/regex-backtracking`).
- LLM responses are size-capped, findings capped at 200, and text fields cleaned of control characters.
- GitHub Actions used by the action and CI are pinned to commit SHAs; CI checkout no longer persists credentials.
- Git quoted paths (non-ASCII names) are decoded.
