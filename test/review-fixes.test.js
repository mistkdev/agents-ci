// Regression tests for the findings of the independent v0.2.0 review.
// Special characters are built at runtime so this file stays plain ASCII.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { loadAgentsSpec, parseAgentsMarkdown } from "../src/agents-parser.js";
import { parseUnifiedDiff, readGitDiff } from "../src/git-diff.js";
import { coverageFinding, planReviewChunks, runLlmReview } from "../src/llm-reviewer.js";
import { formatMarkdownReport, sanitizeText } from "../src/reporter.js";
import { redactSecrets } from "../src/secrets.js";
import { runStaticChecks } from "../src/static-checker.js";

const REPO_ROOT = process.cwd();
const CLI_PATH = path.join(REPO_ROOT, "src", "cli.js");
const TAB = String.fromCharCode(9);
const NUL = String.fromCharCode(0);
const ch = (code) => String.fromCodePoint(code);

const ruleIds = (findings) => findings.map((f) => f.ruleId);
const spec = (...directives) =>
  parseAgentsMarkdown(`# R\n- x\n${directives.map((d) => `<!-- agents-ci: ${d} -->`).join("\n")}\n`);

function newFileDiff(file, lines) {
  return [
    `diff --git a/${file} b/${file}`,
    "new file mode 100644",
    "--- /dev/null",
    `+++ b/${file}`,
    `@@ -0,0 +1,${lines.length} @@`,
    ...lines.map((l) => `+${l}`),
  ].join("\n");
}

function renameDiff(from, to) {
  return [`diff --git a/${from} b/${to}`, "similarity index 100%", `rename from ${from}`, `rename to ${to}`].join("\n");
}

const file = (p, status = "modified", extra = {}) => ({
  path: p,
  status,
  additions: 1,
  deletions: 0,
  addedLines: [{ lineNumber: 1, content: "x" }],
  patch: `diff --git a/${p} b/${p}\n+x`,
  ...extra,
});

