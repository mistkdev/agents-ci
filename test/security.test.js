// Regression tests for the v0.1.2 security fixes.
// Synthetic secrets are assembled at runtime so no realistic token appears in source.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  lintAgentsSpec,
  loadAgentsSpec,
  parseAgentsMarkdown,
} from "../src/agents-parser.js";
import { parseUnifiedDiff, readGitDiff, readGitFileAtRef } from "../src/git-diff.js";
import {
  buildReviewPrompt,
  parseLlmReviewResponse,
  resolveApiKey,
  runLlmReview,
} from "../src/llm-reviewer.js";
import {
  escapeMarkdownText,
  formatMarkdownReport,
  formatTerminalReport,
} from "../src/reporter.js";
import { findSecret } from "../src/secrets.js";
import { isSensitiveFile, runStaticChecks } from "../src/static-checker.js";

const ESC = String.fromCharCode(27);
const NUL = String.fromCharCode(0);
const BS = String.fromCharCode(92);
const CLI_PATH = path.resolve(process.cwd(), "src", "cli.js");
const SPEC = parseAgentsMarkdown("# Repo\n- Keep it safe.\n");

const join = (...parts) => parts.join("");
const fakeSk = () => join("sk", "-", "Q".repeat(30));
const fakeAws = () => join("AK", "IA", "Q".repeat(16));
const keyHeader = (kind) => join("-----BEGIN ", kind, " PRIVATE KEY-----");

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

const ruleIds = (findings) => findings.map((f) => f.ruleId);

