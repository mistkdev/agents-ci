# Changelog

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
