# agents-ci Engineering Guidelines

This repository dogfoods its own `AGENTS.md` specification with `agents-ci` and is structured for coding agents such as **Grok Build**.

## Architecture & Dependencies

- Keep zero dependencies (both runtime and dev); rely strictly on Node.js >= 20 built-in modules (`node:fs`, `node:path`, `node:child_process`, `node:util`, `node:test`, global `fetch`).
- Keep bundled TypeScript declarations in `types/index.d.ts` synchronized with public exports in `src/index.js`.
- Keep core parsing, checking, and reporting functions pure and easily unit-testable.

<!-- agents-ci: require-change src/index.js with types/index.d.ts severity=warn -->

## Coding Conventions

- Write CLI output via `process.stdout.write` and `process.stderr.write`; avoid leftover `console.log` calls in `src/`.
- Always invoke external binaries such as `git` using `execFileSync` with argument arrays rather than shell string interpolation.
- Keep pull requests focused and reviewable.

<!-- agents-ci: forbid /console\.log\(/ in src/*.js severity=warn -->
<!-- agents-ci: max-diff-lines 800 severity=warn -->

## Security & Hygiene

- Never commit API keys, private keys, or local `.env` files.
- Never place real or realistic secret tokens inside test fixtures; construct synthetic test tokens programmatically.

<!-- agents-ci: forbid-file .env,.env.local,*.pem,*.key severity=error -->

## Testing

- Every behavioral change under `src/` should include or update tests under `test/`.
- Ensure `npm test` and `npm run lint:spec` pass before merging.

<!-- agents-ci: require-test-for src/ in test/ severity=warn -->
