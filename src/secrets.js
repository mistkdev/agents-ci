// Shared secret patterns.
// SECRET_TOKEN_PATTERNS are high-confidence token formats: used both to fail the
// static check and to redact text before it is sent to an LLM API.
// The extra redaction patterns below are broader and only used for redaction,
// where over-redacting is cheap and under-redacting leaks credentials.

export const SECRET_TOKEN_PATTERNS = [
  {
    label: "Private key block",
    regex: /-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY(?: BLOCK)?-----/,
  },
  { label: "xAI API key", regex: /\bxai-[A-Za-z0-9_-]{20,}/ },
  { label: "OpenAI-style API key", regex: /\bsk-[A-Za-z0-9_-]{20,}/ },
  { label: "GitHub token", regex: /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}/ },
  { label: "GitHub fine-grained token", regex: /\bgithub_pat_[A-Za-z0-9_]{20,}/ },
  { label: "AWS access key ID", regex: /\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/ },
  { label: "Google API key", regex: /\bAIza[A-Za-z0-9_-]{35}/ },
  { label: "Slack token", regex: /\bxox[abposr]-[A-Za-z0-9-]{10,}/ },
  { label: "Stripe live key", regex: /\b[rs]k_live_[A-Za-z0-9]{16,}/ },
];

// A token is treated as a documentation placeholder only when the matched token
// itself carries a marker (e.g. AKIAIOSFODNN7EXAMPLE). Words elsewhere on the
// line, such as "example.com", no longer disable the check.
const PLACEHOLDER_TOKEN_RE =
  /(?:EXAMPLE|DUMMY|PLACEHOLDER|YOUR[_-]|REDACTED|FAKE|SAMPLE|TEST[-_]?KEY|X{8,})/i;

export function isPlaceholderToken(token) {
  return PLACEHOLDER_TOKEN_RE.test(token);
}

/**
 * Returns the first real (non-placeholder) secret found in a line, or null.
 * @param {string} text
 * @returns {{ label: string, match: string } | null}
 */
export function findSecret(text) {
  for (const pattern of SECRET_TOKEN_PATTERNS) {
    const re = new RegExp(pattern.regex.source, "g");
    let m;
    while ((m = re.exec(text)) !== null) {
      if (!isPlaceholderToken(m[0])) {
        return { label: pattern.label, match: m[0] };
      }
    }
  }
  return null;
}

const REDACTED = "[REDACTED]";

const PRIVATE_KEY_BLOCK_RE =
  /-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY(?: BLOCK)?-----[\s\S]*?-----END (?:[A-Z0-9]+ )*PRIVATE KEY(?: BLOCK)?-----/g;

// A key block whose END line is missing (e.g. cut off by truncation): when the
// header starts a diff line, everything after it in this chunk is key material.
const PRIVATE_KEY_TAIL_RE =
  /(^|\n)([+\- ]?)-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY(?: BLOCK)?-----[\s\S]*$/;

const JWT_RE = /\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g;

const SECRET_NAME =
  "(?:password|passwd|pwd|passphrase|secret|token|api[_-]?key|apikey|access[_-]?key|private[_-]?key|client[_-]?secret|credentials?|connection[_-]?string)";

// key = "value" / key: 'value' in any language (value must be a string literal).
// Any non-empty value: short passwords are passwords too. Escaped quotes
// (\") stay inside the value.
const QUOTED_ASSIGNMENT_RES = ['"', "'"].map(
  (q) =>
    new RegExp(
      `(\\b[\\w.-]*${SECRET_NAME}[\\w.-]*["']?\\s*[:=]\\s*)${q}((?:\\\\.|[^${q}\\\\\\n])+)${q}`,
      "gi"
    )
);

// A config value that is nothing but an earlier redaction (optionally quoted,
// followed by a separator) is left alone; anything more is redacted again.
const ALREADY_REDACTED_RE = /^(["']?)\[REDACTED\]\1[\s,;]*$/;

// ENV_STYLE_NAME=value lines (upper-case names, like .env files or shell exports)
const ENV_ASSIGNMENT_RE =
  /^([+\- ]?[ \t]*(?:export[ \t]+)?(?:[A-Z][A-Z0-9_]*?)?(?:PASSWORD|PASSWD|PWD|PASSPHRASE|SECRET|TOKEN|API_?KEY|ACCESS_?KEY|PRIVATE_?KEY|CREDENTIALS?|CONNECTION_?STRING|DATABASE_URL|DSN)[A-Z0-9_]*[ \t]*=[ \t]*)(\S.*)$/gm;

// key: value / key = value lines in config files (yaml, ini, toml, properties...)
const CONFIG_ASSIGNMENT_RE = new RegExp(
  `^([+\\- ]?[ \\t]*(?:export[ \\t]+)?["']?[\\w.-]*${SECRET_NAME}[\\w.-]*["']?[ \\t]*[:=][ \\t]*)(\\S.*)$`,
  "gim"
);

// URLs with inline credentials: scheme://user:password@host
const URL_CREDENTIALS_RE = /\b([a-z][a-z0-9+.-]*:\/\/[^\s:/@]+:)([^\s@/]+)@/gi;

const CONFIG_EXTENSIONS = new Set([
  "yml",
  "yaml",
  "ini",
  "toml",
  "cfg",
  "conf",
  "properties",
  "env",
  "json",
]);

export function isConfigLikePath(filePath = "") {
  const base = filePath.replace(/\\/g, "/").split("/").pop().toLowerCase();
  if (base.startsWith(".env")) return true;
  const dot = base.lastIndexOf(".");
  return dot > 0 && CONFIG_EXTENSIONS.has(base.slice(dot + 1));
}

/**
 * Redact credentials from text before it leaves the machine.
 * @param {string} text
 * @param {{ config?: boolean }} [options] config: also redact unquoted `key: value` pairs
 */
export function redactSecrets(text, options = {}) {
  let out = text.replace(PRIVATE_KEY_BLOCK_RE, REDACTED);
  out = out.replace(PRIVATE_KEY_TAIL_RE, `$1$2${REDACTED}`);
  for (const pattern of SECRET_TOKEN_PATTERNS) {
    out = out.replace(new RegExp(pattern.regex.source, "g"), REDACTED);
  }
  out = out.replace(JWT_RE, REDACTED);
  out = out.replace(URL_CREDENTIALS_RE, `$1${REDACTED}@`);
  for (const re of QUOTED_ASSIGNMENT_RES) {
    out = out.replace(re, (_m, prefix, _value) => {
      const quote = _m[prefix.length];
      return `${prefix}${quote}${REDACTED}${quote}`;
    });
  }
  out = out.replace(ENV_ASSIGNMENT_RE, `$1${REDACTED}`);
  if (options.config) {
    out = out.replace(CONFIG_ASSIGNMENT_RE, (m, prefix, value) =>
      ALREADY_REDACTED_RE.test(value) ? m : `${prefix}${REDACTED}`
    );
  }
  return out;
}
