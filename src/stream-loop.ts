import type { HashFunction } from "./types.ts";

export const STREAM_SCAN_STEP_CHARS = 80;
export const STREAM_MIN_TOTAL_CHARS = 160;
const STREAM_MIN_SEGMENT_CHARS = 44;
const STREAM_MIN_SEGMENT_WORDS = 6;
const STREAM_PENDING_TAIL_MAX_CHARS = 8192;
const STREAM_MAX_COMMITTED_HASHES = 4096;
const STREAM_RECENT_SEGMENTS_MAX = 64;

const SENTENCE_SPLIT_RE = /(?<=[.!?。])\s+/;
const SENTENCE_GLOBAL_RE = /(?<=[.!?。])\s+/g;
const CLAUSE_SPLIT_RE = /(?<=[\]}]),\s*|(?<=;)\s*/;
const CLAUSE_GLOBAL_RE = /(?<=[\]}]),\s*|(?<=;)\s*/g;
const CODE_FENCE_RE = /^(?:```|~~~)/;

export interface ChannelStreamState {
  pendingTail: string;
  pendingChars: number;
  rawChars: number;
  snapshotHead: string;
  inCodeFence: boolean;
  committedCounts: Map<string, number>;
  codeFenceCounts: Map<string, number>;
  recentSegments: Array<{ hash: string; isStructured: boolean; qualifiable: boolean }>;
}

export function createChannelStreamState(): ChannelStreamState {
  return {
    pendingTail: "",
    pendingChars: 0,
    rawChars: 0,
    snapshotHead: "",
    inCodeFence: false,
    committedCounts: new Map(),
    codeFenceCounts: new Map(),
    recentSegments: [],
  };
}

function incrementBoundedMap(map: Map<string, number>, key: string): number {
  const next = (map.get(key) ?? 0) + 1;
  if (map.has(key)) {
    map.delete(key);
  } else if (map.size >= STREAM_MAX_COMMITTED_HASHES) {
    const oldestKey = map.keys().next().value;
    if (oldestKey !== undefined) {
      map.delete(oldestKey);
    }
  }
  map.set(key, next);
  return next;
}

function qualifyStreamSegment(rawSeg: string): string | null {
  const seg = rawSeg.replace(/\s+/g, " ").trim();
  if (seg.length < STREAM_MIN_SEGMENT_CHARS) return null;
  if (/^(?:```|~~~|[-=*_#|>]{3,}$)/.test(seg)) return null;
  const words = seg.split(" ");
  if (words.length >= STREAM_MIN_SEGMENT_WORDS) return seg;
  // Also detect dense structured JSON/code repetitions lacking spaces
  if (/[{}\[\]":,]/.test(seg)) {
    const structuralTokens = seg.split(/[\s,:{}\[\]"']+/).filter(Boolean);
    if (structuralTokens.length >= 4) return seg;
  }
  return null;
}

function splitLineIntoSegments(line: string): string[] {
  const norm = line.trim();
  if (!norm) return [];
  // Split on prose sentence endings, or sub-split giant single-line JSON/semicolon runs >240 chars
  const parts = line.split(SENTENCE_SPLIT_RE);
  const out: string[] = [];
  for (const p of parts) {
    if (p.length > 240 && CLAUSE_SPLIT_RE.test(p)) {
      for (const sub of p.split(CLAUSE_SPLIT_RE)) {
        if (sub.trim()) out.push(sub);
      }
    } else if (p.trim()) {
      out.push(p);
    }
  }
  return out;
}

function looksLikeStructuredData(seg: string): boolean {
  const trimmed = seg.trim();
  if (!trimmed) return false;
  // XML / SVG / HTML tags, JSON object/array lines, SQL dump inserts, or code assignment/brackets
  if (
    /^<[A-Za-z!/][^>]*>$/.test(trimmed) ||
    /^<[A-Za-z][A-Za-z0-9:_-]*(?:\s+[^>]+)?\/?>$/.test(trimmed)
  ) {
    return true;
  }
  if (/^[\[{].*[\]}],?$/.test(trimmed)) {
    return true;
  }
  if (
    /^(?:INSERT\s+INTO|VALUES\s*\(|import\s+|export\s+|const\s+|let\s+|var\s+|function\s+|return\s+|case\s+)/i.test(
      trimmed
    )
  ) {
    return true;
  }
  // High structural punctuation density without natural prose endings
  const punctMatches = trimmed.match(/[{}\[\]":;<>=]/g);
  if (punctMatches && punctMatches.length >= 6 && !/[.!?。]$/.test(trimmed)) {
    return true;
  }
  return false;
}

function computePeriodicCodeRepeatCount(
  segments: Array<{ hash: string; isStructured: boolean; qualifiable: boolean }>
): number {
  if (segments.length === 0) return 0;
  let best = 0;
  for (let period = 1; period <= 8; period++) {
    if (segments.length < period * 2) continue;
    let hasQualifiable = false;
    for (let k = 0; k < period; k++) {
      if (segments[segments.length - period + k].qualifiable) {
        hasQualifiable = true;
        break;
      }
    }
    if (!hasQualifiable) continue;

    let cycleCount = 1;
    for (let pos = segments.length - 1 - period; pos >= period - 1; pos -= period) {
      let cycleMatches = true;
      for (let k = 0; k < period; k++) {
        const curIdx = segments.length - period + k;
        const prevIdx = pos - (period - 1) + k;
        if (
          prevIdx < 0 ||
          !segments[prevIdx].isStructured ||
          !segments[curIdx].isStructured ||
          segments[prevIdx].hash !== segments[curIdx].hash
        ) {
          cycleMatches = false;
          break;
        }
      }
      if (cycleMatches) {
        cycleCount += 1;
      } else {
        break;
      }
    }
    if (cycleCount > best) best = cycleCount;
  }
  return best;
}

function evaluateStructuredRepeat(
  recentSegments: Array<{ hash: string; isStructured: boolean; qualifiable: boolean }>,
  scatteredCount: number,
  threshold: number
): number {
  const periodicCount = computePeriodicCodeRepeatCount(recentSegments);
  if (periodicCount >= threshold) return periodicCount;
  if (scatteredCount >= Math.max(threshold * 2, 8)) return scatteredCount;
  return 0;
}

function recordCompletedSegment(
  ch: ChannelStreamState,
  rawSeg: string,
  inFence: boolean,
  threshold: number,
  hasher: HashFunction
): number {
  const normalizedSeg = rawSeg.replace(/\s+/g, " ").trim();
  if (!normalizedSeg) return 0;

  const isStructured = inFence || looksLikeStructuredData(normalizedSeg);
  const seg = qualifyStreamSegment(rawSeg);
  if (!seg) {
    if (isStructured) {
      ch.recentSegments.push({
        hash: hasher(normalizedSeg),
        isStructured: true,
        qualifiable: false,
      });
      if (ch.recentSegments.length > STREAM_RECENT_SEGMENTS_MAX) {
        ch.recentSegments.splice(0, ch.recentSegments.length - STREAM_RECENT_SEGMENTS_MAX);
      }
      const periodicCount = computePeriodicCodeRepeatCount(ch.recentSegments);
      if (periodicCount >= threshold) return periodicCount;
    }
    return 0;
  }

  const h = hasher(seg);
  ch.recentSegments.push({ hash: h, isStructured, qualifiable: true });
  if (ch.recentSegments.length > STREAM_RECENT_SEGMENTS_MAX) {
    ch.recentSegments.splice(0, ch.recentSegments.length - STREAM_RECENT_SEGMENTS_MAX);
  }

  if (isStructured) {
    const scatteredCount = incrementBoundedMap(ch.codeFenceCounts, h);
    return evaluateStructuredRepeat(ch.recentSegments, scatteredCount, threshold);
  }

  return incrementBoundedMap(ch.committedCounts, h);
}

export function ingestDeltaChunk(
  channel: "thinking" | "text",
  ch: ChannelStreamState,
  rawChunk: string,
  threshold: number,
  hasher: HashFunction
): { maxRepeat: number; sawBoundary: boolean } {
  if (!rawChunk) return { maxRepeat: 0, sawBoundary: false };
  ch.rawChars += rawChunk.length;
  ch.pendingChars += rawChunk.length;
  const normalizedChunk = rawChunk.replace(/\r\n/g, "\n");
  ch.pendingTail += normalizedChunk;

  let maxRepeat = 0;
  let sawBoundary = normalizedChunk.includes("\n");

  // 1. Flush all newline-terminated lines first (keeping fence tracking exact)
  const lastNewline = ch.pendingTail.lastIndexOf("\n");
  if (lastNewline !== -1) {
    const completedBlock = ch.pendingTail.slice(0, lastNewline);
    ch.pendingTail = ch.pendingTail.slice(lastNewline + 1);
    for (const line of completedBlock.split("\n")) {
      const trimmedLine = line.trim();
      if (channel === "text" && CODE_FENCE_RE.test(trimmedLine)) {
        const inlineClosed = !ch.inCodeFence && /^(`{3,}|~{3,}).+\1\s*$/.test(trimmedLine);
        if (!inlineClosed) {
          ch.inCodeFence = !ch.inCodeFence;
          continue;
        }
      }
      for (const seg of splitLineIntoSegments(line)) {
        const c = recordCompletedSegment(ch, seg, ch.inCodeFence, threshold, hasher);
        if (c > maxRepeat) maxRepeat = c;
      }
    }
  }

  // 2. For prose (outside code fences), flush complete sentence-terminated segments before the trailing fragment
  if (!ch.inCodeFence && ch.pendingTail.length > 0) {
    SENTENCE_GLOBAL_RE.lastIndex = 0;
    let lastBreak = -1;
    let m: RegExpExecArray | null;
    while ((m = SENTENCE_GLOBAL_RE.exec(ch.pendingTail)) !== null) {
      lastBreak = m.index + m[0].length;
    }
    if (lastBreak > 0) {
      sawBoundary = true;
      const completedProse = ch.pendingTail.slice(0, lastBreak);
      ch.pendingTail = ch.pendingTail.slice(lastBreak);
      for (const seg of splitLineIntoSegments(completedProse)) {
        const c = recordCompletedSegment(ch, seg, false, threshold, hasher);
        if (c > maxRepeat) maxRepeat = c;
      }
    }
  }

  // 3. Flush comma/semicolon-separated clauses in giant single-line JSON/structured output (>240 chars)
  if (ch.pendingTail.length > 240) {
    CLAUSE_GLOBAL_RE.lastIndex = 0;
    let lastClauseBreak = -1;
    let m: RegExpExecArray | null;
    while ((m = CLAUSE_GLOBAL_RE.exec(ch.pendingTail)) !== null) {
      lastClauseBreak = m.index + m[0].length;
    }
    if (lastClauseBreak > 0) {
      sawBoundary = true;
      const completedClauses = ch.pendingTail.slice(0, lastClauseBreak);
      ch.pendingTail = ch.pendingTail.slice(lastClauseBreak);
      for (const rawClause of completedClauses.split(CLAUSE_SPLIT_RE)) {
        const c = recordCompletedSegment(ch, rawClause, ch.inCodeFence, threshold, hasher);
        if (c > maxRepeat) maxRepeat = c;
      }
    }
  }

  // Bound unfinished single-line tail so memory cannot grow unbounded on zero-delimiter streams
  if (ch.pendingTail.length > STREAM_PENDING_TAIL_MAX_CHARS) {
    ch.pendingTail = ch.pendingTail.slice(-STREAM_PENDING_TAIL_MAX_CHARS);
  }

  return { maxRepeat, sawBoundary };
}

export function peekTrailingRepeatCount(
  ch: ChannelStreamState,
  threshold: number,
  hasher: HashFunction
): number {
  const seg = qualifyStreamSegment(ch.pendingTail);
  if (!seg) return 0;
  const h = hasher(seg);
  const isStructured = ch.inCodeFence || looksLikeStructuredData(seg);
  if (isStructured) {
    const withTail = [...ch.recentSegments, { hash: h, isStructured: true, qualifiable: true }];
    const scatteredCount = (ch.codeFenceCounts.get(h) ?? 0) + 1;
    return evaluateStructuredRepeat(withTail, scatteredCount, threshold);
  }
  return (ch.committedCounts.get(h) ?? 0) + 1;
}

export function syncSnapshotToChannel(
  channel: "thinking" | "text",
  currentCh: ChannelStreamState,
  fullSnapshot: string,
  threshold: number,
  hasher: HashFunction
): { nextState: ChannelStreamState; maxRepeat: number; sawBoundary: boolean } {
  let ch = currentCh;
  const head = fullSnapshot.slice(0, 64);
  if (
    fullSnapshot.length < ch.rawChars ||
    (ch.snapshotHead && !fullSnapshot.startsWith(ch.snapshotHead))
  ) {
    ch = createChannelStreamState();
  }
  if (
    head &&
    (!ch.snapshotHead ||
      (ch.snapshotHead.length < 64 &&
        head.length > ch.snapshotHead.length &&
        head.startsWith(ch.snapshotHead)))
  ) {
    ch.snapshotHead = head;
  }
  const delta = fullSnapshot.slice(ch.rawChars);
  if (!delta) {
    return { nextState: ch, maxRepeat: 0, sawBoundary: false };
  }
  const res = ingestDeltaChunk(channel, ch, delta, threshold, hasher);
  return { nextState: ch, ...res };
}
