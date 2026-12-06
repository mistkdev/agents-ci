export type RuleSeverity = "error" | "warn" | "info";

export type DirectiveKind =
  | "forbid"
  | "forbid-file"
  | "max-diff-lines"
  | "require-test-for"
  | "require-change"
  | "protect";

export interface BaseDirective {
  kind: DirectiveKind;
  raw: string;
  line: number;
  severity: RuleSeverity;
}

export interface ForbidDirective extends BaseDirective {
  kind: "forbid";
  regex: string;
  flags: string;
  globs: string[];
}

export interface ForbidFileDirective extends BaseDirective {
  kind: "forbid-file";
  globs: string[];
}

export interface MaxDiffLinesDirective extends BaseDirective {
  kind: "max-diff-lines";
  maxLines: number;
}

export interface RequireTestForDirective extends BaseDirective {
  kind: "require-test-for";
  sourcePrefix: string;
  testPrefix: string;
  /**
   * Each changed source file needs a changed test named after it (foo.test.js,
   * foo_test.go, FooTest.java, test_foo.py, a foo/ folder; see the README).
   */
  perFile: boolean;
}

export interface RequireChangeDirective extends BaseDirective {
  kind: "require-change";
  whenGlobs: string[];
  thenGlobs: string[];
}

export interface ProtectDirective extends BaseDirective {
  kind: "protect";
  globs: string[];
}

export type Directive =
  | ForbidDirective
  | ForbidFileDirective
  | MaxDiffLinesDirective
  | RequireTestForDirective
  | RequireChangeDirective
  | ProtectDirective;

export interface AgentRule {
  id: string;
  section: string;
  text: string;
  line: number;
}

export interface ParseError {
  line: number;
  message: string;
}

export interface AgentsSpec {
  sourcePath: string;
  title: string;
  sections: Record<string, string[]>;
  rules: AgentRule[];
  directives: Directive[];
  parseErrors: ParseError[];
  rawContent: string;
  /** Set when the spec was read from a git ref (e.g. the PR base). */
  sourceRef?: string;
  /** Set when a ref was requested but the spec did not exist there. */
  refFallback?: string;
}

export interface DiffAddedLine {
  lineNumber: number;
  content: string;
}

export interface DiffFile {
  path: string;
  oldPath?: string;
  status: "added" | "modified" | "deleted" | "renamed";
  additions: number;
  deletions: number;
  addedLines: DiffAddedLine[];
  /** True when git reported binary content; such files are not scanned. */
  binary?: boolean;
  patch: string;
}

export interface Finding {
  source: "static" | "llm";
  severity: RuleSeverity;
  ruleId: string;
  file?: string;
  line?: number;
  message: string;
  suggestion?: string;
}

export interface ReviewResult {
  specPath: string;
  filesChecked: number;
  totalAdditions: number;
  totalDeletions: number;
  findings: Finding[];
  llmUsed: boolean;
  model?: string;
  summary: string;
  passed: boolean;
}

export type ReportFormat = "terminal" | "markdown" | "json";
export type FailOnLevel = "error" | "warn" | "none";

export interface ReadGitDiffOptions {
  cwd?: string;
  staged?: boolean;
  base?: string;
  diffFile?: string;
}

export interface LoadAgentsSpecOptions {
  /** Read the spec from this git ref instead of the working tree. */
  ref?: string;
  cwd?: string;
}

export interface StaticCheckOptions {
  builtins?: boolean;
  /** Time limit per file for each `forbid` regex (default 1000 ms). */
  regexTimeoutMs?: number;
}

export interface BuiltPrompt {
  system: string;
  user: string;
  truncated: boolean;
  estimatedTokens: number;
}

export interface LlmReviewOptions {
  /** Explicit key, sent to whatever endpoint is configured. */
  apiKey?: string;
  baseUrl?: string;
  model?: string;
  /** Character budget per request (default 24000). */
  maxDiffChars?: number;
  /** Requests per review, 1-20 (default 1). */
  maxRequests?: number;
  timeoutMs?: number;
  dryRun?: boolean;
  fetchImpl?: typeof fetch;
}

export interface ReviewCoverage {
  totalFiles: number;
  reviewed: string[];
  /** Sent, but cut to fit the budget. */
  partial: string[];
  /** Not sent: no budget left. */
  skipped: string[];
  /** Not sent on purpose: sensitive or binary. */
  withheld: string[];
}

export interface ReviewChunk {
  files: string[];
  text: string;
  truncated: boolean;
}

