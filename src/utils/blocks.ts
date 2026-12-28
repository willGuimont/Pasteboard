import type { InlineTextRange } from "../types";

/**
 * Utilities for working with Obsidian Block IDs (^pb-xxxxxx) and Markdown blocks.
 * Kept pure (no Obsidian runtime imports) so they are thoroughly unit-testable.
 */

const EXISTING_BLOCK_ID_RE = /(?:^|\s)\^([a-zA-Z0-9-]+)\s*$/;
const HEADING_RE = /^(#{1,6})\s+(.+?)(?:\s+#+)?\s*$/;
const FENCE_RE = /^\s*(`{3,}|~{3,})/;

/**
 * Extract an existing trailing Obsidian block ID from a line, if present.
 */
export function extractBlockIdFromLine(line: string): string | null {
  const match = line.match(EXISTING_BLOCK_ID_RE);
  return match ? match[1] : null;
}

/**
 * Find the 0-based line index of a specific block ID in `lines`.
 * Prefers standard trailing `^id` at end of line, with a fallback match if text was typed after `^id`.
 */
export function findBlockIdLine(lines: string[], blockId: string): number {
  const target = blockId.toLowerCase();
  for (let i = 0; i < lines.length; i++) {
    const trailing = extractBlockIdFromLine(lines[i]);
    if (trailing && trailing.toLowerCase() === target) {
      return i;
    }
  }
  const escaped = blockId.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const inlineRe = new RegExp(`(?:^|\\s)\\^${escaped}(?=\\s|$)`, "i");
  for (let i = 0; i < lines.length; i++) {
    if (inlineRe.test(lines[i])) {
      return i;
    }
  }
  return -1;
}

/**
 * Strip a trailing Obsidian block ID from a line for clean display previews.
 */
export function stripBlockIdFromLine(line: string): string {
  return line.replace(/\s*\^[a-zA-Z0-9-]+\s*$/, "").trim();
}

/**
 * Generate a short, readable, unique Obsidian block ID (e.g. "p7k2m9").
 */
export function generateBlockId(existingIds: Iterable<string> = []): string {
  const used = new Set<string>();
  for (const id of existingIds) {
    used.add(id.toLowerCase());
  }

  const alphabet = "abcdefghjkmnpqrstuvwxyz23456789";
  for (let attempt = 0; attempt < 50; attempt++) {
    let candidate = "p";
    for (let i = 0; i < 5; i++) {
      candidate += alphabet[Math.floor(Math.random() * alphabet.length)];
    }
    if (!used.has(candidate)) {
      return candidate;
    }
  }
  return `p${Date.now().toString(36).slice(-6)}`;
}

/**
 * Collect all existing block IDs present in an array of lines.
 */
export function collectExistingBlockIds(lines: string[]): Set<string> {
  const ids = new Set<string>();
  for (const line of lines) {
    const id = extractBlockIdFromLine(line);
    if (id) ids.add(id);
  }
  return ids;
}

/**
 * Find the nearest heading above (or at) the given 0-based line number.
 */
export function findNearestHeading(lines: string[], lineNumber: number): string | null {
  const clamped = Math.max(0, Math.min(lineNumber, lines.length - 1));
  let inFence = false;
  let lastHeading: string | null = null;

  for (let i = 0; i <= clamped; i++) {
    const line = lines[i];
    if (FENCE_RE.test(line)) {
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;
    const match = line.match(HEADING_RE);
    if (match) {
      lastHeading = stripBlockIdFromLine(match[2]).trim();
    }
  }

  return lastHeading;
}

export interface BlockAnchorTarget {
  /** Whether the anchor is a heading or a block ID */
  kind: "heading" | "block";
  /** For heading: heading text; for block: block ID without leading ^ */
  value: string;
  /** 0-based line index where the block ID resides (or should be inserted) */
  anchorLine: number;
  /** True if we need to append ` ^<id>` to anchorLine */
  needsInsert: boolean;
  /** Short clean snippet of the anchored block */
  snippet: string;
}

/**
 * Given all lines of a note and a cursor line, determine the best anchor target:
 * - If cursor is on a heading line -> anchor directly to that heading (no ^id needed!).
 * - If cursor is on a blank line -> look upward for the nearest non-blank block line.
 * - If the block is a normal paragraph / list item / quote -> find the last line of
 *   that block (where Obsidian expects `^block-id`), reuse existing block ID if present,
 *   otherwise generate a new unique one.
 */
export function computeBlockAnchor(
  lines: string[],
  cursorLine: number
): BlockAnchorTarget | null {
  if (lines.length === 0) return null;

  let lineIdx = Math.max(0, Math.min(cursorLine, lines.length - 1));

  // If cursor is on an empty line, search upward then downward for a non-empty line
  if (lines[lineIdx].trim() === "") {
    let found = -1;
    for (let i = lineIdx - 1; i >= 0; i--) {
      if (lines[i].trim() !== "") {
        found = i;
        break;
      }
    }
    if (found === -1) {
      for (let i = lineIdx + 1; i < lines.length; i++) {
        if (lines[i].trim() !== "") {
          found = i;
          break;
        }
      }
    }
    if (found === -1) return null;
    lineIdx = found;
  }

  const currentLine = lines[lineIdx];

  // Heading line -> anchor cleanly to the heading itself!
  const headingMatch = currentLine.match(HEADING_RE);
  if (headingMatch) {
    const headingText = stripBlockIdFromLine(headingMatch[2]).trim();
    return {
      kind: "heading",
      value: headingText,
      anchorLine: lineIdx,
      needsInsert: false,
      snippet: headingText,
    };
  }

  // For list items, keep anchor on the list item line itself.
  // For multi-line paragraphs / blockquotes, walk down to the last contiguous non-empty line.
  const isListItem = /^\s*(?:[-*+]|\d+[.)])\s+/.test(currentLine);
  let anchorLine = lineIdx;

  if (!isListItem) {
    const isQuote = /^\s*>/.test(currentLine);
    while (anchorLine + 1 < lines.length) {
      const nextLine = lines[anchorLine + 1];
      if (nextLine.trim() === "") break;
      if (HEADING_RE.test(nextLine)) break;
      if (/^\s*(?:[-*+]|\d+[.)])\s+/.test(nextLine)) break;
      if (FENCE_RE.test(nextLine)) break;
      if (isQuote && !/^\s*>/.test(nextLine)) break;
      if (!isQuote && /^\s*>/.test(nextLine)) break;
      anchorLine++;
    }
  }

  const targetLineText = lines[anchorLine];
  const existingId = extractBlockIdFromLine(targetLineText);
  const snippet = makeBlockSnippet(lines[lineIdx]);

  if (existingId) {
    return {
      kind: "block",
      value: existingId,
      anchorLine,
      needsInsert: false,
      snippet,
    };
  }

  const existingIds = collectExistingBlockIds(lines);
  const newId = generateBlockId(existingIds);

  return {
    kind: "block",
    value: newId,
    anchorLine,
    needsInsert: true,
    snippet,
  };
}

/**
 * Produce a short, clean preview snippet from a line of Markdown.
 */
export function makeBlockSnippet(line: string, maxLength = 56): string {
  const clean = stripBlockIdFromLine(line)
    .replace(/^#+\s*/, "")
    .replace(/^>\s*/, "")
    .replace(/^\s*(?:[-*+]|\d+[.)])\s+(?:\[[ xX]\]\s+)?/, "")
    .replace(/\[\[([^\]|]+)(?:\|([^\]]+))?\]\]/g, (_, target, alias) => alias || target)
    .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
    .replace(/[`*_~]/g, "")
    .trim();

  if (!clean) return "Anchored block";
  if (clean.length <= maxLength) return clean;
  return `${clean.slice(0, maxLength - 1).trimEnd()}…`;
}

