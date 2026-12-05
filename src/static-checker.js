import path from "node:path";

function escapeRegexChar(char) {
  return char.replace(/[.+^${}()|[\]\\]/g, "\\$&");
}

function globToRegExp(glob) {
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
  return new RegExp(regexStr);
}

export function matchGlob(filePath, pattern) {
  const normalizedPath = filePath.replace(/\\/g, "/").replace(/^\.\//, "");
  const normalizedPattern = pattern.replace(/\\/g, "/").replace(/^\.\//, "");

  if (normalizedPattern === "*" || normalizedPattern === "**/*") {
    return true;
  }

  const re = globToRegExp(normalizedPattern);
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

const PLACEHOLDER_MARKER_RE = /(?:YOUR_|EXAMPLE|DUMMY|PLACEHOLDER|TEST[-_]?KEY|<your)/i;

const BUILTIN_SECRET_PATTERNS = [
  { label: "xAI API key", regex: /\bxai-[A-Za-z0-9_-]{20,}\b/ },
  { label: "OpenAI-style API key", regex: /\bsk-[A-Za-z0-9_-]{20,}\b/ },
  { label: "GitHub personal access token", regex: /\bghp_[A-Za-z0-9]{20,}\b/ },
  {
    label: "Private key header",
    regex: /-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/,
  },
];

const BUILTIN_SENSITIVE_FILE_GLOBS = [".env", ".env.local", "*.pem", "*.key"];
const ALLOWED_ENV_TEMPLATES = new Set([".env.example", ".env.sample", ".env.template"]);
const CONFLICT_MARKER_RE = /^(?:<{7}(?:\s|$)|={7}$|>{7}(?:\s|$))/;

export function runStaticChecks(spec, files, options = {}) {
  const findings = [];
  const enableBuiltins = options.builtins ?? true;

  if (enableBuiltins) {
    for (const file of files) {
      if (file.status === "deleted") continue;
      const base = path.posix.basename(file.path.replace(/\\/g, "/"));

      if (
        !ALLOWED_ENV_TEMPLATES.has(base) &&
        BUILTIN_SENSITIVE_FILE_GLOBS.some((glob) => matchGlob(file.path, glob))
      ) {
        findings.push({
          source: "static",
          severity: "error",
          ruleId: "builtin/sensitive-file",
          file: file.path,
          message: `Sensitive file "${file.path}" should not be committed.`,
          suggestion: "Remove it from the commit and add it to .gitignore.",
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

        if (!PLACEHOLDER_MARKER_RE.test(added.content)) {
          for (const secret of BUILTIN_SECRET_PATTERNS) {
            if (secret.regex.test(added.content)) {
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
              break;
            }
          }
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
          if (!matchesFile) continue;

          for (const added of file.addedLines) {
            re.lastIndex = 0;
            if (re.test(added.content)) {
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
          }
        }
        break;
      }

      case "forbid-file": {
        for (const file of files) {
          if (file.status === "deleted") continue;
          if (directive.globs.some((glob) => matchGlob(file.path, glob))) {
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
