import { sanitizeMultiline, sanitizeText } from "./text-safety.js";

// File names, LLM output and API errors are untrusted and must not drive the
// terminal or inject markup; see text-safety.js.
export { sanitizeMultiline, sanitizeText };

const ANSI = {
  reset: "\x1b[0m",
  bold: "\x1b[1m",
  dim: "\x1b[2m",
  red: "\x1b[31m",
  yellow: "\x1b[33m",
  cyan: "\x1b[36m",
  green: "\x1b[32m",
};

function sanitizeBlock(text) {
  return String(text ?? "")
    .split(/\r?\n/)
    .map(sanitizeText)
    .join("\n");
}

function paint(text, code, enabled) {
  return enabled ? `${code}${text}${ANSI.reset}` : text;
}

function severityLabel(severity, color) {
  switch (severity) {
    case "error":
      return paint("ERROR", ANSI.red + ANSI.bold, color);
    case "warn":
      return paint("WARN ", ANSI.yellow + ANSI.bold, color);
    default:
      return paint("INFO ", ANSI.cyan, color);
  }
}

function formatLocation(finding) {
  if (!finding.file) return "(repo)";
  return finding.line ? `${finding.file}:${finding.line}` : finding.file;
}

export function countSeverities(findings) {
  let errors = 0;
  let warnings = 0;
  let infos = 0;
  for (const f of findings) {
    if (f.severity === "error") errors += 1;
    else if (f.severity === "warn") warnings += 1;
    else infos += 1;
  }
  return { errors, warnings, infos };
}

export function formatTerminalReport(result, options = {}) {
  const color =
    options.color ??
    (Boolean(process.stdout.isTTY) && process.env.NO_COLOR === undefined);

  const counts = countSeverities(result.findings);
  const statusBadge = result.passed
    ? paint("PASS", ANSI.green + ANSI.bold, color)
    : paint("FAIL", ANSI.red + ANSI.bold, color);

  const lines = [];
  lines.push(
    `${paint("agents-ci", ANSI.bold, color)} [${statusBadge}]  spec: ${sanitizeText(result.specPath)}`
  );
  lines.push(
    paint(
      `Files: ${result.filesChecked} | +${result.totalAdditions} -${result.totalDeletions} | Mode: ${
        result.llmUsed ? `static + llm (${sanitizeText(result.model ?? "unknown")})` : "static only"
      }`,
      ANSI.dim,
      color
    )
  );
  lines.push("");

  if (result.findings.length === 0) {
    lines.push(paint("No issues found.", ANSI.green, color));
  } else {
    for (const finding of result.findings) {
      const loc = paint(sanitizeText(formatLocation(finding)), ANSI.bold, color);
      const ruleTag = paint(`[${sanitizeText(finding.ruleId)}]`, ANSI.dim, color);
      lines.push(
        `  ${severityLabel(finding.severity, color)} ${loc} ${ruleTag} ${sanitizeText(finding.message)}`
      );
      if (finding.suggestion) {
        lines.push(paint(`        -> ${sanitizeText(finding.suggestion)}`, ANSI.dim, color));
      }
    }
  }

  lines.push("");
  lines.push(
    `Summary: ${counts.errors} error(s), ${counts.warnings} warning(s), ${counts.infos} info`
  );
  if (result.summary) {
    lines.push(sanitizeBlock(result.summary));
  }

  return lines.join("\n") + "\n";
}

/**
 * Text for a Markdown code span inside a table cell.
 */
