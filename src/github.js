import fs from "node:fs";
import { readTextLimited } from "./http.js";
import { UNSAFE_CHARS_RE } from "./text-safety.js";

/** First line of every comment agents-ci posts; used to find it again. */
export const REPORT_MARKER = "<!-- agents-ci-report -->";

/** The account GITHUB_TOKEN posts as in GitHub Actions. */
export const DEFAULT_COMMENT_AUTHOR = "github-actions[bot]";

const MAX_COMMENT_CHARS = 65000; // GitHub rejects bodies over 65536 characters
const TRUNCATION_NOTE = "\n\n*(Report truncated; see the workflow log for the full report.)*";
// Up to 1000 comments are searched for the earlier report (20 pages of 50).
const PER_PAGE = 50;
const MAX_PAGES = 20;
// A page of 50 comments of up to 65536 characters each, JSON-escaped, stays
// well below this.
const MAX_RESPONSE_BYTES = 32 * 1024 * 1024;
const REPO_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;

/**
 * Pull request number from a GitHub Actions event payload.
 * @param {string | undefined} eventPath
 */
export function readEventPullNumber(eventPath) {
  if (!eventPath) {
    throw new Error("GITHUB_EVENT_PATH is not set; pass --pr <number>.");
  }
  const event = JSON.parse(fs.readFileSync(eventPath, "utf8"));
  const number =
    event?.pull_request?.number ??
    (event?.issue?.pull_request ? event.issue.number : undefined);
  if (!Number.isInteger(number) || number <= 0) {
    throw new Error("This workflow event is not a pull request; pass --pr <number>.");
  }
  return number;
}

/**
 * Prefix the marker and keep the body under GitHub's size limit.
 * @param {string} report
 */
export function buildCommentBody(report) {
  const body = `${REPORT_MARKER}\n${report}`;
  if (body.length <= MAX_COMMENT_CHARS) return body;
  // Leave room for the note, and never cut a surrogate pair in half.
  let end = MAX_COMMENT_CHARS - TRUNCATION_NOTE.length;
  const last = body.charCodeAt(end - 1);
  if (last >= 0xd800 && last <= 0xdbff) end -= 1;
  return `${body.slice(0, end)}${TRUNCATION_NOTE}`;
}

function validateRepository(repository) {
  const value = typeof repository === "string" ? repository.trim() : "";
  if (!REPO_RE.test(value) || value.split("/").some((part) => /^\.+$/.test(part))) {
    throw new Error(`Invalid repository "${repository}"; expected owner/name.`);
  }
  return value;
}

function apiRoot(apiUrl) {
  let url;
  try {
    url = new URL(apiUrl || "https://api.github.com");
  } catch {
    throw new Error(`Invalid GitHub API URL "${apiUrl}".`);
  }
  if (url.protocol !== "https:") {
    throw new Error("The GitHub API URL must use https.");
  }
  if (url.username || url.password) {
    throw new Error("Do not put credentials in the GitHub API URL.");
  }
  return url.href.replace(/\/+$/, "");
}

/**
 * Create the agents-ci report comment on a pull request, or update the one
 * posted earlier. Only a comment written by `author` (default
 * github-actions[bot]) whose first line is exactly REPORT_MARKER is edited, so
 * comments by people or other apps are never overwritten.
 * A 403 (e.g. the read-only token GitHub gives fork pull requests) returns
 * { skipped: true, reason } instead of throwing.
 * The token is sent to `apiUrl` (default https://api.github.com; in Actions,
 * GITHUB_API_URL), so only point it at GitHub or your GitHub Enterprise Server.
 * @param {{ token: string, repository: string, prNumber: number, body: string,
 *   apiUrl?: string, author?: string, fetchImpl?: typeof fetch }} options
 */
