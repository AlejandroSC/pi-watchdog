import type { HashFunction } from "./types.ts";

// Pure TypeScript SHA-256 fallback (zero dependencies, works identically in Node and browser).
const K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

const textEncoder = new TextEncoder();

export function sha256Hex(input: string): string {
  const bytes = textEncoder.encode(input);
  const bitLen = bytes.length * 8;
  const paddedLen = Math.ceil((bytes.length + 9) / 64) * 64;
  const buf = new Uint8Array(paddedLen);
  buf.set(bytes);
  buf[bytes.length] = 0x80;

  const view = new DataView(buf.buffer);
  const hi = Math.floor(bitLen / 0x100000000);
  const lo = bitLen >>> 0;
  view.setUint32(paddedLen - 8, hi, false);
  view.setUint32(paddedLen - 4, lo, false);

  let h0 = 0x6a09e667;
  let h1 = 0xbb67ae85;
  let h2 = 0x3c6ef372;
  let h3 = 0xa54ff53a;
  let h4 = 0x510e527f;
  let h5 = 0x9b05688c;
  let h6 = 0x1f83d9ab;
  let h7 = 0x5be0cd19;

  const w = new Uint32Array(64);

  for (let offset = 0; offset < paddedLen; offset += 64) {
    for (let i = 0; i < 16; i++) {
      w[i] = view.getUint32(offset + i * 4, false);
    }
    for (let i = 16; i < 64; i++) {
      const s0 =
        ((w[i - 15] >>> 7) | (w[i - 15] << 25)) ^
        ((w[i - 15] >>> 18) | (w[i - 15] << 14)) ^
        (w[i - 15] >>> 3);
      const s1 =
        ((w[i - 2] >>> 17) | (w[i - 2] << 15)) ^
        ((w[i - 2] >>> 19) | (w[i - 2] << 13)) ^
        (w[i - 2] >>> 10);
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0;
    }

    let a = h0;
    let b = h1;
    let c = h2;
    let d = h3;
    let e = h4;
    let f = h5;
    let g = h6;
    let h = h7;

    for (let i = 0; i < 64; i++) {
      const S1 = ((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7));
      const ch = (e & f) ^ (~e & g);
      const temp1 = (h + S1 + ch + K[i] + w[i]) >>> 0;
      const S0 = ((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10));
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const temp2 = (S0 + maj) >>> 0;

      h = g;
      g = f;
      f = e;
      e = (d + temp1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (temp1 + temp2) >>> 0;
    }

    h0 = (h0 + a) >>> 0;
    h1 = (h1 + b) >>> 0;
    h2 = (h2 + c) >>> 0;
    h3 = (h3 + d) >>> 0;
    h4 = (h4 + e) >>> 0;
    h5 = (h5 + f) >>> 0;
    h6 = (h6 + g) >>> 0;
    h7 = (h7 + h) >>> 0;
  }

  return [h0, h1, h2, h3, h4, h5, h6, h7]
    .map((n) => n.toString(16).padStart(8, "0"))
    .join("");
}

function summarizeBinaryBuffer(value: ArrayBuffer | ArrayBufferView): string {
  const view =
    value instanceof ArrayBuffer
      ? new Uint8Array(value)
      : new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
  const len = view.byteLength;
  const headCount = Math.min(16, len);
  const tailCount = len > 32 ? 16 : 0;
  let head = "";
  for (let i = 0; i < headCount; i++) head += view[i].toString(16).padStart(2, "0");
  let tail = "";
  for (let i = len - tailCount; i < len; i++) tail += view[i].toString(16).padStart(2, "0");
  return tail
    ? `[binary:bytes=${len},head=${head},tail=${tail}]`
    : `[binary:bytes=${len},head=${head}]`;
}

export function canonicalStringify(
  value: unknown,
  seen = new WeakSet<object>(),
  depth = 0,
  budget = { nodes: 0 }
): string {
  if (value === null || value === undefined) return "null";
  const t = typeof value;
  if (t === "string" || t === "boolean") return JSON.stringify(value);
  if (t === "number") {
    if (!Number.isFinite(value)) return "null";
    return Object.is(value, -0) ? "0" : String(value);
  }
  if (t === "bigint") return JSON.stringify(value.toString());
  if (t === "function" || t === "symbol") return "null";

  if (typeof value === "object") {
    if (value instanceof ArrayBuffer || ArrayBuffer.isView(value)) {
      return JSON.stringify(summarizeBinaryBuffer(value));
    }
    if (depth >= 16 || budget.nodes >= 4096) {
      return '"[Truncated]"';
    }
    if (seen.has(value)) return '"[Circular]"';
    seen.add(value);
    budget.nodes += 1;
    try {
      if (value instanceof Date) {
        return JSON.stringify(Number.isNaN(value.getTime()) ? null : value.toISOString());
      }
      if (value instanceof RegExp) {
        return JSON.stringify(value.toString());
      }
      if (Array.isArray(value)) {
        const cappedLen = Math.min(value.length, 512);
        const items: string[] = [];
        for (let i = 0; i < cappedLen; i++) {
          const item = value[i];
          items.push(
            item === undefined || typeof item === "function" || typeof item === "symbol"
              ? "null"
              : canonicalStringify(item, seen, depth + 1, budget)
          );
        }
        if (value.length > cappedLen) items.push(`"[+${value.length - cappedLen}]"`);
        return `[${items.join(",")}]`;
      }
      if (value instanceof Set) {
        const arr = Array.from(value);
        const items = arr
          .map((item) => canonicalStringify(item, seen, depth + 1, budget))
          .sort();
        const capped = items.slice(0, 512);
        if (items.length > 512) capped.push(`"[+${items.length - 512}]"`);
        return `[${capped.join(",")}]`;
      }
      if (value instanceof Map) {
        const allEntries = Array.from(value.entries())
          .map(([k, v]) => [String(k), v] as const)
          .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
          .filter(([, v]) => v !== undefined && typeof v !== "function" && typeof v !== "symbol");
        const entries = allEntries
          .slice(0, 512)
          .map(([k, v]) => `${JSON.stringify(k)}:${canonicalStringify(v, seen, depth + 1, budget)}`);
        if (allEntries.length > 512) {
          entries.push(`"__truncated__":"[+${allEntries.length - 512}]"`);
        }
        return `{${entries.join(",")}}`;
      }

      const obj = value as Record<string, unknown>;
      const keys = Object.keys(obj).sort();
      const parts: string[] = [];
      let processed = 0;
      for (const key of keys) {
        if (processed >= 512 || budget.nodes >= 4096) break;
        processed += 1;
        const prop = obj[key];
        if (prop === undefined || typeof prop === "function" || typeof prop === "symbol") {
          continue;
        }
        parts.push(`${JSON.stringify(key)}:${canonicalStringify(prop, seen, depth + 1, budget)}`);
      }
      if (processed < keys.length) {
        parts.push(`"__truncated__":"[+${keys.length - processed}]"`);
      }
      return `{${parts.join(",")}}`;
    } finally {
      seen.delete(value);
    }
  }

  return "null";
}

// Strip CSI & OSC ANSI escape sequences without touching real content.
const ANSI_REGEX =
  /[\u001b\u009b][[()#;?]*(?:[0-9]{1,4}(?:;[0-9]{0,4})*)?[0-9A-ORZcf-nqry=><~]|\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)/g;

export function stripAnsi(text: string): string {
  return text.replace(ANSI_REGEX, "");
}

const MAX_RESULT_HASH_CHARS = 256 * 1024;

function boundTextForHash(text: string, reportedLength = text.length): string {
  if (text.length <= MAX_RESULT_HASH_CHARS) return text;
  const sliceLen = MAX_RESULT_HASH_CHARS / 2;
  return `${text.slice(0, sliceLen)}\n...[len=${reportedLength}]...\n${text.slice(-sliceLen)}`;
}

export function extractResultContent(content: unknown): { text: string; rawLength: number } {
  if (typeof content === "string") {
    return { text: boundTextForHash(content), rawLength: content.length };
  }
  if (content instanceof ArrayBuffer || ArrayBuffer.isView(content)) {
    const marker = summarizeBinaryBuffer(content);
    return { text: marker, rawLength: content.byteLength };
  }
  if (Array.isArray(content)) {
    const texts: string[] = [];
    let totalRawLen = 0;
    let imageCount = 0;
    let textBudgetLeft = MAX_RESULT_HASH_CHARS * 2;
    const pushText = (t: string): void => {
      totalRawLen += t.length;
      if (textBudgetLeft > 0) {
        if (t.length <= textBudgetLeft) {
          texts.push(t);
          textBudgetLeft -= t.length;
        } else {
          const half = MAX_RESULT_HASH_CHARS / 2;
          texts.push(`${t.slice(0, half)}\n${t.slice(-half)}`);
          textBudgetLeft = 0;
        }
      }
    };
    for (const block of content) {
      if (typeof block === "string") {
        pushText(block);
      } else if (block instanceof ArrayBuffer || ArrayBuffer.isView(block)) {
        const marker = summarizeBinaryBuffer(block);
        totalRawLen += block.byteLength;
        texts.push(marker);
      } else if (block && typeof block === "object") {
        const b = block as Record<string, unknown>;
        if (b.type === "text" && typeof b.text === "string") {
          pushText(b.text);
        } else if (b.type === "image") {
          imageCount++;
        } else if (typeof b.text === "string") {
          pushText(b.text);
        }
      }
    }
    if (texts.length > 0) {
      const joined = texts.join("\n");
      const rawLength = Math.max(totalRawLen, joined.length);
      return { text: boundTextForHash(joined, rawLength), rawLength };
    }
    if (imageCount > 0) {
      const marker = `[image:${imageCount}]`;
      return { text: marker, rawLength: marker.length };
    }
    return { text: "", rawLength: 0 };
  }
  if (content && typeof content === "object") {
    const obj = content as Record<string, unknown>;
    if (typeof obj.text === "string") {
      return { text: boundTextForHash(obj.text), rawLength: obj.text.length };
    }
    const serialized = canonicalStringify(content);
    return { text: boundTextForHash(serialized), rawLength: serialized.length };
  }
  return { text: "", rawLength: 0 };
}

/**
 * Light normalization for tool outputs: strips ANSI codes and normalizes
 * trailing whitespace while preserving digits (so line numbers / counts stay distinct).
 */
export function normalizeOutputText(raw: string): string {
  return stripAnsi(raw)
    .replace(/\r\n/g, "\n")
    .split("\n")
    .map((line) => line.replace(/[ \t]+$/g, ""))
    .join("\n")
    .trim();
}

/**
 * Aggressive normalization for tool errors: collapses dynamic metadata
 * (UUIDs, ISO timestamps, hex pointers, temp paths, and digits) so repeating
 * failures share one error class.
 */
export function normalizeErrorText(raw: string): string {
  return stripAnsi(raw)
    .replace(/\r\n/g, "\n")
    .replace(/[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}/g, "<UUID>")
    .replace(/\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})?/g, "<TS>")
    .replace(/0x[0-9a-fA-F]+/g, "<HEX>")
    .replace(/(?:\/tmp|\/var\/tmp|\/var\/folders)\/[^\s:'"`)\]]+/g, "<TMP>")
    .replace(/\d+/g, "<N>")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();
}

export function hashArgs(
  toolName: string,
  args: Record<string, unknown> | undefined,
  hasher: HashFunction = sha256Hex
): string {
  const canonical = canonicalStringify(args ?? {});
  return hasher(`${toolName}:${canonical}`);
}

export function hashOutput(raw: string, hasher: HashFunction = sha256Hex): string {
  return hasher(normalizeOutputText(raw));
}

export function hashError(raw: string, hasher: HashFunction = sha256Hex): string {
  return hasher(normalizeErrorText(raw));
}

const STOPWORDS = new Set([
  "a", "an", "and", "are", "as", "at", "be", "by", "for", "from", "how",
  "in", "is", "it", "of", "on", "or", "that", "the", "this", "to", "what",
  "when", "where", "which", "who", "why", "with", "all", "can", "could",
  "please", "find", "check", "look", "get", "me", "my", "our", "your",
]);

/**
 * Cheap bag-of-tokens paraphrase key for opt-in semantic paraphrase dedup
 * on search/subagent prompts. Zero external dependencies.
 */
export function computeParaphraseKey(
  toolName: string,
  input: Record<string, unknown>,
  hasher: HashFunction = sha256Hex
): string | undefined {
  let raw = "";
  for (const key of ["query", "q", "prompt", "task", "instructions", "pattern", "search"]) {
    const val = input[key];
    if (typeof val === "string" && val.trim().length > 0) {
      raw = val;
      break;
    }
  }
  if (!raw) return undefined;
  const tokens = raw
    .toLowerCase()
    .replace(/[^a-z0-9_./-]+/g, " ")
    .split(/\s+/)
    .filter((t) => t.length >= 2 && !STOPWORDS.has(t));
  if (tokens.length < 2) return undefined;
  const uniqueSorted = Array.from(new Set(tokens)).sort();
  return hasher(`${toolName}:para:${uniqueSorted.join(" ")}`);
}
