import path from "node:path";
import vm from "node:vm";
import { findSecret } from "./secrets.js";

function escapeRegexChar(char) {
  return char.replace(/[.+^${}()|[\]\\]/g, "\\$&");
}

function globToRegExp(glob, nocase = false) {
  const normalized = glob.replace(/\\/g, "/");
  let regexStr = "^";

  for (let i = 0; i < normalized.length; i++) {
    const ch = normalized[i];
    if (ch === "*") {
      if (normalized[i + 1] === "*") {
        if (normalized[i + 2] === "/") {
          regexStr += "(?:.*/)?";
          i += 2;
        } else {
          regexStr += ".*";
          i += 1;
        }
      } else {
        regexStr += "[^/]*";
      }
    } else if (ch === "?") {
      regexStr += "[^/]";
    } else {
      regexStr += escapeRegexChar(ch);
    }
  }

  regexStr += "$";
  return new RegExp(regexStr, nocase ? "i" : "");
}

/**
 * @param {string} filePath
 * @param {string} pattern
 * @param {{ nocase?: boolean }} [options]
 */
export function matchGlob(filePath, pattern, options = {}) {
  const normalizedPath = filePath.replace(/\\/g, "/").replace(/^\.\//, "");
  const normalizedPattern = pattern.replace(/\\/g, "/").replace(/^\.\//, "");

  if (normalizedPattern === "*" || normalizedPattern === "**/*") {
    return true;
  }

  const re = globToRegExp(normalizedPattern, Boolean(options.nocase));
  if (re.test(normalizedPath)) {
    return true;
  }

  if (!normalizedPattern.includes("/")) {
    const base = path.posix.basename(normalizedPath);
    if (re.test(base)) {
      return true;
    }
  }

  return false;
}

// Matched case-insensitively: on Windows and macOS ".ENV" is the same file as ".env".
export const BUILTIN_SENSITIVE_FILE_GLOBS = [
  ".env",
  ".env.*",
  "*.pem",
  "*.key",
  "*.p12",
  "*.pfx",
  "*.jks",
  "*.keystore",
  "*.ppk",
  "id_rsa",
  "id_dsa",
  "id_ecdsa",
  "id_ed25519",
  ".netrc",
  ".pypirc",
];
const ALLOWED_ENV_TEMPLATES = new Set([
  ".env.example",
  ".env.sample",
  ".env.template",
  ".env.dist",
]);
const CONFLICT_MARKER_RE = /^(?:<{7}(?:\s|$)|={7}$|>{7}(?:\s|$))/;

// Extensions that should always diff as text. If git reports one of these as
// binary (e.g. a NUL byte was planted), its content was not scanned.
const TEXT_LIKE_EXTENSIONS = new Set([
  "js", "mjs", "cjs", "jsx", "ts", "tsx", "py", "rb", "go", "rs", "java", "kt",
  "c", "h", "cc", "cpp", "hpp", "cs", "php", "sh", "bash", "zsh", "ps1", "sql",
  "json", "yml", "yaml", "toml", "ini", "cfg", "conf", "properties", "xml",
  "html", "css", "md", "txt", "env", "tf",
]);

export const DEFAULT_REGEX_TIMEOUT_MS = 1000;

function isBuiltinSensitive(filePath) {
  const base = path.posix.basename(filePath.replace(/\\/g, "/")).toLowerCase();
  if (ALLOWED_ENV_TEMPLATES.has(base)) return false;
  return BUILTIN_SENSITIVE_FILE_GLOBS.some((glob) =>
    matchGlob(filePath, glob, { nocase: true })
  );
}

/**
 * True when a file must never be committed or sent to an LLM:
 * a built-in sensitive file, or one matched by a `forbid-file` directive.
 * @param {string} filePath
 * @param {{ directives?: Array<{ kind: string, globs?: string[] }> }} [spec]
 */
export function isSensitiveFile(filePath, spec) {
  if (isBuiltinSensitive(filePath)) return true;
  const directives = spec?.directives ?? [];
  return directives.some(
    (d) =>
      d.kind === "forbid-file" &&
      (d.globs ?? []).some((glob) => matchGlob(filePath, glob, { nocase: true }))
  );
}

function isTextLike(filePath) {
  const base = path.posix.basename(filePath.replace(/\\/g, "/")).toLowerCase();
  if (base.startsWith(".env")) return true;
  const dot = base.lastIndexOf(".");
  return dot > 0 && TEXT_LIKE_EXTENSIONS.has(base.slice(dot + 1));
}

function normalizeRepoPath(p) {
  return String(p ?? "").replace(/\\/g, "/").replace(/^\.\//, "");
}

/**
 * Run a user-supplied regex over lines inside a vm with a time limit, so a
 * catastrophic-backtracking pattern in AGENTS.md cannot hang CI.
 * Returns an array of booleans, or null when the time limit was hit.
 */
function testLinesWithTimeout(re, lines, timeoutMs) {
  const context = vm.createContext({ re, lines, hits: null });
  try {
    vm.runInContext(
      "hits = lines.map((l) => { re.lastIndex = 0; return re.test(l); })",
      context,
      { timeout: timeoutMs }
    );
  } catch (err) {
    if (err && err.code === "ERR_SCRIPT_EXECUTION_TIMEOUT") return null;
    throw err;
  }
  return Array.from(context.hits);
}

/**
 * @param {import("../types/index.js").AgentsSpec} spec
 * @param {import("../types/index.js").DiffFile[]} files
 * @param {{ builtins?: boolean, regexTimeoutMs?: number }} [options]
 */
export function runStaticChecks(spec, files, options = {}) {
  const findings = [];
  const enableBuiltins = options.builtins ?? true;
  const regexTimeoutMs = options.regexTimeoutMs ?? DEFAULT_REGEX_TIMEOUT_MS;

  if (enableBuiltins) {
    const specPath = normalizeRepoPath(spec.sourcePath);
    if (spec.refFallback) {
      findings.push({
        source: "static",
        severity: "warn",
        ruleId: "builtin/spec-untrusted",
        file: specPath,
        message: `"${specPath}" does not exist at "${spec.refFallback}", so the copy from this change was used. Its rules can be edited by the same change they are checking.`,
        suggestion: `Merge an ${specPath} into "${spec.refFallback}" first so reviews use the trusted version.`,
      });
    }

    for (const file of files) {
      const filePath = normalizeRepoPath(file.path);

      if (filePath === specPath || normalizeRepoPath(file.oldPath) === specPath) {
        findings.push({
          source: "static",
          severity: spec.sourceRef ? "info" : "warn",
          ruleId: "builtin/spec-modified",
          file: file.path,
          message: spec.sourceRef
            ? `This change edits "${specPath}". This review used the version from "${spec.sourceRef}"; the edits apply after merge.`
            : `This change edits "${specPath}", and this review used the edited copy. A change can relax the rules it is checked against.`,
          suggestion: spec.sourceRef
            ? "Have a maintainer review the AGENTS.md edits."
            : "Load the spec from the base branch (--spec-ref <base>, or spec-from-base in the GitHub Action).",
        });
      }

      if (file.status === "deleted") continue;

      if (isBuiltinSensitive(file.path)) {
        findings.push({
          source: "static",
          severity: "error",
          ruleId: "builtin/sensitive-file",
          file: file.path,
          message: `Sensitive file "${file.path}" should not be committed.`,
          suggestion: "Remove it from the commit and add it to .gitignore.",
        });
      }

      if (file.binary) {
        const textLike = isTextLike(file.path);
        findings.push({
          source: "static",
          severity: textLike ? "warn" : "info",
          ruleId: "builtin/unscanned-binary",
          file: file.path,
          message: textLike
            ? `"${file.path}" should be text but git treats its content as binary (for example a NUL byte), so it was not scanned.`
            : `Binary file "${file.path}" was not scanned for secrets.`,
          suggestion: textLike
            ? "Check the file for hidden content and save it as plain UTF-8 text."
            : "Make sure the binary does not embed credentials.",
        });
      }

      for (const added of file.addedLines) {
        if (CONFLICT_MARKER_RE.test(added.content.trim())) {
          findings.push({
            source: "static",
            severity: "error",
            ruleId: "builtin/conflict-marker",
            file: file.path,
            line: added.lineNumber,
            message: "Unresolved Git merge conflict marker found.",
            suggestion: "Resolve the merge conflict before committing.",
          });
        }

        const secret = findSecret(added.content);
        if (secret) {
          findings.push({
            source: "static",
            severity: "error",
            ruleId: "builtin/secret-leak",
            file: file.path,
            line: added.lineNumber,
            message: `Possible ${secret.label} detected in added code.`,
            suggestion:
              "Move credentials to environment variables and rotate the secret if it was exposed.",
          });
        }
      }
    }
  }

  const totalChangedLines = files.reduce(
    (sum, f) => sum + f.additions + f.deletions,
    0
  );

  for (const directive of spec.directives) {
    switch (directive.kind) {
      case "forbid": {
        const re = new RegExp(directive.regex, directive.flags);
        for (const file of files) {
          if (file.status === "deleted") continue;
          const matchesFile = directive.globs.some((glob) =>
            matchGlob(file.path, glob)
          );
          if (!matchesFile || file.addedLines.length === 0) continue;

          const hits = testLinesWithTimeout(
            re,
            file.addedLines.map((added) => added.content),
            regexTimeoutMs
          );
          if (hits === null) {
            findings.push({
              source: "static",
              severity: "error",
              ruleId: "directive/forbid-timeout",
              file: file.path,
              message: `Forbidden pattern /${directive.regex}/${directive.flags} from ${spec.sourcePath}:${directive.line} took longer than ${regexTimeoutMs} ms, so "${file.path}" was not fully checked.`,
              suggestion:
                "Simplify the regex in AGENTS.md (avoid nested quantifiers such as (a+)+).",
            });
            continue;
          }

          file.addedLines.forEach((added, idx) => {
            if (hits[idx]) {
              findings.push({
                source: "static",
                severity: directive.severity,
                ruleId: "directive/forbid",
                file: file.path,
                line: added.lineNumber,
                message: `Matched forbidden pattern /${directive.regex}/${directive.flags} from ${spec.sourcePath}:${directive.line}.`,
                suggestion:
                  "Remove or replace the disallowed pattern to comply with AGENTS.md.",
              });
            }
          });
        }
        break;
      }

      case "forbid-file": {
        for (const file of files) {
          if (file.status === "deleted") continue;
          if (
            directive.globs.some((glob) =>
              matchGlob(file.path, glob, { nocase: true })
            )
          ) {
            findings.push({
              source: "static",
              severity: directive.severity,
              ruleId: "directive/forbid-file",
              file: file.path,
              message: `File "${file.path}" matches forbidden file rule (${directive.globs.join(", ")}) from ${spec.sourcePath}:${directive.line}.`,
              suggestion: "Exclude this file from your change set.",
            });
          }
        }
        break;
      }

      case "max-diff-lines": {
        if (totalChangedLines > directive.maxLines) {
          findings.push({
            source: "static",
            severity: directive.severity,
            ruleId: "directive/max-diff-lines",
            message: `Diff has ${totalChangedLines} changed lines, exceeding the limit of ${directive.maxLines} (${spec.sourcePath}:${directive.line}).`,
            suggestion:
              "Consider splitting this change into smaller, focused commits or PRs.",
          });
        }
        break;
      }

      case "require-test-for": {
        const normalizedSrc = directive.sourcePrefix.replace(/\\/g, "/");
        const normalizedTest = directive.testPrefix.replace(/\\/g, "/");

        const touchedSource = files.some(
          (f) =>
            f.status !== "deleted" &&
            f.path.replace(/\\/g, "/").startsWith(normalizedSrc)
        );
        const touchedTest = files.some((f) =>
          f.path.replace(/\\/g, "/").startsWith(normalizedTest)
        );

        if (touchedSource && !touchedTest) {
          findings.push({
            source: "static",
            severity: directive.severity,
            ruleId: "directive/require-test-for",
            message: `Changes under "${normalizedSrc}" have no corresponding test changes under "${normalizedTest}" (${spec.sourcePath}:${directive.line}).`,
            suggestion: `Add or update tests under "${normalizedTest}" covering your changes.`,
          });
        }
        break;
      }
    }
  }

  return findings;
}
