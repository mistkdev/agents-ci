import assert from "node:assert/strict";
import test from "node:test";
import { parseAgentsMarkdown } from "../src/agents-parser.js";
import { parseUnifiedDiff } from "../src/git-diff.js";
import {
  buildReviewPrompt,
  parseLlmReviewResponse,
  runLlmReview,
} from "../src/llm-reviewer.js";

const SAMPLE_SPEC = parseAgentsMarkdown("# Repo\n- Avoid unsafe eval.\n");
const SAMPLE_FILES = parseUnifiedDiff(
  [
    "diff --git a/src/calc.js b/src/calc.js",
    "new file mode 100644",
    "--- /dev/null",
    "+++ b/src/calc.js",
    "@@ -0,0 +1,3 @@",
    "+export function calc(expr) {",
    "+  return eval(expr);",
    "+}",
  ].join("\n")
);

test("buildReviewPrompt embeds AGENTS.md and truncates oversized diffs", () => {
  const full = buildReviewPrompt(SAMPLE_SPEC, SAMPLE_FILES, 10000);
  assert.equal(full.truncated, false);
  assert.ok(full.user.includes("Avoid unsafe eval."));
  assert.ok(full.user.includes("return eval(expr);"));
  assert.ok(full.estimatedTokens > 0);

  const tiny = buildReviewPrompt(SAMPLE_SPEC, SAMPLE_FILES, 50);
  assert.equal(tiny.truncated, true);
});

test("parseLlmReviewResponse handles both raw JSON and fenced JSON", () => {
  const fenced = [
    "```json",
    JSON.stringify({
      summary: "Found one security issue.",
      findings: [
        {
          severity: "error",
          ruleId: "security/no-eval",
          file: "src/calc.js",
          line: 2,
          message: "Do not use eval on untrusted strings.",
          suggestion: "Use a safe expression parser.",
        },
      ],
    }),
    "```",
  ].join("\n");

  const parsed = parseLlmReviewResponse(fenced);
  assert.equal(parsed.summary, "Found one security issue.");
  assert.equal(parsed.findings.length, 1);
  assert.equal(parsed.findings[0].source, "llm");
  assert.equal(parsed.findings[0].severity, "error");
  assert.equal(parsed.findings[0].line, 2);
});

test("runLlmReview supports dryRun without API key", async () => {
  const out = await runLlmReview(SAMPLE_SPEC, SAMPLE_FILES, {
    dryRun: true,
    model: "grok-4.7",
  });
  assert.equal(out.model, "grok-4.7");
  assert.equal(out.findings.length, 0);
  assert.ok(out.dryRunPrompt);
  assert.ok(out.summary.includes("Dry-run"));
});

test("runLlmReview sends OpenAI-compatible request and parses findings", async () => {
  let capturedUrl = "";
  let capturedAuth = "";

  const mockFetch = async (input, init) => {
    capturedUrl = String(input);
    capturedAuth = init.headers.Authorization;
    return new Response(
      JSON.stringify({
        choices: [
          {
            message: {
              content: JSON.stringify({
                summary: "Unsafe eval detected.",
                findings: [
                  {
                    severity: "error",
                    ruleId: "R001",
                    file: "src/calc.js",
                    line: 2,
                    message: "Avoid eval().",
                  },
                ],
              }),
            },
          },
        ],
      }),
      { status: 200, headers: { "Content-Type": "application/json" } }
    );
  };

  const out = await runLlmReview(SAMPLE_SPEC, SAMPLE_FILES, {
    apiKey: "test-key",
    baseUrl: "https://api.x.ai/v1",
    model: "grok-4.7",
    fetchImpl: mockFetch,
  });

  assert.equal(capturedUrl, "https://api.x.ai/v1/chat/completions");
  assert.equal(capturedAuth, "Bearer test-key");
  assert.equal(out.findings.length, 1);
  assert.equal(out.findings[0].ruleId, "R001");
});

test("runLlmReview surfaces HTTP error status clearly", async () => {
  const failingFetch = async () =>
    new Response("Unauthorized", { status: 401, statusText: "Unauthorized" });

  await assert.rejects(
    () =>
      runLlmReview(SAMPLE_SPEC, SAMPLE_FILES, {
        apiKey: "bad-key",
        fetchImpl: failingFetch,
      }),
    /401 Unauthorized/
  );
});

test("runLlmReview rejects non-http(s) base URLs", async () => {
  await assert.rejects(
    () =>
      runLlmReview(SAMPLE_SPEC, SAMPLE_FILES, {
        apiKey: "test-key",
        baseUrl: "file:///etc/passwd",
      }),
    /Only http: and https: are allowed/
  );
});

test("buildReviewPrompt redacts secrets before sending diff to LLM and includes prompt-injection guard", () => {
  const syntheticKey = ["xai", "z".repeat(26)].join("-");
  const secretFiles = parseUnifiedDiff(
    [
      "diff --git a/src/secret.js b/src/secret.js",
      "new file mode 100644",
      "--- /dev/null",
      "+++ b/src/secret.js",
      "@@ -0,0 +1 @@",
      `+const apiKey = "${syntheticKey}";`,
    ].join("\n")
  );

  const prompt = buildReviewPrompt(SAMPLE_SPEC, secretFiles);
  assert.equal(prompt.user.includes(syntheticKey), false);
  assert.ok(prompt.user.includes("[REDACTED]"));
  assert.ok(prompt.system.includes("untrusted data"));
});
