import { describe, expect, it } from "vitest";
import {
  computeBlockAnchor,
  computeSelectionOccurrence,
  extractBlockIdFromLine,
  findBlockIdLine,
  findBlockLineRange,
  findInlineAnchorRange,
  findNearestHeading,
  formatAnchorQuotePreview,
  generateBlockId,
  isPasteboardBlockId,
  makeBlockSnippet,
  stripUnusedPasteboardBlockIds,
} from "../src/utils/blocks";

describe("block anchor utilities", () => {
  it("extracts existing block IDs", () => {
    expect(extractBlockIdFromLine("Some paragraph ^p7k2m9")).toBe("p7k2m9");
    expect(extractBlockIdFromLine("No block id here")).toBeNull();
  });

  it("anchors directly to headings without inserting a block ID", () => {
    const lines = ["# Introduction", "", "Opening paragraph."];
    const anchor = computeBlockAnchor(lines, 0);
    expect(anchor).toEqual({
      kind: "heading",
      value: "Introduction",
      anchorLine: 0,
      needsInsert: false,
      snippet: "Introduction",
    });
  });

  it("reuses an existing block ID at the end of a multi-line paragraph", () => {
    const lines = [
      "First line of paragraph",
      "Second line of paragraph ^keep-me",
      "",
      "Next paragraph",
    ];
    const anchor = computeBlockAnchor(lines, 0);
    expect(anchor?.kind).toBe("block");
    expect(anchor?.value).toBe("keep-me");
    expect(anchor?.anchorLine).toBe(1);
    expect(anchor?.needsInsert).toBe(false);
  });

  it("generates a unique new block ID for an unanchored paragraph", () => {
    const lines = ["First line", "Second line", "", "Another paragraph ^p12345"];
    const anchor = computeBlockAnchor(lines, 0);
    expect(anchor?.kind).toBe("block");
    expect(anchor?.anchorLine).toBe(1);
    expect(anchor?.needsInsert).toBe(true);
    expect(anchor?.value).not.toBe("p12345");
    expect(anchor?.value).toMatch(/^p[a-z0-9]{5,}$/);
  });

  it("keeps list item anchors on the specific list item line", () => {
    const lines = ["- First point", "- Second point", "- Third point"];
    const anchor = computeBlockAnchor(lines, 1);
    expect(anchor?.anchorLine).toBe(1);
    expect(anchor?.snippet).toBe("Second point");
  });

  it("finds nearest heading above cursor while ignoring code fences", () => {
    const lines = [
      "# Real Heading",
      "```bash",
      "# Not a heading",
      "```",
      "Body text here",
    ];
    expect(findNearestHeading(lines, 4)).toBe("Real Heading");
  });

  it("avoids collisions when generating block IDs", () => {
    const existing = ["paaaaa", "pbbbbb"];
    const generated = generateBlockId(existing);
    expect(existing).not.toContain(generated);
  });

  it("makes clean preview snippets", () => {
    expect(makeBlockSnippet("> **Turner's fog** in [[Essay|Act I]] ^p7k2m9")).toBe(
      "Turner's fog in Act I"
    );
  });

  it("locates an inline word or sentence inside a block", () => {
    const lines = [
      "This opening scene mirrors Turner's obsession with industrial fog. ^p7k2m9",
    ];
    const range = findInlineAnchorRange(lines, 0, 0, "industrial fog");
    expect(range).toEqual({
      fromLine: 0,
      fromCh: 51,
      toLine: 0,
      toCh: 65,
    });
  });

  it("disambiguates repeated words within the same paragraph via occurrence", () => {
    const lines = ["Fog rolls in, and the fog never lifts. ^p7k2m9"];
    const occ = computeSelectionOccurrence(lines, 0, 0, 0, 22, "fog");
    expect(occ).toBe(1);

    const lines2 = ["the fog rolls in, and the fog never lifts. ^p7k2m9"];
    const occ2 = computeSelectionOccurrence(lines2, 0, 0, 0, 26, "fog");
    expect(occ2).toBe(2);

    const range = findInlineAnchorRange(lines2, 0, 0, "fog", 2);
    expect(range).toEqual({ fromLine: 0, fromCh: 26, toLine: 0, toCh: 29 });
  });

  it("handles multi-line inline selections and graceful fallback when deleted", () => {
    const lines = [
      "First sentence starts here",
      "and finishes on line two. ^p7k2m9",
      "",
      "Next paragraph",
    ];
    const block = findBlockLineRange(lines, 1);
    expect(block).toEqual({ startLine: 0, endLine: 1 });

    const range = findInlineAnchorRange(
      lines,
      block.startLine,
      block.endLine,
      "starts here\nand finishes"
    );
    expect(range).toEqual({ fromLine: 0, fromCh: 15, toLine: 1, toCh: 12 });

    expect(
      findInlineAnchorRange(lines, block.startLine, block.endLine, "rewritten phrase")
    ).toBeNull();
    expect(formatAnchorQuotePreview("industrial fog")).toBe("“industrial fog”");
  });

  it("finds block IDs even after lines shift or text is typed after ^id", () => {
    const lines = [
      "New intro line 1",
      "New intro line 2",
      "Moved paragraph ^p7k2m9 with extra text typed after",
    ];
    expect(findBlockIdLine(lines, "p7k2m9")).toBe(2);
    expect(findBlockIdLine(lines, "missing")).toBe(-1);
  });

  it("strips only unused Pasteboard-generated block IDs and preserves user IDs", () => {
    expect(isPasteboardBlockId("p7k2m9")).toBe(true);
    expect(isPasteboardBlockId("custom-note-id")).toBe(false);

    const lines = [
      "Keep active margin block ^p11111",
      "Remove checked-off Pasteboard block ^p22222",
      "Preserve user hand-written block ^my-own-anchor",
      "Normal line without block id",
    ];
    const result = stripUnusedPasteboardBlockIds(lines, new Set(["p11111"]));
    expect(result.removedIds).toEqual(["p22222"]);
    expect(result.lines).toEqual([
      "Keep active margin block ^p11111",
      "Remove checked-off Pasteboard block",
      "Preserve user hand-written block ^my-own-anchor",
      "Normal line without block id",
    ]);
  });
});
