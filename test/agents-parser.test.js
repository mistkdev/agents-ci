import assert from "node:assert/strict";
import test from "node:test";
import { lintAgentsSpec, parseAgentsMarkdown } from "../src/agents-parser.js";

test("parseAgentsMarkdown extracts title, sections, rules, and all 4 directives", () => {
  const md = [
    "# Sample Repo Guidelines",
    "",
    "## Style",
    "- Avoid debug logs in production code.",
    "- Keep functions small.",
    "<!-- agents-ci: forbid /console\\.log\\(/ in src/*.js,src/*.ts severity=warn -->",
    "<!-- agents-ci: max-diff-lines 300 severity=info -->",
    "",
    "## Security",
    "- Never commit secrets.",
    "<!-- agents-ci: forbid-file .env,*.pem severity=error -->",
    "",
    "## Testing",
    "- Update tests alongside code changes.",
    "<!-- agents-ci: require-test-for src/ in test/ severity=warn -->",
  ].join("\n");

  const spec = parseAgentsMarkdown(md, "AGENTS.md");
  assert.equal(spec.title, "Sample Repo Guidelines");
  assert.equal(spec.rules.length, 4);
  assert.equal(spec.rules[0].id, "R001");
  assert.equal(spec.rules[0].section, "Style");
  assert.equal(spec.parseErrors.length, 0);
  assert.equal(spec.directives.length, 4);

  const [d0, d1, d2, d3] = spec.directives;
  assert.equal(d0.kind, "forbid");
  assert.deepEqual(d0.globs, ["src/*.js", "src/*.ts"]);
  assert.equal(d0.severity, "warn");

  assert.equal(d1.kind, "max-diff-lines");
  assert.equal(d1.maxLines, 300);
  assert.equal(d1.severity, "info");

  assert.equal(d2.kind, "forbid-file");
  assert.deepEqual(d2.globs, [".env", "*.pem"]);
  assert.equal(d2.severity, "error");

  assert.equal(d3.kind, "require-test-for");
  assert.equal(d3.sourcePrefix, "src/");
  assert.equal(d3.testPrefix, "test/");
});

test("parseAgentsMarkdown ignores directives inside fenced code blocks", () => {
  const md = [
    "# Repo",
    "",
    "```md",
    "<!-- agents-ci: forbid /foo/ in *.js severity=error -->",
    "```",
    "- Keep docs updated.",
  ].join("\n");

  const spec = parseAgentsMarkdown(md);
  assert.equal(spec.directives.length, 0);
  assert.equal(spec.parseErrors.length, 0);
});

test("lintAgentsSpec reports invalid directives, missing title, duplicate rules, and context bloat", () => {
  const hugePadding = "x".repeat(15500);
  const md = [
    "## Rules",
    "- Keep commits small.",
    "- Keep commits small.",
    "<!-- agents-ci: forbid /[unclosed/ in *.js -->",
    "<!-- agents-ci: unknown-cmd foo -->",
    hugePadding,
  ].join("\n");

  const spec = parseAgentsMarkdown(md, "AGENTS.md");
  const findings = lintAgentsSpec(spec);
  const ruleIds = new Set(findings.map((f) => f.ruleId));

  assert.ok(ruleIds.has("spec/directive-syntax"));
  assert.ok(ruleIds.has("spec/missing-title"));
  assert.ok(ruleIds.has("spec/duplicate-rule"));
  assert.ok(ruleIds.has("spec/context-bloat"));
  assert.equal(
    findings.filter((f) => f.ruleId === "spec/directive-syntax").length,
    2
  );
});
