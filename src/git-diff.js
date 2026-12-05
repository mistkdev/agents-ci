import { execFileSync } from "node:child_process";
import fs from "node:fs";

const C_ESCAPES = {
  a: 7,
  b: 8,
  t: 9,
  n: 10,
  v: 11,
  f: 12,
  r: 13,
  '"': 34,
  "\\": 92,
};

/**
 * Decode a git C-style quoted path ("a/\346\226\207.txt") into UTF-8.
 */
function unquoteCPath(quoted) {
  const inner = quoted.slice(1, -1);
  const bytes = [];
  for (let i = 0; i < inner.length; i++) {
    const ch = inner[i];
    if (ch !== "\\") {
      bytes.push(...Buffer.from(ch, "utf8"));
      continue;
    }
    const next = inner[i + 1];
    if (next !== undefined && /[0-7]/.test(next)) {
      const oct = inner.slice(i + 1, i + 4).match(/^[0-7]{1,3}/)[0];
      bytes.push(Number.parseInt(oct, 8) & 0xff);
      i += oct.length;
    } else if (next !== undefined && next in C_ESCAPES) {
      bytes.push(C_ESCAPES[next]);
      i += 1;
    } else {
      bytes.push(92);
    }
  }
  return Buffer.from(bytes).toString("utf8");
}

function cleanDiffPath(raw) {
  let trimmed = raw.trim();
  if (trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')) {
    trimmed = unquoteCPath(trimmed);
  }
  if (trimmed.startsWith("a/") || trimmed.startsWith("b/")) {
    return trimmed.slice(2);
  }
  return trimmed;
}

/**
 * Parse `git diff` output. Hunk bodies are read by the line counts in each
 * `@@` header, so an added line whose content starts with "++" (diff line
 * "+++...") or a removed line starting with "--" is still classified correctly.
 */
export function parseUnifiedDiff(rawDiff) {
  if (!rawDiff.trim()) {
    return [];
  }

  const lines = rawDiff.split(/\r?\n/);
  const files = [];

  let current = null;
  let patchLines = [];
  let newLineNumber = 0;
  let oldRemaining = 0;
  let newRemaining = 0;
  let inHunk = false;

  const flushCurrent = () => {
    if (current) {
      current.patch = patchLines.join("\n");
      files.push(current);
    }
  };

  for (const line of lines) {
    if (inHunk) {
      const marker = line[0];
      if (marker === "+") {
        patchLines.push(line);
        current.additions += 1;
        current.addedLines.push({
          lineNumber: newLineNumber,
          content: line.slice(1),
        });
        newLineNumber += 1;
        newRemaining -= 1;
      } else if (marker === "-") {
        patchLines.push(line);
        current.deletions += 1;
        oldRemaining -= 1;
      } else if (marker === " " || line === "") {
        // "" is a blank context line written with diff.suppressBlankEmpty
        patchLines.push(line);
        newLineNumber += 1;
        oldRemaining -= 1;
        newRemaining -= 1;
      } else if (marker === "\\") {
        // "\ No newline at end of file"
        patchLines.push(line);
        continue;
      } else {
        // Malformed or truncated hunk: fall through to header handling.
        inHunk = false;
      }

      if (inHunk) {
        if (oldRemaining <= 0 && newRemaining <= 0) {
          inHunk = false;
        }
        continue;
      }
    }

    if (line.startsWith("diff --git ")) {
      flushCurrent();
      inHunk = false;
      newLineNumber = 0;
      patchLines = [line];

      const match = line.match(/^diff --git\s+("(?:[^"\\]|\\.)*"|a\/\S+)\s+("(?:[^"\\]|\\.)*"|b\/\S+)$/)
        ?? line.match(/^diff --git\s+(a\/.+?)\s+(b\/.+)$/);
      const oldPath = match ? cleanDiffPath(match[1]) : "";
      const newPath = match ? cleanDiffPath(match[2]) : "";

      current = {
        path: newPath || oldPath,
        oldPath: oldPath && oldPath !== newPath ? oldPath : undefined,
        status: "modified",
        additions: 0,
        deletions: 0,
        addedLines: [],
        binary: false,
        patch: "",
      };
      continue;
    }

    if (!current) {
      continue;
    }

    const hunkMatch = line.match(
      /^@@\s+-\d+(?:,(\d+))?\s+\+(\d+)(?:,(\d+))?\s+@@/
    );
    if (hunkMatch) {
      patchLines.push(line);
      oldRemaining = hunkMatch[1] === undefined ? 1 : Number.parseInt(hunkMatch[1], 10);
      newLineNumber = Number.parseInt(hunkMatch[2], 10);
      newRemaining = hunkMatch[3] === undefined ? 1 : Number.parseInt(hunkMatch[3], 10);
      inHunk = oldRemaining > 0 || newRemaining > 0;
      continue;
    }

    patchLines.push(line);

    if (line.startsWith("new file mode ")) {
      current.status = "added";
    } else if (line.startsWith("deleted file mode ")) {
      current.status = "deleted";
    } else if (line.startsWith("rename from ")) {
      current.status = "renamed";
      current.oldPath = cleanDiffPath(line.slice("rename from ".length));
    } else if (line.startsWith("rename to ")) {
      current.status = "renamed";
      current.path = cleanDiffPath(line.slice("rename to ".length));
    } else if (line.startsWith("+++ ")) {
      const target = line.slice(4).trim();
      if (target !== "/dev/null") {
        current.path = cleanDiffPath(target);
      }
    } else if (/^Binary files .* differ$/.test(line) || line === "GIT binary patch") {
      current.binary = true;
    }
  }

  flushCurrent();
  return files;
}

