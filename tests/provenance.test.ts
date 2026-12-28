import { describe, expect, it } from "vitest";
import {
  buildCitedInsertion,
  extractClipFromPayload,
  formatRelativeTime,
} from "../src/utils/provenance";

describe("extractClipFromPayload", () => {
  it("extracts bare URLs with hostname context", () => {
    const clip = extractClipFromPayload("https://www.theguardian.com/art/turner");
    expect(clip.body).toBe("https://www.theguardian.com/art/turner");
    expect(clip.sourceUrl).toBe("https://www.theguardian.com/art/turner");
    expect(clip.sourceContext).toBe("theguardian.com");
  });

  it("extracts SourceURL from browser HTML clipboard payload", () => {
    const html =
      "Version:0.9\nSourceURL:https://example.org/essay\n<!--StartFragment--><p>Great quote</p><!--EndFragment-->";
    const clip = extractClipFromPayload("Great quote", html);
    expect(clip.body).toBe("Great quote");
    expect(clip.sourceUrl).toBe("https://example.org/essay");
    expect(clip.sourceContext).toBe("example.org");
  });

  it("extracts image markdown when only an HTML img tag is dropped", () => {
    const clip = extractClipFromPayload(
      "",
      '<img src="https://museum.org/painting.jpg" alt="Rain, Steam and Speed">'
    );
    expect(clip.body).toBe("![Rain, Steam and Speed](https://museum.org/painting.jpg)");
    expect(clip.sourceUrl).toBe("https://museum.org/painting.jpg");
  });
});

describe("buildCitedInsertion & formatRelativeTime", () => {
  it("formats cited insertion from internal wikilink or URL", () => {
    expect(
      buildCitedInsertion("A sharp observation.", "[[Notes#Ch. 2]]", "", "", " — {{source}}")
    ).toBe("A sharp observation. — [[Notes#Ch. 2]]");

    expect(
      buildCitedInsertion(
        "A sharp observation.",
        "",
        "https://example.com/review",
        "Guardian review",
        " ({{source}})"
      )
    ).toBe("A sharp observation. ([Guardian review](https://example.com/review))");
  });

  it("formats relative times readably", () => {
    const now = Date.parse("2026-12-28T14:00:00");
    expect(formatRelativeTime("2026-12-28T13:59:40", now)).toBe("just now");
    expect(formatRelativeTime("2026-12-28T13:45:00", now)).toBe("15m ago");
    expect(formatRelativeTime("2026-12-28T11:00:00", now)).toBe("3h ago");
    expect(formatRelativeTime("2026-12-25T14:00:00", now)).toBe("3d ago");
  });
});