function makeRepo() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agents-ci-sec-"));
  const git = (...args) =>
    execFileSync("git", args, {
      cwd: dir,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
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

function runCli(args, { cwd = process.cwd(), env = {} } = {}) {
  const fullEnv = { ...process.env, ...env };
  for (const key of ["XAI_API_KEY", "OPENAI_API_KEY", "AGENTS_CI_API_KEY", "XAI_BASE_URL"]) {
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

// ---------------------------------------------------------------- diff parsing

test("parseUnifiedDiff keeps added lines starting with '++' and removed lines starting with '--'", () => {
  const files = parseUnifiedDiff(
    [
      "diff --git a/src/a.js b/src/a.js",
      "--- a/src/a.js",
      "+++ b/src/a.js",
      "@@ -1,2 +1,3 @@",
      " const a = 1;",
      "--- old sql comment",
      `+++i; const k = "${fakeSk()}";`,
      "+const b = 2;",
    ].join("\n")
  );
  assert.equal(files.length, 1);
  assert.equal(files[0].path, "src/a.js");
  assert.equal(files[0].additions, 2);
  assert.equal(files[0].deletions, 1);
  assert.deepEqual(
    files[0].addedLines.map((l) => l.lineNumber),
    [2, 3]
  );
  assert.ok(files[0].addedLines[0].content.startsWith("++i;"));
  assert.ok(ruleIds(runStaticChecks(SPEC, files)).includes("builtin/secret-leak"));
});

test("parseUnifiedDiff decodes git-quoted paths and marks binary entries", () => {
  // "b/\346\226\207.env" is git's quoting of a UTF-8 file name
  const quoted = (prefix) => `"${prefix}/${BS}346${BS}226${BS}207.env"`;
  const files = parseUnifiedDiff(
    [
      `diff --git ${quoted("a")} ${quoted("b")}`,
      "new file mode 100644",
      "--- /dev/null",
      `+++ ${quoted("b")}`,
      "@@ -0,0 +1 @@",
      "+A=1",
      "diff --git a/logo.png b/logo.png",
      "new file mode 100644",
      "Binary files /dev/null and b/logo.png differ",
    ].join("\n")
  );
  assert.equal(files[0].path, `${String.fromCharCode(0x6587)}.env`);
  assert.equal(files[1].path, "logo.png");
  assert.equal(files[1].binary, true);
  const findings = runStaticChecks(SPEC, files);
  assert.ok(findings.some((f) => f.ruleId === "builtin/unscanned-binary" && f.severity === "info"));
});

test("readGitDiff ignores .gitattributes that try to hide content, and flags NUL-byte text files", () => {
  const repo = makeRepo();
  try {
    repo.write("README", "x\n");
    repo.commit("init");
    repo.write(".gitattributes", "*.js -diff\n*.txt binary\n");
    repo.write("app.js", `const k = "${fakeSk()}";\n`);
    repo.write("notes.txt", `token ${fakeAws()}\n`);
    repo.write("hidden.js", `a${NUL}b\nconst x = 1;\n`);
    repo.git("add", "-A");

    const files = parseUnifiedDiff(readGitDiff({ cwd: repo.dir, staged: true }));
    const app = files.find((f) => f.path === "app.js");
    assert.ok(app && !app.binary, "app.js must be diffed as text");
    const findings = runStaticChecks(SPEC, files);
    const leaks = findings.filter((f) => f.ruleId === "builtin/secret-leak").map((f) => f.file);
    assert.deepEqual(leaks.sort(), ["app.js", "notes.txt"]);
    assert.ok(
      findings.some(
        (f) => f.ruleId === "builtin/unscanned-binary" && f.file === "hidden.js" && f.severity === "warn"
      )
    );
  } finally {
    repo.cleanup();
  }
});

test("readGitDiff output is not changed by hostile git config", () => {
  const repo = makeRepo();
  try {
    repo.write("src/app.js", "a\n\nb\n");
    repo.commit("init");
    repo.git("config", "color.diff", "always");
    repo.git("config", "color.ui", "always");
    repo.git("config", "diff.noprefix", "true");
    repo.git("config", "diff.mnemonicPrefix", "true");
    repo.git("config", "diff.suppressBlankEmpty", "true");
    repo.git("config", "diff.external", "agents-ci-no-such-diff-tool");
    repo.write("src/app.js", "a\n\nc\n");

    const raw = readGitDiff({ cwd: repo.dir });
    assert.equal(raw.includes(ESC), false, "no ANSI colour codes");
    const files = parseUnifiedDiff(raw);
    assert.equal(files.length, 1);
    assert.equal(files[0].path, "src/app.js");
    assert.deepEqual(files[0].addedLines, [{ lineNumber: 3, content: "c" }]);
  } finally {
    repo.cleanup();
  }
});

// ------------------------------------------------------------- spec from base

test("--spec-ref reads AGENTS.md from the base so a change cannot drop its own rules", () => {
  const repo = makeRepo();
  try {
    repo.write("AGENTS.md", "# Repo\n- No backups.\n<!-- agents-ci: forbid-file *.bak severity=error -->\n");
    repo.write("README", "x\n");
    const base = repo.commit("base");
    repo.write("AGENTS.md", "# Repo\n- No backups.\n");
    repo.write("notes.bak", "backup\n");
    repo.commit("relax rules and add a backup");

    const trusted = runCli(
      ["review", "--base", base, "--spec-ref", base, "--format", "json", "--fail-on", "none"],
      { cwd: repo.dir }
    );
    assert.equal(trusted.status, 0, trusted.stderr);
    const trustedIds = ruleIds(JSON.parse(trusted.stdout).findings);
    assert.ok(trustedIds.includes("directive/forbid-file"));
    assert.ok(trustedIds.includes("builtin/spec-modified"));

    const untrusted = runCli(["review", "--base", base, "--format", "json", "--fail-on", "none"], {
      cwd: repo.dir,
    });
    const untrustedFindings = JSON.parse(untrusted.stdout).findings;
    assert.equal(ruleIds(untrustedFindings).includes("directive/forbid-file"), false);
    assert.ok(
      untrustedFindings.some((f) => f.ruleId === "builtin/spec-modified" && f.severity === "warn")
    );
  } finally {
    repo.cleanup();
  }
});

test("a spec missing at --spec-ref fails the review (even with builtins off), and bad refs are rejected", () => {
  const repo = makeRepo();
  try {
    repo.write("README", "x\n");
    const base = repo.commit("base");
    repo.write("AGENTS.md", "# Repo\n- Rule from the change.\n");
    repo.commit("add spec");

    assert.equal(readGitFileAtRef(base, "AGENTS.md", repo.dir), null);
    assert.ok(readGitFileAtRef("HEAD", "AGENTS.md", repo.dir).includes("- Rule from the change."));

    // The working-tree copy comes from options.cwd, not the process directory.
    const spec = loadAgentsSpec("AGENTS.md", { ref: base, cwd: repo.dir });
    assert.equal(spec.refFallback, base);
    assert.ok(spec.rawContent.includes("- Rule from the change."));
    for (const builtins of [true, false]) {
      const untrusted = runStaticChecks(spec, [], { builtins }).find(
        (f) => f.ruleId === "builtin/spec-untrusted"
      );
      assert.equal(untrusted?.severity, "error");
    }

    assert.throws(() => readGitFileAtRef("--output=x", "AGENTS.md", repo.dir), /Invalid spec ref/);
    assert.throws(() => readGitFileAtRef("no-such-ref", "AGENTS.md", repo.dir), /Failed to run/);
  } finally {
    repo.cleanup();
  }
});

// ------------------------------------------------------------ static checks

test("secret detection ignores placeholder words elsewhere on the line but skips placeholder tokens", () => {
  const withExampleUrl = `fetch("https://api.example.com", { key: "${fakeSk()}" });`;
  assert.equal(findSecret(withExampleUrl)?.label, "OpenAI-style API key");

  const awsDocsKey = join("AK", "IA", "IOSFODNN7", "EXAMPLE");
  assert.equal(findSecret(`aws_access_key_id = ${awsDocsKey}`), null);

  assert.equal(findSecret(`id = ${fakeAws()}`)?.label, "AWS access key ID");
  assert.equal(findSecret(join("github_pat_", "Q".repeat(30)))?.label, "GitHub fine-grained token");
  assert.equal(findSecret(join("xo", "xb-", "1".repeat(12)))?.label, "Slack token");
  assert.equal(findSecret(keyHeader("ENCRYPTED"))?.label, "Private key block");
});

test("built-in sensitive files cover more names, ignore case, and allow env templates", () => {
  for (const name of [
    ".env",
    ".env.production",
    "config/.ENV",
    "KEY.PEM",
    "certs/site.p12",
    "deploy/id_ed25519",
    ".netrc",
    "android/release.keystore",
  ]) {
    assert.ok(isSensitiveFile(name), name);
  }
  for (const name of [".env.example", ".env.sample", "src/env.js", "id_ed25519.pub"]) {
    assert.equal(isSensitiveFile(name), false, name);
  }
  const spec = parseAgentsMarkdown("# R\n- x\n<!-- agents-ci: forbid-file *.bak severity=error -->\n");
  const findings = runStaticChecks(spec, parseUnifiedDiff(newFileDiff("NOTES.BAK", ["x"])), {
    builtins: false,
  });
  assert.ok(ruleIds(findings).includes("directive/forbid-file"));
});

test("a catastrophic forbid regex is stopped, reported as an error, and flagged by lint", () => {
  const spec = parseAgentsMarkdown(
    "# R\n- x\n<!-- agents-ci: forbid /^(a+)+$/ in *.txt severity=warn -->\n"
  );
  const files = parseUnifiedDiff(newFileDiff("slow.txt", [`${"a".repeat(40)}!`]));
  const started = Date.now();
  const findings = runStaticChecks(spec, files, { builtins: false, regexTimeoutMs: 200 });
  assert.ok(Date.now() - started < 5000);
  assert.ok(
    findings.some((f) => f.ruleId === "directive/forbid-timeout" && f.severity === "error")
  );
  assert.ok(ruleIds(lintAgentsSpec(spec)).includes("spec/regex-backtracking"));
});

// ------------------------------------------------------------------- LLM prompt

test("buildReviewPrompt withholds sensitive files and redacts credentials, including deleted lines", () => {
  const spec = parseAgentsMarkdown("# R\n- x\n<!-- agents-ci: forbid-file *.bak severity=error -->\n");
  const aws = fakeAws();
  const raw = [
    newFileDiff(".env.local", ["DB_PASSWORD=hunter2-synthetic"]),
    newFileDiff("old.bak", ["bak-content-synthetic"]),
    newFileDiff("config/app.yml", ["password: yaml-synthetic-pw", "name: app"]),
    newFileDiff("src/db.js", [
      `const accessKeyId = "${aws}";`,
      'const dbPassword = "js-synthetic-pw";',
      "const url = \"postgres://admin:url-synthetic-pw@db.internal/app\";",
      "export DATABASE_URL=env-synthetic-value",
      "PASSWORD=bare-synthetic-pw",
      keyHeader("RSA"),
      "MIIBsyntheticKeyBody",
      join("-----END RSA", " PRIVATE KEY-----"),
    ]),
    [
      "diff --git a/src/old.js b/src/old.js",
      "--- a/src/old.js",
      "+++ b/src/old.js",
      "@@ -1 +0,0 @@",
      "-const apiSecret = 'deleted-synthetic-pw';",
    ].join("\n"),
  ].join("\n");

  const prompt = buildReviewPrompt(spec, parseUnifiedDiff(raw));
  for (const leaked of [
    "hunter2-synthetic",
    "bak-content-synthetic",
    "yaml-synthetic-pw",
    aws,
    "js-synthetic-pw",
    "url-synthetic-pw",
    "env-synthetic-value",
    "bare-synthetic-pw",
    "MIIBsyntheticKeyBody",
    "deleted-synthetic-pw",
  ]) {
    assert.equal(prompt.user.includes(leaked), false, `leaked ${leaked}`);
  }
  assert.ok(prompt.user.includes("[content withheld: sensitive file"));
  assert.ok(prompt.user.includes("name: app"), "non-secret config is kept");

  const boundary = prompt.user.match(/<<<UNTRUSTED_DIFF_([0-9a-f]+)>>>/);
  assert.ok(boundary);
  assert.ok(prompt.user.includes(`<<<END_UNTRUSTED_DIFF_${boundary[1]}>>>`));
  assert.ok(prompt.system.includes(boundary[1]));
  const again = buildReviewPrompt(spec, parseUnifiedDiff(raw));
  assert.notEqual(again.user.match(/<<<UNTRUSTED_DIFF_([0-9a-f]+)>>>/)[1], boundary[1]);
});

// --------------------------------------------------------------- API keys/URLs

test("provider API keys are only sent to their own provider", () => {
  const env = { OPENAI_API_KEY: "openai-synthetic", XAI_API_KEY: "" };
  assert.equal(resolveApiKey(new URL("https://api.x.ai/v1"), {}, env), undefined);
  assert.equal(resolveApiKey(new URL("https://api.openai.com/v1"), {}, env), "openai-synthetic");
  assert.equal(
    resolveApiKey(new URL("https://gateway.internal/v1"), {}, { XAI_API_KEY: "xai-synthetic" }),
    undefined
  );
  assert.equal(
    resolveApiKey(new URL("https://gateway.internal/v1"), {}, { AGENTS_CI_API_KEY: "explicit" }),
    "explicit"
  );
  assert.equal(
    resolveApiKey(new URL("https://us-east-1.api.x.ai/v1"), {}, { XAI_API_KEY: "xai-synthetic" }),
    "xai-synthetic"
  );
});

test("runLlmReview does not send OPENAI_API_KEY to api.x.ai", async () => {
  const keys = ["XAI_API_KEY", "AGENTS_CI_API_KEY", "XAI_BASE_URL", "OPENAI_API_KEY"];
  const saved = Object.fromEntries(keys.map((k) => [k, process.env[k]]));
  for (const k of keys) delete process.env[k];
  process.env.OPENAI_API_KEY = "openai-synthetic";
  let called = false;
  try {
    await assert.rejects(
      () =>
        runLlmReview(SPEC, parseUnifiedDiff(newFileDiff("a.js", ["x"])), {
          fetchImpl: async () => {
            called = true;
            throw new Error("must not be called");
          },
        }),
      /Missing API key for api\.x\.ai/
    );
    assert.equal(called, false);
  } finally {
    for (const k of keys) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  }
});

test("runLlmReview refuses plain http except localhost, and credentials in the URL", async () => {
  const files = parseUnifiedDiff(newFileDiff("a.js", ["x"]));
  await assert.rejects(
    () => runLlmReview(SPEC, files, { apiKey: "k", baseUrl: "http://api.example.net/v1" }),
    /plain http/
  );
  await assert.rejects(
    () => runLlmReview(SPEC, files, { apiKey: "k", baseUrl: "https://user:pw@api.example.net/v1" }),
    /credentials/
  );
  let url = "";
  await runLlmReview(SPEC, files, {
    apiKey: "k",
    baseUrl: "http://localhost:1234/v1",
    fetchImpl: async (u) => {
      url = String(u);
      return new Response(
        JSON.stringify({ choices: [{ message: { content: '{"summary":"ok","findings":[]}' } }] })
      );
    },
  });
  assert.equal(url, "http://localhost:1234/v1/chat/completions");
});

test("parseLlmReviewResponse strips control characters and caps the number of findings", () => {
  const many = Array.from({ length: 500 }, (_, i) => ({ message: `issue ${i}` }));
  many[0] = { message: `bad${ESC}[2Jtext`, file: `x${ESC}]8;;https://e.invalid${ESC}\\y` };
  const parsed = parseLlmReviewResponse(JSON.stringify({ summary: `s${ESC}[31m`, findings: many }));
  assert.equal(parsed.findings.length, 200);
  assert.equal(parsed.summary.includes(ESC), false);
  assert.equal(parsed.findings[0].message.includes(ESC), false);
  assert.equal(parsed.findings[0].file.includes(ESC), false);
});

// -------------------------------------------------------------------- reports

test("markdown report escapes HTML, links, autolinks and mentions from untrusted text", () => {
  const evil = "x<img src=https://attacker.invalid/p.png>[click](https://attacker.invalid) @org/team www.attacker.invalid";
  const md = formatMarkdownReport({
    specPath: "AGENTS.md",
    filesChecked: 1,
    totalAdditions: 1,
    totalDeletions: 0,
    findings: [{ source: "llm", severity: "warn", ruleId: "r`|x", file: "a|`b.js", message: evil }],
    llmUsed: true,
    model: "m",
    summary: `line one\n<script>alert(1)</script> @everyone`,
    passed: true,
  });
  assert.equal(md.includes("<img"), false);
  assert.equal(md.includes("<script"), false);
  assert.equal(md.includes("](https://"), false);
  assert.equal(md.includes("https://attacker"), false);
  assert.equal(/@(?!&#8203;)/.test(md), false, "every @ is broken up");
  assert.equal(md.includes("www.attacker"), false);
  assert.ok(md.includes("&lt;img"));
  assert.equal(escapeMarkdownText("a|b"), `a${BS}|b`);
});

test("terminal report neutralises escape sequences", () => {
  const out = formatTerminalReport(
    {
      specPath: "AGENTS.md",
      filesChecked: 1,
      totalAdditions: 0,
      totalDeletions: 0,
      findings: [{ source: "llm", severity: "info", ruleId: "r", file: `f${ESC}[2J.js`, message: `m${ESC}[8mhidden` }],
      llmUsed: false,
      summary: `done${ESC}]52;c;ZXZpbA==`,
      passed: true,
    },
    { color: false }
  );
  assert.equal(out.includes(ESC), false);
  assert.ok(out.includes("hidden"));
});

test("terminal report escapes U+2028/U+2029 line and paragraph separators", () => {
  const LS = String.fromCharCode(0x2028);
  const PS = String.fromCharCode(0x2029);
  const out = formatTerminalReport(
    {
      specPath: "AGENTS.md",
      filesChecked: 1,
      totalAdditions: 0,
      totalDeletions: 0,
      findings: [{ source: "llm", severity: "info", ruleId: "r", file: `a${LS}b.js`, message: `m${PS}n` }],
      llmUsed: false,
      summary: "done",
      passed: true,
    },
    { color: false }
  );
  assert.equal(out.includes(LS) || out.includes(PS), false);
  assert.ok(out.includes("\\u2028") && out.includes("\\u2029"));
});

// ------------------------------------------------------------------------ CLI

test("CLI does not call the LLM just because an API key is set; --llm is required", () => {
  const env = { XAI_API_KEY: "xai-synthetic", XAI_BASE_URL: "http://127.0.0.1:9/v1" };
  const sample = path.resolve(process.cwd(), "examples", "sample.diff");

  const implicit = runCli(
    ["review", "--diff-file", sample, "--format", "json", "--fail-on", "none"],
    { env }
  );
  assert.equal(implicit.status, 0, implicit.stderr);
  const parsed = JSON.parse(implicit.stdout);
  assert.equal(parsed.llmUsed, false);
  assert.ok(parsed.summary.includes("--llm"));

  // With --llm the LLM path runs; XAI_API_KEY is not sent to a non-x.ai host.
  const explicit = runCli(["review", "--diff-file", sample, "--llm", "--fail-on", "none"], { env });
  assert.equal(explicit.status, 1);
  assert.ok(explicit.stderr.includes("Missing API key for 127.0.0.1:9"));
});
