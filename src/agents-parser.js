import fs from "node:fs";
import path from "node:path";
import { readGitFileAtRef } from "./git-diff.js";

const VALID_SEVERITIES = new Set(["error", "warn", "info"]);
const MAX_RECOMMENDED_SPEC_CHARS = 15000;

// A quantified group that itself contains a quantifier, e.g. (a+)+ or (\w*)*:
// the classic shape of catastrophic backtracking.
const NESTED_QUANTIFIER_RE =
  /\((?:[^()\\]|\\.)*(?:[+*]|\{\d+,\d*\})(?:[^()\\]|\\.)*\)(?:[+*]|\{\d+,\d*\})/;

function parseSeverity(raw, fallback) {
  if (!raw) return fallback;
  const normalized = raw.trim().toLowerCase();
  return VALID_SEVERITIES.has(normalized) ? normalized : null;
}

function splitGlobs(raw) {
  return raw
    .split(",")
    .map((item) => item.trim())
    .filter((item) => item.length > 0);
}

function parseDirectiveLine(body, rawLine, lineNumber) {
  const trimmed = body.trim();

  // 1. forbid /<pattern>/<flags?> [in <glob1,glob2>] [severity=<error|warn|info>]
  if (trimmed.startsWith("forbid ")) {
    const match = trimmed.match(
      /^forbid\s+\/((?:\\\/|[^/])+)\/([gimsuy]*)(?:\s+in\s+(\S+))?(?:\s+severity=(\S+))?$/
    );
    if (!match) {
      return {
        error: {
          line: lineNumber,
          message: `Invalid 'forbid' directive syntax: "${trimmed}". Expected: forbid /pattern/flags in glob1,glob2 severity=warn`,
        },
      };
    }

    const [, pattern, flags, globPart, severityPart] = match;
    const severity = parseSeverity(severityPart, "warn");
    if (!severity) {
      return {
        error: {
          line: lineNumber,
          message: `Invalid severity "${severityPart}" in directive. Use error, warn, or info.`,
        },
      };
    }

    try {
      new RegExp(pattern, flags);
    } catch (err) {
      return {
        error: {
          line: lineNumber,
          message: `Invalid regex /${pattern}/${flags}: ${err instanceof Error ? err.message : String(err)}`,
        },
      };
    }

    return {
      directive: {
        kind: "forbid",
        raw: rawLine,
        line: lineNumber,
        severity,
        regex: pattern,
        flags,
        globs: globPart ? splitGlobs(globPart) : ["*"],
      },
    };
  }

  // 2. forbid-file <glob1,glob2> [severity=<error|warn|info>]
  if (trimmed.startsWith("forbid-file ")) {
    const match = trimmed.match(/^forbid-file\s+(\S+)(?:\s+severity=(\S+))?$/);
    if (!match) {
      return {
        error: {
          line: lineNumber,
          message: `Invalid 'forbid-file' directive syntax: "${trimmed}". Expected: forbid-file .env,*.pem severity=error`,
        },
      };
    }

    const [, globPart, severityPart] = match;
    const severity = parseSeverity(severityPart, "error");
    if (!severity) {
      return {
        error: {
          line: lineNumber,
          message: `Invalid severity "${severityPart}" in directive. Use error, warn, or info.`,
        },
      };
    }

    const globs = splitGlobs(globPart);
    if (globs.length === 0) {
      return {
        error: {
          line: lineNumber,
          message: `No file globs provided in 'forbid-file' directive.`,
        },
      };
    }

    return {
      directive: {
        kind: "forbid-file",
        raw: rawLine,
        line: lineNumber,
        severity,
        globs,
      },
    };
  }

  // 3. max-diff-lines <number> [severity=<error|warn|info>]
  if (trimmed.startsWith("max-diff-lines ")) {
    const match = trimmed.match(/^max-diff-lines\s+(\d+)(?:\s+severity=(\S+))?$/);
    if (!match) {
      return {
        error: {
          line: lineNumber,
          message: `Invalid 'max-diff-lines' directive syntax: "${trimmed}". Expected: max-diff-lines 400 severity=warn`,
        },
      };
    }

    const maxLines = Number.parseInt(match[1], 10);
    if (!Number.isFinite(maxLines) || maxLines <= 0) {
      return {
        error: {
          line: lineNumber,
          message: `'max-diff-lines' must be a positive integer.`,
        },
      };
    }

    const severity = parseSeverity(match[2], "warn");
    if (!severity) {
      return {
        error: {
          line: lineNumber,
          message: `Invalid severity "${match[2]}" in directive. Use error, warn, or info.`,
        },
      };
    }

    return {
      directive: {
        kind: "max-diff-lines",
        raw: rawLine,
        line: lineNumber,
        severity,
        maxLines,
      },
    };
  }

  // 4. require-test-for <srcPrefix> in <testPrefix> [per-file] [severity=<error|warn|info>]
  if (trimmed.startsWith("require-test-for ")) {
    const match = trimmed.match(
      /^require-test-for\s+(\S+)\s+in\s+(\S+)(?:\s+(per-file))?(?:\s+severity=(\S+))?$/
    );
    if (!match) {
      return {
        error: {
          line: lineNumber,
          message: `Invalid 'require-test-for' directive syntax: "${trimmed}". Expected: require-test-for src/ in test/ [per-file] severity=warn`,
        },
      };
    }

    const [, sourcePrefix, testPrefix, perFile, severityPart] = match;
    const severity = parseSeverity(severityPart, "warn");
    if (!severity) {
      return {
        error: {
          line: lineNumber,
          message: `Invalid severity "${severityPart}" in directive. Use error, warn, or info.`,
        },
      };
    }

    return {
      directive: {
        kind: "require-test-for",
        raw: rawLine,
        line: lineNumber,
        severity,
        sourcePrefix: sourcePrefix.replace(/\\/g, "/"),
        testPrefix: testPrefix.replace(/\\/g, "/"),
        perFile: Boolean(perFile),
      },
    };
  }

  // 5. require-change <glob1,glob2> with <glob3,glob4> [severity=<error|warn|info>]
  if (trimmed.startsWith("require-change ")) {
    const match = trimmed.match(
      /^require-change\s+(\S+)\s+with\s+(\S+)(?:\s+severity=(\S+))?$/
    );
    if (!match) {
      return {
        error: {
          line: lineNumber,
          message: `Invalid 'require-change' directive syntax: "${trimmed}". Expected: require-change src/index.js with types/index.d.ts severity=warn`,
        },
      };
    }
    const [, whenPart, thenPart, severityPart] = match;
    const severity = parseSeverity(severityPart, "warn");
    if (!severity) {
      return {
        error: {
          line: lineNumber,
          message: `Invalid severity "${severityPart}" in directive. Use error, warn, or info.`,
        },
      };
    }
    const whenGlobs = splitGlobs(whenPart);
    const thenGlobs = splitGlobs(thenPart);
    if (whenGlobs.length === 0 || thenGlobs.length === 0) {
      return {
        error: {
          line: lineNumber,
          message: `'require-change' needs file globs on both sides of "with".`,
        },
      };
    }
    return {
      directive: {
        kind: "require-change",
        raw: rawLine,
        line: lineNumber,
        severity,
        whenGlobs,
        thenGlobs,
      },
    };
  }

  // 6. protect <glob1,glob2> [severity=<error|warn|info>]
  if (trimmed.startsWith("protect ")) {
    const match = trimmed.match(/^protect\s+(\S+)(?:\s+severity=(\S+))?$/);
    if (!match) {
      return {
        error: {
          line: lineNumber,
          message: `Invalid 'protect' directive syntax: "${trimmed}". Expected: protect dist/**,package-lock.json severity=error`,
        },
      };
    }
    const [, globPart, severityPart] = match;
    const severity = parseSeverity(severityPart, "error");
    if (!severity) {
      return {
        error: {
          line: lineNumber,
          message: `Invalid severity "${severityPart}" in directive. Use error, warn, or info.`,
        },
      };
    }
    const globs = splitGlobs(globPart);
    if (globs.length === 0) {
      return {
        error: {
          line: lineNumber,
          message: `No file globs provided in 'protect' directive.`,
        },
      };
    }
    return {
      directive: {
        kind: "protect",
        raw: rawLine,
        line: lineNumber,
        severity,
        globs,
      },
    };
  }

  return {
    error: {
      line: lineNumber,
      message: `Unknown agents-ci directive: "${trimmed}". Supported: forbid, forbid-file, max-diff-lines, require-test-for, require-change, protect.`,
    },
  };
}

