export type RuleSeverity = "error" | "warn" | "info";

export type DirectiveKind =
  | "forbid"
  | "forbid-file"
  | "max-diff-lines"
  | "require-test-for";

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
}

export type Directive =
  | ForbidDirective
  | ForbidFileDirective
  | MaxDiffLinesDirective
  | RequireTestForDirective;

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

export interface StaticCheckOptions {
  builtins?: boolean;
}

export interface BuiltPrompt {
  system: string;
  user: string;
  truncated: boolean;
  estimatedTokens: number;
}

export interface LlmReviewOptions {
  apiKey?: string;
  baseUrl?: string;
  model?: string;
  maxDiffChars?: number;
  timeoutMs?: number;
  dryRun?: boolean;
  fetchImpl?: typeof fetch;
}

export interface LlmReviewOutput {
  summary: string;
  findings: Finding[];
  model: string;
  dryRunPrompt?: BuiltPrompt;
}

export const DEFAULT_XAI_BASE_URL: string;
export const DEFAULT_XAI_MODEL: string;
export const DEFAULT_AGENTS_MD: string;

export function parseAgentsMarkdown(content: string, sourcePath?: string): AgentsSpec;
export function loadAgentsSpec(specPath: string): AgentsSpec;
export function lintAgentsSpec(spec: AgentsSpec): Finding[];

export function parseUnifiedDiff(rawDiff: string): DiffFile[];
export function readGitDiff(options?: ReadGitDiffOptions): string;

export function matchGlob(filePath: string, pattern: string): boolean;
export function runStaticChecks(
  spec: AgentsSpec,
  files: DiffFile[],
  options?: StaticCheckOptions
): Finding[];

export function redactSecrets(text: string): string;
export function buildReviewPrompt(
  spec: AgentsSpec,
  files: DiffFile[],
  maxDiffChars?: number
): BuiltPrompt;
export function parseLlmReviewResponse(rawText: string): {
  summary: string;
  findings: Finding[];
};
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
