// Tests for the 0.2.0 features: prompt preview, chunked LLM review with
// coverage reporting, new directives, and pull request comments.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { lintAgentsSpec, parseAgentsMarkdown } from "../src/agents-parser.js";
import { parseUnifiedDiff } from "../src/git-diff.js";
import {
  buildCommentBody,
  readEventPullNumber,
  REPORT_MARKER,
  upsertPullRequestComment,
} from "../src/github.js";
import {
  coverageFinding,
  planReviewChunks,
  runLlmReview,
} from "../src/llm-reviewer.js";
import { runStaticChecks } from "../src/static-checker.js";

const REPO_ROOT = process.cwd();
const CLI_PATH = path.join(REPO_ROOT, "src", "cli.js");
const SAMPLE_DIFF = path.join(REPO_ROOT, "examples", "sample.diff");
const SPEC = parseAgentsMarkdown("# Repo\n- Keep it tidy.\n");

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

function filesOfSize(count, linesEach) {
  const raw = [];
  for (let i = 0; i < count; i++) {
    raw.push(
      newFileDiff(
        `src/file${i}.js`,
        Array.from({ length: linesEach }, (_, n) => `export const v${i}_${n} = ${n};`)
      )
    );
  }
  return parseUnifiedDiff(raw.join("\n"));
}

function runCli(args, { cwd = REPO_ROOT, env = {} } = {}) {
  const fullEnv = { ...process.env, ...env };
  for (const key of ["XAI_API_KEY", "OPENAI_API_KEY", "AGENTS_CI_API_KEY", "GITHUB_TOKEN"]) {
    if (!(key in env)) delete fullEnv[key];
  }
  try {
    const stdout = execFileSync(process.execPath, [CLI_PATH, ...args], {
      cwd,
      env: fullEnv,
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

const okResponse = (content) =>
  new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify(content) } }] }), {
    status: 200,
    headers: { "Content-Type": "application/json" },
  });

// ------------------------------------------------------------- prompt preview

test("--dry-run prints the exact redacted request to stderr", () => {
  const res = runCli(["review", "--diff-file", SAMPLE_DIFF, "--dry-run", "--fail-on", "none"]);
  assert.equal(res.status, 0, res.stderr);
  assert.ok(res.stdout.includes("Dry-run"));
});

test("--dry-run output contains system and user prompt, with sensitive files withheld", () => {
  // execFileSync only returns stderr on failure, so force exit 1 with --fail-on error.
  const res = runCli(["review", "--diff-file", SAMPLE_DIFF, "--dry-run", "--fail-on", "error"]);
  assert.equal(res.status, 1);
  assert.ok(res.stderr.includes("===== agents-ci dry-run: request 1/1"));
  assert.ok(res.stderr.includes("----- system -----"));
  assert.ok(res.stderr.includes("----- user -----"));
  assert.ok(res.stderr.includes("<<<UNTRUSTED_DIFF_"));
  assert.ok(res.stderr.includes("[content withheld: sensitive file"));
  assert.equal(res.stderr.includes("placeholder_local_value"), false);
});

// ----------------------------------------------------------- chunked LLM review

test("planReviewChunks reports skipped files when the budget allows one request", () => {
  const files = filesOfSize(4, 20);
  const oneSize = files[0].patch.length;
  const plan = planReviewChunks(SPEC, files, { maxDiffChars: oneSize * 2 + 10, maxRequests: 1 });
  assert.equal(plan.chunks.length, 1);
  assert.deepEqual(plan.coverage.reviewed, ["src/file0.js", "src/file1.js"]);
  assert.deepEqual(plan.coverage.skipped, ["src/file2.js", "src/file3.js"]);

  const note = coverageFinding(plan.coverage);
  assert.equal(note.ruleId, "llm/partial-coverage");
  assert.equal(note.severity, "info");
  assert.ok(note.message.includes("src/file3.js"));
});

test("planReviewChunks spreads files over several requests and truncates oversized files", () => {
  const files = filesOfSize(4, 20);
  const oneSize = files[0].patch.length;
  const all = planReviewChunks(SPEC, files, { maxDiffChars: oneSize * 2 + 10, maxRequests: 2 });
  assert.equal(all.chunks.length, 2);
  assert.equal(all.coverage.skipped.length, 0);
  assert.equal(coverageFinding(all.coverage), null);

  const big = filesOfSize(1, 400);
  const plan = planReviewChunks(SPEC, big, { maxDiffChars: 1000, maxRequests: 3 });
  assert.equal(plan.chunks.length, 1);
  assert.deepEqual(plan.coverage.partial, ["src/file0.js"]);
  assert.ok(plan.chunks[0].text.endsWith("... [diff truncated]"));
});