/**
 * Find the contiguous [startLine, endLine] range of the Markdown block containing `lineIdx`.
 */
export function findBlockLineRange(
  lines: string[],
  lineIdx: number
): { startLine: number; endLine: number } {
  if (lines.length === 0) return { startLine: 0, endLine: 0 };
  const clamped = Math.max(0, Math.min(lineIdx, lines.length - 1));
  const cur = lines[clamped];

  if (HEADING_RE.test(cur) || /^\s*(?:[-*+]|\d+[.)])\s+/.test(cur)) {
    return { startLine: clamped, endLine: clamped };
  }

  const isQuote = /^\s*>/.test(cur);
  let startLine = clamped;
  while (startLine > 0) {
    const prev = lines[startLine - 1];
    if (prev.trim() === "") break;
    if (HEADING_RE.test(prev)) break;
    if (/^\s*(?:[-*+]|\d+[.)])\s+/.test(prev)) break;
    if (FENCE_RE.test(prev)) break;
    if (isQuote && !/^\s*>/.test(prev)) break;
    if (!isQuote && /^\s*>/.test(prev)) break;
    startLine--;
  }

  let endLine = clamped;
  while (endLine + 1 < lines.length) {
    const next = lines[endLine + 1];
    if (next.trim() === "") break;
    if (HEADING_RE.test(next)) break;
    if (/^\s*(?:[-*+]|\d+[.)])\s+/.test(next)) break;
    if (FENCE_RE.test(next)) break;
    if (isQuote && !/^\s*>/.test(next)) break;
    if (!isQuote && /^\s*>/.test(next)) break;
    endLine++;
  }

  return { startLine, endLine };
}

/**
 * Compute the 1-based occurrence index of `selectedText` starting at `(selFromLine, selFromCh)`
 * within the block `[startLine, endLine]`.
 */
