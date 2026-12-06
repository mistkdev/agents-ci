// Characters that must not reach a terminal or a rendered report unescaped:
// C0/C1 control characters (including ESC; tab and newline are left to the
// caller), the Unicode line/paragraph separators U+2028/U+2029 (some viewers
// break lines on them), bidi controls (overrides, isolates and the LRM, RLM and
// ALM marks) and invisible characters that can disguise a name (zero-width
// space, word joiner and invisible operators, BOM). ZWJ/ZWNJ (U+200C/U+200D)
// are kept: real text in many scripts, and emoji, needs them.
// The class is built from code points so this source file stays plain ASCII.
const range = (from, to) =>
  `${String.fromCharCode(from)}-${String.fromCharCode(to)}`;
const single = (code) => String.fromCharCode(code);

const UNSAFE_CLASS = `[${[
  range(0x00, 0x08),
  range(0x0b, 0x1f),
  range(0x7f, 0x9f),
  single(0x061c),
  single(0x180e),
  single(0x200b),
  range(0x200e, 0x200f),
  range(0x2028, 0x202e),
  range(0x2060, 0x2064),
  range(0x2066, 0x2069),
  single(0xfeff),
].join("")}]`;

/** Global regex; only use it with String.prototype.replace. */
export const UNSAFE_CHARS_RE = new RegExp(UNSAFE_CLASS, "g");

function visibleEscape(ch) {
  return `\\u${ch.charCodeAt(0).toString(16).padStart(4, "0")}`;
}

/**
 * Make untrusted text safe for a single line: newlines and tabs become
 * spaces, other control and bidi characters become visible \uXXXX escapes.
 * @param {unknown} text
 */
export function sanitizeText(text) {
  return String(text ?? "")
    .replace(/\r?\n|\t/g, " ")
    .replace(UNSAFE_CHARS_RE, visibleEscape);
}

/**
 * Same as sanitizeText but keeps line breaks and tabs (for multi-line output
 * such as a prompt preview).
 * @param {unknown} text
 */
export function sanitizeMultiline(text) {
  return String(text ?? "")
    .replace(/\r\n/g, "\n")
    .replace(UNSAFE_CHARS_RE, visibleEscape);
}
