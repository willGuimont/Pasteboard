import { App, Editor, MarkdownView, TFile } from "obsidian";
import {
  computeBlockAnchor,
  computeSelectionOccurrence,
  findBlockIdLine,
  findBlockLineRange,
  findInlineAnchorRange,
  findNearestHeading,
  formatAnchorQuotePreview,
} from "./blocks";
import { parseWikilink } from "./wikilinks";
import type { FragmentStore } from "../store/fragmentStore";

export interface CreatedAnchorResult {
  /** Wikilink pointing to the anchored block or heading, e.g. "[[My Essay#^p7k2m9]]" */
  targetLink: string;
  /** Short readable snippet of the anchored block or selection */
  snippet: string;
  /** 0-based anchored line number */
  line: number;
  /** Selected word/sentence inside the block, or empty string for whole-block anchor */
  anchorText: string;
  /** 1-based occurrence index when anchorText repeats in the block (null if 1 or unused) */
  anchorOccurrence: number | null;
}

/**
 * Ensure the block (or heading) under the cursor/selection in `editor` has a stable Obsidian anchor
 * (reusing an existing ^blockId or inserting a new one on paragraphs/list items/quotes,
 * or linking directly to a heading). If text is selected within the block, also captures
 * `anchorText` (and occurrence index) so margin highlights attach to the exact word/sentence.
 */
export function anchorCurrentEditorBlock(
  editor: Editor,
  file: TFile,
  store: FragmentStore
): CreatedAnchorResult | null {
  const from = editor.getCursor("from");
  const to = editor.getCursor("to");
  const hasSelection = from.line !== to.line || from.ch !== to.ch;
  const rawSelection = hasSelection ? editor.getSelection() : "";

  const totalLines = editor.lineCount();
  const lines: string[] = [];
  for (let i = 0; i < totalLines; i++) {
    lines.push(editor.getLine(i));
  }

  const anchor = computeBlockAnchor(lines, from.line);
  if (!anchor) return null;

  // Capture inline word/sentence selection if it lives cleanly inside this block
  let anchorText = "";
  let anchorOccurrence: number | null = null;
  if (hasSelection && rawSelection.trim().length > 0) {
    const blockRange = findBlockLineRange(lines, anchor.anchorLine);
    if (from.line >= blockRange.startLine && to.line <= blockRange.endLine) {
      // Trim only accidental leading/trailing whitespace while adjusting start offset
      const leadTrim = rawSelection.length - rawSelection.trimStart().length;
      const trimmedSel = rawSelection.trim();
      if (trimmedSel.length > 0 && trimmedSel.length <= 500) {
        anchorText = trimmedSel;
        const occ = computeSelectionOccurrence(
          lines,
          blockRange.startLine,
          blockRange.endLine,
          from.line,
          from.ch + leadTrim,
          trimmedSel
        );
        anchorOccurrence = occ > 1 ? occ : null;
      }
    }
  }

  if (anchor.kind === "block" && anchor.needsInsert) {
    const existingLine = editor.getLine(anchor.anchorLine);
    const trimmedRight = existingLine.replace(/\s+$/, "");
    const suffix = trimmedRight.length > 0 ? ` ^${anchor.value}` : `^${anchor.value}`;
    editor.replaceRange(
      suffix,
      { line: anchor.anchorLine, ch: trimmedRight.length },
      { line: anchor.anchorLine, ch: existingLine.length }
    );
  }

  const subpath = anchor.kind === "block" ? `#^${anchor.value}` : `#${anchor.value}`;
  const targetLink = store.makeWikilinkToFile(file, subpath);

  return {
    targetLink,
    snippet: anchorText ? formatAnchorQuotePreview(anchorText) : anchor.snippet,
    line: anchor.anchorLine,
    anchorText,
    anchorOccurrence,
  };
}

/**
 * Build a rich source wikilink for a selection inside `editor` (preferring existing block ID,
 * otherwise nearest heading, otherwise the note itself).
 */
export function buildSelectionSourceLink(
  editor: Editor,
  file: TFile,
  store: FragmentStore
): string {
  const cursor = editor.getCursor("from");
  const totalLines = editor.lineCount();
  const lines: string[] = [];
  for (let i = 0; i < totalLines; i++) {
    lines.push(editor.getLine(i));
  }

  const heading = findNearestHeading(lines, cursor.line);
  return store.makeWikilinkToFile(file, heading ? `#${heading}` : undefined);
}

/**
 * Navigate to a wikilink (supporting [[Note]], [[Note#Heading]], [[Note#^blockId]]),
 * opening the note in an existing Markdown pane if visible or opening it cleanly,
 * scrolling to the target line, and briefly selecting/highlighting it.
 */
