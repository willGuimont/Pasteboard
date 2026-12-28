import { describe, expect, it } from "vitest";
import {
  computeBlockAnchor,
  extractBlockIdFromLine,
  findNearestHeading,
  generateBlockId,
  makeBlockSnippet,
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
});
