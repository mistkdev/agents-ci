import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { parseUnifiedDiff, readGitDiff } from "../src/git-diff.js";

test("parseUnifiedDiff parses added, modified, deleted, and renamed files with exact line numbers", () => {
  const rawDiff = [
    "diff --git a/src/new.js b/src/new.js",
    "new file mode 100644",
    "--- /dev/null",
    "+++ b/src/new.js",
    "@@ -0,0 +1,3 @@",
    "+export const a = 1;",
    "+export const b = 2;",
    "+export const c = a + b;",
    "diff --git a/src/app.js b/src/app.js",
    "--- a/src/app.js",
    "+++ b/src/app.js",
    "@@ -10,4 +10,5 @@",
    " const x = 1;",
    "-const y = 2;",
    "+const y = 3;",
    "+const z = x + y;",
    " export { x, y };",
    "diff --git a/old.txt b/old.txt",
    "deleted file mode 100644",
    "--- a/old.txt",
    "+++ /dev/null",
    "@@ -1 +0,0 @@",
    "-legacy",
    "diff --git a/a.js b/b.js",
    "similarity index 100%",
    "rename from a.js",
    "rename to b.js",
  ].join("\n");

  const files = parseUnifiedDiff(rawDiff);
  assert.equal(files.length, 4);

  assert.equal(files[0].path, "src/new.js");
  assert.equal(files[0].status, "added");
  assert.equal(files[0].additions, 3);
  assert.equal(files[0].deletions, 0);
  assert.equal(files[0].addedLines[2].lineNumber, 3);
  assert.equal(files[0].addedLines[2].content, "export const c = a + b;");

  assert.equal(files[1].path, "src/app.js");
  assert.equal(files[1].status, "modified");
  assert.equal(files[1].additions, 2);
  assert.equal(files[1].deletions, 1);
  assert.equal(files[1].addedLines[0].lineNumber, 11);
  assert.equal(files[1].addedLines[1].lineNumber, 12);

  assert.equal(files[2].path, "old.txt");
  assert.equal(files[2].status, "deleted");
  assert.equal(files[2].deletions, 1);

  assert.equal(files[3].status, "renamed");
  assert.equal(files[3].oldPath, "a.js");
  assert.equal(files[3].path, "b.js");
});

test("readGitDiff reads unstaged and staged changes from a real git repo", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "agents-ci-git-"));
  try {
    execFileSync("git", ["init"], { cwd: tmpDir, stdio: "ignore" });
    execFileSync("git", ["config", "user.email", "test@example.com"], {
      cwd: tmpDir,
      stdio: "ignore",
    });
    execFileSync("git", ["config", "user.name", "Test User"], {
      cwd: tmpDir,
      stdio: "ignore",
    });

    const target = path.join(tmpDir, "hello.js");
    fs.writeFileSync(target, "export const v = 1;\n", "utf8");
    execFileSync("git", ["add", "hello.js"], { cwd: tmpDir, stdio: "ignore" });
    execFileSync("git", ["commit", "-m", "init"], { cwd: tmpDir, stdio: "ignore" });

    fs.writeFileSync(target, "export const v = 2;\n", "utf8");
    const unstaged = readGitDiff({ cwd: tmpDir });
    const parsed = parseUnifiedDiff(unstaged);
    assert.equal(parsed.length, 1);
    assert.equal(parsed[0].path, "hello.js");
    assert.equal(parsed[0].addedLines[0].content, "export const v = 2;");

    execFileSync("git", ["add", "hello.js"], { cwd: tmpDir, stdio: "ignore" });
    const staged = readGitDiff({ cwd: tmpDir, staged: true });
    assert.ok(staged.includes("+export const v = 2;"));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("readGitDiff rejects flag-like or whitespace base refs to prevent git option injection", () => {
  assert.throws(
    () => readGitDiff({ base: "--output=/tmp/evil" }),
    /Invalid git base ref/
  );
  assert.throws(
    () => readGitDiff({ base: "main --stat" }),
    /Invalid git base ref/
  );
});
