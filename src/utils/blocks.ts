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
