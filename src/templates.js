export const DEFAULT_AGENTS_MD = `# Project Engineering Guidelines (AGENTS.md)

This file defines repository conventions for coding agents (such as Grok Build) and automated checks executed by \`agents-ci\`.

## Coding Conventions

- Keep modules focused, well-structured, and free of leftover debug logging.
- Prefer explicit error handling with actionable error messages.
- Keep pull requests small and easy to review.

<!-- agents-ci: forbid /console\\.log\\(/ in src/*.js,src/*.ts severity=warn -->
<!-- agents-ci: max-diff-lines 600 severity=warn -->

## Security & Hygiene

- Never commit API keys, private keys, or local \`.env\` files.
- Validate untrusted input at system boundaries.

<!-- agents-ci: forbid-file .env,.env.local,*.pem,*.key severity=error -->

## Testing

- Every behavioral change under \`src/\` should include or update tests under \`test/\`.
- Run \`npm test\` before opening a pull request.

<!-- agents-ci: require-test-for src/ in test/ severity=warn -->
`;
