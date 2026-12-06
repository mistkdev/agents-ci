// Regression tests for the second review of the v0.2.0 fixes.
// Special characters are built at runtime so this file stays plain ASCII.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { parseAgentsMarkdown } from "../src/agents-parser.js";
import { gitHasAttrSource, parseUnifiedDiff } from "../src/git-diff.js";
import { upsertPullRequestComment } from "../src/github.js";
import { readTextLimited } from "../src/http.js";
import { looksBinary, planReviewChunks, runLlmReview } from "../src/llm-reviewer.js";
import { formatJsonReport, formatLintReport } from "../src/reporter.js";
import { redactSecrets } from "../src/secrets.js";
import { runStaticChecks } from "../src/static-checker.js";

const REPO_ROOT = process.cwd();
const CLI_PATH = path.join(REPO_ROOT, "src", "cli.js");
const BS = String.fromCharCode(92);
const TAB = String.fromCharCode(9);
const LS = String.fromCharCode(0x2028);
const PS = String.fromCharCode(0x2029);
const EMOJI = String.fromCodePoint(0x1f600);

const ruleIds = (findings) => findings.map((f) => f.ruleId);
const spec = (...directives) =>
  parseAgentsMarkdown(`# R\n- x\n${directives.map((d) => `<!-- agents-ci: ${d} -->`).join("\n")}\n`);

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

function tempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

const NEW_FILE_DIFF = [
  "diff --git a/src/a.js b/src/a.js",
  "new file mode 100644",
  "--- /dev/null",
  "+++ b/src/a.js",
  "@@ -0,0 +1,1 @@",
  "+export const a = 1;",
  "",
].join("\n");

// ------------------------------------------------------------- diff parsing

test("a plain unified diff without diff --git lines is parsed", () => {
  const raw = [
    "--- a/docs/guide.txt",
    "+++ b/docs/guide.txt",
    "@@ -1 +1 @@",
    "-old",
    "+new",
    "--- a/docs/gone.txt",
    "+++ /dev/null",
    "@@ -1 +0,0 @@",
    "-bye",
    "--- /dev/null",
    "+++ b/docs/new.txt",
    "@@ -0,0 +1 @@",
    "+hi",
    "",
  ].join("\n");
  const files = parseUnifiedDiff(raw);
  assert.deepEqual(
    files.map((f) => [f.path, f.status, f.additions, f.deletions]),
    [
      ["docs/guide.txt", "modified", 1, 1],
      ["docs/gone.txt", "deleted", 0, 1],
      ["docs/new.txt", "added", 1, 0],
    ]
  );
});

test("a diff whose hunks cannot be parsed is an error, not an empty review", () => {
  assert.throws(() => parseUnifiedDiff("@@ -1 +1 @@\n-a\n+b\n"), /Could not parse the diff/);
  assert.deepEqual(parseUnifiedDiff(""), []);
});

test("a copied file is a new file and does not count as a change to its source", () => {
  const raw = [
    "diff --git a/src/index.js b/src/index.js",
    "--- a/src/index.js",
    "+++ b/src/index.js",
    "@@ -1 +1 @@",
    "-export const a = 1;",
    "+export const a = 2;",
    "diff --git a/types/index.d.ts b/types/spare.d.ts",
    "similarity index 100%",
    "copy from types/index.d.ts",
    "copy to types/spare.d.ts",
    "",
  ].join("\n");
  const files = parseUnifiedDiff(raw);
  assert.deepEqual(
    files.map((f) => [f.path, f.oldPath, f.status]),
    [
      ["src/index.js", undefined, "modified"],
      ["types/spare.d.ts", undefined, "added"],
    ]
  );
  const rule = spec("require-change src/index.js with types/index.d.ts severity=error");
  assert.deepEqual(ruleIds(runStaticChecks(rule, files, { builtins: false })), ["directive/require-change"]);
});

