/**
 * Utilities for extracting clean Markdown & provenance metadata from pasted/dropped
 * HTML, URLs, and text, plus formatting dates and citations.
 */

const BARE_URL_RE = /^https?:\/\/[^\s<>"]+$/i;
const SOURCE_URL_COMMENT_RE = /SourceURL:\s*(https?:\/\/[^\s\r\n]+)/i;

export interface ExtractedClip {
  body: string;
  sourceUrl: string;
  sourceContext: string;
  titleHint: string;
}

/**
 * Extract clean Markdown and source URL from clipboard/drop payloads.
 */
export function extractClipFromPayload(
  plainText: string,
  htmlText?: string
): ExtractedClip {
  const trimmedPlain = plainText.trim();
  const trimmedHtml = (htmlText || "").trim();

  let sourceUrl = "";
  let sourceContext = "";
  let titleHint = "";

  // 1. Check Windows/macOS CF_HTML SourceURL header if present
  if (trimmedHtml) {
    const srcMatch = trimmedHtml.match(SOURCE_URL_COMMENT_RE);
    if (srcMatch) {
      sourceUrl = srcMatch[1].trim();
    }
  }

  // 2. Bare URL pasted directly
  if (trimmedPlain && BARE_URL_RE.test(trimmedPlain)) {
    sourceUrl = sourceUrl || trimmedPlain;
    const host = safeHostname(trimmedPlain);
    let body = trimmedPlain;

    // If HTML gives us a nicer link title, preserve it as a Markdown link
    if (trimmedHtml) {
      const linkInfo = extractFirstLinkFromHtml(trimmedHtml);
      if (linkInfo && linkInfo.text && linkInfo.text !== trimmedPlain) {
        body = `[${linkInfo.text}](${trimmedPlain})`;
        titleHint = linkInfo.text;
      }
    }

    return {
      body,
      sourceUrl,
      sourceContext: host,
      titleHint: titleHint || host,
    };
  }

  // 3. Rich HTML pasted from browser (try extracting links / image src / source URL)
  if (trimmedHtml) {
    const imgInfo = extractFirstImageFromHtml(trimmedHtml);
    if (!trimmedPlain && imgInfo) {
      sourceUrl = sourceUrl || imgInfo.src;
      const alt = imgInfo.alt || "image";
      return {
        body: `![${alt}](${imgInfo.src})`,
        sourceUrl,
        sourceContext: safeHostname(sourceUrl),
        titleHint: alt,
      };
    }

    if (!sourceUrl) {
      const linkInfo = extractFirstLinkFromHtml(trimmedHtml);
      if (linkInfo && /^https?:\/\//i.test(linkInfo.href)) {
        sourceUrl = linkInfo.href;
      }
    }
  }

  // 4. Plain text fallback (also detect embedded URL if no sourceUrl yet)
  if (!sourceUrl && trimmedPlain) {
    const urlInText = trimmedPlain.match(/https?:\/\/[^\s<>")\]]+/i);
    if (urlInText) {
      sourceUrl = urlInText[0];
    }
  }

  if (sourceUrl && !sourceContext) {
    sourceContext = safeHostname(sourceUrl);
  }

  return {
    body: trimmedPlain,
    sourceUrl,
    sourceContext,
    titleHint: trimmedPlain,
  };
}

function extractFirstLinkFromHtml(
  html: string
): { href: string; text: string } | null {
  const match = html.match(/<a\s+[^>]*href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/i);
  if (!match) return null;
  const href = decodeHtmlEntities(match[1].trim());
  const text = decodeHtmlEntities(match[2].replace(/<[^>]+>/g, "").trim());
  return { href, text };
}

function extractFirstImageFromHtml(
  html: string
): { src: string; alt: string } | null {
  const imgTag = html.match(/<img\s+[^>]*>/i);
  if (!imgTag) return null;
  const srcMatch = imgTag[0].match(/src=["']([^"']+)["']/i);
  if (!srcMatch) return null;
  const altMatch = imgTag[0].match(/alt=["']([^"']*)["']/i);
  return {
    src: decodeHtmlEntities(srcMatch[1].trim()),
    alt: altMatch ? decodeHtmlEntities(altMatch[1].trim()) : "",
  };
}

function decodeHtmlEntities(str: string): string {
  return str
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&nbsp;/g, " ");
}

export function safeHostname(url: string): string {
  try {
    return new URL(url).hostname.replace(/^www\./i, "");
  } catch {
    return "";
  }
}

/**
 * Format local ISO-like timestamp without timezone noise (compatible with Obsidian Date & Time property).
 * Example: "2026-12-28T13:15:00"
 */
export function formatLocalIsoTimestamp(date = new Date()): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  return (
    `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}` +
    `T${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`
  );
}

/**
 * Format a compact filename date prefix ("2026-12-28" or "2026-12-28-131502").
 */
export function formatFilenameDatePrefix(
  style: "date-slug" | "timestamp-slug",
  date = new Date()
): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  const ymd = `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
  if (style === "date-slug") return ymd;
  return `${ymd}-${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`;
}

/**
 * Format a human-friendly relative date string (e.g. "just now", "12m ago", "3d ago", "Dec 14").
 */
export function formatRelativeTime(isoString: string, now = Date.now()): string {
  if (!isoString) return "";
  const parsed = Date.parse(isoString);
  if (Number.isNaN(parsed)) return isoString;

  const diffSec = Math.floor((now - parsed) / 1000);
  if (diffSec < 45) return "just now";
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin}m ago`;
  const diffHr = Math.floor(diffMin / 60);
  if (diffHr < 24) return `${diffHr}h ago`;
  const diffDays = Math.floor(diffHr / 24);
  if (diffDays < 7) return `${diffDays}d ago`;

  const date = new Date(parsed);
  const months = [
    "Jan", "Feb", "Mar", "Apr", "May", "Jun",
    "Jul", "Aug", "Sep", "Oct", "Nov", "Dec",
  ];
  const currentYear = new Date(now).getFullYear();
  if (date.getFullYear() === currentYear) {
    return `${months[date.getMonth()]} ${date.getDate()}`;
  }
  return `${months[date.getMonth()]} ${date.getDate()}, ${date.getFullYear()}`;
}

/**
 * Build an insertion string with citation appended based on user's citationTemplate.
 */
export function buildCitedInsertion(
  body: string,
  source: string,
  sourceUrl: string,
  sourceContext: string,
  template: string
): string {
  const trimmedBody = body.trimEnd();
  let sourceDisplay = "";

  if (source && sourceUrl) {
    sourceDisplay = `${source} (${sourceUrl})`;
  } else if (source) {
    sourceDisplay = source;
  } else if (sourceUrl) {
    const label = sourceContext || safeHostname(sourceUrl) || sourceUrl;
    sourceDisplay = `[${label}](${sourceUrl})`;
  } else if (sourceContext) {
    sourceDisplay = sourceContext;
  }

  if (!sourceDisplay) return trimmedBody;

  const suffix = template.replace(/\{\{source\}\}/g, sourceDisplay);
  return `${trimmedBody}${suffix}`;
}