function codeSpanText(text) {
  return sanitizeText(text).replace(/`/g, "'").replace(/\|/g, "\\|");
}

/**
 * Escape untrusted text for GitHub-flavored Markdown: no raw HTML, no links or
 * images, no autolinks and no @mentions, whoever wrote the text.
 * @param {unknown} text
 */
export function escapeMarkdownText(text) {
  return sanitizeText(text)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/([\\`*_{}[\]()#!|~])/g, "\\$1")
    .replace(/@/g, "@&#8203;")
    .replace(/:\/\//g, ":&#8203;//")
    .replace(/\bwww\./gi, (m) => `${m.slice(0, 3)}&#8203;.`);
}

export function formatMarkdownReport(result) {
  const counts = countSeverities(result.findings);
  const badge = result.passed ? "PASS" : "FAIL";
  const lines = [];

  lines.push(`## agents-ci Review (${badge})`);
  lines.push("");
  lines.push(`- **Spec:** \`${codeSpanText(result.specPath)}\``);
  lines.push(
    `- **Diff:** ${result.filesChecked} file(s), \`+${result.totalAdditions}\` / \`-${result.totalDeletions}\``
  );
  lines.push(
    `- **Mode:** ${result.llmUsed ? `Static + LLM (\`${codeSpanText(result.model ?? "unknown")}\`)` : "Static checks only"}`
  );
  lines.push(
    `- **Totals:** ${counts.errors} error(s), ${counts.warnings} warning(s), ${counts.infos} info`
  );
  lines.push("");

  if (result.summary) {
    // Also escape what only means something at the start of a line: setext
    // heading underlines (=== / ---), list markers and ordered-list numbers.
    const quoted = String(result.summary)
      .split(/\r?\n/)
      .map((line) =>
        `> ${escapeMarkdownText(line)
          .replace(/^(\s*)([-=+])/, "$1\\$2")
          .replace(/^(\s*\d+)([.)])/, "$1\\$2")}`
      )
      .join("\n");
    lines.push(quoted);
    lines.push("");
  }

  if (result.findings.length === 0) {
    lines.push("All checks passed with no findings.");
  } else {
    lines.push("| Severity | Location | Rule | Message |");
    lines.push("| :--- | :--- | :--- | :--- |");
    for (const f of result.findings) {
      const detail = f.suggestion
        ? `${escapeMarkdownText(f.message)} *(Suggestion: ${escapeMarkdownText(f.suggestion)})*`
        : escapeMarkdownText(f.message);
      lines.push(
        `| **${String(f.severity).toUpperCase()}** | \`${codeSpanText(formatLocation(f))}\` | \`${codeSpanText(f.ruleId)}\` | ${detail} |`
      );
    }
  }

  lines.push("");
  lines.push("---");
  lines.push("*Generated by `agents-ci`.*");

  return lines.join("\n") + "\n";
}

// U+2028 / U+2029 are valid inside JSON strings, but some log viewers and
// older JavaScript parsers treat them as line breaks. Built from code points
// so this file stays plain ASCII.
const JSON_LINE_SEPARATORS_RE = new RegExp(
  `[${String.fromCharCode(0x2028)}${String.fromCharCode(0x2029)}]`,
  "g"
);

/** JSON.stringify, with U+2028 / U+2029 written as escapes (same data). */
function toJson(value) {
  return JSON.stringify(value, null, 2).replace(
    JSON_LINE_SEPARATORS_RE,
    (c) => `\\u${c.charCodeAt(0).toString(16)}`
  );
}

export function formatJsonReport(result) {
  return toJson(result) + "\n";
}

export function formatLintReport(
  specPath,
  findings,
  format = "terminal",
  options = {}
) {
  const counts = countSeverities(findings);
  const passed = counts.errors === 0;

  if (format === "json") {
    return (
      toJson({
        specPath,
        passed,
        errors: counts.errors,
        warnings: counts.warnings,
        infos: counts.infos,
        findings,
      }) + "\n"
    );
  }

  const color =
    options.color ??
    (Boolean(process.stdout.isTTY) && process.env.NO_COLOR === undefined);

  const badge = passed
    ? paint("PASS", ANSI.green + ANSI.bold, color)
    : paint("FAIL", ANSI.red + ANSI.bold, color);

  const lines = [];
  lines.push(`${paint("agents-ci lint", ANSI.bold, color)} [${badge}]  ${sanitizeText(specPath)}`);

  if (findings.length === 0) {
    lines.push(paint("Spec looks clean and ready for coding agents.", ANSI.green, color));
  } else {
    lines.push("");
    for (const f of findings) {
      const loc = paint(sanitizeText(formatLocation(f)), ANSI.bold, color);
      const tag = paint(`[${sanitizeText(f.ruleId)}]`, ANSI.dim, color);
      lines.push(`  ${severityLabel(f.severity, color)} ${loc} ${tag} ${sanitizeText(f.message)}`);
      if (f.suggestion) {
        lines.push(paint(`        -> ${sanitizeText(f.suggestion)}`, ANSI.dim, color));
      }
    }
  }

  return lines.join("\n") + "\n";
}
