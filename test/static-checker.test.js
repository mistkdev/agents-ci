import assert from "node:assert/strict";
import test from "node:test";
import { parseAgentsMarkdown } from "../src/agents-parser.js";
import { parseUnifiedDiff } from "../src/git-diff.js";
import { matchGlob, runStaticChecks } from "../src/static-checker.js";

test("matchGlob supports wildcards, double-star, and basename matching", () => {
  assert.equal(matchGlob("src/app.js", "src/*.js"), true);
  assert.equal(matchGlob("src/nested/app.js", "src/**/*.js"), true);
  assert.equal(matchGlob("src/app.js", "*.js"), true);
  assert.equal(matchGlob("config/.env.local", ".env.local"), true);
  assert.equal(matchGlob("src/app.ts", "src/*.js"), false);
});

test("runStaticChecks catches built-in secret leaks, conflict markers, and sensitive files", () => {
  const spec = parseAgentsMarkdown("# Repo\n- Keep repo clean.\n");
  // Construct synthetic test token dynamically so scanners never confuse it with a real credential
  const syntheticToken = ["xai", "a".repeat(26)].join("-");

  const diff = [
    "diff --git a/src/auth.js b/src/auth.js",
    "new file mode 100644",
    "--- /dev/null",
    "+++ b/src/auth.js",
    "@@ -0,0 +1,5 @@",
    `+const token = "${syntheticToken}";`,
    "+<<<<<<< HEAD",
    "+const mode = 'a';",
    "+=======",
    "+>>>>>>> main",
    "diff --git a/.env.local b/.env.local",
    "new file mode 100644",
    "--- /dev/null",
    "+++ b/.env.local",
    "@@ -0,0 +1 @@",
    "+FOO=bar",
  ].join("\n");

  const files = parseUnifiedDiff(diff);
  const findings = runStaticChecks(spec, files);
  const ids = new Set(findings.map((f) => f.ruleId));

  assert.ok(ids.has("builtin/secret-leak"));
  assert.ok(ids.has("builtin/conflict-marker"));
  assert.ok(ids.has("builtin/sensitive-file"));
});

test("runStaticChecks enforces custom directives from AGENTS.md", () => {
  const md = [
    "# Repo",
    "- Clean code only.",
    "<!-- agents-ci: forbid /console\\.log\\(/ in src/*.js severity=warn -->",
    "<!-- agents-ci: forbid-file *.bak severity=error -->",
    "<!-- agents-ci: max-diff-lines 2 severity=warn -->",
    "<!-- agents-ci: require-test-for src/ in test/ severity=warn -->",
  ].join("\n");

  const spec = parseAgentsMarkdown(md);
  const diff = [
    "diff --git a/src/index.js b/src/index.js",
    "new file mode 100644",
    "--- /dev/null",
    "+++ b/src/index.js",
    "@@ -0,0 +1,3 @@",
    "+export function run() {",
    "+  console.log('hi');",
    "+}",
    "diff --git a/notes.bak b/notes.bak",
    "new file mode 100644",
    "--- /dev/null",
    "+++ b/notes.bak",
    "@@ -0,0 +1 @@",
    "+backup",
  ].join("\n");

  const files = parseUnifiedDiff(diff);
  const findings = runStaticChecks(spec, files, { builtins: false });
  const ids = new Set(findings.map((f) => f.ruleId));

  assert.ok(ids.has("directive/forbid"));
  assert.ok(ids.has("directive/forbid-file"));
  assert.ok(ids.has("directive/max-diff-lines"));
  assert.ok(ids.has("directive/require-test-for"));
});