test("runLlmReview sends one request per chunk and merges findings", async () => {
  const files = filesOfSize(4, 20);
  const oneSize = files[0].patch.length;
  let calls = 0;
  const out = await runLlmReview(SPEC, files, {
    apiKey: "synthetic",
    maxDiffChars: oneSize * 2 + 10,
    maxRequests: 2,
    fetchImpl: async () => {
      calls += 1;
      return okResponse({
        summary: `chunk ${calls}`,
        findings: [{ severity: "warn", message: `issue from chunk ${calls}` }],
      });
    },
  });
  assert.equal(calls, 2);
  assert.equal(out.findings.length, 2);
  assert.ok(out.summary.includes("Part 1/2: chunk 1"));
  assert.ok(out.summary.includes("Part 2/2: chunk 2"));
});

test("runLlmReview adds a coverage note when files were left out, and validates maxRequests", async () => {
  const files = filesOfSize(3, 20);
  const oneSize = files[0].patch.length;
  const out = await runLlmReview(SPEC, files, {
    apiKey: "synthetic",
    maxDiffChars: oneSize + 10,
    maxRequests: 1,
    fetchImpl: async () => okResponse({ summary: "ok", findings: [] }),
  });
  assert.ok(out.findings.some((f) => f.ruleId === "llm/partial-coverage"));

  await assert.rejects(() => runLlmReview(SPEC, files, { dryRun: true, maxRequests: 0 }), /maxRequests/);
  const res = runCli(["review", "--diff-file", SAMPLE_DIFF, "--no-llm", "--max-llm-requests", "99"]);
  assert.equal(res.status, 1);
  assert.ok(res.stderr.includes("Invalid --max-llm-requests"));
});

// ---------------------------------------------------------------- directives

test("new directives parse, and invalid ones are reported by lint", () => {
  const spec = parseAgentsMarkdown(
    [
      "# R",
      "- x",
      "<!-- agents-ci: require-change src/index.js with types/index.d.ts severity=error -->",
      "<!-- agents-ci: protect dist/**,package-lock.json -->",
      "<!-- agents-ci: require-test-for src/ in test/ per-file severity=info -->",
      "<!-- agents-ci: require-change src/index.js -->",
      "<!-- agents-ci: protect -->",
    ].join("\n")
  );
  const [change, protect, perFile] = spec.directives;
  assert.equal(change.kind, "require-change");
  assert.deepEqual(change.whenGlobs, ["src/index.js"]);
  assert.deepEqual(change.thenGlobs, ["types/index.d.ts"]);
  assert.equal(change.severity, "error");
  assert.equal(protect.kind, "protect");
  assert.equal(protect.severity, "error");
  assert.deepEqual(protect.globs, ["dist/**", "package-lock.json"]);
  assert.equal(perFile.perFile, true);
  assert.equal(perFile.severity, "info");
  assert.equal(
    lintAgentsSpec(spec).filter((f) => f.ruleId === "spec/directive-syntax").length,
    2
  );
});

test("require-change fires only when the paired files did not change", () => {
  const spec = parseAgentsMarkdown(
    "# R\n- x\n<!-- agents-ci: require-change src/index.js with types/index.d.ts -->\n"
  );
  const onlySrc = parseUnifiedDiff(newFileDiff("src/index.js", ["export {};"]));
  const findings = runStaticChecks(spec, onlySrc, { builtins: false });
  assert.deepEqual(
    findings.map((f) => [f.ruleId, f.file]),
    [["directive/require-change", "src/index.js"]]
  );

  const both = parseUnifiedDiff(
    [newFileDiff("src/index.js", ["export {};"]), newFileDiff("types/index.d.ts", ["export {};"])].join("\n")
  );
  assert.equal(runStaticChecks(spec, both, { builtins: false }).length, 0);
});

test("protect flags added, modified, deleted and renamed protected files (case-insensitive)", () => {
  const spec = parseAgentsMarkdown(
    "# R\n- x\n<!-- agents-ci: protect dist/**,package-lock.json severity=warn -->\n"
  );
  const raw = [
    newFileDiff("dist/app.js", ["x"]),
    ["diff --git a/Package-Lock.json b/Package-Lock.json", "--- a/Package-Lock.json", "+++ b/Package-Lock.json", "@@ -1 +1 @@", "-a", "+b"].join("\n"),
    ["diff --git a/dist/old.js b/dist/old.js", "deleted file mode 100644", "--- a/dist/old.js", "+++ /dev/null", "@@ -1 +0,0 @@", "-x"].join("\n"),
    ["diff --git a/dist/keep.js b/lib/keep.js", "similarity index 100%", "rename from dist/keep.js", "rename to lib/keep.js"].join("\n"),
    newFileDiff("src/ok.js", ["x"]),
  ].join("\n");
  const findings = runStaticChecks(spec, parseUnifiedDiff(raw), { builtins: false });
  assert.deepEqual(
    findings.map((f) => f.file).sort(),
    ["Package-Lock.json", "dist/app.js", "dist/keep.js", "dist/old.js"]
  );
  assert.ok(findings.every((f) => f.ruleId === "directive/protect" && f.severity === "warn"));
  assert.ok(findings.find((f) => f.file === "dist/old.js").message.includes("deleted"));
});