export function computeSelectionOccurrence(
  lines: string[],
  startLine: number,
  endLine: number,
  selFromLine: number,
  selFromCh: number,
  selectedText: string
): number {
  if (!selectedText) return 1;
  const blockLines = lines.slice(startLine, endLine + 1);
  const blockText = blockLines.join("\n");

  // Compute flat offset of (selFromLine, selFromCh) inside blockText
  let targetOffset = 0;
  for (let i = startLine; i < selFromLine && i <= endLine; i++) {
    targetOffset += lines[i].length + 1; // +1 for "\n"
  }
  targetOffset += selFromCh;

  let count = 0;
  let searchFrom = 0;
  while (searchFrom <= blockText.length) {
    const idx = blockText.indexOf(selectedText, searchFrom);
    if (idx === -1) break;
    count++;
    if (idx >= targetOffset) {
      return count;
    }
    searchFrom = idx + 1;
  }

  return Math.max(1, count);
}

/**
 * Locate the exact inline line/column range of `anchorText` (word, phrase, or sentence)
 * within the block `[startLine, endLine]`. Falls back to the first match if the requested
 * occurrence no longer exists, or returns null if the text was rewritten out of the block.
 */
export function findInlineAnchorRange(
  lines: string[],
  startLine: number,
  endLine: number,
  anchorText: string,
  occurrence?: number | null
): InlineTextRange | null {
  const needle = anchorText;
  if (!needle || lines.length === 0) return null;

  const s = Math.max(0, Math.min(startLine, lines.length - 1));
  const e = Math.max(s, Math.min(endLine, lines.length - 1));
  const blockLines = lines.slice(s, e + 1);
  const blockText = blockLines.join("\n");

  const wanted = occurrence && occurrence > 0 ? occurrence : 1;
  let foundOffset = -1;
  let firstOffset = -1;
  let count = 0;
  let searchFrom = 0;

  while (searchFrom <= blockText.length) {
    const idx = blockText.indexOf(needle, searchFrom);
    if (idx === -1) break;
    if (firstOffset === -1) firstOffset = idx;
    count++;
    if (count === wanted) {
      foundOffset = idx;
      break;
    }
    searchFrom = idx + 1;
  }

  const startOffset = foundOffset !== -1 ? foundOffset : firstOffset;
  if (startOffset === -1) return null;
  const endOffset = startOffset + needle.length;

  const fromPos = offsetToLineCh(blockLines, s, startOffset);
  const toPos = offsetToLineCh(blockLines, s, endOffset);

  return {
    fromLine: fromPos.line,
    fromCh: fromPos.ch,
    toLine: toPos.line,
    toCh: toPos.ch,
  };
}

function offsetToLineCh(
  blockLines: string[],
  baseLine: number,
  offset: number
): { line: number; ch: number } {
  let remaining = offset;
  for (let i = 0; i < blockLines.length; i++) {
    const len = blockLines[i].length;
    if (remaining <= len) {
      return { line: baseLine + i, ch: remaining };
    }
    remaining -= len + 1; // +1 for "\n"
  }
  const lastIdx = Math.max(0, blockLines.length - 1);
  return { line: baseLine + lastIdx, ch: blockLines[lastIdx]?.length ?? 0 };
}

/**
 * Identify Pasteboard-generated block IDs (e.g. "p7k2m9") so automated cleanup
 * never strips a user's own hand-written block IDs.
 */
export function isPasteboardBlockId(id: string): boolean {
  return /^p[a-z0-9]{5,}$/i.test(id);
}

/**
 * Strip Pasteboard-generated trailing block IDs from `lines` unless they are in `keepIds`.
 * Returns updated lines and the list of removed block IDs.
 */
export function stripUnusedPasteboardBlockIds(
  lines: string[],
  keepIds: Set<string>
): { lines: string[]; removedIds: string[] } {
  const keepLower = new Set<string>();
  for (const id of keepIds) keepLower.add(id.toLowerCase());

  const removedIds: string[] = [];
  const nextLines = lines.map((line) => {
    const id = extractBlockIdFromLine(line);
    if (!id) return line;
    if (!isPasteboardBlockId(id)) return line;
    if (keepLower.has(id.toLowerCase())) return line;

    removedIds.push(id);
    return line.replace(/\s*\^[a-zA-Z0-9-]+\s*$/, "");
  });

  return { lines: nextLines, removedIds };
}
export function formatAnchorQuotePreview(
  anchorText: string,
  maxLength = 46
): string {
  const singleLine = anchorText.replace(/\s+/g, " ").trim();
  if (!singleLine) return "Anchored selection";
  const clipped =
    singleLine.length <= maxLength
      ? singleLine
      : `${singleLine.slice(0, maxLength - 1).trimEnd()}…`;
  return `“${clipped}”`;
}
