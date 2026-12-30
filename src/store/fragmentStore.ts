import {
  App,
  CachedMetadata,
  Editor,
  MarkdownView,
  TAbstractFile,
  TFile,
  TFolder,
  normalizePath,
  stringifyYaml,
} from "obsidian";
import type {
  CreateFragmentInput,
  FragmentMetadata,
  FragmentRecord,
  FragmentSortOrder,
  FragmentStatus,
  ParsedWikilink,
  PasteboardSettings,
  ResolvedAnchorInfo,
  UpdateFragmentMetaPatch,
} from "../types";
import {
  formatWikilink,
  linkBasename,
  normalizePathKey,
  parseWikilink,
  slugifyText,
  stripFrontmatter,
  uniqueStrings,
} from "../utils/wikilinks";
import {
  findBlockIdLine,
  findBlockLineRange,
  findInlineAnchorRange,
  formatAnchorQuotePreview,
  makeBlockSnippet,
  stripUnusedPasteboardBlockIds,
} from "../utils/blocks";
import {
  compareCreatedTimestamps,
  formatFilenameDatePrefix,
  formatLocalIsoTimestamp,
} from "../utils/provenance";

export interface NoteFragmentEntry {
  fragment: FragmentRecord;
  anchor: ResolvedAnchorInfo;
}

export interface NoteFragmentsGroup {
  marginOpen: NoteFragmentEntry[];
  pasteboardOpen: NoteFragmentEntry[];
  done: NoteFragmentEntry[];
}

export interface FragmentUsageContext {
  currentNoteFile?: TFile | null;
  currentShelf?: string | null;
}

export interface FragmentUsageSummary {
  otherTargets: string[];
  otherShelves: string[];
  usedIn: string[];
  backlinks: string[];
  hasOtherUsage: boolean;
}

export class FragmentStore {
  private app: App;
  private getSettings: () => PasteboardSettings;
  private fragments = new Map<string, FragmentRecord>();
  private noteLinesCache = new Map<string, { mtime: number; lines: string[] }>();
  private listeners = new Set<() => void>();
  private emitTimer: number | null = null;
  private initialized = false;

  constructor(app: App, getSettings: () => PasteboardSettings) {
    this.app = app;
    this.getSettings = getSettings;
  }

