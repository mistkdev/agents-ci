#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";
import { lintAgentsSpec, loadAgentsSpec } from "./agents-parser.js";
import { parseUnifiedDiff, readGitDiff } from "./git-diff.js";
import { DEFAULT_XAI_MODEL, runLlmReview } from "./llm-reviewer.js";
import {
  countSeverities,
  formatJsonReport,
  formatLintReport,
  formatMarkdownReport,
  formatTerminalReport,
  sanitizeText,
} from "./reporter.js";
import { runStaticChecks } from "./static-checker.js";
import { DEFAULT_AGENTS_MD } from "./templates.js";

const VERSION = "0.1.2";

const HELP_TEXT = `agents-ci v${VERSION}
Turn repository AGENTS.md guidelines into automated diff & PR checks.

Usage:
  agents-ci review [options]   Review a git diff against AGENTS.md
  agents-ci lint [options]     Validate AGENTS.md structure and directives
  agents-ci init [options]     Scaffold a starter AGENTS.md

Review options:
  --spec <path>                Path to AGENTS.md (default: AGENTS.md)
  --spec-ref <ref>             Read AGENTS.md from this git ref (e.g. origin/main) so a
                               change cannot edit its own rules
  --staged                    Review staged git changes (--cached)
  --base <ref>                 Review diff from <ref>...HEAD (e.g. origin/main)
  --diff-file <path>           Read unified diff from a file instead of git
  --format <fmt>               Output format: terminal | markdown | json (default: terminal)
  --llm                        Send AGENTS.md and the redacted diff to the LLM API for a
                               semantic review (off unless this flag is given)
  --no-llm                     Run deterministic static checks only (default; wins over --llm)
  --dry-run                    Build LLM prompt & token estimate without calling the API
  --model <id>                 Model ID (default: XAI_MODEL or ${DEFAULT_XAI_MODEL})
  --base-url <url>             API base URL (default: XAI_BASE_URL or https://api.x.ai/v1;
                               https only, http allowed for localhost)
  --max-diff-chars <n>         Max diff characters sent to LLM (default: 24000)
  --fail-on <level>            Exit 1 on: error | warn | none (default: error)
  --no-builtins                Disable built-in secret/conflict/sensitive-file checks
  --out <path>                 Write formatted report to a file

Lint options:
  --spec <path>                Path to AGENTS.md (default: AGENTS.md)
  --format <fmt>               Output format: terminal | json (default: terminal)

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

function writeOutput(text, outPath) {
  if (outPath) {
    fs.mkdirSync(path.dirname(path.resolve(outPath)), { recursive: true });
    fs.writeFileSync(outPath, text, "utf8");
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
      "fail-on": { type: "string", default: "error" },
      "no-builtins": { type: "boolean", default: false },
      out: { type: "string" },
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

  const specPath = values.spec ?? "AGENTS.md";
  const specRef = values["spec-ref"]?.trim() ? values["spec-ref"] : undefined;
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
  } else if (shouldRunLlm) {
    const llmOut = await runLlmReview(spec, files, {
      model: values.model,
      baseUrl: values["base-url"],
      maxDiffChars,
      dryRun: Boolean(values["dry-run"]),
    });
    llmFindings = llmOut.findings;
    llmUsed = !values["dry-run"];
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