export async function jumpToWikilink(
  app: App,
  rawLink: string,
  fromPath: string,
  anchorText?: string,
  anchorOccurrence?: number | null
): Promise<boolean> {
  const parsed = parseWikilink(rawLink);
  if (!parsed) return false;

  const targetFile = app.metadataCache.getFirstLinkpathDest(
    parsed.linkpath,
    fromPath
  );
  if (!targetFile) return false;

  // Prefer focusing an already-open Markdown leaf for this file
  let targetLeaf = app.workspace
    .getLeavesOfType("markdown")
    .find((leaf) => {
      const view = leaf.view;
      return view instanceof MarkdownView && view.file?.path === targetFile.path;
    });

  if (!targetLeaf) {
    targetLeaf = app.workspace.getLeaf(false);
    await targetLeaf.openFile(targetFile);
  } else {
    app.workspace.setActiveLeaf(targetLeaf, { focus: true });
  }

  const view = targetLeaf.view;
  if (!(view instanceof MarkdownView)) return true;

  // Always resolve against live editor lines FIRST so edits never jump to stale lines
  const editor = view.editor;
  const totalLines = editor.lineCount();
  const lines: string[] = [];
  for (let i = 0; i < totalLines; i++) {
    lines.push(editor.getLine(i));
  }

  let line: number | null = null;
  if (parsed.blockId) {
    const liveIdx = findBlockIdLine(lines, parsed.blockId);
    if (liveIdx !== -1) line = liveIdx;
  } else if (parsed.heading) {
    const targetH = parsed.heading.trim().toLowerCase();
    for (let i = 0; i < lines.length; i++) {
      const m = lines[i].match(/^#{1,6}\s+(.+?)(?:\s+#+)?\s*$/);
      if (m && m[1].trim().toLowerCase() === targetH) {
        line = i;
        break;
      }
    }
  }

  // Fallback to metadataCache if needed
  if (line === null) {
    const cache = app.metadataCache.getFileCache(targetFile);
    if (parsed.blockId && cache?.blocks) {
      const block = cache.blocks[parsed.blockId.toLowerCase()];
      if (block) line = block.position.start.line;
    } else if (parsed.heading && cache?.headings) {
      const targetH = parsed.heading.trim().toLowerCase();
      const heading = cache.headings.find(
        (h) => h.heading.trim().toLowerCase() === targetH
      );
      if (heading) line = heading.position.start.line;
    }
  }

  if (line !== null) {
    const clampedLine = Math.max(0, Math.min(line, Math.max(0, totalLines - 1)));
    let selFrom = { line: clampedLine, ch: 0 };
    let selTo = { line: clampedLine, ch: (lines[clampedLine] ?? "").length };

    if (anchorText) {
      const blockRange = findBlockLineRange(lines, clampedLine);
      const inline = findInlineAnchorRange(
        lines,
        blockRange.startLine,
        blockRange.endLine,
        anchorText,
        anchorOccurrence
      );
      if (inline) {
        selFrom = { line: inline.fromLine, ch: inline.fromCh };
        selTo = { line: inline.toLine, ch: inline.toCh };
      }
    }

    editor.setCursor(selFrom);
    editor.scrollIntoView({ from: selFrom, to: selTo }, true);
    editor.setSelection(selFrom, selTo);

    window.setTimeout(() => {
      try {
        if (view.editor === editor) {
          editor.setCursor(selFrom);
        }
      } catch {
        // ignore if editor closed
      }
    }, 950);
  }

  return true;
}

/**
 * Find the most recent active MarkdownView (useful when the Pasteboard sidebar has focus!).
 */
export function getPreferredMarkdownView(
  app: App,
  preferredFilePath?: string | null
): MarkdownView | null {
  const active = app.workspace.getActiveViewOfType(MarkdownView);
  if (active && (!preferredFilePath || active.file?.path === preferredFilePath)) {
    return active;
  }

  const leaves = app.workspace.getLeavesOfType("markdown");
  if (preferredFilePath) {
    const match = leaves.find(
      (leaf) =>
        leaf.view instanceof MarkdownView &&
        leaf.view.file?.path === preferredFilePath
    );
    if (match && match.view instanceof MarkdownView) {
      return match.view;
    }
  }

  if (active) return active;

  for (const leaf of leaves) {
    if (leaf.view instanceof MarkdownView) return leaf.view;
  }
  return null;
}

/**
 * Detect whether an image/attachment extension should be embedded with ![[file]].
 */
export function isEmbeddableExtension(ext: string): boolean {
  const lower = ext.toLowerCase().replace(/^\./, "");
  return [
    "png",
    "jpg",
    "jpeg",
    "gif",
    "webp",
    "svg",
    "bmp",
    "avif",
    "pdf",
    "mp3",
    "wav",
    "m4a",
    "ogg",
    "mp4",
    "webm",
    "mov",
  ].includes(lower);
}
