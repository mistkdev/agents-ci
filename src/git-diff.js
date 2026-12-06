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
      // Whole code points: a character outside the BMP (with core.quotePath
      // off, git leaves it unescaped) is two UTF-16 units.
      const char = String.fromCodePoint(inner.codePointAt(i));
      bytes.push(...Buffer.from(char, "utf8"));
      i += char.length - 1;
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

const QUOTED_PATH_RE = /^"(?:[^"\\]|\\.)*"/;

/**
 * Decode a path from a diff header line. Git quotes any path containing
 * control characters, quotes or backslashes, so an unquoted path never holds a
 * tab: a tab ends the name (git adds one after names with spaces in "---" and
 * "+++" lines; other diff tools put a timestamp after it). Spaces are part of
 * the name and are kept.
 * @param {string} raw
 * @param {{ prefixed?: boolean }} [options] prefixed (default true): strip the
 *   "a/" or "b/" git adds in "diff --git", "---" and "+++" lines. "rename
 *   from/to" lines have no prefix.
 */
function cleanDiffPath(raw, options = {}) {
  const quoted = raw.match(QUOTED_PATH_RE);
  const value = quoted ? unquoteCPath(quoted[0]) : raw.split("\t", 1)[0];
  if (options.prefixed !== false && (value.startsWith("a/") || value.startsWith("b/"))) {
    return value.slice(2);
  }
  return value;
}

/**
 * Old and new path from "diff --git a/X b/Y". When both names are unquoted and
 * equal (every change except a rename or copy), the line is split exactly in
 * the middle, so names with spaces, including trailing ones, survive.
 */
function parseDiffGitHeader(line) {
  const rest = line.slice("diff --git ".length);
  const n = (rest.length - 5) / 2;
  if (
    Number.isInteger(n) &&
    n > 0 &&
    rest.startsWith("a/") &&
    rest.slice(2 + n, 5 + n) === " b/" &&
    rest.slice(2, 2 + n) === rest.slice(5 + n)
  ) {
    const name = rest.slice(2, 2 + n);
    return [name, name];
  }
  const QUOTED = String.raw`"(?:[^"\\]|\\.)*"`;
  const match =
    rest.match(new RegExp(String.raw`^(${QUOTED}|a\/\S+)\s+(${QUOTED}|b\/\S+)$`)) ??
    rest.match(new RegExp(String.raw`^(${QUOTED})\s+(b\/.+)$`)) ??
    rest.match(new RegExp(String.raw`^(a\/.+?)\s+(${QUOTED})$`)) ??
    rest.match(/^(a\/.+?)\s+(b\/.+)$/);
  return match ? [cleanDiffPath(match[1]), cleanDiffPath(match[2])] : ["", ""];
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
  let fromGitHeader = false;
  let sawHunk = false;

  const newFileEntry = (filePath) => ({
    path: filePath,
    oldPath: undefined,
    status: "modified",
    additions: 0,
    deletions: 0,
    addedLines: [],
    binary: false,
    patch: "",
  });

  const flushCurrent = () => {
    if (current) {
      current.patch = patchLines.join("\n");
      files.push(current);
    }
  };

  for (let index = 0; index < lines.length; index++) {
    const line = lines[index];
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

      const [oldPath, newPath] = parseDiffGitHeader(line);

      current = newFileEntry(newPath || oldPath);
      current.oldPath = oldPath && oldPath !== newPath ? oldPath : undefined;
      fromGitHeader = true;
      sawHunk = false;
      continue;
    }

    // A plain unified diff (diff -u, or a "---"/"+++" pair after the hunks
    // of the previous file) starts a file without a "diff --git" line.
    if (
      line.startsWith("--- ") &&
      (lines[index + 1] ?? "").startsWith("+++ ") &&
      (!current || sawHunk || !fromGitHeader)
    ) {
      flushCurrent();
      inHunk = false;
      newLineNumber = 0;
      patchLines = [line];
      const oldName = cleanDiffPath(line.slice(4));
      current = newFileEntry(oldName);
      if (cleanDiffPath(line.slice(4), { prefixed: false }) === "/dev/null") {
        current.status = "added";
      }
      fromGitHeader = false;
      sawHunk = false;
      continue;
    }

    if (!current) {
      continue;
    }

    const hunkMatch = line.match(
      /^@@\s+-\d+(?:,(\d+))?\s+\+(\d+)(?:,(\d+))?\s+@@/
    );
    if (hunkMatch) {
      sawHunk = true;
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
      current.oldPath = cleanDiffPath(line.slice("rename from ".length), { prefixed: false });
    } else if (line.startsWith("rename to ")) {
      current.status = "renamed";
      current.path = cleanDiffPath(line.slice("rename to ".length), { prefixed: false });
    } else if (line.startsWith("copy from ")) {
      // A copy adds a file; its source is unchanged and must not count as
      // changed (e.g. for require-change).
      current.status = "added";
      current.oldPath = undefined;
    } else if (line.startsWith("copy to ")) {
      current.status = "added";
      current.oldPath = undefined;
      current.path = cleanDiffPath(line.slice("copy to ".length), { prefixed: false });
    } else if (line.startsWith("+++ ")) {
      const target = line.slice(4);
      if (cleanDiffPath(target, { prefixed: false }) !== "/dev/null") {
        current.path = cleanDiffPath(target);
      } else if (!fromGitHeader) {
        current.status = "deleted";
      }
    } else if (/^Binary files .* differ$/.test(line) || line === "GIT binary patch") {
      current.binary = true;
    }
  }

  flushCurrent();

  // Never pass a diff we could not read: that would look like "no changes".
  if (files.length === 0 && /^(?:@@ |Binary files |GIT binary patch)/m.test(rawDiff)) {
    throw new Error(
      "Could not parse the diff: it has hunks but no file headers (expected \"diff --git\" or \"---\"/\"+++\" lines)."
    );
  }
  return files;
}

