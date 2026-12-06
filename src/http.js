/**
 * Drop an incomplete UTF-8 sequence from the end of a byte cut, so a
 * truncated text ends on a whole character.
 * @param {Uint8Array} bytes
 */
function cutToCharBoundary(bytes) {
  let start = bytes.length - 1;
  let continuation = 0;
  while (start >= 0 && continuation < 3 && (bytes[start] & 0xc0) === 0x80) {
    start--;
    continuation++;
  }
  if (start < 0) return bytes;
  const lead = bytes[start];
  const length = lead >= 0xf0 ? 4 : lead >= 0xe0 ? 3 : lead >= 0xc0 ? 2 : 1;
  return length > 1 && bytes.length - start < length ? bytes.subarray(0, start) : bytes;
}

function decode(bytes) {
  return new TextDecoder().decode(bytes);
}

/**
 * Read a fetch Response body as text without buffering more than `maxBytes`.
 * The size is checked while streaming, so an oversized or endless response is
 * cut off instead of filling memory.
 * @param {Response} response
 * @param {number} maxBytes
 * @param {{ truncate?: boolean }} [options] truncate: return what fits (cut at
 *   a whole character) instead of throwing, for error messages.
 * @returns {Promise<string>}
 */
export async function readTextLimited(response, maxBytes, options = {}) {
  const tooLarge = () => {
    const err = new Error(`The response is larger than ${maxBytes} bytes.`);
    err.code = "RESPONSE_TOO_LARGE";
    return err;
  };

  const body = response.body;
  if (!body || typeof body.getReader !== "function") {
    const text = await response.text();
    const bytes = Buffer.from(text, "utf8");
    if (bytes.length <= maxBytes) return text;
    if (options.truncate) return decode(cutToCharBoundary(bytes.subarray(0, maxBytes)));
    throw tooLarge();
  }

  const reader = body.getReader();
  const chunks = [];
  let received = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (received + value.byteLength > maxBytes) {
      // Stop the download, but do not wait for the stream to finish closing.
      Promise.resolve()
        .then(() => reader.cancel())
        .catch(() => {});
      if (options.truncate) {
        chunks.push(value.subarray(0, maxBytes - received));
        return decode(cutToCharBoundary(Buffer.concat(chunks)));
      }
      throw tooLarge();
    }
    received += value.byteLength;
    chunks.push(value);
  }
  return decode(Buffer.concat(chunks));
}