export async function upsertPullRequestComment(options) {
  const token = typeof options.token === "string" ? options.token.trim() : "";
  if (!token) {
    throw new Error("GITHUB_TOKEN is not set.");
  }
  const author = (
    typeof options.author === "string" && options.author.trim()
      ? options.author.trim()
      : DEFAULT_COMMENT_AUTHOR
  ).toLowerCase();
  const repository = validateRepository(options.repository);
  const prNumber = options.prNumber;
  if (!Number.isInteger(prNumber) || prNumber <= 0) {
    throw new Error(`Invalid pull request number "${prNumber}".`);
  }
  const root = apiRoot(options.apiUrl);
  const fetchFn = options.fetchImpl ?? globalThis.fetch;

  const headers = {
    Authorization: `Bearer ${token}`,
    Accept: "application/vnd.github+json",
    "Content-Type": "application/json",
    "User-Agent": "agents-ci",
    "X-GitHub-Api-Version": "2022-11-28",
  };

  const scrub = (text) => String(text).split(token).join("[REDACTED]");

  const call = async (method, path, payload) => {
    const response = await fetchFn(`${root}${path}`, {
      method,
      headers,
      redirect: "error",
      body: payload === undefined ? undefined : JSON.stringify(payload),
      signal: AbortSignal.timeout(30000),
    });
    if (!response.ok) {
      const text = await readTextLimited(response, 1024, { truncate: true }).catch(() => "");
      // Never echo the token, even if the server does (status text included).
      const statusText = scrub(response.statusText ?? "").slice(0, 100);
      const detail = scrub(text).slice(0, 200);
      const err = new Error(
        scrub(
          `GitHub API ${method} ${path.split("?")[0]} failed (${response.status} ${statusText}): ${detail}`
        ).replace(UNSAFE_CHARS_RE, " ")
      );
      err.status = response.status;
      throw err;
    }
    if (response.status === 204) return null;
    let text;
    try {
      text = await readTextLimited(response, MAX_RESPONSE_BYTES);
    } catch (err) {
      if (err && err.code === "RESPONSE_TOO_LARGE") {
        throw new Error(`GitHub API ${method} ${path.split("?")[0]} returned more than ${MAX_RESPONSE_BYTES} bytes.`);
      }
      throw err;
    }
    try {
      return JSON.parse(text);
    } catch {
      throw new Error(`GitHub API ${method} ${path.split("?")[0]} returned a response that is not valid JSON.`);
    }
  };

  const body = buildCommentBody(String(options.body ?? ""));

  try {
    let existing;
    let searchedAll = false;
    for (let page = 1; page <= MAX_PAGES && !existing; page++) {
      const list = await call(
        "GET",
        `/repos/${repository}/issues/${prNumber}/comments?per_page=${PER_PAGE}&page=${page}`
      );
      if (!Array.isArray(list) || list.length < PER_PAGE) searchedAll = true;
      if (!Array.isArray(list) || list.length === 0) break;
      existing = list.find(
        (c) =>
          typeof c?.user?.login === "string" &&
          c.user.login.toLowerCase() === author &&
          Number.isInteger(c?.id) &&
          typeof c.body === "string" &&
          c.body.split(/\r?\n/, 1)[0] === REPORT_MARKER
      );
      if (list.length < PER_PAGE) break;
    }

    if (existing) {
      await call("PATCH", `/repos/${repository}/issues/comments/${existing.id}`, { body });
      return { action: "updated", id: existing.id };
    }
    const created = await call("POST", `/repos/${repository}/issues/${prNumber}/comments`, {
      body,
    });
    const result = { action: "created", id: created?.id };
    if (!searchedAll) {
      // An older report beyond the first MAX_PAGES pages was not looked for.
      result.note = `Only the first ${PER_PAGE * MAX_PAGES} comments were searched for an earlier report, so this pull request may now have two.`;
    }
    return result;
  } catch (err) {
    if (err && err.status === 403) {
      return {
        skipped: true,
        reason:
          "The token cannot write pull request comments (fork pull requests get a read-only token; otherwise grant pull-requests: write). The report was not posted.",
      };
    }
    throw err;
  }
}
