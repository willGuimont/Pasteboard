export type FragmentStatus = "open" | "done";

export type PasteboardViewMode = "note" | "inbox" | "shelf" | "all";

export type FragmentSortOrder = "newest" | "oldest";

export type AttachmentStorageMode = "obsidian" | "custom";

export interface PasteboardSettings {
  /** Vault folder where fragment Markdown files are stored */
  fragmentsFolder: string;
  /** Where to save pasted/dropped external images & files */
  attachmentStorageMode: AttachmentStorageMode;
  /** Custom folder used when attachmentStorageMode === "custom" */
  customAttachmentsFolder: string;
  /** Prefix format for generated fragment filenames: "date-slug" | "timestamp-slug" */
  filenameStyle: "date-slug" | "timestamp-slug";
  /** Show subtle margin indicators inside the Markdown editor */
  showEditorMarginIndicators: boolean;
  /** Show a floating margin icon near selected text to quickly add a margin note */
  showSelectionMarginButton: boolean;
  /** Highlight margin cards near the active cursor/section in the editor */
  highlightNearbyMarginCards: boolean;
  /** Format appended when using "Insert with source" */
  citationTemplate: string;
  /** User-defined project shelves (also auto-discovered from existing fragments) */
  savedShelves: string[];
  /** Vault paths of notes added to the Shelves menu for quick access */
  savedNoteShelves: string[];
  /** Vault path of the pinned note pasteboard, or null to follow active note */
  pinnedNotePath: string | null;
  /** Show checked-off drawer expanded by default */
  defaultExpandDone: boolean;
  /** Sort order for fragments: "newest" (most recent first) or "oldest" (chronological) */
  sortOrder: FragmentSortOrder;
}

export const DEFAULT_SETTINGS: PasteboardSettings = {
  fragmentsFolder: "Pasteboard",
  attachmentStorageMode: "obsidian",
  customAttachmentsFolder: "Pasteboard/assets",
  filenameStyle: "date-slug",
  showEditorMarginIndicators: true,
  showSelectionMarginButton: true,
  highlightNearbyMarginCards: true,
  citationTemplate: " — {{source}}",
  savedShelves: [],
  savedNoteShelves: [],
  pinnedNotePath: null,
  defaultExpandDone: false,
  sortOrder: "oldest",
};

export interface ParsedWikilink {
  /** Original raw string (e.g. "[[My Essay#^p7k2m9]]") */
  raw: string;
  /** Note path or basename without subpath/alias (e.g. "My Essay") */
  linkpath: string;
  /** Full subpath including leading # if present (e.g. "#^p7k2m9" or "#Act II") */
  subpath: string;
  /** Block ID without leading ^ if this is a block link */
  blockId: string | null;
  /** Heading text if this is a heading link */
  heading: string | null;
  /** Optional display alias after | */
  alias: string | null;
}

export interface FragmentMetadata {
  created: string;
  source: string;
  source_url: string;
  source_context: string;
  targets: string[];
  shelves: string[];
  status: FragmentStatus;
  used_in: string[];
  order: number;
  /** Optional word/sentence/phrase highlighted within an anchored block */
  anchor_text: string;
  /** 1-based occurrence index when anchor_text appears multiple times in the block */
  anchor_occurrence: number | null;
}

export interface FragmentRecord {
  /** Vault path of the fragment Markdown file */
  path: string;
  /** File basename (without .md) */
  basename: string;
  /** Parsed metadata from YAML frontmatter */
  meta: FragmentMetadata;
  /** Markdown body content (without YAML frontmatter) */
  body: string;
  /** Last modified timestamp (ms) */
  mtime: number;
}

export interface InlineTextRange {
  fromLine: number;
  fromCh: number;
  toLine: number;
  toCh: number;
}

export interface ResolvedAnchorInfo {
  /** Original target wikilink string */
  rawTarget: string;
  /** Parsed link components */
  parsed: ParsedWikilink;
  /** Kind of attachment to the note */
  kind: "block" | "heading" | "note";
  /** Line number in the target note (0-based), or null if whole-note or broken */
  line: number | null;
  /** Exact inline word/sentence range inside the block, if anchored to a selection and still present */
  inlineRange: InlineTextRange | null;
  /** Original anchored selection text, if any */
  anchorText: string;
  /** Whether a specific block/heading anchor could not be resolved in the target file */
  isBroken: boolean;
  /** Human-readable preview text for the anchor badge */
  previewText: string;
}

export interface CreateFragmentInput {
  body: string;
  source?: string;
  sourceUrl?: string;
  sourceContext?: string;
  targets?: string[];
  shelves?: string[];
  order?: number;
  titleHint?: string;
  anchorText?: string;
  anchorOccurrence?: number | null;
}

export interface UpdateFragmentMetaPatch {
  source?: string;
  source_url?: string;
  source_context?: string;
  targets?: string[];
  shelves?: string[];
  status?: FragmentStatus;
  used_in?: string[];
  order?: number;
  anchor_text?: string;
  anchor_occurrence?: number | null;
}
