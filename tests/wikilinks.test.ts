import { describe, expect, it } from "vitest";
import {
  formatWikilink,
  linkBasename,
  parseWikilink,
  slugifyText,
  stripFrontmatter,
} from "../src/utils/wikilinks";

describe("parseWikilink", () => {
  it("parses plain note wikilinks", () => {
    expect(parseWikilink("[[My Essay]]")).toEqual({
      raw: "[[My Essay]]",
      linkpath: "My Essay",
      subpath: "",
      blockId: null,
      heading: null,
      alias: null,
    });
  });

  it("parses block-anchored wikilinks", () => {
    expect(parseWikilink("[[Essays/Turner Review#^p7k2m9]]")).toEqual({
      raw: "[[Essays/Turner Review#^p7k2m9]]",
      linkpath: "Essays/Turner Review",
      subpath: "#^p7k2m9",
      blockId: "p7k2m9",
      heading: null,
      alias: null,
    });
  });

  it("parses heading links with aliases", () => {
    expect(parseWikilink("[[My Essay#Act II|Second Act]]")).toEqual({
      raw: "[[My Essay#Act II|Second Act]]",
      linkpath: "My Essay",
      subpath: "#Act II",
      blockId: null,
      heading: "Act II",
      alias: "Second Act",
    });
  });

  it("parses markdown links too", () => {
    expect(parseWikilink("[Read](My%20Essay.md#^abc123)")).toEqual({
      raw: "[Read](My%20Essay.md#^abc123)",
      linkpath: "My Essay",
      subpath: "#^abc123",
      blockId: "abc123",
      heading: null,
      alias: "Read",
    });
  });
});

describe("formatWikilink & helpers", () => {
  it("formats wikilinks cleanly", () => {
    expect(formatWikilink("My Essay.md", "^p7k2m9")).toBe("[[My Essay#^p7k2m9]]");
    expect(formatWikilink("My Essay", "#Act II")).toBe("[[My Essay#Act II]]");
    expect(formatWikilink("My Essay")).toBe("[[My Essay]]");
  });

  it("extracts basenames and slugs", () => {
    expect(linkBasename("Essays/2026/Turner.md")).toBe("Turner");
    expect(slugifyText('> "Rain, Steam and Speed" — J.M.W. Turner')).toBe(
      "rain-steam-and-speed-j-m-w-turner"
    );
    expect(slugifyText("![[painting.jpg]]")).toBe("image");
  });

  it("strips YAML frontmatter cleanly", () => {
    const md = "---\nstatus: open\ntargets:\n  - \"[[Essay]]\"\n---\n\nHello world\n";
    expect(stripFrontmatter(md)).toBe("Hello world\n");
    expect(stripFrontmatter("No frontmatter")).toBe("No frontmatter");
  });
});