test("globs also match file names containing newlines or U+2028/U+2029", () => {
  const spec = parseAgentsMarkdown(
    "# R\n- x\n" +
      "<!-- agents-ci: protect dist/** -->\n" +
      "<!-- agents-ci: forbid-file **/secrets/*.txt -->\n" +
      "<!-- agents-ci: forbid /evil/ in src/**/*.js -->\n"
  );
  const LS = String.fromCharCode(0x2028);
  const PS = String.fromCharCode(0x2029);
  // git C-quotes a newline in a path; parseUnifiedDiff decodes it.
  const quoted = [
    'diff --git "a/dist/a\\nb.js" "b/dist/a\\nb.js"',
    "new file mode 100644",
    "--- /dev/null",
    '+++ "b/dist/a\\nb.js"',
    "@@ -0,0 +1 @@",
    "+x",
  ].join("\n");
  const raw = [
    quoted,
    newFileDiff(`dist/c${LS}d.js`, ["x"]),
    newFileDiff(`e${PS}f/secrets/key.txt`, ["x"]),
    newFileDiff(`src/g${LS}h/i.js`, ["evil()"]),
  ].join("\n");
  const files = parseUnifiedDiff(raw);
  assert.equal(files[0].path, "dist/a\nb.js");
  const findings = runStaticChecks(spec, files, { builtins: false });
  const byRule = (id) => findings.filter((f) => f.ruleId === id).map((f) => f.file).sort();
  assert.deepEqual(byRule("directive/protect"), ["dist/a\nb.js", `dist/c${LS}d.js`].sort());
  assert.deepEqual(byRule("directive/forbid-file"), [`e${PS}f/secrets/key.txt`]);
  assert.deepEqual(byRule("directive/forbid"), [`src/g${LS}h/i.js`]);
});

test("require-test-for per-file needs a matching test for each source file", () => {
  const spec = parseAgentsMarkdown(
    "# R\n- x\n<!-- agents-ci: require-test-for src/ in test/ per-file -->\n"
  );
  const raw = [
    newFileDiff("src/agents-parser.js", ["x"]),
    newFileDiff("src/reporter.js", ["x"]),
    newFileDiff("test/agents-parser.test.js", ["x"]),
  ].join("\n");
  const findings = runStaticChecks(spec, parseUnifiedDiff(raw), { builtins: false });
  assert.deepEqual(
    findings.map((f) => f.file),
    ["src/reporter.js"]
  );

  // The coarse (default) form is satisfied by any test change.
  const coarse = parseAgentsMarkdown("# R\n- x\n<!-- agents-ci: require-test-for src/ in test/ -->\n");
  assert.equal(runStaticChecks(coarse, parseUnifiedDiff(raw), { builtins: false }).length, 0);
});

// ------------------------------------------------------------ PR comments

function mockGitHub(existingComments, { failWith } = {}) {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url: String(url), method: init.method, body: init.body, auth: init.headers.Authorization });
    if (failWith) return new Response("nope", { status: failWith, statusText: "Forbidden" });
    if (init.method === "GET") {
      return new Response(JSON.stringify(existingComments), { status: 200 });
    }
    return new Response(JSON.stringify({ id: init.method === "POST" ? 999 : 0 }), { status: 201 });
  };
  return { calls, fetchImpl };
}

