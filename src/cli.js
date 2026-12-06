#!/usr/bin/env node
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";
import { lintAgentsSpec, loadAgentsSpec } from "./agents-parser.js";
import { gitHasAttrSource, parseUnifiedDiff, readGitDiff } from "./git-diff.js";
import {
  DEFAULT_XAI_MODEL,
  MAX_LLM_REQUESTS,
  runLlmReview,
} from "./llm-reviewer.js";
import {
  countSeverities,
  formatJsonReport,
  formatLintReport,
  formatMarkdownReport,
  formatTerminalReport,
  sanitizeMultiline,
  sanitizeText,
} from "./reporter.js";
import { readEventPullNumber, upsertPullRequestComment } from "./github.js";
import { runStaticChecks } from "./static-checker.js";
import { DEFAULT_AGENTS_MD } from "./templates.js";

const VERSION = "0.2.0";

const HELP_TEXT = `agents-ci v${VERSION}
Turn repository AGENTS.md guidelines into automated diff & PR checks.

Usage:
  agents-ci review [options]   Review a git diff against AGENTS.md
  agents-ci lint [options]     Validate AGENTS.md structure and directives
  agents-ci init [options]     Scaffold a starter AGENTS.md
  agents-ci comment [options]  Post or update a Markdown report as a pull request comment

Review options:
  --spec <path>                Path to AGENTS.md (default: AGENTS.md)
  --spec-ref <ref>             Read AGENTS.md from this git ref (e.g. origin/main) so a
                               change cannot edit its own rules (fails if it is not there)
  --staged                    Review staged git changes (--cached)
  --base <ref>                 Review diff from <ref>...HEAD (e.g. origin/main)
  --diff-file <path>           Read unified diff from a file instead of git
  --format <fmt>               Output format: terminal | markdown | json (default: terminal)
  --llm                        Send AGENTS.md and the redacted diff to the LLM API for a
                               semantic review (off unless this flag is given)
  --no-llm                     Run deterministic static checks only (default; wins over --llm)
  --dry-run                    Preview the LLM prompt(s) on stderr without calling the API
  --model <id>                 Model ID (default: XAI_MODEL or ${DEFAULT_XAI_MODEL})
  --base-url <url>             API base URL (default: XAI_BASE_URL or https://api.x.ai/v1;
                               https only, http allowed for localhost)
  --max-diff-chars <n>         Max diff characters per LLM request (default: 24000)
  --max-llm-requests <n>       Max LLM requests for one review, 1-${MAX_LLM_REQUESTS} (default: 1).
                               Parts of the diff that do not fit are listed in the report.
  --fail-on <level>            Exit 1 on: error | warn | none (default: error)
  --no-builtins                Disable built-in secret/conflict/sensitive-file checks
  --out <path>                 Write the formatted report to a file; repeat for more copies.
                               The file is replaced in one step, never written through a
                               link, and folders under the current directory must not be
                               links either

Lint options:
  --spec <path>                Path to AGENTS.md (default: AGENTS.md)
  --format <fmt>               Output format: terminal | json (default: terminal)

Comment options (for GitHub Actions; needs GITHUB_TOKEN with pull-requests: write):
  --file <path>                Markdown report to post (required)
  --repo <owner/name>          Repository (default: GITHUB_REPOSITORY)
  --pr <number>                Pull request number (default: read from GITHUB_EVENT_PATH)
  --author <login>             Account the token posts as (default: github-actions[bot]);
                               only its earlier report comment is updated
  The comment is updated in place on later runs instead of adding a new one.
  The token goes to GITHUB_API_URL (default https://api.github.com).

Init options:
  --out <path>                 Destination file (default: AGENTS.md)
  --force                      Overwrite existing file

API keys (only used with --llm):
  XAI_API_KEY                  Sent only to *.x.ai endpoints
  OPENAI_API_KEY               Sent only to *.openai.com endpoints
  AGENTS_CI_API_KEY            Sent to whatever --base-url points at

General:
  -h, --help                  Show this help message
  -v, --version                Print version
`;

function shouldFail(findings, failOn) {
  if (failOn === "none") return false;
  const counts = countSeverities(findings);
  if (failOn === "warn") {
    return counts.errors > 0 || counts.warnings > 0;
  }
  return counts.errors > 0;
}

function lstatOrNull(filePath) {
  try {
    return fs.lstatSync(filePath);
  } catch (err) {
    if (err && err.code === "ENOENT") return null;
    throw err;
  }
}