test("quoted paths keep characters outside the BMP and mixed quoting works", () => {
  // git with core.quotePath=false writes UTF-8 as is inside the quotes.
  const raw = [
    `diff --git "a/x${EMOJI}${BS}t.txt" "b/x${EMOJI}${BS}t.txt"`,
    "new file mode 100644",
    "--- /dev/null",
    `+++ "b/x${EMOJI}${BS}t.txt"`,
    "@@ -0,0 +1 @@",
    "+hi",
    `diff --git "a/src/we${BS}tird.js" b/docs/new copy.js`,
    "similarity index 100%",
    `copy from "src/we${BS}tird.js"`,
    "copy to docs/new copy.js",
    "",
  ].join("\n");
  const files = parseUnifiedDiff(raw);
  assert.deepEqual(
    files.map((f) => f.path),
    [`x${EMOJI}${TAB}.txt`, "docs/new copy.js"]
  );
});

// ------------------------------------------------------------- CLI: spec ref and LLM

test("an empty --spec-ref is an error", () => {
  const dir = tempDir("agents-ci-specref-");
  try {
    fs.writeFileSync(path.join(dir, "AGENTS.md"), "# R\n- x\n");
    fs.writeFileSync(path.join(dir, "change.diff"), NEW_FILE_DIFF);
    const out = runCli(["review", "--spec-ref", " ", "--diff-file", "change.diff"], { cwd: dir });
    assert.equal(out.status, 1);
    assert.match(out.stderr, /--spec-ref is empty/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("nothing is sent to the LLM when the spec is missing at --spec-ref", () => {
  const dir = tempDir("agents-ci-fallback-");
  const git = (...args) =>
    execFileSync("git", args, { cwd: dir, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
  try {
    git("init", "-q");
    git("config", "user.email", "test@example.com");
    git("config", "user.name", "Test User");
    git("config", "commit.gpgsign", "false");
    fs.writeFileSync(path.join(dir, "README.md"), "base\n");
    git("add", "-A");
    git("commit", "-q", "-m", "base");
    const base = git("rev-parse", "HEAD");
    fs.writeFileSync(path.join(dir, "AGENTS.md"), "# R\n- x\n");
    fs.writeFileSync(path.join(dir, "change.diff"), NEW_FILE_DIFF);

    // Port 9 on localhost refuses connections: an attempted request would
    // end the run with a fetch error instead of a report.
    const out = runCli(
      [
        "review",
        "--spec-ref",
        base,
        "--diff-file",
        "change.diff",
        "--format",
        "json",
        "--llm",
        "--base-url",
        "http://localhost:9/v1",
      ],
      { cwd: dir, env: { AGENTS_CI_API_KEY: "synthetic-key" } }
    );
    assert.equal(out.status, 1);
    const report = JSON.parse(out.stdout);
    assert.equal(report.llmUsed, false);
    assert.match(report.summary, /LLM review skipped/);
    assert.ok(report.findings.some((f) => f.ruleId === "builtin/spec-untrusted"));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("llmUsed is false when no request was sent", () => {
  const dir = tempDir("agents-ci-llmused-");
  try {
    fs.writeFileSync(path.join(dir, "AGENTS.md"), "# R\n- x\n");
    fs.writeFileSync(path.join(dir, "change.diff"), NEW_FILE_DIFF);
    const out = runCli(
      [
        "review",
        "--diff-file",
        "change.diff",
        "--format",
        "json",
        "--llm",
        "--max-diff-chars",
        "1",
        "--base-url",
        "http://localhost:9/v1",
      ],
      { cwd: dir, env: { AGENTS_CI_API_KEY: "synthetic-key" } }
    );
    assert.equal(out.status, 0, out.stderr);
    const report = JSON.parse(out.stdout);
    assert.equal(report.llmUsed, false);
    assert.ok(report.findings.some((f) => f.ruleId === "llm/partial-coverage"));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("gitHasAttrSource answers with a boolean", () => {
  assert.equal(typeof gitHasAttrSource(), "boolean");
});

// ------------------------------------------------------------- LLM upload

test("patches that look binary are withheld", () => {
  const withText = (text) => ({
    path: "assets/blob.dat",
    status: "modified",
    additions: 1,
    deletions: 0,
    addedLines: [],
    patch: `diff --git a/assets/blob.dat b/assets/blob.dat\n+${text}`,
  });
  for (const code of [0x00, 0x01, 0x1f, 0xfffd]) {
    const entry = withText(`ab${String.fromCharCode(code)}cd`);
    assert.equal(looksBinary(entry), true, code.toString(16));
    assert.deepEqual(planReviewChunks(spec(), [entry]).coverage.withheld, ["assets/blob.dat"]);
  }
  // Tabs, form feeds, escapes and ordinary non-ASCII text are text.
  for (const text of [`a${TAB}b`, `a${String.fromCharCode(12)}b`, `a${String.fromCharCode(27)}[0m`, "caf" + String.fromCharCode(0xe9)]) {
    assert.equal(looksBinary(withText(text)), false);
  }
});

test("a config file renamed to a plain name is redacted as config", () => {
  const renamed = {
    path: "notes.txt",
    oldPath: "config.yml",
    status: "renamed",
    additions: 1,
    deletions: 1,
    addedLines: [],
    patch: [
      "diff --git a/config.yml b/notes.txt",
      "rename from config.yml",
      "rename to notes.txt",
      "@@ -1 +1 @@",
      "-password: sample-old-value",
      "+password: sample-new-value",
    ].join("\n"),
  };
  const text = planReviewChunks(spec(), [renamed]).chunks[0].text;
  assert.equal(text.includes("sample-old-value"), false);
  assert.equal(text.includes("sample-new-value"), false);
});

test("an escaped quote does not end a redacted value", () => {
  const line = `const password = "alpha${BS}"tail";`;
  const redacted = redactSecrets(line);
  assert.equal(redacted.includes("tail"), false);
  assert.equal(redacted, 'const password = "[REDACTED]";');
});

test("the API key and token never appear in error messages, status text included", async () => {
  const key = "synthetic-key-0123456789";
  await assert.rejects(
    runLlmReview(spec(), [{ path: "a.js", status: "added", additions: 1, deletions: 0, addedLines: [], patch: "+x" }], {
      apiKey: key,
      baseUrl: "https://llm.example.test/v1",
      fetchImpl: async () => new Response(`bad ${key}`, { status: 401, statusText: `Denied ${key}` }),
    }),
    (err) => {
      assert.match(err.message, /401/);
      assert.equal(err.message.includes(key), false);
      return true;
    }
  );

  const token = "synthetic-token-0123456789";
  await assert.rejects(
    upsertPullRequestComment({
      token,
      repository: "o/r",
      prNumber: 1,
      body: "report",
      fetchImpl: async () => new Response(`bad ${token}`, { status: 401, statusText: `Denied ${token}` }),
    }),
    (err) => {
      assert.match(err.message, /401/);
      assert.equal(err.message.includes(token), false);
      return true;
    }
  );
});

test("comment warns when it could not search every comment", async () => {
  const pages = [];
  let posted = false;
  const fetchImpl = async (url, init) => {
    if (init.method === "POST") {
      posted = true;
      return new Response(JSON.stringify({ id: 99 }), { status: 201 });
    }
    pages.push(Number(new URL(url).searchParams.get("page")));
    const list = Array.from({ length: 50 }, (_, i) => ({ id: i + 1, user: { login: "someone" }, body: "hi" }));
    return new Response(JSON.stringify(list), { status: 200 });
  };
  const result = await upsertPullRequestComment({ token: "t", repository: "o/r", prNumber: 1, body: "r", fetchImpl });
  assert.equal(posted, true);
  assert.equal(pages.length, 20);
  assert.match(result.note, /1000 comments/);
});

// ------------------------------------------------------------- streaming reads

function chunkedResponse(chunks, { cancel } = {}) {
  let index = 0;
  return new Response(
    new ReadableStream({
      pull(controller) {
        if (index < chunks.length) controller.enqueue(chunks[index++]);
        else controller.close();
      },
      cancel,
    })
  );
}

test("readTextLimited cuts at whole characters and does not wait for cancel", async () => {
  const enc = (s) => new TextEncoder().encode(s);
  const parts = () => [enc("A"), enc(EMOJI), enc("Z")];
  assert.equal(await readTextLimited(chunkedResponse(parts()), 6), `A${EMOJI}Z`);
  assert.equal(await readTextLimited(chunkedResponse(parts()), 5, { truncate: true }), `A${EMOJI}`);
  assert.equal(await readTextLimited(chunkedResponse(parts()), 3, { truncate: true }), "A");

  // A response object without a readable body.
  const plain = { body: null, text: async () => `A${EMOJI}` };
  assert.equal(await readTextLimited(plain, 2, { truncate: true }), "A");
  await assert.rejects(readTextLimited(plain, 2), (err) => err.code === "RESPONSE_TOO_LARGE");

  // A stream that never finishes cancelling still gives a prompt answer.
  const slow = chunkedResponse([enc("abcdef")], { cancel: () => new Promise(() => {}) });
  const outcome = await Promise.race([
    readTextLimited(slow, 2).then(
      () => "resolved",
      (err) => err.code
    ),
    new Promise((resolve) => setTimeout(() => resolve("timeout"), 1000)),
  ]);
  assert.equal(outcome, "RESPONSE_TOO_LARGE");
});

// ------------------------------------------------------------- reports

test("JSON reports escape U+2028 and U+2029 and keep the same data", () => {
  const name = `a${LS}b${PS}c.js`;
  const result = {
    specPath: "AGENTS.md",
    filesChecked: 1,
    totalAdditions: 1,
    totalDeletions: 0,
    findings: [{ source: "static", severity: "error", ruleId: "x", file: name, message: "m" }],
    llmUsed: false,
    summary: "s",
    passed: false,
  };
  for (const json of [formatJsonReport(result), formatLintReport("AGENTS.md", result.findings, "json")]) {
    assert.equal(json.includes(LS) || json.includes(PS), false);
    assert.equal(JSON.parse(json).findings[0].file, name);
  }
});

test("--out and comment --file refuse linked folders inside the working directory", (t) => {
  const dir = tempDir("agents-ci-junction-");
  try {
    fs.writeFileSync(path.join(dir, "AGENTS.md"), "# R\n- x\n");
    fs.writeFileSync(path.join(dir, "change.diff"), NEW_FILE_DIFF);
    const real = path.join(dir, "real");
    fs.mkdirSync(real);
    fs.writeFileSync(path.join(real, "secret.md"), "do not post\n");

    // Several copies, written whole: no temporary files are left behind.
    const ok = runCli(
      ["review", "--diff-file", "change.diff", "--out", "one.md", "--out", "sub/two.md"],
      { cwd: dir }
    );
    assert.equal(ok.status, 0, ok.stderr);
    assert.equal(fs.readFileSync(path.join(dir, "one.md"), "utf8"), ok.stdout);
    assert.equal(fs.readFileSync(path.join(dir, "sub", "two.md"), "utf8"), ok.stdout);
    assert.deepEqual(fs.readdirSync(dir).filter((n) => n.endsWith(".tmp")), []);

    try {
      // A junction on Windows (no privilege needed), a symlink elsewhere.
      fs.symlinkSync(real, path.join(dir, "linked"), "junction");
    } catch {
      t.diagnostic("directory links not permitted here; skipped");
      return;
    }
    const review = runCli(["review", "--diff-file", "change.diff", "--out", "linked/report.md"], { cwd: dir });
    assert.equal(review.status, 1);
    assert.match(review.stderr, /is a link or not a folder/);
    assert.equal(fs.existsSync(path.join(real, "report.md")), false);

    const env = { GITHUB_TOKEN: "synthetic", GITHUB_REPOSITORY: "o/r" };
    const posted = runCli(["comment", "--file", "linked/secret.md", "--pr", "1"], { cwd: dir, env });
    assert.equal(posted.status, 1);
    assert.match(posted.stderr, /is a link or not a folder/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