function runGit(args, cwd, input) {
  try {
    return execFileSync("git", args, {
      cwd,
      encoding: "utf8",
      maxBuffer: 20 * 1024 * 1024,
      input,
      stdio: [input === undefined ? "ignore" : "pipe", "pipe", "pipe"],
    });
  } catch (err) {
    const stderr =
      err && typeof err === "object" && "stderr" in err
        ? String(err.stderr ?? "").trim()
        : "";
    throw new Error(
      `Failed to run "git ${args.join(" ")}": ${stderr || (err instanceof Error ? err.message : String(err))}`
    );
  }
}

/**
 * Reject refs that git could read as an option or that contain whitespace.
 */
export function assertSafeRef(ref, label = "git ref") {
  const value = typeof ref === "string" ? ref.trim() : "";
  if (!value || value.startsWith("-") || /[\s\0]/.test(value)) {
    throw new Error(
      `Invalid ${label} "${ref}": must be a single non-empty ref not starting with "-".`
    );
  }
  return value;
}

// User or repository git config must not change the diff format we parse.
const SAFE_CONFIG = [
  "-c", "diff.suppressBlankEmpty=false",
  "-c", "diff.noprefix=false",
  "-c", "diff.mnemonicPrefix=false",
  "-c", "diff.relative=false",
  "-c", "core.quotePath=true",
];
const SAFE_DIFF_ARGS = [
  "--no-color",
  "--no-ext-diff",
  "--no-textconv",
  "--src-prefix=a/",
  "--dst-prefix=b/",
  "--unified=3",
];

/**
 * Run `git diff` so that a `.gitattributes` file inside the reviewed change
 * cannot hide content (e.g. `*.js -diff`, `binary`, or a custom diff driver).
 * Attributes are read from the empty tree (git >= 2.40); older git falls back
 * to `--text`.
 */
function gitDiff(extraArgs, cwd) {
  const emptyTree = runGit(["hash-object", "-t", "tree", "--stdin"], cwd, "").trim();
  try {
    return runGit(
      [...SAFE_CONFIG, `--attr-source=${emptyTree}`, "diff", ...SAFE_DIFF_ARGS, ...extraArgs],
      cwd
    );
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    if (/unknown option/i.test(message) && /attr-source/.test(message)) {
      return runGit([...SAFE_CONFIG, "diff", "--text", ...SAFE_DIFF_ARGS, ...extraArgs], cwd);
    }
    throw err;
  }
}

export function readGitDiff(options = {}) {
  if (options.diffFile) {
    if (!fs.existsSync(options.diffFile)) {
      throw new Error(`Diff file not found: "${options.diffFile}"`);
    }
    return fs.readFileSync(options.diffFile, "utf8");
  }

  if (options.base !== undefined) {
    const baseRef = assertSafeRef(options.base, "git base ref");
    return gitDiff([`${baseRef}...HEAD`, "--"], options.cwd);
  }

  if (options.staged) {
    return gitDiff(["--cached"], options.cwd);
  }

  const workingTree = gitDiff([], options.cwd);
  if (workingTree.trim().length > 0) {
    return workingTree;
  }

  return gitDiff(["--cached"], options.cwd);
}

/**
 * Read a file as it exists at `ref`. `filePath` is relative to `cwd`.
 * Returns null when the file does not exist at that ref.
 */
export function readGitFileAtRef(ref, filePath, cwd) {
  const safeRef = assertSafeRef(ref, "spec ref");
  const relative = String(filePath).replace(/\\/g, "/").replace(/^\.\//, "");
  if (!relative || relative.startsWith("/") || /^[A-Za-z]:/.test(relative)) {
    throw new Error(
      `Spec path "${filePath}" must be relative to the repository when reading it from a git ref.`
    );
  }
  const object = `${safeRef}:./${relative}`;
  try {
    runGit(["cat-file", "-e", object], cwd);
  } catch {
    // Distinguish "missing file" from "bad ref".
    runGit(["rev-parse", "--verify", "--quiet", `${safeRef}^{commit}`], cwd);
    return null;
  }
  return runGit(["cat-file", "blob", object], cwd);
}