/**
 * The working directory is usually a checkout the reviewed change controls.
 * Refuse a path whose folders inside it are symbolic links (or junctions), so
 * a committed link cannot redirect the file elsewhere. Folders outside the
 * working directory, such as RUNNER_TEMP, are the caller's choice.
 * Returns the resolved path, which has no ".." left for the OS to follow
 * through a link.
 */
function resolveUnlinked(filePath, what) {
  const target = path.resolve(filePath);
  const root = process.cwd();
  const rel = path.relative(root, target);
  if (rel === ".." || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
    return target;
  }
  let dir = root;
  for (const part of path.dirname(rel).split(path.sep)) {
    if (!part || part === ".") continue;
    dir = path.join(dir, part);
    const stat = lstatOrNull(dir);
    if (!stat) break; // created later as a real folder
    if (stat.isSymbolicLink() || !stat.isDirectory()) {
      throw new Error(
        `Refusing to use ${what} "${filePath}": "${path.relative(root, dir)}" is a link or not a folder.`
      );
    }
  }
  return target;
}

/**
 * Write a report file without following links: never through a linked
 * folder, never into anything but a regular file, and atomically (a temporary
 * file renamed into place), so the file is either the old one or complete.
 */
function safeWriteFile(outPath, text) {
  const target = resolveUnlinked(outPath, "report path");
  const existing = lstatOrNull(target);
  if (existing && (existing.isSymbolicLink() || !existing.isFile())) {
    throw new Error(`Refusing to write the report to "${outPath}": it is not a regular file.`);
  }
  fs.mkdirSync(path.dirname(target), { recursive: true });
  const temp = `${target}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
  try {
    fs.writeFileSync(temp, text, { encoding: "utf8", flag: "wx" });
    fs.renameSync(temp, target);
  } catch (err) {
    fs.rmSync(temp, { force: true });
    throw err;
  }
}

function writeOutput(text, outPaths) {
  for (const outPath of outPaths ?? []) {
    safeWriteFile(outPath, text);
  }
  process.stdout.write(text);
}

async function handleInit(args) {
  const { values } = parseArgs({
    args,
    options: {
      out: { type: "string", default: "AGENTS.md" },
      force: { type: "boolean", default: false },
      help: { type: "boolean", short: "h", default: false },
    },
    strict: true,
  });

  if (values.help) {
    process.stdout.write(HELP_TEXT);
    return 0;
  }

  const target = values.out ?? "AGENTS.md";
  if (fs.existsSync(target) && !values.force) {
    process.stderr.write(
      `Error: "${target}" already exists. Pass --force to overwrite.\n`
    );
    return 1;
  }

  fs.writeFileSync(target, DEFAULT_AGENTS_MD, "utf8");
  process.stdout.write(`Created ${target}\n`);
  return 0;
}

async function handleLint(args) {
  const { values } = parseArgs({
    args,
    options: {
      spec: { type: "string", default: "AGENTS.md" },
      format: { type: "string", default: "terminal" },
      help: { type: "boolean", short: "h", default: false },
    },
    strict: true,
  });

  if (values.help) {
    process.stdout.write(HELP_TEXT);
    return 0;
  }

  const format = (values.format ?? "terminal").toLowerCase();
  if (format !== "terminal" && format !== "json") {
    throw new Error(
      `Invalid --format "${values.format}" for lint. Use terminal or json.`
    );
  }
  const specPath = values.spec ?? "AGENTS.md";
  const spec = loadAgentsSpec(specPath);
  const findings = lintAgentsSpec(spec);

  process.stdout.write(formatLintReport(specPath, findings, format));
  const counts = countSeverities(findings);
  return counts.errors > 0 ? 1 : 0;
}

async function handleReview(args) {
  const { values } = parseArgs({
    args,
    options: {
      spec: { type: "string", default: "AGENTS.md" },
      "spec-ref": { type: "string" },
      staged: { type: "boolean", default: false },
      base: { type: "string" },
      "diff-file": { type: "string" },
      format: { type: "string", default: "terminal" },
      llm: { type: "boolean", default: false },
      "no-llm": { type: "boolean", default: false },
      "dry-run": { type: "boolean", default: false },
      model: { type: "string" },
      "base-url": { type: "string" },
      "max-diff-chars": { type: "string", default: "24000" },
      "max-llm-requests": { type: "string", default: "1" },
      "fail-on": { type: "string", default: "error" },
      "no-builtins": { type: "boolean", default: false },
      out: { type: "string", multiple: true },
      help: { type: "boolean", short: "h", default: false },
    },
    strict: true,
  });

  if (values.help) {
    process.stdout.write(HELP_TEXT);
    return 0;
  }

  const format = (values.format ?? "terminal").toLowerCase();
  if (format !== "terminal" && format !== "markdown" && format !== "json") {
    throw new Error(
      `Invalid --format "${values.format}". Use terminal, markdown, or json.`
    );
  }

  const failOn = (values["fail-on"] ?? "error").toLowerCase();
  if (failOn !== "error" && failOn !== "warn" && failOn !== "none") {
    throw new Error(
      `Invalid --fail-on "${values["fail-on"]}". Use error, warn, or none.`
    );
  }

  const maxDiffChars = Number.parseInt(values["max-diff-chars"] ?? "24000", 10);
  if (!Number.isFinite(maxDiffChars) || maxDiffChars <= 0) {
    throw new Error(`Invalid --max-diff-chars "${values["max-diff-chars"]}".`);
  }

  const maxLlmRequests = Number(values["max-llm-requests"] ?? "1");
  if (
    !Number.isInteger(maxLlmRequests) ||
    maxLlmRequests < 1 ||
    maxLlmRequests > MAX_LLM_REQUESTS
  ) {
    throw new Error(
      `Invalid --max-llm-requests "${values["max-llm-requests"]}". Use 1 to ${MAX_LLM_REQUESTS}.`
    );
  }

  const specPath = values.spec ?? "AGENTS.md";
  const specRef = values["spec-ref"];
  if (specRef !== undefined && !specRef.trim()) {
    // An empty value (e.g. an unset variable) must not mean "trust the change".
    throw new Error("--spec-ref is empty. Give a git ref, or leave the option out.");
  }
  const spec = loadAgentsSpec(specPath, { ref: specRef });

  const rawDiff = readGitDiff({
    staged: values.staged,
    base: values.base,
    diffFile: values["diff-file"],
  });
  const files = parseUnifiedDiff(rawDiff);

  const totalAdditions = files.reduce((sum, f) => sum + f.additions, 0);
  const totalDeletions = files.reduce((sum, f) => sum + f.deletions, 0);

  const staticFindings = runStaticChecks(spec, files, {
    builtins: !values["no-builtins"],
  });

  // Code only leaves the machine when --llm is given explicitly; having an API
  // key in the environment is not consent. --dry-run never calls the API.
  const shouldRunLlm =
    Boolean(values["dry-run"]) || (Boolean(values.llm) && !values["no-llm"]);

  let llmFindings = [];
  let llmUsed = false;
  let modelUsed;
  let summary = "";

  if (files.length === 0) {
    summary = "No diff changes detected.";
  } else if (shouldRunLlm && spec.refFallback) {
    // The rules came from the change itself (builtin/spec-untrusted fails the
    // review): nothing is sent.
    summary = `LLM review skipped: ${specPath} is not at "${spec.refFallback}", so there are no trusted rules to review against.`;
  } else if (
    shouldRunLlm &&
    !values["dry-run"] &&
    values["diff-file"] === undefined &&
    !gitHasAttrSource()
  ) {
    // git < 2.40 diffs binary files as text (--text), so they cannot be told
    // apart reliably and could be uploaded.
    llmFindings = [
      {
        source: "llm",
        severity: "warn",
        ruleId: "llm/unsupported-git",
        message:
          "The LLM review was skipped: this git is older than 2.40, so binary files cannot be kept out of the upload.",
        suggestion: "Use git 2.40 or later for the LLM review.",
      },
    ];
    summary = "LLM review skipped: git 2.40 or later is needed to send a diff.";
  } else if (shouldRunLlm) {
    const llmOut = await runLlmReview(spec, files, {
      model: values.model,
      baseUrl: values["base-url"],
      maxDiffChars,
      maxRequests: maxLlmRequests,
      dryRun: Boolean(values["dry-run"]),
    });
    llmFindings = llmOut.findings;
    if (values["dry-run"]) {
      writeDryRunPrompts(llmOut.dryRunPrompts ?? []);
    }
    llmUsed = (llmOut.requestCount ?? 0) > 0;
    modelUsed = llmOut.model;
    summary = llmOut.summary;
  } else {
    summary =
      "Static checks completed. Pass --llm (with XAI_API_KEY) to also run a Grok semantic review.";
  }

  const findings = [...staticFindings, ...llmFindings];
  const passed = !shouldFail(findings, failOn);

  const result = {
    specPath,
    filesChecked: files.length,
    totalAdditions,
    totalDeletions,
    findings,
    llmUsed,
    model: modelUsed,
    summary,
    passed,
  };

  let output;
  if (format === "markdown") {
    output = formatMarkdownReport(result);
  } else if (format === "json") {
    output = formatJsonReport(result);
  } else {
    output = formatTerminalReport(result);
  }

  writeOutput(output, values.out);
  return passed ? 0 : 1;
}

function writeDryRunPrompts(prompts) {
  prompts.forEach((prompt, idx) => {
    process.stderr.write(
      sanitizeMultiline(
        [
          `===== agents-ci dry-run: request ${idx + 1}/${prompts.length} (~${prompt.estimatedTokens} tokens) =====`,
          "----- system -----",
          prompt.system,
          "----- user -----",
          prompt.user,
          "",
        ].join("\n")
      )
    );
  });
}

const MAX_REPORT_BYTES = 1024 * 1024;

/**
 * Only post a regular file: a link (e.g. committed by the change under
 * review) could point at /proc/self/environ or other secrets. The file is
 * opened without following a final link where the OS allows it, and checked
 * on the open handle.
 */
function readReportFile(filePath) {
  const target = resolveUnlinked(filePath, "report file");
  const stat = lstatOrNull(target);
  if (!stat) {
    throw new Error(`Report file not found: "${filePath}"`);
  }
  if (stat.isSymbolicLink() || !stat.isFile()) {
    throw new Error(`Report "${filePath}" is not a regular file; refusing to post it.`);
  }
  const fd = fs.openSync(target, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
  try {
    const opened = fs.fstatSync(fd);
    if (!opened.isFile()) {
      throw new Error(`Report "${filePath}" is not a regular file; refusing to post it.`);
    }
    if (opened.size > MAX_REPORT_BYTES) {
      throw new Error(`Report file is larger than ${MAX_REPORT_BYTES} bytes.`);
    }
    const text = fs.readFileSync(fd, "utf8");
    if (Buffer.byteLength(text, "utf8") > MAX_REPORT_BYTES) {
      throw new Error(`Report file is larger than ${MAX_REPORT_BYTES} bytes.`);
    }
    return text;
  } finally {
    fs.closeSync(fd);
  }
}

async function handleComment(args) {
  const { values } = parseArgs({
    args,
    options: {
      file: { type: "string" },
      repo: { type: "string" },
      pr: { type: "string" },
      author: { type: "string" },
      help: { type: "boolean", short: "h", default: false },
    },
    strict: true,
  });

  if (values.help) {
    process.stdout.write(HELP_TEXT);
    return 0;
  }
  if (!values.file) {
    throw new Error("Missing --file <report.md>.");
  }
  const body = readReportFile(values.file);

  let prNumber;
  if (values.pr !== undefined) {
    prNumber = Number(values.pr);
  } else {
    prNumber = readEventPullNumber(process.env.GITHUB_EVENT_PATH);
  }

  const result = await upsertPullRequestComment({
    token: process.env.GITHUB_TOKEN,
    repository: values.repo ?? process.env.GITHUB_REPOSITORY,
    prNumber,
    body,
    apiUrl: process.env.GITHUB_API_URL,
    author: values.author,
  });

  if (result.skipped) {
    process.stderr.write(`Warning: ${result.reason}\n`);
    return 0;
  }
  if (result.note) {
    process.stderr.write(`Warning: ${result.note}\n`);
  }
  process.stdout.write(
    `${result.action === "updated" ? "Updated" : "Created"} pull request comment ${result.id ?? ""}\n`
  );
  return 0;
}

async function main() {
  const argv = process.argv.slice(2);
  const first = argv[0];

  if (!first || first === "-h" || first === "--help") {
    process.stdout.write(HELP_TEXT);
    return;
  }

  if (first === "-v" || first === "--version") {
    process.stdout.write(`${VERSION}\n`);
    return;
  }

  let exitCode = 0;
  try {
    if (first === "init") {
      exitCode = await handleInit(argv.slice(1));
    } else if (first === "lint") {
      exitCode = await handleLint(argv.slice(1));
    } else if (first === "review") {
      exitCode = await handleReview(argv.slice(1));
    } else if (first === "comment") {
      exitCode = await handleComment(argv.slice(1));
    } else {
      process.stderr.write(`Unknown command: "${first}"\n\n${HELP_TEXT}`);
      exitCode = 1;
    }
  } catch (err) {
    process.stderr.write(
      `Error: ${sanitizeText(err instanceof Error ? err.message : String(err))}\n`
    );
    exitCode = 1;
  }

  process.exitCode = exitCode;
}

main();
