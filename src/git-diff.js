import { execFileSync } from "node:child_process";
import fs from "node:fs";

function cleanDiffPath(raw) {
  const trimmed = raw.trim().replace(/^"|"$/g, "");
  if (trimmed.startsWith("a/") || trimmed.startsWith("b/")) {
    return trimmed.slice(2);
  }
  return trimmed;
}

export function parseUnifiedDiff(rawDiff) {
  if (!rawDiff.trim()) {
    return [];
  }

  const lines = rawDiff.split(/\r?\n/);
  const files = [];

  let current = null;
  let patchLines = [];
  let newLineNumber = 0;
  let inHunk = false;

  const flushCurrent = () => {
    if (current) {
      current.patch = patchLines.join("\n");
      files.push(current);
    }
  };

  for (const line of lines) {
    if (line.startsWith("diff --git ")) {
      flushCurrent();
      inHunk = false;
      newLineNumber = 0;
      patchLines = [line];

      const match = line.match(/^diff --git\s+("?a\/.+?"?)\s+("?b\/.+?"?)$/);
      const oldPath = match ? cleanDiffPath(match[1]) : "";
      const newPath = match ? cleanDiffPath(match[2]) : "";

      current = {
        path: newPath || oldPath,
        oldPath: oldPath && oldPath !== newPath ? oldPath : undefined,
        status: "modified",
        additions: 0,
        deletions: 0,
        addedLines: [],
        patch: "",
      };
      continue;
    }

    if (!current) {
      continue;
    }

    patchLines.push(line);

    if (!inHunk) {
      if (line.startsWith("new file mode ")) {
        current.status = "added";
        continue;
      }
      if (line.startsWith("deleted file mode ")) {
        current.status = "deleted";
        continue;
      }
      if (line.startsWith("rename from ")) {
        current.status = "renamed";
        current.oldPath = line.slice("rename from ".length).trim();
        continue;
      }
      if (line.startsWith("rename to ")) {
        current.status = "renamed";
        current.path = line.slice("rename to ".length).trim();
        continue;
      }
      if (line.startsWith("+++ ")) {
        const target = line.slice(4).trim();
        if (target !== "/dev/null") {
          current.path = cleanDiffPath(target);
        }
        continue;
      }
    }

    const hunkMatch = line.match(/^@@\s+-\d+(?:,\d+)?\s+\+(\d+)(?:,\d+)?\s+@@/);
    if (hunkMatch) {
      inHunk = true;
      newLineNumber = Number.parseInt(hunkMatch[1], 10);
      continue;
    }

    if (!inHunk) {
      continue;
    }

    if (line.startsWith("+") && !line.startsWith("+++")) {
      current.additions += 1;
      current.addedLines.push({
        lineNumber: newLineNumber,
        content: line.slice(1),
      });
      newLineNumber += 1;
    } else if (line.startsWith("-") && !line.startsWith("---")) {
      current.deletions += 1;
    } else if (line.startsWith(" ")) {
      newLineNumber += 1;
    }
  }

  flushCurrent();
  return files;
}

function runGit(args, cwd) {
  try {
    return execFileSync("git", args, {
      cwd,
      encoding: "utf8",
      maxBuffer: 20 * 1024 * 1024,
      stdio: ["ignore", "pipe", "pipe"],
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

export function readGitDiff(options = {}) {
  if (options.diffFile) {
    if (!fs.existsSync(options.diffFile)) {
      throw new Error(`Diff file not found: "${options.diffFile}"`);
    }
    return fs.readFileSync(options.diffFile, "utf8");
  }

  if (options.base) {
    const baseRef = options.base.trim();
    if (!baseRef || baseRef.startsWith("-") || /[\s\0]/.test(baseRef)) {
      throw new Error(
        `Invalid git base ref "${options.base}": must be a single non-empty ref not starting with "-".`
      );
    }
    return runGit(["diff", "--unified=3", `${baseRef}...HEAD`, "--"], options.cwd);
  }

  if (options.staged) {
    return runGit(["diff", "--cached", "--unified=3"], options.cwd);
  }

  const workingTree = runGit(["diff", "--unified=3"], options.cwd);
  if (workingTree.trim().length > 0) {
    return workingTree;
  }

  return runGit(["diff", "--cached", "--unified=3"], options.cwd);
}