  /**
   * Subscribe to store updates. Returns an unsubscribe function.
   */
  onChange(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private scheduleEmit(): void {
    if (this.emitTimer !== null) {
      window.clearTimeout(this.emitTimer);
    }
    this.emitTimer = window.setTimeout(() => {
      this.emitTimer = null;
      for (const listener of this.listeners) {
        try {
          listener();
        } catch (err) {
          console.error("[Pasteboard] Store listener error:", err);
        }
      }
    }, 40);
  }

  destroy(): void {
    if (this.emitTimer !== null) {
      window.clearTimeout(this.emitTimer);
      this.emitTimer = null;
    }
    this.listeners.clear();
  }

  getFragmentsFolderPath(): string {
    const raw = this.getSettings().fragmentsFolder.trim() || "Pasteboard";
    return normalizePath(raw);
  }

  isFragmentFile(file: TAbstractFile | null): boolean {
    if (!(file instanceof TFile)) return false;
    if (file.extension !== "md") return false;
    const folder = this.getFragmentsFolderPath();
    if (!folder || folder === "/") return true;
    return file.path === folder || file.path.startsWith(`${folder}/`);
  }

  async ensureFolderExists(folderPath: string): Promise<void> {
    const normalized = normalizePath(folderPath);
    if (!normalized || normalized === "/" || normalized === ".") return;
    const existing = this.app.vault.getAbstractFileByPath(normalized);
    if (existing instanceof TFolder) return;

    const parts = normalized.split("/");
    let current = "";
    for (const part of parts) {
      current = current ? `${current}/${part}` : part;
      const node = this.app.vault.getAbstractFileByPath(current);
      if (!node) {
        try {
          await this.app.vault.createFolder(current);
        } catch {
          // Folder may have been created concurrently
        }
      }
    }
  }

  /**
   * Perform full index scan of the fragments folder.
   */
  async reloadAll(): Promise<void> {
    this.fragments.clear();
    const files = this.app.vault.getMarkdownFiles();
    const tasks: Promise<unknown>[] = [];

    for (const file of files) {
      if (this.isFragmentFile(file)) {
        tasks.push(this.indexFile(file, false));
      }
    }

    await Promise.all(tasks);
    this.initialized = true;
    this.scheduleEmit();
  }

  isInitialized(): boolean {
    return this.initialized;
  }

  /**
   * Index or refresh a single fragment file.
   */
  async indexFile(file: TFile, emit = true): Promise<FragmentRecord | null> {
    if (!this.isFragmentFile(file)) {
      if (this.fragments.delete(file.path) && emit) {
        this.scheduleEmit();
      }
      return null;
    }

    try {
      const raw = await this.app.vault.cachedRead(file);
      const cache = this.app.metadataCache.getFileCache(file);
      const meta = this.parseMetadata(cache, file);
      const body = stripFrontmatter(raw).trim();

      const record: FragmentRecord = {
        path: file.path,
        basename: file.basename,
        meta,
        body,
        mtime: file.stat.mtime,
      };

      this.fragments.set(file.path, record);
      if (emit) this.scheduleEmit();
      return record;
    } catch (err) {
      console.error(`[Pasteboard] Failed to index ${file.path}:`, err);
      return null;
    }
  }

  handleDelete(file: TAbstractFile): void {
    this.noteLinesCache.delete(file.path);
    if (this.fragments.delete(file.path)) {
      this.scheduleEmit();
    }
  }

  async handleRename(file: TAbstractFile, oldPath: string): Promise<void> {
    this.noteLinesCache.delete(oldPath);
    const wasFragment = this.fragments.delete(oldPath);
    if (file instanceof TFile && this.isFragmentFile(file)) {
      await this.indexFile(file, true);
    } else if (wasFragment) {
      this.scheduleEmit();
    } else {
      // Non-fragment note renamed: Obsidian updates links asynchronously; refresh UI
      this.scheduleEmit();
    }
  }

  handleMetadataChanged(file: TFile): void {
    this.noteLinesCache.delete(file.path);
    if (this.isFragmentFile(file)) {
      void this.indexFile(file, true);
    } else {
      // A regular note's headings or blocks may have changed -> refresh anchor resolutions
      this.scheduleEmit();
    }
  }

  private parseMetadata(
    cache: CachedMetadata | null,
    file: TFile
  ): FragmentMetadata {
    const fm = cache?.frontmatter ?? {};

    const toStringArray = (val: unknown): string[] => {
      if (Array.isArray(val)) {
        return uniqueStrings(val.map((v) => String(v ?? "")));
      }
      if (typeof val === "string" && val.trim()) {
        return [val.trim()];
      }
      return [];
    };

    const statusRaw = String(fm.status ?? "open").toLowerCase().trim();
    const status: FragmentStatus = statusRaw === "done" ? "done" : "open";

    const orderNum =
      typeof fm.order === "number" && Number.isFinite(fm.order)
        ? fm.order
        : Number(fm.order);

    const createdRaw = fm.created
      ? String(fm.created)
      : formatLocalIsoTimestamp(new Date(file.stat.ctime || Date.now()));

    const anchorOccRaw = Number(fm.anchor_occurrence);
    const anchorOccurrence =
      Number.isFinite(anchorOccRaw) && anchorOccRaw > 0
        ? Math.floor(anchorOccRaw)
        : null;

    return {
      created: createdRaw,
      source: fm.source ? String(fm.source).trim() : "",
      source_url: fm.source_url ? String(fm.source_url).trim() : "",
      source_context: fm.source_context ? String(fm.source_context).trim() : "",
      targets: toStringArray(fm.targets),
      shelves: toStringArray(fm.shelves),
      status,
      used_in: toStringArray(fm.used_in),
      order: Number.isFinite(orderNum) ? orderNum : 0,
      anchor_text: fm.anchor_text ? String(fm.anchor_text).trim() : "",
      anchor_occurrence: anchorOccurrence,
    };
  }

  getFragment(path: string): FragmentRecord | undefined {
    return this.fragments.get(path);
  }

  getAllFragments(): FragmentRecord[] {
    const sortOrder = this.getSortOrder();
    return Array.from(this.fragments.values()).sort((a, b) =>
      compareCreatedTimestamps(a.meta.created, b.meta.created, sortOrder)
    );
  }

  getInboxFragments(): { open: FragmentRecord[]; done: FragmentRecord[] } {
    const sortOrder = this.getSortOrder();
    const open: FragmentRecord[] = [];
    const done: FragmentRecord[] = [];
    for (const frag of this.fragments.values()) {
      if (frag.meta.targets.length === 0 && frag.meta.shelves.length === 0) {
        if (frag.meta.status === "done") done.push(frag);
        else open.push(frag);
      }
    }
    open.sort((a, b) => compareFragmentsBySort(a, b, sortOrder));
    done.sort((a, b) =>
      compareCreatedTimestamps(a.meta.created, b.meta.created, sortOrder)
    );
    return { open, done };
  }

  getFragmentsForShelf(
    shelfName: string
  ): { open: FragmentRecord[]; done: FragmentRecord[] } {
    const sortOrder = this.getSortOrder();
    const open: FragmentRecord[] = [];
    const done: FragmentRecord[] = [];
    const targetKey = shelfName.trim().toLowerCase();

    for (const frag of this.fragments.values()) {
      const matches = frag.meta.shelves.some(
        (s) => s.trim().toLowerCase() === targetKey
      );
      if (!matches) continue;
      if (frag.meta.status === "done") done.push(frag);
      else open.push(frag);
    }

    open.sort((a, b) => compareFragmentsBySort(a, b, sortOrder));
    done.sort((a, b) =>
      compareCreatedTimestamps(a.meta.created, b.meta.created, sortOrder)
    );
    return { open, done };
  }

  private getSortOrder(): FragmentSortOrder {
    return this.getSettings().sortOrder ?? "oldest";
  }

  getAllShelves(): string[] {
    const set = new Set<string>();
    for (const s of this.getSettings().savedShelves) {
      if (s.trim()) set.add(s.trim());
    }
    for (const frag of this.fragments.values()) {
      for (const s of frag.meta.shelves) {
        if (s.trim()) set.add(s.trim());
      }
    }
    return Array.from(set).sort((a, b) => a.localeCompare(b));
  }

  /**
   * Check whether a raw target wikilink resolves to `targetFile`.
   */
  resolveTargetMatchesFile(
    rawTarget: string,
    fragmentPath: string,
    targetFile: TFile
  ): ParsedWikilink | null {
    const parsed = parseWikilink(rawTarget);
    if (!parsed) return null;

    const dest = this.app.metadataCache.getFirstLinkpathDest(
      parsed.linkpath,
      fragmentPath
    );
    if (dest) {
      return dest.path === targetFile.path ? parsed : null;
    }

    // Fallback path / basename match if metadataCache hasn't resolved yet
    const normLink = normalizePathKey(parsed.linkpath);
    const normTargetPath = normalizePathKey(targetFile.path);
    const normTargetBase = normalizePathKey(targetFile.basename);
    if (normLink === normTargetPath || normLink === normTargetBase) {
      return parsed;
    }
    return null;
  }

  /**
   * Read and cache lines of a target note so we can display crisp block snippets.
   */
  async warmNoteLines(file: TFile): Promise<string[]> {
    const cached = this.noteLinesCache.get(file.path);
    if (cached && cached.mtime === file.stat.mtime) {
      return cached.lines;
    }
    try {
      const text = await this.app.vault.cachedRead(file);
      const lines = text.split(/\r?\n/);
      this.noteLinesCache.set(file.path, { mtime: file.stat.mtime, lines });
      return lines;
    } catch {
      return [];
    }
  }

  private getCachedNoteLines(file: TFile): string[] | null {
    const cached = this.noteLinesCache.get(file.path);
    if (cached && cached.mtime === file.stat.mtime) {
      return cached.lines;
    }
    return null;
  }

  /**
   * Read live lines from an open MarkdownView editor for `file` if present,
   * falling back to cached file lines. Ensures newly inserted ^block-ids resolve
   * immediately before Obsidian's metadataCache finishes re-indexing.
   */
  private getLiveOrCachedNoteLines(file: TFile): string[] | null {
    const leaves = this.app.workspace.getLeavesOfType("markdown");
    for (const leaf of leaves) {
      if (leaf.view instanceof MarkdownView && leaf.view.file?.path === file.path) {
        const editor = leaf.view.editor;
        const count = editor.lineCount();
        const lines: string[] = [];
        for (let i = 0; i < count; i++) {
          lines.push(editor.getLine(i));
        }
        return lines;
      }
    }
    return this.getCachedNoteLines(file);
  }

  /**
   * Resolve anchor metadata (line number, optional inline word/sentence range,
   * broken state, preview snippet) for a target in `noteFile`.
   * Always prefers live editor lines over Obsidian's debounced metadataCache so
   * anchor positions never lag or break when lines above are added/edited.
   */
  resolveAnchorInfo(
    rawTarget: string,
    parsed: ParsedWikilink,
    noteFile: TFile,
    anchorText = "",
    anchorOccurrence: number | null = null,
    overrideLines?: string[]
  ): ResolvedAnchorInfo {
    const cache = this.app.metadataCache.getFileCache(noteFile);
    const lines = overrideLines ?? this.getLiveOrCachedNoteLines(noteFile);

    const resolveInline = (baseLine: number) => {
      if (!anchorText || !lines) return null;
      const range = findBlockLineRange(lines, baseLine);
      return findInlineAnchorRange(
        lines,
        range.startLine,
        range.endLine,
        anchorText,
        anchorOccurrence
      );
    };

    if (parsed.blockId) {
      const targetId = parsed.blockId.toLowerCase();
      let resolvedLine: number | null = null;

      // 1. Live / cached lines FIRST (always up-to-date during editing)
      if (lines) {
        const liveIdx = findBlockIdLine(lines, parsed.blockId);
        if (liveIdx !== -1) {
          resolvedLine = liveIdx;
        }
      }

      // 2. Fallback to metadataCache when live lines aren't loaded yet
      if (resolvedLine === null && !lines) {
        const block = cache?.blocks?.[targetId];
        if (block) {
          resolvedLine = block.position.start.line;
        }
      }

      if (resolvedLine !== null) {
        const inlineRange = resolveInline(resolvedLine);
        const fallbackSnippet =
          lines && lines[resolvedLine] !== undefined
            ? makeBlockSnippet(lines[resolvedLine])
            : `^${parsed.blockId}`;
        return {
          rawTarget,
          parsed,
          kind: "block",
          line: inlineRange ? inlineRange.fromLine : resolvedLine,
          inlineRange,
          anchorText,
          isBroken: false,
          previewText: inlineRange
            ? formatAnchorQuotePreview(anchorText)
            : fallbackSnippet,
        };
      }

      return {
        rawTarget,
        parsed,
        kind: "block",
        line: null,
        inlineRange: null,
        anchorText,
        isBroken: true,
        previewText: `^${parsed.blockId} (anchor not found)`,
      };
    }

    if (parsed.heading) {
      const targetHeading = parsed.heading.trim().toLowerCase();
      let resolvedLine: number | null = null;
      let resolvedTitle = parsed.heading;

      // 1. Live / cached lines FIRST
      if (lines) {
        for (let i = 0; i < lines.length; i++) {
          const m = lines[i].match(/^#{1,6}\s+(.+?)(?:\s+#+)?\s*$/);
          if (m && m[1].trim().toLowerCase() === targetHeading) {
            resolvedLine = i;
            resolvedTitle = m[1].trim();
            break;
          }
        }
      }

      // 2. Fallback to metadataCache when live lines aren't loaded yet
      if (resolvedLine === null && !lines) {
        const headingObj = cache?.headings?.find(
          (h) => h.heading.trim().toLowerCase() === targetHeading
        );
        if (headingObj) {
          resolvedLine = headingObj.position.start.line;
          resolvedTitle = headingObj.heading;
        }
      }

      if (resolvedLine !== null) {
        const inlineRange = resolveInline(resolvedLine);
        return {
          rawTarget,
          parsed,
          kind: "heading",
          line: resolvedLine,
          inlineRange,
          anchorText,
          isBroken: false,
          previewText: inlineRange
            ? formatAnchorQuotePreview(anchorText)
            : resolvedTitle,
        };
      }

      return {
        rawTarget,
        parsed,
        kind: "heading",
        line: null,
        inlineRange: null,
        anchorText,
        isBroken: true,
        previewText: `${parsed.heading} (heading not found)`,
      };
    }

    return {
      rawTarget,
      parsed,
      kind: "note",
      line: null,
      inlineRange: null,
      anchorText: "",
      isBroken: false,
      previewText: noteFile.basename,
    };
  }

  /**
   * Return fragments attached to a note, split into Margin (valid block/heading anchors),
   * Pasteboard (whole-note or fallback broken anchors), and Done.
   */
  getFragmentsForNote(
    noteFile: TFile,
    overrideLines?: string[]
  ): NoteFragmentsGroup {
    const marginOpen: NoteFragmentEntry[] = [];
    const pasteboardOpen: NoteFragmentEntry[] = [];
    const done: NoteFragmentEntry[] = [];

    for (const frag of this.fragments.values()) {
      // Find the most specific target matching this note (block > heading > note)
      let bestMatch: { raw: string; parsed: ParsedWikilink; score: number } | null = null;
      for (const rawTarget of frag.meta.targets) {
        const parsed = this.resolveTargetMatchesFile(rawTarget, frag.path, noteFile);
        if (!parsed) continue;
        const score = parsed.blockId ? 3 : parsed.heading ? 2 : 1;
        if (!bestMatch || score > bestMatch.score) {
          bestMatch = { raw: rawTarget, parsed, score };
        }
      }

      if (!bestMatch) continue;

      const anchor = this.resolveAnchorInfo(
        bestMatch.raw,
        bestMatch.parsed,
        noteFile,
        frag.meta.anchor_text,
        frag.meta.anchor_occurrence,
        overrideLines
      );
      const entry: NoteFragmentEntry = { fragment: frag, anchor };

      if (frag.meta.status === "done") {
        done.push(entry);
      } else if (anchor.kind !== "note" && !anchor.isBroken) {
        marginOpen.push(entry);
      } else {
        pasteboardOpen.push(entry);
      }
    }

    const sortOrder = this.getSortOrder();

    // Margin cards follow document reading order (top -> bottom, left -> right within a line)
    marginOpen.sort((a, b) => {
      const lineDiff = (a.anchor.line ?? 0) - (b.anchor.line ?? 0);
      if (lineDiff !== 0) return lineDiff;
      const chA = a.anchor.inlineRange?.fromCh ?? Number.MAX_SAFE_INTEGER;
      const chB = b.anchor.inlineRange?.fromCh ?? Number.MAX_SAFE_INTEGER;
      if (chA !== chB) return chA - chB;
      return compareFragmentsBySort(a.fragment, b.fragment, sortOrder);
    });

    // Pasteboard cards follow manual order (most recent first) or chronological order
    pasteboardOpen.sort((a, b) =>
      compareFragmentsBySort(a.fragment, b.fragment, sortOrder)
    );

    done.sort((a, b) =>
      compareCreatedTimestamps(a.fragment.meta.created, b.fragment.meta.created, sortOrder)
    );

    return { marginOpen, pasteboardOpen, done };
  }

  /**
   * Open margin entries (both inline word/sentence anchors and whole-block anchors)
   * for `noteFile`, sorted in reading order.
   */
  getAnchoredEntriesForFile(
    noteFile: TFile,
    overrideLines?: string[]
  ): NoteFragmentEntry[] {
    return this.getFragmentsForNote(noteFile, overrideLines).marginOpen;
  }

  /**
   * Map of 0-based line numbers -> open margin fragments anchored to that line in `noteFile`.
   */
  getAnchoredLinesForFile(noteFile: TFile): Map<number, NoteFragmentEntry[]> {
    const map = new Map<number, NoteFragmentEntry[]>();
    const group = this.getFragmentsForNote(noteFile);
    for (const entry of group.marginOpen) {
      if (entry.anchor.line === null) continue;
      const list = map.get(entry.anchor.line) ?? [];
      list.push(entry);
      map.set(entry.anchor.line, list);
    }
    return map;
  }

  /**
   * Build an Obsidian wikilink string referencing `targetFile` with optional subpath.
   */
  makeWikilinkToFile(targetFile: TFile, subpath?: string): string {
    const folder = this.getFragmentsFolderPath();
    const dummySource = `${folder}/fragment.md`;
    // Prefer shortest unambiguous linkpath via Obsidian's link resolution
    const shortestDest = this.app.metadataCache.getFirstLinkpathDest(
      targetFile.basename,
      dummySource
    );
    const linkpath =
      shortestDest && shortestDest.path === targetFile.path
        ? targetFile.basename
        : targetFile.path.replace(/\.md$/i, "");
    return formatWikilink(linkpath, subpath);
  }

  /**
   * Create a new Markdown fragment file with clean YAML Properties.
   */
  async createFragment(input: CreateFragmentInput): Promise<FragmentRecord> {
    const folder = this.getFragmentsFolderPath();
    await this.ensureFolderExists(folder);

    const now = new Date();
    const created = formatLocalIsoTimestamp(now);
    const prefix = formatFilenameDatePrefix(this.getSettings().filenameStyle, now);
    const slug = slugifyText(input.titleHint || input.body || "note");

    // Place new cards at the top of manual ordering
    let minOrder = 100;
    for (const frag of this.fragments.values()) {
      if (frag.meta.order < minOrder) minOrder = frag.meta.order;
    }
    const order = input.order ?? minOrder - 10;

    const fmObj: Record<string, unknown> = {
      created,
      status: "open",
      order,
      targets: uniqueStrings(input.targets ?? []),
      shelves: uniqueStrings(input.shelves ?? []),
    };

    if (input.source?.trim()) fmObj.source = input.source.trim();
    if (input.sourceUrl?.trim()) fmObj.source_url = input.sourceUrl.trim();
    if (input.sourceContext?.trim()) {
      fmObj.source_context = input.sourceContext.trim();
    }
    if (input.anchorText?.trim()) {
      fmObj.anchor_text = input.anchorText.trim();
      if (input.anchorOccurrence && input.anchorOccurrence > 1) {
        fmObj.anchor_occurrence = input.anchorOccurrence;
      }
    }

    const yamlText = stringifyYaml(fmObj).trimEnd();
    const bodyClean = input.body.trim();
    const fileContent = bodyClean
      ? `---\n${yamlText}\n---\n\n${bodyClean}\n`
      : `---\n${yamlText}\n---\n\n`;

    const filePath = this.findAvailableFragmentPath(folder, `${prefix}-${slug}`);
    const file = await this.app.vault.create(filePath, fileContent);

    const record: FragmentRecord = {
      path: file.path,
      basename: file.basename,
      meta: {
        created,
        source: input.source?.trim() ?? "",
        source_url: input.sourceUrl?.trim() ?? "",
        source_context: input.sourceContext?.trim() ?? "",
        targets: uniqueStrings(input.targets ?? []),
        shelves: uniqueStrings(input.shelves ?? []),
        status: "open",
        used_in: [],
        order,
        anchor_text: input.anchorText?.trim() ?? "",
        anchor_occurrence:
          input.anchorText?.trim() &&
          input.anchorOccurrence &&
          input.anchorOccurrence > 1
            ? input.anchorOccurrence
            : null,
      },
      body: bodyClean,
      mtime: file.stat.mtime,
    };

    this.fragments.set(file.path, record);
    this.scheduleEmit();
    return record;
  }

  private findAvailableFragmentPath(folder: string, baseName: string): string {
    const cleanBase = baseName.replace(/[\\/:*?"<>|]/g, "-").trim() || "fragment";
    let candidate = normalizePath(`${folder}/${cleanBase}.md`);
    let counter = 2;
    while (this.app.vault.getAbstractFileByPath(candidate)) {
      candidate = normalizePath(`${folder}/${cleanBase}-${counter}.md`);
      counter++;
    }
    return candidate;
  }

  /**
   * Update only the Markdown body of a fragment while preserving all YAML frontmatter.
   */
  async updateBody(path: string, newBody: string): Promise<void> {
    const file = this.app.vault.getAbstractFileByPath(path);
    if (!(file instanceof TFile)) return;

    const trimmed = newBody.trim();
    await this.app.vault.process(file, (content) => {
      const fmMatch = content.match(/^---\r?\n[\s\S]*?\r?\n---(?:\r?\n|$)/);
      if (fmMatch) {
        const fmBlock = fmMatch[0].trimEnd();
        return trimmed ? `${fmBlock}\n\n${trimmed}\n` : `${fmBlock}\n\n`;
      }
      return trimmed ? `${trimmed}\n` : "";
    });

    const existing = this.fragments.get(path);
    if (existing) {
      existing.body = trimmed;
      existing.mtime = Date.now();
      this.scheduleEmit();
    }
  }

  /**
   * Update fragment YAML frontmatter properties safely using Obsidian's processFrontMatter.
   */
  async updateMeta(path: string, patch: UpdateFragmentMetaPatch): Promise<void> {
    const file = this.app.vault.getAbstractFileByPath(path);
    if (!(file instanceof TFile)) return;

    await this.app.fileManager.processFrontMatter(file, (fm: Record<string, unknown>) => {
      if (patch.source !== undefined) {
        if (patch.source.trim()) fm.source = patch.source.trim();
        else delete fm.source;
      }
      if (patch.source_url !== undefined) {
        if (patch.source_url.trim()) fm.source_url = patch.source_url.trim();
        else delete fm.source_url;
      }
      if (patch.source_context !== undefined) {
        if (patch.source_context.trim()) {
          fm.source_context = patch.source_context.trim();
        } else {
          delete fm.source_context;
        }
      }
      if (patch.targets !== undefined) {
        fm.targets = uniqueStrings(patch.targets);
      }
      if (patch.shelves !== undefined) {
        fm.shelves = uniqueStrings(patch.shelves);
      }
      if (patch.status !== undefined) {
        fm.status = patch.status;
      }
      if (patch.used_in !== undefined) {
        const cleaned = uniqueStrings(patch.used_in);
        if (cleaned.length > 0) fm.used_in = cleaned;
        else delete fm.used_in;
      }
      if (patch.order !== undefined) {
        fm.order = patch.order;
      }
      if (patch.anchor_text !== undefined) {
        if (patch.anchor_text.trim()) fm.anchor_text = patch.anchor_text.trim();
        else delete fm.anchor_text;
      }
      if (patch.anchor_occurrence !== undefined) {
        if (patch.anchor_occurrence && patch.anchor_occurrence > 1) {
          fm.anchor_occurrence = patch.anchor_occurrence;
        } else {
          delete fm.anchor_occurrence;
        }
      }
    });

    const existing = this.fragments.get(path);
    if (existing) {
      if (patch.source !== undefined) existing.meta.source = patch.source.trim();
      if (patch.source_url !== undefined) {
        existing.meta.source_url = patch.source_url.trim();
      }
      if (patch.source_context !== undefined) {
        existing.meta.source_context = patch.source_context.trim();
      }
      if (patch.targets !== undefined) {
        existing.meta.targets = uniqueStrings(patch.targets);
      }
      if (patch.shelves !== undefined) {
        existing.meta.shelves = uniqueStrings(patch.shelves);
      }
      if (patch.status !== undefined) existing.meta.status = patch.status;
      if (patch.used_in !== undefined) {
        existing.meta.used_in = uniqueStrings(patch.used_in);
      }
      if (patch.order !== undefined) existing.meta.order = patch.order;
      if (patch.anchor_text !== undefined) {
        existing.meta.anchor_text = patch.anchor_text.trim();
      }
      if (patch.anchor_occurrence !== undefined) {
        existing.meta.anchor_occurrence =
          patch.anchor_occurrence && patch.anchor_occurrence > 1
            ? patch.anchor_occurrence
            : null;
      }
      this.scheduleEmit();
    }
  }

  async toggleStatus(path: string): Promise<FragmentStatus | null> {
    const frag = this.fragments.get(path);
    if (!frag) return null;
    const next: FragmentStatus = frag.meta.status === "done" ? "open" : "done";
    await this.updateMeta(path, { status: next });
    return next;
  }

  async recordUsedIn(path: string, targetFile: TFile): Promise<void> {
    const frag = this.fragments.get(path);
    if (!frag) return;
    const link = this.makeWikilinkToFile(targetFile);
    const nextUsed = uniqueStrings([...frag.meta.used_in, link]);
    await this.updateMeta(path, { used_in: nextUsed });
  }

  async addTarget(path: string, targetLink: string): Promise<void> {
    const frag = this.fragments.get(path);
    if (!frag) return;
    await this.updateMeta(path, {
      targets: uniqueStrings([...frag.meta.targets, targetLink]),
    });
  }

  async removeTarget(path: string, targetLink: string): Promise<void> {
    const frag = this.fragments.get(path);
    if (!frag) return;
    await this.updateMeta(path, {
      targets: frag.meta.targets.filter((t) => t !== targetLink),
    });
  }

  /**
   * Remove every target link on `fragmentPath` that resolves to `noteFile`.
   */
  async removeTargetsForNote(fragmentPath: string, noteFile: TFile): Promise<void> {
    const frag = this.fragments.get(fragmentPath);
    if (!frag) return;
    const remaining = frag.meta.targets.filter(
      (rawTarget) => !this.resolveTargetMatchesFile(rawTarget, fragmentPath, noteFile)
    );
    await this.updateMeta(fragmentPath, { targets: remaining });
  }

  /**
   * Inspect everywhere else a fragment is referenced (other notes, other shelves,
   * used_in history, and vault-wide Markdown backlinks to the fragment file).
   */
  getFragmentUsages(
    fragment: FragmentRecord,
    context: FragmentUsageContext = {}
  ): FragmentUsageSummary {
    const otherTargets = fragment.meta.targets.filter((rawTarget) => {
      if (!context.currentNoteFile) return true;
      return !this.resolveTargetMatchesFile(
        rawTarget,
        fragment.path,
        context.currentNoteFile
      );
    });

    const currentShelfKey = context.currentShelf?.trim().toLowerCase() || null;
    const otherShelves = fragment.meta.shelves.filter((shelf) => {
      if (!currentShelfKey) return true;
      return shelf.trim().toLowerCase() !== currentShelfKey;
    });

    const usedIn = [...fragment.meta.used_in];

    const backlinks: string[] = [];
    const resolvedLinks = this.app.metadataCache.resolvedLinks;
    for (const [sourcePath, targets] of Object.entries(resolvedLinks)) {
      if (sourcePath === fragment.path) continue;
      if (targets && targets[fragment.path] > 0) {
        backlinks.push(sourcePath.replace(/\.md$/i, ""));
      }
    }
    backlinks.sort((a, b) => a.localeCompare(b));

    const hasOtherUsage =
      otherTargets.length > 0 ||
      otherShelves.length > 0 ||
      usedIn.length > 0 ||
      backlinks.length > 0;

    return {
      otherTargets,
      otherShelves,
      usedIn,
      backlinks,
      hasOtherUsage,
    };
  }

  async replaceTarget(
    path: string,
    oldTarget: string,
    newTarget: string
  ): Promise<void> {
    const frag = this.fragments.get(path);
    if (!frag) return;
    const updated = frag.meta.targets.map((t) =>
      t === oldTarget ? newTarget : t
    );
    await this.updateMeta(path, { targets: uniqueStrings(updated) });
  }

  async addShelf(path: string, shelfName: string): Promise<void> {
    const frag = this.fragments.get(path);
    if (!frag) return;
    await this.updateMeta(path, {
      shelves: uniqueStrings([...frag.meta.shelves, shelfName]),
    });
  }

  async removeShelf(path: string, shelfName: string): Promise<void> {
    const frag = this.fragments.get(path);
    if (!frag) return;
    await this.updateMeta(path, {
      shelves: frag.meta.shelves.filter((s) => s !== shelfName),
    });
  }

  /**
   * Rename a project shelf across all fragments referencing it.
   */
  async renameShelf(oldName: string, newName: string): Promise<number> {
    const cleanNew = newName.trim();
    if (!cleanNew) return 0;
    const oldKey = oldName.trim().toLowerCase();
    let updatedCount = 0;

    for (const frag of this.fragments.values()) {
      const hasOld = frag.meta.shelves.some(
        (s) => s.trim().toLowerCase() === oldKey
      );
      if (!hasOld) continue;
      const nextShelves = uniqueStrings(
        frag.meta.shelves.map((s) =>
          s.trim().toLowerCase() === oldKey ? cleanNew : s
        )
      );
      await this.updateMeta(frag.path, { shelves: nextShelves });
      updatedCount++;
    }
    return updatedCount;
  }

  /**
   * Remove a project shelf label from all fragments referencing it (keeps all fragment files).
   */
  async deleteShelf(shelfName: string): Promise<number> {
    const key = shelfName.trim().toLowerCase();
    let updatedCount = 0;

    for (const frag of this.fragments.values()) {
      const hasShelf = frag.meta.shelves.some(
        (s) => s.trim().toLowerCase() === key
      );
      if (!hasShelf) continue;
      const nextShelves = frag.meta.shelves.filter(
        (s) => s.trim().toLowerCase() !== key
      );
      await this.updateMeta(frag.path, { shelves: nextShelves });
      updatedCount++;
    }
    return updatedCount;
  }

  /**
   * Check whether `fragment` is already attached (at note, heading, or block level) to `noteFile`.
   */
  isFragmentAttachedToNote(fragment: FragmentRecord, noteFile: TFile): boolean {
    return fragment.meta.targets.some((raw) =>
      Boolean(this.resolveTargetMatchesFile(raw, fragment.path, noteFile))
    );
  }

  /**
   * Clean up Pasteboard-generated `^p...` block IDs in `noteFile` that have no
   * open margin fragments (and no other non-fragment vault notes) referencing them.
   * Any `done` fragments referencing removed IDs are cleanly downgraded to `[[Note]]`.
   */
  async cleanupUnusedBlockIdsInNote(
    noteFile: TFile,
    editor?: Editor
  ): Promise<number> {
    const keepIds = new Set<string>();

    // 1. Keep every block ID referenced by an OPEN fragment pointing to this note
    const group = this.getFragmentsForNote(noteFile);
    for (const entry of group.marginOpen) {
      if (entry.anchor.parsed.blockId) {
        keepIds.add(entry.anchor.parsed.blockId.toLowerCase());
      }
    }

    // 2. Keep any block ID referenced by non-fragment notes in the vault
    const resolvedLinks = this.app.metadataCache.resolvedLinks;
    for (const [sourcePath, targets] of Object.entries(resolvedLinks)) {
      if (!targets || !targets[noteFile.path]) continue;
      const srcFile = this.app.vault.getAbstractFileByPath(sourcePath);
      if (!(srcFile instanceof TFile) || this.isFragmentFile(srcFile)) continue;
      const srcCache = this.app.metadataCache.getFileCache(srcFile);
      for (const link of srcCache?.links ?? []) {
        const parsed = parseWikilink(`[[${link.link}]]`);
        if (parsed?.blockId) {
          keepIds.add(parsed.blockId.toLowerCase());
        }
      }
    }

    // 3. Read current lines (live editor if available, else vault file)
    let lines: string[];
    if (editor) {
      lines = [];
      for (let i = 0; i < editor.lineCount(); i++) {
        lines.push(editor.getLine(i));
      }
    } else {
      const content = await this.app.vault.read(noteFile);
      lines = content.split(/\r?\n/);
    }

    const { lines: cleanedLines, removedIds } = stripUnusedPasteboardBlockIds(
      lines,
      keepIds
    );
    if (removedIds.length === 0) return 0;

    if (editor) {
      for (let i = 0; i < lines.length; i++) {
        if (cleanedLines[i] !== lines[i]) {
          editor.setLine(i, cleanedLines[i]);
        }
      }
    } else {
      await this.app.vault.modify(noteFile, cleanedLines.join("\n"));
    }

    // 4. Downgrade any DONE fragments pointing to removed block IDs to whole-note links
    const removedSet = new Set(removedIds.map((id) => id.toLowerCase()));
    const wholeNoteLink = this.makeWikilinkToFile(noteFile);
    for (const entry of group.done) {
      const blockId = entry.anchor.parsed.blockId?.toLowerCase();
      if (blockId && removedSet.has(blockId)) {
        await this.replaceTarget(
          entry.fragment.path,
          entry.anchor.rawTarget,
          wholeNoteLink
        );
      }
    }

    this.noteLinesCache.delete(noteFile.path);
    this.scheduleEmit();
    return removedIds.length;
  }

  async reorderFragments(orderedPaths: string[]): Promise<void> {
    const updates: Promise<void>[] = [];
    for (let i = 0; i < orderedPaths.length; i++) {
      const path = orderedPaths[i];
      const newOrder = (i + 1) * 10;
      const frag = this.fragments.get(path);
      if (frag && frag.meta.order !== newOrder) {
        updates.push(this.updateMeta(path, { order: newOrder }));
      }
    }
    await Promise.all(updates);
  }

  async trashFragment(path: string): Promise<void> {
    const file = this.app.vault.getAbstractFileByPath(path);
    if (file instanceof TFile) {
      await this.app.fileManager.trashFile(file);
    }
  }

  /**
   * Save a pasted or dropped external file (e.g. painting image, PDF) into the vault
   * according to the user's attachment storage settings.
   */
  async saveExternalFile(
    data: ArrayBuffer,
    originalFilename: string,
    sourcePath?: string
  ): Promise<TFile> {
    const settings = this.getSettings();
    const cleanName = sanitizeFilename(originalFilename || "pasted-image.png");

    let targetPath: string;
    if (settings.attachmentStorageMode === "custom") {
      const folder = normalizePath(
        settings.customAttachmentsFolder.trim() || `${this.getFragmentsFolderPath()}/assets`
      );
      await this.ensureFolderExists(folder);
      targetPath = this.findAvailableAssetPath(folder, cleanName);
    } else {
      const refPath = sourcePath || `${this.getFragmentsFolderPath()}/fragment.md`;
      targetPath = await this.app.fileManager.getAvailablePathForAttachment(
        cleanName,
        refPath
      );
    }

    return await this.app.vault.createBinary(targetPath, data);
  }

  private findAvailableAssetPath(folder: string, filename: string): string {
    const dotIdx = filename.lastIndexOf(".");
    const base = dotIdx > 0 ? filename.slice(0, dotIdx) : filename;
    const ext = dotIdx > 0 ? filename.slice(dotIdx) : "";

    let candidate = normalizePath(`${folder}/${base}${ext}`);
    let counter = 2;
    while (this.app.vault.getAbstractFileByPath(candidate)) {
      candidate = normalizePath(`${folder}/${base}-${counter}${ext}`);
      counter++;
    }
    return candidate;
  }

  /**
   * Format a friendly display name for a source/target wikilink.
   */
  formatLinkLabel(rawLink: string): string {
    const parsed = parseWikilink(rawLink);
    if (!parsed) return rawLink;
    if (parsed.alias) return parsed.alias;
    const base = linkBasename(parsed.linkpath);
    if (parsed.heading) return `${base} › ${parsed.heading}`;
    if (parsed.blockId) return `${base} · ^${parsed.blockId}`;
    return base;
  }
}

function compareFragmentsBySort(
  a: FragmentRecord,
  b: FragmentRecord,
  sortOrder: FragmentSortOrder
): number {
  if (sortOrder === "oldest") {
    return compareCreatedTimestamps(a.meta.created, b.meta.created, "oldest");
  }
  return compareOrderThenCreated(a, b);
}

function compareOrderThenCreated(a: FragmentRecord, b: FragmentRecord): number {
  if (a.meta.order !== b.meta.order) {
    return a.meta.order - b.meta.order;
  }
  return b.meta.created.localeCompare(a.meta.created);
}

function sanitizeFilename(name: string): string {
  return name.replace(/[\\/:*?"<>|]/g, "-").trim() || "attachment";
}
