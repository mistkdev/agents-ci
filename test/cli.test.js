import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import path from "node:path";
import test from "node:test";

const REPO_ROOT = path.resolve(process.cwd());
const CLI_PATH = path.join(REPO_ROOT, "src", "cli.js");
const SAMPLE_DIFF = path.join(REPO_ROOT, "examples", "sample.diff");

function runCli(args) {
  try {
    const stdout = execFileSync(process.execPath, [CLI_PATH, ...args], {
      cwd: REPO_ROOT,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
    return { status: 0, stdout, stderr: "" };
  } catch (err) {
    return {
      status: err.status ?? 1,
      stdout: String(err.stdout ?? ""),
      stderr: String(err.stderr ?? ""),
    };
  }
}

test("CLI --help prints usage", () => {
  const res = runCli(["--help"]);
  assert.equal(res.status, 0);
  assert.ok(res.stdout.includes("agents-ci"));
  assert.ok(res.stdout.includes("review"));
});

test("CLI lint passes on repository AGENTS.md", () => {
  const res = runCli(["lint", "--format", "json"]);
  assert.equal(res.status, 0);
  const parsed = JSON.parse(res.stdout);
  assert.equal(parsed.passed, true);
  assert.equal(parsed.errors, 0);
});

test("CLI review catches sample.diff violations and returns exit code 1", () => {
  const res = runCli([
    "review",
    "--diff-file",
    SAMPLE_DIFF,
    "--no-llm",
    "--format",
    "json",
  ]);
  assert.equal(res.status, 1);

  const parsed = JSON.parse(res.stdout);
  assert.equal(parsed.passed, false);

  const ids = new Set(parsed.findings.map((f) => f.ruleId));
  assert.ok(ids.has("directive/forbid"));
  assert.ok(ids.has("builtin/conflict-marker"));
  assert.ok(ids.has("builtin/sensitive-file"));
  assert.ok(ids.has("directive/require-test-for"));
});

test("CLI review supports markdown output and --fail-on none", () => {
  const res = runCli([
    "review",
    "--diff-file",
    SAMPLE_DIFF,
    "--no-llm",
    "--format",
    "markdown",
    "--fail-on",
    "none",
  ]);
  assert.equal(res.status, 0);
  assert.ok(res.stdout.includes("## agents-ci Review (PASS)"));
  assert.ok(res.stdout.includes("directive/forbid"));
});

test("CLI review supports --dry-run without API key", () => {
  const res = runCli([
    "review",
    "--diff-file",
    SAMPLE_DIFF,
    "--dry-run",
    "--fail-on",
    "none",
  ]);
  assert.equal(res.status, 0);
  assert.ok(res.stdout.includes("Dry-run"));
});