export interface LlmReviewOutput {
  summary: string;
  findings: Finding[];
  model: string;
  coverage: ReviewCoverage;
  dryRunPrompt?: BuiltPrompt;
  dryRunPrompts?: BuiltPrompt[];
  /** API requests actually made (0 for a dry run or when nothing fit). */
  requestCount: number;
}

export interface UpsertCommentOptions {
  token: string;
  repository: string;
  prNumber: number;
  body: string;
  /** Token is sent here; GitHub or your GitHub Enterprise Server only. */
  apiUrl?: string;
  /** Login the token posts as (default github-actions[bot]); only its comment is updated. */
  author?: string;
  fetchImpl?: typeof fetch;
}

export type UpsertCommentResult =
  | {
      action: "created" | "updated";
      id?: number;
      skipped?: undefined;
      /** Set when not every comment could be searched for an earlier report. */
      note?: string;
    }
  | { skipped: true; reason: string };

export interface SecretPattern {
  label: string;
  regex: RegExp;
}

export const DEFAULT_XAI_BASE_URL: string;
export const DEFAULT_XAI_MODEL: string;
export const DEFAULT_MAX_DIFF_CHARS: number;
export const MAX_LLM_REQUESTS: number;
export const REPORT_MARKER: string;
export const DEFAULT_COMMENT_AUTHOR: string;
export const DEFAULT_AGENTS_MD: string;
export const BUILTIN_SENSITIVE_FILE_GLOBS: string[];
export const SECRET_TOKEN_PATTERNS: SecretPattern[];

export function parseAgentsMarkdown(content: string, sourcePath?: string): AgentsSpec;
export function loadAgentsSpec(specPath: string, options?: LoadAgentsSpecOptions): AgentsSpec;
export function lintAgentsSpec(spec: AgentsSpec): Finding[];

export function parseUnifiedDiff(rawDiff: string): DiffFile[];
export function readGitDiff(options?: ReadGitDiffOptions): string;
/**
 * True for git 2.40 or later (--attr-source). Older git diffs binary files as
 * text, and the CLI then sends nothing to an LLM.
 */
export function gitHasAttrSource(cwd?: string): boolean;
/** Returns null when the file does not exist at `ref`. */
export function readGitFileAtRef(ref: string, filePath: string, cwd?: string): string | null;
export function assertSafeRef(ref: string, label?: string): string;

export function matchGlob(
  filePath: string,
  pattern: string,
  options?: { nocase?: boolean }
): boolean;
export function isSensitiveFile(filePath: string, spec?: Pick<AgentsSpec, "directives">): boolean;
export function runStaticChecks(
  spec: AgentsSpec,
  files: DiffFile[],
  options?: StaticCheckOptions
): Finding[];

export function findSecret(text: string): { label: string; match: string } | null;
export function redactSecrets(text: string, options?: { config?: boolean }): string;
export function buildReviewPrompt(
  spec: AgentsSpec,
  files: DiffFile[],
  maxDiffChars?: number
): BuiltPrompt;
export function planReviewChunks(
  spec: AgentsSpec,
  files: DiffFile[],
  options?: { maxDiffChars?: number; maxRequests?: number }
): { chunks: ReviewChunk[]; coverage: ReviewCoverage };
export function coverageFinding(coverage: ReviewCoverage): Finding | null;
export function parseLlmReviewResponse(rawText: string): {
  summary: string;
  findings: Finding[];
};
export function resolveApiKey(
  endpoint: URL,
  options?: { apiKey?: string },
  env?: Record<string, string | undefined>
): string | undefined;
export function runLlmReview(
  spec: AgentsSpec,
  files: DiffFile[],
  options?: LlmReviewOptions
): Promise<LlmReviewOutput>;

export function countSeverities(findings: Finding[]): {
  errors: number;
  warnings: number;
  infos: number;
};
export function sanitizeText(text: unknown): string;
export function sanitizeMultiline(text: unknown): string;
export function escapeMarkdownText(text: unknown): string;
export function formatTerminalReport(
  result: ReviewResult,
  options?: { color?: boolean }
): string;
export function formatMarkdownReport(result: ReviewResult): string;
export function formatJsonReport(result: ReviewResult): string;
export function formatLintReport(
  specPath: string,
  findings: Finding[],
  format?: "terminal" | "json",
  options?: { color?: boolean }
): string;

export function readEventPullNumber(eventPath: string | undefined): number;
export function buildCommentBody(report: string): string;
export function upsertPullRequestComment(
  options: UpsertCommentOptions
): Promise<UpsertCommentResult>;