export function parseAgentsMarkdown(content, sourcePath = "AGENTS.md") {
  const lines = content.split(/\r?\n/);
  let title = "";
  let currentSection = "General";
  const sections = {};
  const rules = [];
  const directives = [];
  const parseErrors = [];

  let inCodeFence = false;
  let ruleCounter = 0;

  for (let idx = 0; idx < lines.length; idx++) {
    const lineNumber = idx + 1;
    const rawLine = lines[idx];
    const trimmed = rawLine.trim();

    if (trimmed.startsWith("```")) {
      inCodeFence = !inCodeFence;
      continue;
    }
    if (inCodeFence) {
      continue;
    }

    const directiveRegex = /<!--\s*agents-ci:\s*(.*?)\s*-->/g;
    let dMatch;
    while ((dMatch = directiveRegex.exec(rawLine)) !== null) {
      const parsed = parseDirectiveLine(dMatch[1], dMatch[0], lineNumber);
      if (parsed.directive) {
        directives.push(parsed.directive);
      } else if (parsed.error) {
        parseErrors.push(parsed.error);
      }
    }

    const h1Match = trimmed.match(/^#\s+(.+)$/);
    if (h1Match && !title) {
      title = h1Match[1].trim();
      continue;
    }

    const headingMatch = trimmed.match(/^#{2,3}\s+(.+)$/);
    if (headingMatch) {
      currentSection = headingMatch[1].trim();
      if (!sections[currentSection]) {
        sections[currentSection] = [];
      }
      continue;
    }

    const bulletMatch = rawLine.match(/^\s*[-*]\s+(.+)$/);
    if (bulletMatch) {
      const text = bulletMatch[1].trim();
      if (text.length > 0 && !text.startsWith("<!--")) {
        ruleCounter += 1;
        const id = `R${String(ruleCounter).padStart(3, "0")}`;
        if (!sections[currentSection]) {
          sections[currentSection] = [];
        }
        sections[currentSection].push(text);
        rules.push({
          id,
          section: currentSection,
          text,
          line: lineNumber,
        });
      }
    }
  }

  return {
    sourcePath,
    title,
    sections,
    rules,
    directives,
    parseErrors,
    rawContent: content,
  };
}

/**
 * Load AGENTS.md from the working tree, or from a git ref (e.g. the PR base)
 * so that a change cannot edit the rules it is being checked against.
 * If the file does not exist at the ref, the working-tree copy is used and
 * `spec.refFallback` records the ref: the static checker then fails the
 * review (builtin/spec-untrusted) and the CLI sends nothing to an LLM.
 * @param {string} specPath
 * @param {{ ref?: string, cwd?: string }} [options]
 */
export function loadAgentsSpec(specPath, options = {}) {
  if (options.ref) {
    const content = readGitFileAtRef(options.ref, specPath, options.cwd);
    if (content !== null) {
      const spec = parseAgentsMarkdown(content, specPath);
      spec.sourceRef = options.ref.trim();
      return spec;
    }
    // Not at the ref: read the working-tree copy (from the same repository)
    // so other findings still show; runStaticChecks fails the review.
    const spec = loadAgentsSpec(specPath, { cwd: options.cwd });
    spec.refFallback = options.ref.trim();
    return spec;
  }

  const fullPath = path.resolve(options.cwd ?? ".", specPath);
  if (!fs.existsSync(fullPath)) {
    throw new Error(
      `Could not find AGENTS spec at "${specPath}". Run "agents-ci init" to scaffold a starter AGENTS.md.`
    );
  }
  const content = fs.readFileSync(fullPath, "utf8");
  return parseAgentsMarkdown(content, specPath);
}

export function lintAgentsSpec(spec) {
  const findings = [];

  for (const err of spec.parseErrors) {
    findings.push({
      source: "static",
      severity: "error",
      ruleId: "spec/directive-syntax",
      file: spec.sourcePath,
      line: err.line,
      message: err.message,
      suggestion: "Fix the directive syntax or check README.md for supported directives.",
    });
  }

  if (!spec.title) {
    findings.push({
      source: "static",
      severity: "warn",
      ruleId: "spec/missing-title",
      file: spec.sourcePath,
      line: 1,
      message: "Missing top-level H1 heading (# ...) in AGENTS.md.",
      suggestion: "Add a clear top-level title describing the repository.",
    });
  }

  if (spec.rules.length === 0) {
    findings.push({
      source: "static",
      severity: "warn",
      ruleId: "spec/no-rules",
      file: spec.sourcePath,
      message: "No bullet-point guidelines were found in AGENTS.md.",
      suggestion: "Add concise, actionable bullet-point rules under ## headings.",
    });
  }

  if (spec.rawContent.length > MAX_RECOMMENDED_SPEC_CHARS) {
    findings.push({
      source: "static",
      severity: "warn",
      ruleId: "spec/context-bloat",
      file: spec.sourcePath,
      message: `AGENTS.md is ${spec.rawContent.length} characters (recommended <= ${MAX_RECOMMENDED_SPEC_CHARS}). Oversized specs waste coding-agent context windows.`,
      suggestion: "Keep AGENTS.md concise and move long reference docs into separate files.",
    });
  }

  for (const directive of spec.directives) {
    if (directive.kind === "forbid" && NESTED_QUANTIFIER_RE.test(directive.regex)) {
      findings.push({
        source: "static",
        severity: "warn",
        ruleId: "spec/regex-backtracking",
        file: spec.sourcePath,
        line: directive.line,
        message: `Regex /${directive.regex}/ has a quantified group containing a quantifier, which can backtrack for a very long time.`,
        suggestion: "Rewrite it without nested quantifiers; slow patterns are stopped and reported as errors during review.",
      });
    }
  }

  const seenRules = new Map();
  for (const rule of spec.rules) {
    const normalized = rule.text.toLowerCase().replace(/\s+/g, " ").trim();
    const firstLine = seenRules.get(normalized);
    if (firstLine !== undefined) {
      findings.push({
        source: "static",
        severity: "info",
        ruleId: "spec/duplicate-rule",
        file: spec.sourcePath,
        line: rule.line,
        message: `Duplicate rule "${rule.text}" (first defined on line ${firstLine}).`,
        suggestion: "Deduplicate overlapping instructions to keep agent context crisp.",
      });
    } else {
      seenRules.set(normalized, rule.line);
    }
  }

  return findings;
}