function makeRepo() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agents-ci-fix-"));
  const git = (...args) =>
    execFileSync("git", args, { cwd: dir, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
  git("init", "-q");
  git("config", "user.email", "test@example.com");
  git("config", "user.name", "Test User");
  git("config", "core.autocrlf", "false");
  git("config", "commit.gpgsign", "false");
  return {
    dir,
    git,
    write(rel, content) {
      const target = path.join(dir, rel);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, content);
    },
    commit(message) {
      git("add", "-A");
      git("commit", "-q", "-m", message);
      return git("rev-parse", "HEAD");
    },
    cleanup() {
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

function runCli(args, { cwd = REPO_ROOT, env = {} } = {}) {
  try {
    const stdout = execFileSync(process.execPath, [CLI_PATH, ...args], {
      cwd,
      env: { ...process.env, ...env },
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
    return { status: 0, stdout, stderr: "" };
  } catch (err) {
    return { status: err.status ?? 1, stdout: String(err.stdout ?? ""), stderr: String(err.stderr ?? "") };
  }
}

/** Create a symlink, or return false where the OS does not allow it (Windows without privileges). */
function trySymlink(target, linkPath) {
  try {
    fs.symlinkSync(target, linkPath, "file");
    return true;
  } catch {
    return false;
  }
}

// ------------------------------------------------------------- diff paths

test("rename from/to paths are not stripped of a real a/ or b/ directory", () => {
  const [renamed] = parseUnifiedDiff(renameDiff("a/notes.txt", "b/notes.txt"));
  assert.equal(renamed.oldPath, "a/notes.txt");
  assert.equal(renamed.path, "b/notes.txt");
  assert.deepEqual(ruleIds(runStaticChecks(spec("protect a/**"), [renamed], { builtins: false })), [
    "directive/protect",
  ]);
});

test("spaces in file names are kept; only git's trailing tab is dropped", () => {
  const name = "docs/guide.txt ";
  const added = parseUnifiedDiff(
    [
      `diff --git a/${name} b/${name}`,
      "new file mode 100644",
      "--- /dev/null",
      `+++ b/${name}${TAB}`,
      "@@ -0,0 +1 @@",
      "+note",
    ].join("\n")
  );
  assert.equal(added[0].path, name);

  // Mode-only change: the header is the only place the name appears.
  const modeOnly = parseUnifiedDiff(
    [`diff --git a/my file.sh b/my file.sh`, "old mode 100644", "new mode 100755"].join("\n")
  );
  assert.equal(modeOnly[0].path, "my file.sh");
  assert.equal(modeOnly[0].oldPath, undefined);
});

test("readGitDiff keeps a/ and b/ directories and spaces from a real rename", () => {
  const repo = makeRepo();
  try {
    repo.write("a/notes.txt", "one\n");
    repo.write("my file.txt", "one\n");
    const base = repo.commit("base");
    fs.mkdirSync(path.join(repo.dir, "b"));
    fs.renameSync(path.join(repo.dir, "a", "notes.txt"), path.join(repo.dir, "b", "notes.txt"));
    repo.write("my file.txt", "one\ntwo\n");
    repo.commit("move");
    const files = parseUnifiedDiff(readGitDiff({ cwd: repo.dir, base }));
    const renamed = files.find((f) => f.status === "renamed");
    assert.equal(renamed.oldPath, "a/notes.txt");
    assert.equal(renamed.path, "b/notes.txt");
    assert.ok(files.some((f) => f.path === "my file.txt" && f.additions === 1));
  } finally {
    repo.cleanup();
  }
});

test("a global attributes file cannot mark changed files binary", () => {
  const repo = makeRepo();
  const attrs = path.join(repo.dir, "..", `agents-ci-attrs-${process.pid}`);
  try {
    repo.write("app.js", "a\n");
    const base = repo.commit("base");
    repo.write("app.js", "a\nconst hidden = 1;\n");
    repo.commit("change");
    fs.writeFileSync(attrs, "* binary\n");
    repo.git("config", "core.attributesFile", attrs);
    const [changed] = parseUnifiedDiff(readGitDiff({ cwd: repo.dir, base }));
    assert.equal(changed.binary, false);
    assert.equal(changed.addedLines[0].content, "const hidden = 1;");
  } finally {
    fs.rmSync(attrs, { force: true });
    repo.cleanup();
  }
});

// ------------------------------------------------------- paired-file rules

test("require-change looks at both ends of a rename", () => {
  const rule = spec("require-change src/index.js with types/index.d.ts severity=error");
  const moved = parseUnifiedDiff(renameDiff("src/index.js", "lib/index.js"));
  assert.deepEqual(ruleIds(runStaticChecks(rule, moved, { builtins: false })), ["directive/require-change"]);

  const both = parseUnifiedDiff(
    [renameDiff("src/index.js", "lib/index.js"), renameDiff("types/index.d.ts", "types/lib.d.ts")].join("\n")
  );
  assert.deepEqual(runStaticChecks(rule, both, { builtins: false }), []);
});

test("require-test-for: deleted tests and look-alike names do not count", () => {
  const perFile = spec("require-test-for src/ in test/ per-file severity=error");
  const coarse = spec("require-test-for src/ in test/ severity=error");
  const source = file("src/calc.js");

  for (const rule of [perFile, coarse]) {
    assert.deepEqual(
      ruleIds(runStaticChecks(rule, [source, file("test/calc.test.js", "deleted")], { builtins: false })),
      ["directive/require-test-for"]
    );
  }
  for (const lookAlike of [
    "test/calculator-notes.txt",
    "test/calc-notes.md",
    "test/calculator.test.js",
    // A plain name needs the source's own extension.
    "test/calc.txt",
    "test/test_calc.py",
  ]) {
    assert.deepEqual(
      ruleIds(runStaticChecks(perFile, [source, file(lookAlike)], { builtins: false })),
      ["directive/require-test-for"],
      lookAlike
    );
  }
  for (const real of [
    "test/calc.test.js",
    "test/calc_test.go",
    "test/calc.spec.ts",
    "test/calc.integration.test.js",
    "test/test_calc.js",
    "test/calc.js",
    "test/calc/index.test.js",
  ]) {
    assert.deepEqual(runStaticChecks(perFile, [source, file(real, "added")], { builtins: false }), [], real);
  }
  assert.deepEqual(
    runStaticChecks(perFile, [file("src/Calc.java"), file("test/CalcTest.java")], { builtins: false }),
    []
  );
  // The test folder's own name is not a match for src/test.js.
  assert.deepEqual(
    ruleIds(runStaticChecks(perFile, [file("src/test.js"), file("test/unrelated.test.js")], { builtins: false })),
    ["directive/require-test-for"]
  );
  assert.deepEqual(
    runStaticChecks(perFile, [file("src/test.js"), file("test/test.test.js")], { builtins: false }),
    []
  );
  // "-" and "_" are the same character.
  for (const real of ["test/test_foo_bar.js", "test/foo_bar.test.js", "test/foo-bar.spec.js"]) {
    assert.deepEqual(
      runStaticChecks(perFile, [file("src/foo-bar.js"), file(real)], { builtins: false }),
      [],
      real
    );
  }
});

// --------------------------------------------------------------- spec trust

test("invalid directives fail the review instead of being skipped", () => {
  const broken = spec("protect ,");
  assert.equal(broken.parseErrors.length, 1);
  for (const builtins of [true, false]) {
    const findings = runStaticChecks(broken, [], { builtins });
    assert.deepEqual(ruleIds(findings), ["spec/directive-syntax"]);
    assert.equal(findings[0].severity, "error");
  }

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agents-ci-spec-"));
  try {
    fs.writeFileSync(path.join(dir, "AGENTS.md"), "# R\n- x\n<!-- agents-ci: protect , -->\n");
    fs.writeFileSync(path.join(dir, "change.diff"), `${newFileDiff("src/a.js", ["x"])}\n`);
    const out = runCli(["review", "--diff-file", "change.diff", "--format", "json"], { cwd: dir });
    assert.equal(out.status, 1);
    assert.ok(ruleIds(JSON.parse(out.stdout).findings).includes("spec/directive-syntax"));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("loadAgentsSpec reads the working-tree spec relative to options.cwd", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agents-ci-cwd-"));
  try {
    fs.writeFileSync(path.join(dir, "RULES.md"), "# Elsewhere\n- Rule.\n");
    assert.equal(loadAgentsSpec("RULES.md", { cwd: dir }).title, "Elsewhere");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ------------------------------------------------------------ LLM uploads

test("a renamed sensitive file, NUL content and secret-looking names stay out of the prompt", () => {
  const rule = spec();
  const fakeToken = ["gh", "p_", "Q".repeat(36)].join("");
  const renamedEnv = {
    ...file("notes.txt", "renamed"),
    oldPath: ".env",
    patch: "diff --git a/.env b/notes.txt\nrename from .env\nrename to notes.txt\n@@ -1 +1 @@\n-DB_PASS=one\n+DB_PASS=two",
  };
  const nulText = { ...file("data.txt", "added"), patch: `diff --git a/data.txt b/data.txt\n+ab${NUL}cd` };
  const secretName = {
    ...file(`keys/${fakeToken}.pem`, "added"),
    patch: `diff --git a/keys/${fakeToken}.pem b/keys/${fakeToken}.pem\n+x`,
  };
  const plan = planReviewChunks(rule, [renamedEnv, nulText, secretName]);
  const text = plan.chunks.map((c) => c.text).join("\n");
  assert.deepEqual(plan.coverage.withheld, ["notes.txt", "data.txt", `keys/${fakeToken}.pem`]);
  assert.equal(text.includes("DB_PASS"), false);
  assert.equal(text.includes(NUL), false);
  assert.equal(text.includes(fakeToken), false);

  const note = coverageFinding(plan.coverage);
  assert.equal(note?.ruleId, "llm/partial-coverage");
  assert.ok(note.message.includes("not sent to the LLM"));
});

test("a truncated chunk stays within --max-diff-chars", () => {
  const big = { ...file("src/big.js", "added"), patch: `diff --git a/src/big.js b/src/big.js\n+${"y".repeat(5000)}` };
  for (const budget of [200, 201, 1000]) {
    const plan = planReviewChunks(spec(), [big], { maxDiffChars: budget });
    assert.ok(plan.chunks[0].text.length <= budget, `${plan.chunks[0].text.length} > ${budget}`);
  }
});

test("an oversized LLM response is cut off while streaming, not after buffering it", async () => {
  const CHUNK = 64 * 1024;
  let pulled = 0;
  const fetchImpl = async () =>
    new Response(
      new ReadableStream({
        pull(controller) {
          if (pulled >= 3 * 1024 * 1024) {
            controller.close();
            return;
          }
          pulled += CHUNK;
          controller.enqueue(new Uint8Array(CHUNK).fill(120));
        },
      }),
      { status: 200 }
    );
  await assert.rejects(
    runLlmReview(spec(), [file("src/a.js", "added")], {
      apiKey: "synthetic",
      baseUrl: "https://llm.example.test/v1",
      fetchImpl,
    }),
    /larger than/
  );
  assert.ok(pulled <= 2 * 1024 * 1024 + 2 * CHUNK, `read ${pulled} bytes`);
});

test("redaction covers short quoted values and partly redacted config values", () => {
  assert.equal(redactSecrets('const password = "demo";').includes("demo"), false);
  const config = redactSecrets("password = [REDACTED] note", { config: true });
  assert.equal(config.includes("note"), false);
  assert.equal(redactSecrets('password: "[REDACTED]"', { config: true }), 'password: "[REDACTED]"');
});

// ----------------------------------------------------------------- reports

test("bidi marks and invisible characters are escaped; ZWJ is kept", () => {
  for (const code of [0x061c, 0x200b, 0x200e, 0x200f, 0x2060, 0xfeff]) {
    const out = sanitizeText(`a${ch(code)}b`);
    assert.equal(out.includes(ch(code)), false, code.toString(16));
    assert.ok(out.includes(code.toString(16).padStart(4, "0")));
  }
  assert.ok(sanitizeText(`a${ch(0x200d)}b`).includes(ch(0x200d)));
});

test("an LLM summary cannot turn into a heading or list in the Markdown report", () => {
  const md = formatMarkdownReport({
    specPath: "AGENTS.md",
    filesChecked: 1,
    totalAdditions: 1,
    totalDeletions: 0,
    findings: [],
    llmUsed: true,
    summary: "Overview\n===\n- item\n1. first",
    passed: true,
  });
  assert.ok(md.includes("> \\===") || md.includes("> \\=\\=\\="));
  assert.ok(md.includes("> \\- item"));
  assert.ok(md.includes("> 1\\. first"));
});

// ------------------------------------------------- report files and Action

test("--out and comment --file refuse symlinks and non-regular files", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agents-ci-link-"));
  try {
    fs.writeFileSync(path.join(dir, "AGENTS.md"), "# R\n- x\n");
    fs.writeFileSync(path.join(dir, "change.diff"), `${newFileDiff("src/a.js", ["x"])}\n`);
    fs.writeFileSync(path.join(dir, "secret.txt"), "do not post\n");
    fs.mkdirSync(path.join(dir, "folder.md"));

    const env = { GITHUB_TOKEN: "synthetic", GITHUB_REPOSITORY: "o/r" };
    const dirOut = runCli(["comment", "--file", "folder.md", "--pr", "1"], { cwd: dir, env });
    assert.equal(dirOut.status, 1);
    assert.match(dirOut.stderr, /not a regular file/);

    if (!trySymlink(path.join(dir, "secret.txt"), path.join(dir, "report.md"))) {
      t.diagnostic("symlinks not permitted here; symlink cases skipped");
      return;
    }
    const review = runCli(["review", "--diff-file", "change.diff", "--out", "report.md"], { cwd: dir });
    assert.equal(review.status, 1);
    assert.match(review.stderr, /not a regular file/);
    assert.equal(fs.readFileSync(path.join(dir, "secret.txt"), "utf8"), "do not post\n");

    const posted = runCli(["comment", "--file", "report.md", "--pr", "1"], { cwd: dir, env });
    assert.equal(posted.status, 1);
    assert.match(posted.stderr, /not a regular file/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("the Action posts only the report this run wrote outside the checkout", () => {
  const action = fs.readFileSync(path.join(REPO_ROOT, "action.yml"), "utf8");
  assert.match(action, /REPORT="\$\(mktemp "\$\{RUNNER_TEMP:-\/tmp\}\/agents-ci-report\.XXXXXX"\)"/);
  assert.match(action, /OUT_ARGS=\(--out "\$REPORT"\)/);
  // The copy in the checkout is written by the CLI (atomically, refusing
  // links), not by rm/cp in the shell.
  assert.match(action, /OUT_ARGS\+=\(--out "\$INPUT_OUT"\)/);
  assert.equal(/\brm -f\b|\bcp --/.test(action), false);
  assert.match(action, /REPORT: \$\{\{ steps\.review\.outputs\.report \}\}/);
  assert.match(action, /comment --file "\$REPORT"/);
  // No key (fork PRs): static checks still run.
  assert.match(action, /if \[ -n "\$XAI_API_KEY" \]; then/);
});
