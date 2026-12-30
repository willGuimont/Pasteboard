import { describe, expect, it } from "vitest";
import {
  buildCitedInsertion,
  compareCreatedTimestamps,
  extractClipFromPayload,
  formatRelativeTime,
  getTimeBucket,
  getTimeBucketOrder,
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

  it("converts rich HTML via htmlToMd while stripping CF_HTML envelope and keeping sourceUrl", () => {
    const html =
      "Version:0.9\nSourceURL:https://example.org/review\n<!--StartFragment--><p>A <em>vivid</em> quote</p><!--EndFragment-->";
    const fakeHtmlToMd = (fragment: string) =>
      fragment.replace(/<p>|<\/p>/g, "").replace(/<em>(.*?)<\/em>/g, "*$1*");

    const clip = extractClipFromPayload("A vivid quote", html, fakeHtmlToMd);
    expect(clip.body).toBe("A *vivid* quote");
    expect(clip.sourceUrl).toBe("https://example.org/review");
    expect(clip.sourceContext).toBe("example.org");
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

  it("buckets timestamps into episodic timeline groups", () => {
    const now = Date.parse("2026-12-28T14:00:00");
    expect(getTimeBucket("2026-12-28T09:00:00", now)).toBe("Today");
    expect(getTimeBucket("2026-12-27T20:00:00", now)).toBe("Yesterday");
    expect(getTimeBucket("2026-12-23T10:00:00", now)).toBe("This Week");
    expect(getTimeBucket("2026-12-03T10:00:00", now)).toBe("This Month");
    expect(getTimeBucket("2026-10-12T10:00:00", now)).toBe("Older");
  });

  it("orders timestamps and timeline buckets for newest vs oldest sort", () => {
    const stamps = [
      "2026-12-28T09:00:00",
      "2026-12-25T12:00:00",
      "2026-12-30T10:00:00",
    ];
    expect(
      [...stamps].sort((a, b) => compareCreatedTimestamps(a, b, "newest"))
    ).toEqual([
      "2026-12-30T10:00:00",
      "2026-12-28T09:00:00",
      "2026-12-25T12:00:00",
    ]);
    expect(
      [...stamps].sort((a, b) => compareCreatedTimestamps(a, b, "oldest"))
    ).toEqual([
      "2026-12-25T12:00:00",
      "2026-12-28T09:00:00",
      "2026-12-30T10:00:00",
    ]);

    expect(getTimeBucketOrder("newest")).toEqual([
      "Today",
      "Yesterday",
      "This Week",
      "This Month",
      "Older",
    ]);
    expect(getTimeBucketOrder("oldest")).toEqual([
      "Older",
      "This Month",
      "This Week",
      "Yesterday",
      "Today",
    ]);
  });
});
