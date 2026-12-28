import type { ParsedWikilink } from "../types";

const WIKILINK_RE = /^\[\[([\s\S]+?)\]\]$/;
const MD_LINK_RE = /^\[([^\]]*)\]\(([^)]+)\)$/;

/**
 * Parse an Obsidian wikilink (or Markdown link / bare linkpath) into structured components.
 * Supports:
 *   "[[My Essay]]"
 *   "[[folder/My Essay#Act II]]"
 *   "[[My Essay#^p7k2m9]]"
 *   "[[My Essay#^p7k2m9|Alias]]"
 *   "[Alias](My%20Essay.md#^p7k2m9)"
 */
export function parseWikilink(rawInput: string): ParsedWikilink | null {
  const raw = rawInput.trim();
  if (!raw) return null;

  let inner = raw;
  let alias: string | null = null;

  const wikiMatch = raw.match(WIKILINK_RE);
  if (wikiMatch) {
    inner = wikiMatch[1].trim();
    const pipeIdx = inner.indexOf("|");
    if (pipeIdx !== -1) {
      alias = inner.slice(pipeIdx + 1).trim() || null;
      inner = inner.slice(0, pipeIdx).trim();
    }
  } else {
    const mdMatch = raw.match(MD_LINK_RE);
    if (mdMatch) {
      alias = mdMatch[1].trim() || null;
      try {
        inner = decodeURIComponent(mdMatch[2].trim());
      } catch {
        inner = mdMatch[2].trim();
      }
    }
  }

  let linkpath = inner;
  let subpath = "";
  let blockId: string | null = null;
  let heading: string | null = null;

  const hashIdx = inner.indexOf("#");
  if (hashIdx !== -1) {
    linkpath = inner.slice(0, hashIdx).trim();
    subpath = inner.slice(hashIdx).trim();
    const afterHash = subpath.slice(1).trim();
    if (afterHash.startsWith("^")) {
      blockId = afterHash.slice(1).trim() || null;
    } else if (afterHash.length > 0) {
      heading = afterHash;
    }
  }

  // Strip trailing .md if present so linkpaths normalize cleanly
  if (linkpath.toLowerCase().endsWith(".md")) {
    linkpath = linkpath.slice(0, -3);
  }

  if (!linkpath) return null;

  return {
    raw,
    linkpath,
    subpath,
    blockId,
    heading,
    alias,
  };
}

/**
 * Format a standard Obsidian wikilink string from a linkpath and optional subpath.
 */
export function formatWikilink(
  linkpath: string,
  subpath?: string,
  alias?: string
): string {
  const cleanPath = linkpath.replace(/\.md$/i, "").trim();
  const cleanSub = subpath
    ? subpath.startsWith("#")
      ? subpath
      : `#${subpath}`
    : "";
  const cleanAlias = alias ? `|${alias}` : "";
  return `[[${cleanPath}${cleanSub}${cleanAlias}]]`;
}

/**
 * Normalize a linkpath for loose comparison when Obsidian's metadataCache isn't available.
 */
export function normalizePathKey(path: string): string {
  return path.replace(/\.md$/i, "").replace(/^\/+/, "").toLowerCase();
}

/**
 * Extract the basename (without folder or .md extension) from a linkpath.
 */
export function linkBasename(linkpath: string): string {
  const clean = linkpath.replace(/\.md$/i, "");
  const slashIdx = clean.lastIndexOf("/");
  return slashIdx === -1 ? clean : clean.slice(slashIdx + 1);
}

/**
 * Generate a filesystem-safe slug from text for fragment filenames.
 */
export function slugifyText(input: string, maxLength = 42): string {
  const firstLine = input
    .replace(/^#+\s*/gm, "")
    .replace(/!\[\[[^\]]+\]\]/g, "image")
    .replace(/\[\[([^\]|]+)(?:\|([^\]]+))?\]\]/g, (_, target, alias) => alias || target)
    .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
    .replace(/[`*_~>]/g, "")
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find((line) => line.length > 0);

  if (!firstLine) return "fragment";

  const slug = firstLine
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, maxLength)
    .replace(/-+$/, "");

  return slug || "fragment";
}

/**
 * Deduplicate string arrays while preserving order.
 */
export function uniqueStrings(items: string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of items) {
    const trimmed = item.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out;
}

/**
 * Safely strip YAML frontmatter from raw Markdown file text.
 */
export function stripFrontmatter(markdown: string): string {
  const match = markdown.match(/^---\r?\n[\s\S]*?\r?\n---(?:\r?\n|$)/);
  if (!match) return markdown;
  return markdown.slice(match[0].length).replace(/^\r?\n/, "");
}