function runGit(args, cwd, input, env) {
  try {
    return execFileSync("git", args, {
      cwd,
      env: env ? { ...process.env, ...env } : undefined,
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
  "-c", "diff.ignoreSubmodules=none",
  "-c", "diff.submodule=short",
  "-c", "diff.interHunkContext=0",
  // Renames, never copies: a copied file's source is unchanged.
  "-c", "diff.renames=true",
  // A global attributes file could mark files binary and hide their content.
  // .git/info/attributes cannot be overridden: keep it clean on CI runners.
  "-c", "core.attributesFile=/dev/null",
];
// Skip the system-wide gitattributes file too.
const SAFE_ENV = { GIT_ATTR_NOSYSTEM: "1" };
const SAFE_DIFF_ARGS = [
  "--no-color",
  "--no-ext-diff",
  "--no-textconv",
  "--src-prefix=a/",
  "--dst-prefix=b/",
  "--unified=3",
  "--submodule=short",
  "--ignore-submodules=none",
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
      cwd,
      undefined,
      SAFE_ENV
    );
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    if (/unknown option/i.test(message) && /attr-source/.test(message)) {
      // Binary content then arrives as text and cannot be told apart
      // reliably, so the CLI sends nothing to an LLM on such git
      // (gitHasAttrSource).
      return runGit(
        [...SAFE_CONFIG, "diff", "--text", ...SAFE_DIFF_ARGS, ...extraArgs],
        cwd,
        undefined,
        SAFE_ENV
      );
    }
    throw err;
  }
}

/**
 * True when git supports --attr-source (git >= 2.40). Older git diffs with
 * --text instead, so binary files arrive as text and cannot be told apart
 * reliably: the CLI then does not upload the diff to an LLM.
 * @param {string} [cwd]
 */
export function gitHasAttrSource(cwd) {
  const version = runGit(["--version"], cwd).match(/(\d+)\.(\d+)/);
  if (!version) return false;
  const [major, minor] = [Number(version[1]), Number(version[2])];
  return major > 2 || (major === 2 && minor >= 40);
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