test("upsertPullRequestComment creates a comment, or updates the earlier bot comment only", async () => {
  const base = { token: "synthetic-token", repository: "owner/repo", prNumber: 7, body: "## report" };

  const fresh = mockGitHub([]);
  const created = await upsertPullRequestComment({ ...base, fetchImpl: fresh.fetchImpl });
  assert.equal(created.action, "created");
  const post = fresh.calls.find((c) => c.method === "POST");
  assert.equal(post.url, "https://api.github.com/repos/owner/repo/issues/7/comments");
  assert.ok(JSON.parse(post.body).body.startsWith(REPORT_MARKER));
  assert.ok(fresh.calls.every((c) => c.url.startsWith("https://api.github.com/") && c.auth === "Bearer synthetic-token"));

  const existing = mockGitHub([
    { id: 1, user: { login: "alice", type: "User" }, body: `${REPORT_MARKER}\nquoted by a person` },
    { id: 3, user: { login: "other-app[bot]", type: "Bot" }, body: `${REPORT_MARKER}\nanother app` },
    { id: 4, user: { login: "github-actions[bot]", type: "Bot" }, body: `${REPORT_MARKER} extra\nnot ours` },
    { id: 2, user: { login: "github-actions[bot]", type: "Bot" }, body: `${REPORT_MARKER}\nold report` },
  ]);
  const updated = await upsertPullRequestComment({ ...base, fetchImpl: existing.fetchImpl });
  assert.deepEqual(updated, { action: "updated", id: 2 });
  assert.equal(
    existing.calls.find((c) => c.method === "PATCH").url,
    "https://api.github.com/repos/owner/repo/issues/comments/2"
  );

  // Another app's marker comment is never edited; a custom author can be named.
  const otherOnly = mockGitHub([
    { id: 3, user: { login: "other-app[bot]", type: "Bot" }, body: `${REPORT_MARKER}\nanother app` },
  ]);
  const notTouched = await upsertPullRequestComment({ ...base, fetchImpl: otherOnly.fetchImpl });
  assert.equal(notTouched.action, "created");
  assert.equal(otherOnly.calls.some((c) => c.method === "PATCH"), false);
  const asApp = mockGitHub([
    { id: 3, user: { login: "Other-App[bot]", type: "Bot" }, body: `${REPORT_MARKER}\nanother app` },
  ]);
  const appUpdated = await upsertPullRequestComment({
    ...base,
    author: "other-app[bot]",
    fetchImpl: asApp.fetchImpl,
  });
  assert.deepEqual(appUpdated, { action: "updated", id: 3 });
});

test("upsertPullRequestComment never puts the token in an error message", async () => {
  const token = "synthetic-echoed-token";
  const fetchImpl = async () =>
    new Response(`bad credentials: ${token}`, { status: 401, statusText: "Unauthorized" });
  await assert.rejects(
    upsertPullRequestComment({ token, repository: "owner/repo", prNumber: 1, body: "x", fetchImpl }),
    (err) => !err.message.includes(token) && err.message.includes("[REDACTED]")
  );
});

test("buildCommentBody stays under the limit and never splits a surrogate pair", () => {
  const emoji = String.fromCodePoint(0x1f600);
  for (const pad of [0, 1, 2, 3]) {
    const body = buildCommentBody("x".repeat(pad) + emoji.repeat(40000));
    assert.ok(body.length <= 65000);
    const last = body.lastIndexOf("\n\n*(Report truncated");
    const cut = body.charCodeAt(last - 1);
    assert.ok(!(cut >= 0xd800 && cut <= 0xdbff), "high surrogate left dangling");
  }
});

test("upsertPullRequestComment skips on 403, validates input, and truncates long bodies", async () => {
  const forbidden = mockGitHub([], { failWith: 403 });
  const res = await upsertPullRequestComment({
    token: "t",
    repository: "owner/repo",
    prNumber: 1,
    body: "x",
    fetchImpl: forbidden.fetchImpl,
  });
  assert.equal(res.skipped, true);

  const ok = mockGitHub([]);
  await assert.rejects(
    () => upsertPullRequestComment({ token: "t", repository: "../..", prNumber: 1, body: "x", fetchImpl: ok.fetchImpl }),
    /Invalid repository/
  );
  await assert.rejects(
    () => upsertPullRequestComment({ token: "t", repository: "o/r", prNumber: 1, body: "x", apiUrl: "http://api.github.com", fetchImpl: ok.fetchImpl }),
    /https/
  );
  await assert.rejects(
    () => upsertPullRequestComment({ token: "", repository: "o/r", prNumber: 1, body: "x", fetchImpl: ok.fetchImpl }),
    /GITHUB_TOKEN/
  );
  assert.equal(ok.calls.length, 0);

  const long = buildCommentBody("y".repeat(100000));
  assert.ok(long.length < 65536);
  assert.ok(long.startsWith(REPORT_MARKER));
});

test("readEventPullNumber reads pull_request events and rejects others", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agents-ci-event-"));
  try {
    const pr = path.join(dir, "pr.json");
    fs.writeFileSync(pr, JSON.stringify({ pull_request: { number: 42 } }));
    assert.equal(readEventPullNumber(pr), 42);
    const push = path.join(dir, "push.json");
    fs.writeFileSync(push, JSON.stringify({ ref: "refs/heads/main" }));
    assert.throws(() => readEventPullNumber(push), /not a pull request/);
    assert.throws(() => readEventPullNumber(undefined), /GITHUB_EVENT_PATH/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("CLI comment fails clearly without a token or report", () => {
  const noToken = runCli(["comment", "--file", SAMPLE_DIFF, "--repo", "o/r", "--pr", "1"]);
  assert.equal(noToken.status, 1);
  assert.ok(noToken.stderr.includes("GITHUB_TOKEN"));

  const noFile = runCli(["comment", "--file", "no-such-report.md"], { env: { GITHUB_TOKEN: "t" } });
  assert.equal(noFile.status, 1);
  assert.ok(noFile.stderr.includes("Report file not found"));
});
