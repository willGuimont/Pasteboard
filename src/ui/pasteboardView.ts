import {
  Component,
  ItemView,
  MarkdownView,
  Notice,
  TFile,
  WorkspaceLeaf,
  htmlToMarkdown,
  setIcon,
} from "obsidian";
import type {
  FragmentRecord,
  PasteboardSettings,
  PasteboardViewMode,
} from "../types";
import type { FragmentStore, NoteFragmentEntry } from "../store/fragmentStore";
import {
  TimeBucket,
  extractClipFromPayload,
  getTimeBucket,
} from "../utils/provenance";
import {
  anchorCurrentEditorBlock,
  buildSelectionSourceLink,
  getPreferredMarkdownView,
  isEmbeddableExtension,
} from "../utils/anchorNav";
import {
  CARD_DRAG_MIME,
  FragmentCardCallbacks,
  renderFragmentCard,
} from "./fragmentCard";
import {
  ConfirmDeleteShelfModal,
  NewShelfModal,
  NoteSuggestModal,
  RenameShelfModal,
} from "./modals";

export const PASTEBOARD_VIEW_TYPE = "pasteboard-view";

export interface CaptureContext {
  targets: string[];
  shelves: string[];
  label: string;
}

export interface ShelfActions {
  addSavedShelf: (name: string) => Promise<void>;
  renameSavedShelf: (oldName: string, newName: string) => Promise<void>;
  deleteSavedShelf: (name: string) => Promise<void>;
}

type TimelineFilter = "all" | "open" | "done" | "margin" | "images" | "links";

export class PasteboardView extends ItemView {
  private store: FragmentStore;
  private getSettings: () => PasteboardSettings;
  private shelfActions: ShelfActions;

  private mode: PasteboardViewMode = "note";
  private activeNoteFile: TFile | null = null;
  private isPinned = false;
  private selectedShelf = "";
  private searchQuery = "";
  private showSearch = false;
  private showDone = false;
  private timelineFilter: TimelineFilter = "all";
  private collapsedPaths = new Set<string>();
  private editingFragmentPath: string | null = null;
  private freshBlankFragmentPath: string | null = null;
  private highlightedFragmentPath: string | null = null;
  private activeEditorFilePath: string | null = null;
  private activeEditorLine: number | null = null;

  private renderComponent: Component = new Component();
  private unsubscribeStore: (() => void) | null = null;
  private highlightTimer: number | null = null;
  private dragDepth = 0;
  private lastPasteHandledAt = 0;
  private pendingRenderAfterEdit = false;

  // Persistent DOM containers so search input doesn't lose focus on re-render
  private rootEl!: HTMLElement;
  private headerEl!: HTMLElement;
  private searchBarEl!: HTMLElement;
  private searchInputEl!: HTMLInputElement;
  private listEl!: HTMLElement;
  private dropOverlayEl!: HTMLElement;

  constructor(
    leaf: WorkspaceLeaf,
    store: FragmentStore,
    getSettings: () => PasteboardSettings,
    shelfActions: ShelfActions
  ) {
    super(leaf);
    this.store = store;
    this.getSettings = getSettings;
    this.shelfActions = shelfActions;
    this.showDone = getSettings().defaultExpandDone;
  }

  getViewType(): string {
    return PASTEBOARD_VIEW_TYPE;
  }

  getDisplayText(): string {
    return "Pasteboard";
  }

  getIcon(): string {
    return "clipboard-paste";
  }

  async onOpen(): Promise<void> {
    this.contentEl.empty();
    this.contentEl.addClass("pb-view-content");
    this.addChild(this.renderComponent);
    this.rootEl = this.contentEl.createDiv({
      cls: "pb-view",
      attr: { tabindex: "-1" },
    });

    this.headerEl = this.rootEl.createDiv({ cls: "pb-header" });
    this.searchBarEl = this.rootEl.createDiv({ cls: "pb-search-bar is-hidden" });
    this.buildSearchBar();
    this.listEl = this.rootEl.createDiv({ cls: "pb-list" });
    this.dropOverlayEl = this.rootEl.createDiv({ cls: "pb-drop-overlay" });
    this.dropOverlayEl.createSpan({
      text: "Drop text, quotes, images, or notes onto Pasteboard",
    });

    this.setupPasteAndDropHandlers();
    this.syncActiveFileFromWorkspace();

    this.registerEvent(
      this.app.workspace.on("active-leaf-change", () => {
        this.syncActiveFileFromWorkspace();
      })
    );
    this.registerEvent(
      this.app.workspace.on("file-open", (file) => {
        if (file && !this.isPinned && !this.store.isFragmentFile(file)) {
          this.setActiveNoteFile(file);
        }
      })
    );

    this.unsubscribeStore = this.store.onChange(() => {
      // Do not destroy an active inline textarea while the user is typing
      if (this.isInlineEditorMounted()) {
        this.pendingRenderAfterEdit = true;
        return;
      }
      this.render();
    });

    if (this.activeNoteFile) {
      await this.store.warmNoteLines(this.activeNoteFile);
    }
    this.render();
  }

  async onClose(): Promise<void> {
    if (this.unsubscribeStore) {
      this.unsubscribeStore();
      this.unsubscribeStore = null;
    }
    if (this.highlightTimer !== null) {
      window.clearTimeout(this.highlightTimer);
      this.highlightTimer = null;
    }
  }

  /**
   * Determine where newly captured items (paste/drop/clip) should land based on current view state.
   */
  getCaptureContext(): CaptureContext {
    if (this.mode === "note" && this.activeNoteFile) {
      return {
        targets: [this.store.makeWikilinkToFile(this.activeNoteFile)],
        shelves: [],
        label: this.activeNoteFile.basename,
      };
    }
    if (this.mode === "shelf" && this.selectedShelf) {
      return {
        targets: [],
        shelves: [this.selectedShelf],
        label: this.selectedShelf,
      };
    }
    return {
      targets: [],
      shelves: [],
      label: "Inbox",
    };
  }

  getActiveTargetNote(): TFile | null {
    return this.activeNoteFile;
  }

  private isInlineEditorMounted(): boolean {
    if (!this.editingFragmentPath) return false;
    const activeTextarea = this.listEl.querySelector<HTMLTextAreaElement>(
      `.pb-card.is-editing[data-fragment-path="${CSS.escape(this.editingFragmentPath)}"] textarea`
    );
    return Boolean(activeTextarea && activeTextarea.isConnected);
  }

  private setEditingFragmentPath(path: string | null): void {
    const closingPath = this.editingFragmentPath;
    this.editingFragmentPath = path;

    // Auto-clean an accidental brand-new blank card if closed completely empty
    if (
      path === null &&
      closingPath &&
      closingPath === this.freshBlankFragmentPath
    ) {
      this.freshBlankFragmentPath = null;
      const frag = this.store.getFragment(closingPath);
      if (frag && !frag.body.trim()) {
        this.pendingRenderAfterEdit = false;
        void this.store.trashFragment(closingPath);
        return;
      }
    } else if (path !== this.freshBlankFragmentPath) {
      this.freshBlankFragmentPath = null;
    }

    if (path === null && this.pendingRenderAfterEdit) {
      this.pendingRenderAfterEdit = false;
      this.render();
      return;
    }
    this.renderListOnly();
  }

  /**
   * Switch view to follow/display a specific note and immediately open a fragment for editing.
   */
  async focusAndEditFragment(
    fragmentPath: string,
    targetNote?: TFile | null,
    isFreshBlank = false
  ): Promise<void> {
    if (targetNote) {
      this.mode = "note";
      this.activeNoteFile = targetNote;
      await this.store.warmNoteLines(targetNote);
    }
    this.pendingRenderAfterEdit = false;
    this.freshBlankFragmentPath = isFreshBlank ? fragmentPath : null;
    this.editingFragmentPath = fragmentPath;
    this.collapsedPaths.delete(fragmentPath);
    this.render();
    this.scrollCardIntoView(fragmentPath);

    // Ensure the newly rendered inline editor gets keyboard focus cleanly
    const focusTextarea = () => {
      const textarea = this.listEl.querySelector<HTMLTextAreaElement>(
        `.pb-card.is-editing[data-fragment-path="${CSS.escape(fragmentPath)}"] textarea`
      );
      if (textarea && textarea.isConnected) {
        textarea.focus({ preventScroll: false });
        textarea.setSelectionRange(textarea.value.length, textarea.value.length);
      }
    };
    window.requestAnimationFrame(focusTextarea);
    window.setTimeout(focusTextarea, 110);
  }

  /**
   * Reveal and briefly pulse a specific fragment card (called when clicking an editor margin marker).
   */
  async revealFragmentCard(
    fragmentPath: string,
    targetNote?: TFile | null
  ): Promise<void> {
    if (targetNote) {
      this.mode = "note";
      this.activeNoteFile = targetNote;
      await this.store.warmNoteLines(targetNote);
    }
    this.highlightedFragmentPath = fragmentPath;
    this.render();
    this.scrollCardIntoView(fragmentPath);

    if (this.highlightTimer !== null) window.clearTimeout(this.highlightTimer);
    this.highlightTimer = window.setTimeout(() => {
      this.highlightedFragmentPath = null;
      this.render();
    }, 1800);
  }

  /**
   * Called by the CM6 editor extension when the user's cursor moves in an open Markdown editor.
   */
  setActiveEditorLine(filePath: string, line: number): void {
    if (
      this.activeEditorFilePath === filePath &&
      this.activeEditorLine === line
    ) {
      return;
    }
    this.activeEditorFilePath = filePath;
    this.activeEditorLine = line;

    if (
      this.mode === "note" &&
      this.activeNoteFile?.path === filePath &&
      this.getSettings().highlightNearbyMarginCards &&
      !this.editingFragmentPath
    ) {
      this.updateNearbyCardClasses();
    }
  }

  private updateNearbyCardClasses(): void {
    if (!this.activeNoteFile || this.activeEditorLine === null) return;
    const group = this.store.getFragmentsForNote(this.activeNoteFile);
    const nearbyPaths = new Set<string>();
    for (const entry of group.marginOpen) {
      if (
        entry.anchor.line !== null &&
        Math.abs(entry.anchor.line - this.activeEditorLine) <= 3
      ) {
        nearbyPaths.add(entry.fragment.path);
      }
    }

    this.listEl.querySelectorAll<HTMLElement>(".pb-card").forEach((el) => {
      const p = el.getAttribute("data-fragment-path");
      el.toggleClass("is-nearby", Boolean(p && nearbyPaths.has(p)));
    });
  }

  private scrollCardIntoView(fragmentPath: string): void {
    window.requestAnimationFrame(() => {
      const card = this.listEl.querySelector<HTMLElement>(
        `.pb-card[data-fragment-path="${CSS.escape(fragmentPath)}"]`
      );
      card?.scrollIntoView({ behavior: "smooth", block: "nearest" });
    });
  }

  private syncActiveFileFromWorkspace(): void {
    if (this.isPinned && this.activeNoteFile) {
      // Ensure pinned file still exists
      const stillExists = this.app.vault.getAbstractFileByPath(
        this.activeNoteFile.path
      );
      if (stillExists instanceof TFile) return;
      this.isPinned = false;
    }

    const mdView = this.app.workspace.getActiveViewOfType(MarkdownView);
    const candidate = mdView?.file ?? this.app.workspace.getActiveFile();
    if (candidate && !this.store.isFragmentFile(candidate)) {
      this.setActiveNoteFile(candidate);
    }
  }

  private setActiveNoteFile(file: TFile): void {
    const changed = this.activeNoteFile?.path !== file.path;
    this.activeNoteFile = file;
    if (changed) {
      void this.store.warmNoteLines(file).then(() => {
        if (this.mode === "note") this.render();
      });
      if (this.mode === "note") this.render();
    }
  }

  private buildSearchBar(): void {
    const wrap = this.searchBarEl.createDiv({ cls: "pb-search-input-wrap" });
    const icon = wrap.createSpan({ cls: "pb-search-icon" });
    setIcon(icon, "search");

    this.searchInputEl = wrap.createEl("input", {
      type: "text",
      cls: "pb-search-input",
      attr: { placeholder: "Filter fragments, sources, shelves…" },
    });
    this.searchInputEl.addEventListener("input", () => {
      this.searchQuery = this.searchInputEl.value;
      this.renderListOnly();
    });

    const clearBtn = wrap.createEl("button", {
      cls: "pb-icon-btn pb-search-clear",
      attr: { "aria-label": "Clear search" },
    });
    setIcon(clearBtn, "x");
    clearBtn.addEventListener("click", () => {
      this.searchQuery = "";
      this.searchInputEl.value = "";
      this.showSearch = false;
      this.searchBarEl.addClass("is-hidden");
      this.render();
    });
  }

  private isEditableElement(el: EventTarget | null): boolean {
    if (!(el instanceof HTMLElement)) return false;
    const tag = el.tagName;
    return (
      tag === "TEXTAREA" ||
      tag === "INPUT" ||
      tag === "SELECT" ||
      el.isContentEditable ||
      Boolean(el.closest(".cm-editor"))
    );
  }

  private isPasteTarget(target: EventTarget | null): boolean {
    if (this.isEditableElement(target)) return false;
    if (this.isEditableElement(document.activeElement)) return false;
    if (target instanceof Node && this.containerEl.contains(target)) return true;
    if (
      document.activeElement &&
      this.containerEl.contains(document.activeElement)
    ) {
      return true;
    }
    return this.app.workspace.getActiveViewOfType(PasteboardView) === this;
  }

  /**
   * Paste (Cmd/Ctrl+V) and Drag-and-Drop directly onto the Pasteboard sidebar.
   */
  private setupPasteAndDropHandlers(): void {
    // Clicking non-interactive areas in the pane focuses the pane cleanly
    this.rootEl.addEventListener("mousedown", (e) => {
      const target = e.target as HTMLElement | null;
      if (
        target &&
        !target.closest("input, textarea, select, button, a, .pb-inline-editor")
      ) {
        this.rootEl.focus({ preventScroll: true });
      }
    });

    // Listen on document so Cmd/Ctrl+V works even when Electron targets document.body
    this.registerDomEvent(document, "paste", (e: ClipboardEvent) => {
      if (!this.isPasteTarget(e.target)) return;
      if (!e.clipboardData) return;

      const snapshot = this.snapshotDataTransfer(e.clipboardData);
      if (
        snapshot.files.length === 0 &&
        !snapshot.plain.trim() &&
        !snapshot.html.trim() &&
        !snapshot.uriList.trim()
      ) {
        return;
      }

      this.lastPasteHandledAt = Date.now();
      e.preventDefault();
      e.stopPropagation();
      void this.ingestSnapshot(snapshot, "paste");
    });

    // Fallback for macOS Electron when Edit->Paste doesn't dispatch a DOM paste event on a non-editable pane
    this.registerDomEvent(document, "keydown", (e: KeyboardEvent) => {
      const isModV =
        (e.metaKey || e.ctrlKey) &&
        !e.shiftKey &&
        !e.altKey &&
        e.key.toLowerCase() === "v";
      if (!isModV) return;
      if (!this.isPasteTarget(e.target)) return;

      const triggeredAt = Date.now();
      window.setTimeout(() => {
        if (this.lastPasteHandledAt >= triggeredAt - 20) return;
        this.lastPasteHandledAt = Date.now();
        void this.pasteFromSystemClipboard();
      }, 50);
    });

    this.rootEl.addEventListener("dragenter", (e) => {
      if (e.dataTransfer?.types.includes(CARD_DRAG_MIME)) return;
      e.preventDefault();
      this.dragDepth++;
      this.rootEl.addClass("is-drag-over");
    });

    this.rootEl.addEventListener("dragover", (e) => {
      if (e.dataTransfer?.types.includes(CARD_DRAG_MIME)) return;
      e.preventDefault();
      if (e.dataTransfer) e.dataTransfer.dropEffect = "copy";
    });

    this.rootEl.addEventListener("dragleave", (e) => {
      if (e.dataTransfer?.types.includes(CARD_DRAG_MIME)) return;
      this.dragDepth = Math.max(0, this.dragDepth - 1);
      if (this.dragDepth === 0) {
        this.rootEl.removeClass("is-drag-over");
      }
    });

    this.rootEl.addEventListener("drop", (e) => {
      this.dragDepth = 0;
      this.rootEl.removeClass("is-drag-over");
      if (!e.dataTransfer) return;
      if (e.dataTransfer.types.includes(CARD_DRAG_MIME)) return;
      e.preventDefault();
      const snapshot = this.snapshotDataTransfer(e.dataTransfer);
      void this.ingestSnapshot(snapshot, "drop");
    });
  }

  /**
   * Synchronously read everything from DataTransfer before any async/await clears it.
   */
  private snapshotDataTransfer(dt: DataTransfer): {
    files: File[];
    plain: string;
    html: string;
    uriList: string;
  } {
    const files: File[] = [];
    if (dt.files && dt.files.length > 0) {
      for (let i = 0; i < dt.files.length; i++) {
        files.push(dt.files[i]);
      }
    } else if (dt.items && dt.items.length > 0) {
      for (let i = 0; i < dt.items.length; i++) {
        const item = dt.items[i];
        if (item.kind === "file") {
          const file = item.getAsFile();
          if (file) files.push(file);
        }
      }
    }

    return {
      files,
      plain: dt.getData("text/plain") || "",
      html: dt.getData("text/html") || "",
      uriList: dt.getData("text/uri-list") || "",
    };
  }

  /**
   * Public method for the "Paste clipboard to Pasteboard" button, command, and Cmd+V fallback.
   */
  async pasteFromSystemClipboard(): Promise<void> {
    const ctx = this.getCaptureContext();

    // 1. On Obsidian desktop, Electron's clipboard API reads images, HTML & text reliably with no permission friction
    try {
      const electronMod = (window as unknown as {
        require?: (id: string) => {
          clipboard?: {
            readText: () => string;
            readHTML: () => string;
            readImage: () => { isEmpty: () => boolean; toPNG: () => Uint8Array };
          };
        };
      }).require?.("electron");

      const electronClip = electronMod?.clipboard;
      if (electronClip) {
        const plain = electronClip.readText() || "";
        const html = electronClip.readHTML() || "";
        const img = electronClip.readImage();
        const hasImage = img && !img.isEmpty();
        const plainIsEmptyOrUrl =
          !plain.trim() || /^https?:\/\/\S+$/i.test(plain.trim());

        if (hasImage && plainIsEmptyOrUrl) {
          const pngBytes = img.toPNG();
          const arrayBuf = pngBytes.buffer.slice(
            pngBytes.byteOffset,
            pngBytes.byteOffset + pngBytes.byteLength
          );
          const saved = await this.store.saveExternalFile(
            arrayBuf as ArrayBuffer,
            `pasteboard-${Date.now()}.png`
          );
          const htmlClip = html ? extractClipFromPayload("", html) : null;
          const sourceUrl =
            htmlClip?.sourceUrl ||
            (/^https?:\/\/\S+$/i.test(plain.trim()) ? plain.trim() : "");
          await this.store.createFragment({
            body: `![[${saved.name}]]`,
            sourceUrl,
            sourceContext: htmlClip?.sourceContext || "Pasted image",
            targets: ctx.targets,
            shelves: ctx.shelves,
            titleHint: saved.basename,
          });
          new Notice(`Saved image to Pasteboard (${ctx.label})`);
          return;
        }

        if (plain.trim() || html.trim()) {
          await this.ingestSnapshot(
            { files: [], plain, html, uriList: "" },
            "paste"
          );
          return;
        }

        new Notice("Clipboard is empty.");
        return;
      }
    } catch {
      // Not on desktop or Electron clipboard unavailable -> fall through to Web Clipboard API
    }

    // 2. Fallback: Web Clipboard API (mobile / browsers)
    if (navigator.clipboard && typeof navigator.clipboard.read === "function") {
      try {
        const clipItems = await navigator.clipboard.read();
        for (const item of clipItems) {
          const imgType = item.types.find((t) => t.startsWith("image/"));
          if (imgType) {
            const blob = await item.getType(imgType);
            const ext = imgType.split("/")[1]?.replace("jpeg", "jpg") || "png";
            const saved = await this.store.saveExternalFile(
              await blob.arrayBuffer(),
              `pasteboard-${Date.now()}.${ext}`
            );
            let sourceUrl = "";
            if (item.types.includes("text/html")) {
              const htmlBlob = await item.getType("text/html");
              const extracted = extractClipFromPayload("", await htmlBlob.text());
              sourceUrl = extracted.sourceUrl;
            }
            await this.store.createFragment({
              body: `![[${saved.name}]]`,
              sourceUrl,
              targets: ctx.targets,
              shelves: ctx.shelves,
              titleHint: saved.basename,
            });
            new Notice(`Saved image to Pasteboard (${ctx.label})`);
            return;
          }
        }
      } catch {
        // Fallback to readText below
      }
    }

    try {
      const text = await navigator.clipboard.readText();
      if (!text.trim()) {
        new Notice("Clipboard is empty.");
        return;
      }
      await this.ingestSnapshot(
        { files: [], plain: text, html: "", uriList: "" },
        "paste"
      );
    } catch {
      new Notice("Could not read clipboard.");
    }
  }

  private async ingestSnapshot(
    snapshot: {
      files: File[];
      plain: string;
      html: string;
      uriList: string;
    },
    origin: "paste" | "drop"
  ): Promise<void> {
    const ctx = this.getCaptureContext();

    // 1. Dropped/pasted binary files (images, paintings, PDFs from OS/browser)
    if (snapshot.files.length > 0) {
      let createdCount = 0;
      const htmlClip = snapshot.html
        ? extractClipFromPayload("", snapshot.html)
        : null;

      for (let i = 0; i < snapshot.files.length; i++) {
        const file = snapshot.files[i];
        const buf = await file.arrayBuffer();
        const fallbackExt =
          file.type.split("/")[1]?.replace("jpeg", "jpg") || "bin";
        const filename =
          file.name && file.name !== "image.png"
            ? file.name
            : `pasteboard-${Date.now()}-${i + 1}.${fallbackExt}`;

        const saved = await this.store.saveExternalFile(buf, filename);
        const embed = isEmbeddableExtension(saved.extension)
          ? `![[${saved.name}]]`
          : `[[${saved.name}]]`;

        await this.store.createFragment({
          body: embed,
          sourceUrl: htmlClip?.sourceUrl || "",
          sourceContext:
            htmlClip?.sourceContext ||
            (origin === "drop" ? `Dropped file: ${file.name}` : "Pasted image"),
          targets: ctx.targets,
          shelves: ctx.shelves,
          titleHint: saved.basename,
        });
        createdCount++;
      }

      if (createdCount > 0) {
        new Notice(
          createdCount === 1
            ? `Added file to Pasteboard (${ctx.label})`
            : `Added ${createdCount} files to Pasteboard (${ctx.label})`
        );
        return;
      }
    }

    const { plain, html, uriList } = snapshot;

    // 2. Dragged internal Obsidian file (from File Explorer or tab header)
    const obsidianUri = (uriList || plain).trim();
    if (obsidianUri.startsWith("obsidian://open")) {
      const vaultFile = this.resolveObsidianUriToFile(obsidianUri);
      if (vaultFile) {
        const embed = isEmbeddableExtension(vaultFile.extension)
          ? `![[${vaultFile.name}]]`
          : this.store.makeWikilinkToFile(vaultFile);
        const sourceLink = this.store.makeWikilinkToFile(vaultFile);
        await this.store.createFragment({
          body: embed,
          source: sourceLink,
          targets: ctx.targets,
          shelves: ctx.shelves,
          titleHint: vaultFile.basename,
        });
        new Notice(`Added ${vaultFile.basename} to Pasteboard (${ctx.label})`);
        return;
      }
    }

    // 3. Text / HTML / URL drop or paste
    const rawText = plain || uriList;
    if (!rawText.trim() && !html.trim()) return;

    const extracted = extractClipFromPayload(rawText, html, htmlToMarkdown);
    if (!extracted.body.trim()) return;

    // If dragged directly from an open Obsidian Markdown editor, capture internal source automatically!
    let internalSource = "";
    const activeMd = this.app.workspace.getActiveViewOfType(MarkdownView);
    if (activeMd?.file && !this.store.isFragmentFile(activeMd.file)) {
      const sel = activeMd.editor.getSelection().trim();
      if (sel && sel === rawText.trim()) {
        internalSource = buildSelectionSourceLink(
          activeMd.editor,
          activeMd.file,
          this.store
        );
      }
    }

    await this.store.createFragment({
      body: extracted.body,
      source: internalSource,
      sourceUrl: extracted.sourceUrl,
      sourceContext: extracted.sourceContext,
      targets: ctx.targets,
      shelves: ctx.shelves,
      titleHint: extracted.titleHint,
    });

    new Notice(`Added to Pasteboard (${ctx.label})`);
  }

  private resolveObsidianUriToFile(uri: string): TFile | null {
    try {
      const parsed = new URL(uri);
      const fileParam = parsed.searchParams.get("file");
      if (!fileParam) return null;
      const decoded = decodeURIComponent(fileParam);
      const exact = this.app.vault.getAbstractFileByPath(decoded);
      if (exact instanceof TFile) return exact;
      const withMd = this.app.vault.getAbstractFileByPath(`${decoded}.md`);
      if (withMd instanceof TFile) return withMd;
      return this.app.metadataCache.getFirstLinkpathDest(decoded, "");
    } catch {
      return null;
    }
  }

  render(): void {
    this.renderHeader();
    this.renderListOnly();
  }

  private renderHeader(): void {
    this.headerEl.empty();

    // Row 1: Mode switcher tabs
    const tabsRow = this.headerEl.createDiv({ cls: "pb-mode-tabs" });
    const inboxCount = this.store.getInboxFragments().open.length;

    const tabs: Array<{ id: PasteboardViewMode; label: string; badge?: number }> = [
      { id: "note", label: "Note" },
      { id: "inbox", label: "Inbox", badge: inboxCount > 0 ? inboxCount : undefined },
      { id: "shelf", label: "Shelves" },
      { id: "all", label: "All" },
    ];

    for (const tab of tabs) {
      const btn = tabsRow.createEl("button", {
        cls: `pb-mode-tab ${this.mode === tab.id ? "is-active" : ""}`,
      });
      btn.createSpan({ text: tab.label });
      if (tab.badge !== undefined) {
        btn.createSpan({ cls: "pb-tab-badge", text: String(tab.badge) });
      }
      btn.addEventListener("click", () => {
        this.mode = tab.id;
        if (this.mode === "shelf" && !this.selectedShelf) {
          const shelves = this.store.getAllShelves();
          this.selectedShelf = shelves[0] ?? "";
        }
        this.render();
      });
    }

    // Row 2: Active context bar + quick actions
    const ctxRow = this.headerEl.createDiv({ cls: "pb-context-bar" });
    const ctxLeft = ctxRow.createDiv({ cls: "pb-context-left" });

    if (this.mode === "note") {
      const noteBtn = ctxLeft.createEl("button", {
        cls: "pb-context-title-btn",
        text: this.activeNoteFile ? this.activeNoteFile.basename : "No active note",
        attr: { title: "Click to choose a different note" },
      });
      noteBtn.addEventListener("click", () => {
        new NoteSuggestModal(
          this.app,
          this.store,
          "Show pasteboard for note…",
          (file) => {
            this.isPinned = true;
            this.setActiveNoteFile(file);
            this.render();
          }
        ).open();
      });

      if (this.activeNoteFile) {
        const pinBtn = ctxLeft.createEl("button", {
          cls: `pb-icon-btn pb-pin-btn ${this.isPinned ? "is-pinned" : ""}`,
          attr: {
            "aria-label": this.isPinned ? "Unpin note" : "Pin this note",
            title: this.isPinned
              ? "Pinned — click to follow active note again"
              : "Pin this note while browsing other notes",
          },
        });
        setIcon(pinBtn, this.isPinned ? "pin" : "pin-off");
        pinBtn.addEventListener("click", () => {
          this.isPinned = !this.isPinned;
          if (!this.isPinned) {
            this.syncActiveFileFromWorkspace();
          }
          this.render();
        });
      }
    } else if (this.mode === "shelf") {
      const shelves = this.store.getAllShelves();
      if (this.selectedShelf && !shelves.includes(this.selectedShelf)) {
        shelves.push(this.selectedShelf);
      }
      if (!this.selectedShelf && shelves.length > 0) {
        this.selectedShelf = shelves[0];
      }

      if (shelves.length > 0) {
        const select = ctxLeft.createEl("select", { cls: "pb-shelf-select dropdown" });
        for (const s of shelves) {
          const opt = select.createEl("option", { value: s, text: s });
          if (s === this.selectedShelf) opt.selected = true;
        }
        select.addEventListener("change", () => {
          this.selectedShelf = select.value;
          this.render();
        });
      } else {
        ctxLeft.createSpan({ cls: "pb-context-label", text: "No shelves yet" });
      }

      const addShelfBtn = ctxLeft.createEl("button", {
        cls: "pb-icon-btn",
        attr: { "aria-label": "New project shelf", title: "New project shelf" },
      });
      setIcon(addShelfBtn, "folder-plus");
      addShelfBtn.addEventListener("click", () => {
        new NewShelfModal(this.app, async (name) => {
          await this.shelfActions.addSavedShelf(name);
          this.selectedShelf = name;
          this.mode = "shelf";
          this.render();
        }).open();
      });

      if (this.selectedShelf) {
        const renameShelfBtn = ctxLeft.createEl("button", {
          cls: "pb-icon-btn",
          attr: { "aria-label": "Rename shelf", title: "Rename this shelf" },
        });
        setIcon(renameShelfBtn, "pencil");
        renameShelfBtn.addEventListener("click", () => {
          const oldName = this.selectedShelf;
          new RenameShelfModal(this.app, oldName, async (newName) => {
            await this.shelfActions.renameSavedShelf(oldName, newName);
            this.selectedShelf = newName;
            this.render();
          }).open();
        });

        const deleteShelfBtn = ctxLeft.createEl("button", {
          cls: "pb-icon-btn pb-delete-btn",
          attr: { "aria-label": "Delete shelf", title: "Delete this shelf (keeps fragments)" },
        });
        setIcon(deleteShelfBtn, "trash-2");
        deleteShelfBtn.addEventListener("click", () => {
          const name = this.selectedShelf;
          const { open, done } = this.store.getFragmentsForShelf(name);
          new ConfirmDeleteShelfModal(
            this.app,
            name,
            open.length + done.length,
            async () => {
              await this.shelfActions.deleteSavedShelf(name);
              const remaining = this.store.getAllShelves();
              this.selectedShelf = remaining[0] ?? "";
              this.render();
            }
          ).open();
        });
      }
    } else if (this.mode === "inbox") {
      ctxLeft.createSpan({ cls: "pb-context-label", text: "Unassigned fragments" });
    } else {
      ctxLeft.createSpan({ cls: "pb-context-label", text: "Timeline · All fragments" });
    }

    // Right-hand quick action buttons
    const actions = ctxRow.createDiv({ cls: "pb-context-actions" });

    if (this.mode === "note" && this.activeNoteFile) {
      const marginBtn = actions.createEl("button", {
        cls: "pb-icon-btn",
        attr: {
          "aria-label": "Add margin note to current block",
          title: "Add margin note anchored to cursor block",
        },
      });
      setIcon(marginBtn, "pilcrow");
      marginBtn.addEventListener("click", async () => {
        const mdView = getPreferredMarkdownView(
          this.app,
          this.activeNoteFile?.path
        );
        if (!mdView || !mdView.file) {
          new Notice("Open the note in an editor to anchor a margin note.");
          return;
        }
        const anchored = anchorCurrentEditorBlock(
          mdView.editor,
          mdView.file,
          this.store
        );
        if (!anchored) {
          new Notice("Place cursor on a paragraph or heading first.");
          return;
        }
        const frag = await this.store.createFragment({
          body: "",
          targets: [anchored.targetLink],
          titleHint: anchored.snippet,
          anchorText: anchored.anchorText,
          anchorOccurrence: anchored.anchorOccurrence,
        });
        await this.focusAndEditFragment(frag.path, mdView.file, true);
      });
    }

    const addNoteBtn = actions.createEl("button", {
      cls: "pb-icon-btn",
      attr: {
        "aria-label": "Add existing note",
        title: "Pick an existing note to add to Pasteboard",
      },
    });
    setIcon(addNoteBtn, "file-plus-2");
    addNoteBtn.addEventListener("click", () => {
      new NoteSuggestModal(
        this.app,
        this.store,
        "Add note to Pasteboard…",
        async (file) => {
          const ctx = this.getCaptureContext();
          const link = this.store.makeWikilinkToFile(file);
          await this.store.createFragment({
            body: link,
            source: link,
            targets: ctx.targets,
            shelves: ctx.shelves,
            titleHint: file.basename,
          });
          new Notice(`Added ${file.basename} to Pasteboard (${ctx.label})`);
        }
      ).open();
    });

    const newBtn = actions.createEl("button", {
      cls: "pb-icon-btn",
      attr: { "aria-label": "New card", title: "New blank card" },
    });
    setIcon(newBtn, "plus");
    newBtn.addEventListener("click", async () => {
      const ctx = this.getCaptureContext();
      const frag = await this.store.createFragment({
        body: "",
        targets: ctx.targets,
        shelves: ctx.shelves,
      });
      await this.focusAndEditFragment(frag.path, null, true);
    });

    const pasteBtn = actions.createEl("button", {
      cls: "pb-icon-btn",
      attr: {
        "aria-label": "Paste from clipboard",
        title: "Paste clipboard to current shelf (or focus pane and press Cmd/Ctrl+V)",
      },
    });
    setIcon(pasteBtn, "clipboard-paste");
    pasteBtn.addEventListener("click", () => {
      void this.pasteFromSystemClipboard();
    });

    const searchBtn = actions.createEl("button", {
      cls: `pb-icon-btn ${this.showSearch ? "is-active" : ""}`,
      attr: { "aria-label": "Filter", title: "Filter fragments" },
    });
    setIcon(searchBtn, "search");
    searchBtn.addEventListener("click", () => {
      this.showSearch = !this.showSearch;
      this.searchBarEl.toggleClass("is-hidden", !this.showSearch);
      if (this.showSearch) {
        this.searchInputEl.focus();
      } else {
        this.searchQuery = "";
        this.searchInputEl.value = "";
        this.renderListOnly();
      }
      this.renderHeader();
    });
  }

  private toggleCardCollapsed(path: string): void {
    if (this.collapsedPaths.has(path)) {
      this.collapsedPaths.delete(path);
    } else {
      this.collapsedPaths.add(path);
    }
    this.renderListOnly();
  }

  private getQuickAttachCandidate(frag: FragmentRecord): TFile | null {
    if (this.mode === "note") return null;
    if (!this.activeNoteFile) return null;
    if (this.store.isFragmentAttachedToNote(frag, this.activeNoteFile)) {
      return null;
    }
    return this.activeNoteFile;
  }

  private renderListOnly(): void {
    // Unload previous MarkdownRenderer child components cleanly before rebuilding DOM
    this.removeChild(this.renderComponent);
    this.renderComponent = new Component();
    this.addChild(this.renderComponent);

    this.listEl.empty();

    const query = this.searchQuery.trim().toLowerCase();
    const matchesQuery = (frag: FragmentRecord): boolean => {
      if (!query) return true;
      return (
        frag.body.toLowerCase().includes(query) ||
        frag.meta.source.toLowerCase().includes(query) ||
        frag.meta.source_url.toLowerCase().includes(query) ||
        frag.meta.source_context.toLowerCase().includes(query) ||
        frag.meta.targets.some((t) => t.toLowerCase().includes(query)) ||
        frag.meta.shelves.some((s) => s.toLowerCase().includes(query))
      );
    };

    const baseCallbacks: FragmentCardCallbacks = {
      app: this.app,
      store: this.store,
      component: this.renderComponent,
      getSettings: this.getSettings,
      getPreferredNoteFile: () => this.activeNoteFile,
      getDeleteContext: () => {
        if (this.mode === "note") {
          return { currentNoteFile: this.activeNoteFile };
        }
        if (this.mode === "shelf") {
          return { currentShelf: this.selectedShelf || null };
        }
        return {};
      },
      onAddSavedShelf: this.shelfActions.addSavedShelf,
      onNavigateToShelf: (shelfName) => {
        this.mode = "shelf";
        this.selectedShelf = shelfName;
        this.render();
      },
    };

    if (this.mode === "note") {
      this.renderNoteMode(matchesQuery, baseCallbacks);
    } else if (this.mode === "inbox") {
      const { open, done } = this.store.getInboxFragments();
      this.renderFlatCollection(
        open.filter(matchesQuery),
        done.filter(matchesQuery),
        "Inbox is empty",
        "Paste (Cmd/Ctrl+V) or drop quotes, images, and ideas here when you don't know which note they belong to yet.",
        false,
        baseCallbacks
      );
    } else if (this.mode === "shelf") {
      if (!this.selectedShelf) {
        this.renderEmptyState(
          "Create a project shelf",
          "Project shelves let you gather fragments across multiple essays or topics without tying them to a single note."
        );
        return;
      }
      const { open, done } = this.store.getFragmentsForShelf(this.selectedShelf);
      this.renderFlatCollection(
        open.filter(matchesQuery),
        done.filter(matchesQuery),
        `“${this.selectedShelf}” is empty`,
        "Paste, drag & drop, or click + to add fragments to this project shelf.",
        true,
        baseCallbacks
      );
    } else {
      // Episodic Timeline ("All") mode with filter chips & time buckets
      this.renderTimelineMode(matchesQuery, baseCallbacks);
    }
  }

  private renderNoteMode(
    matchesQuery: (f: FragmentRecord) => boolean,
    baseCallbacks: FragmentCardCallbacks
  ): void {
    if (!this.activeNoteFile) {
      this.renderEmptyState(
        "Open a note",
        "Pasteboard follows your active note automatically, just like Local Graph."
      );
      return;
    }

    const group = this.store.getFragmentsForNote(this.activeNoteFile);
    const marginOpen = group.marginOpen.filter((e) => matchesQuery(e.fragment));
    const pasteboardOpen = group.pasteboardOpen.filter((e) =>
      matchesQuery(e.fragment)
    );
    const done = group.done.filter((e) => matchesQuery(e.fragment));

    if (
      marginOpen.length === 0 &&
      pasteboardOpen.length === 0 &&
      done.length === 0
    ) {
      this.renderEmptyState(
        `Pasteboard for ${this.activeNoteFile.basename}`,
        "Paste (Cmd/Ctrl+V) or drag quotes, paintings, links, and notes here — or use “Add margin note” on a paragraph to anchor comments to a specific block."
      );
      return;
    }

    // Section 1: Margin (block/heading anchored cards, in document order)
    if (marginOpen.length > 0) {
      const sec = this.listEl.createDiv({ cls: "pb-section" });
      const title = sec.createDiv({ cls: "pb-section-header" });
      title.createSpan({ text: "Margin" });
      title.createSpan({ cls: "pb-section-count", text: String(marginOpen.length) });

      for (const entry of marginOpen) {
        const isNearby =
          this.getSettings().highlightNearbyMarginCards &&
          this.activeEditorFilePath === this.activeNoteFile.path &&
          this.activeEditorLine !== null &&
          entry.anchor.line !== null &&
          Math.abs(entry.anchor.line - this.activeEditorLine) <= 3;

        renderFragmentCard(
          sec,
          {
            fragment: entry.fragment,
            anchor: entry.anchor,
            isEditing: this.editingFragmentPath === entry.fragment.path,
            isCollapsed: this.collapsedPaths.has(entry.fragment.path),
            isNearby,
            isHighlighted: this.highlightedFragmentPath === entry.fragment.path,
            allowReorder: false,
            showContextBadges: false,
            onRequestEdit: (p) => {
              this.setEditingFragmentPath(p);
            },
            onToggleCollapse: (p) => this.toggleCardCollapsed(p),
          },
          baseCallbacks
        );
      }
    }

    // Section 2: Pasteboard (whole-note cards, drag-reorderable)
    if (pasteboardOpen.length > 0) {
      const sec = this.listEl.createDiv({ cls: "pb-section" });
      if (marginOpen.length > 0) {
        const title = sec.createDiv({ cls: "pb-section-header" });
        title.createSpan({ text: "Pasteboard" });
        title.createSpan({
          cls: "pb-section-count",
          text: String(pasteboardOpen.length),
        });
      }

      const reorderCb: FragmentCardCallbacks = {
        ...baseCallbacks,
        onReorderDrop: async (draggedPath, targetPath) => {
          const paths = pasteboardOpen.map((e) => e.fragment.path);
          const next = moveInArray(paths, draggedPath, targetPath);
          if (next) await this.store.reorderFragments(next);
        },
      };

      for (const entry of pasteboardOpen) {
        renderFragmentCard(
          sec,
          {
            fragment: entry.fragment,
            anchor: entry.anchor.isBroken ? entry.anchor : undefined,
            isEditing: this.editingFragmentPath === entry.fragment.path,
            isCollapsed: this.collapsedPaths.has(entry.fragment.path),
            isHighlighted: this.highlightedFragmentPath === entry.fragment.path,
            allowReorder: true,
            showContextBadges: false,
            onRequestEdit: (p) => {
              this.setEditingFragmentPath(p);
            },
            onToggleCollapse: (p) => this.toggleCardCollapsed(p),
          },
          reorderCb
        );
      }
    }

    // Section 3: Collapsible Checked-Off Drawer
    if (done.length > 0) {
      this.renderDoneDrawer(done, false, baseCallbacks);
    }
  }

  private renderFlatCollection(
    open: FragmentRecord[],
    done: FragmentRecord[],
    emptyTitle: string,
    emptyDesc: string,
    showContextBadges: boolean,
    baseCallbacks: FragmentCardCallbacks,
    allowReorder = true
  ): void {
    if (open.length === 0 && done.length === 0) {
      this.renderEmptyState(emptyTitle, emptyDesc);
      return;
    }

    const reorderCb: FragmentCardCallbacks = allowReorder
      ? {
          ...baseCallbacks,
          onReorderDrop: async (draggedPath, targetPath) => {
            const paths = open.map((f) => f.path);
            const next = moveInArray(paths, draggedPath, targetPath);
            if (next) await this.store.reorderFragments(next);
          },
        }
      : baseCallbacks;

    if (open.length > 0) {
      const sec = this.listEl.createDiv({ cls: "pb-section" });
      for (const frag of open) {
        renderFragmentCard(
          sec,
          {
            fragment: frag,
            isEditing: this.editingFragmentPath === frag.path,
            isCollapsed: this.collapsedPaths.has(frag.path),
            isHighlighted: this.highlightedFragmentPath === frag.path,
            allowReorder,
            showContextBadges,
            quickAttachNote: this.getQuickAttachCandidate(frag),
            onRequestEdit: (p) => {
              this.setEditingFragmentPath(p);
            },
            onToggleCollapse: (p) => this.toggleCardCollapsed(p),
          },
          reorderCb
        );
      }
    }

    if (done.length > 0) {
      const entries: NoteFragmentEntry[] = done.map((fragment) => ({
        fragment,
        anchor: {
          rawTarget: "",
          parsed: {
            raw: "",
            linkpath: "",
            subpath: "",
            blockId: null,
            heading: null,
            alias: null,
          },
          kind: "note",
          line: null,
          inlineRange: null,
          anchorText: "",
          isBroken: false,
          previewText: "",
        },
      }));
      this.renderDoneDrawer(entries, showContextBadges, baseCallbacks);
    }
  }

  private renderDoneDrawer(
    doneEntries: NoteFragmentEntry[],
    showContextBadges: boolean,
    baseCallbacks: FragmentCardCallbacks
  ): void {
    const drawer = this.listEl.createDiv({ cls: "pb-done-drawer" });
    const toggle = drawer.createEl("button", { cls: "pb-done-toggle" });
    const chev = toggle.createSpan({ cls: "pb-done-chevron" });
    setIcon(chev, this.showDone ? "chevron-down" : "chevron-right");
    toggle.createSpan({ text: `Checked off (${doneEntries.length})` });

    toggle.addEventListener("click", () => {
      this.showDone = !this.showDone;
      this.renderListOnly();
    });

    if (this.showDone) {
      const list = drawer.createDiv({ cls: "pb-done-list" });
      for (const entry of doneEntries) {
        renderFragmentCard(
          list,
          {
            fragment: entry.fragment,
            anchor: entry.anchor.kind !== "note" ? entry.anchor : undefined,
            isEditing: this.editingFragmentPath === entry.fragment.path,
            isCollapsed: this.collapsedPaths.has(entry.fragment.path),
            allowReorder: false,
            showContextBadges,
            quickAttachNote: this.getQuickAttachCandidate(entry.fragment),
            onRequestEdit: (p) => {
              this.setEditingFragmentPath(p);
            },
            onToggleCollapse: (p) => this.toggleCardCollapsed(p),
          },
          baseCallbacks
        );
      }
    }
  }

  private renderTimelineMode(
    matchesQuery: (f: FragmentRecord) => boolean,
    baseCallbacks: FragmentCardCallbacks
  ): void {
    const filterRow = this.listEl.createDiv({ cls: "pb-filter-chips" });
    const filters: Array<{ id: TimelineFilter; label: string }> = [
      { id: "all", label: "All" },
      { id: "open", label: "Open" },
      { id: "done", label: "Done" },
      { id: "margin", label: "Margin" },
      { id: "images", label: "Images" },
      { id: "links", label: "URLs" },
    ];

    for (const f of filters) {
      const chip = filterRow.createEl("button", {
        cls: `pb-filter-chip ${this.timelineFilter === f.id ? "is-active" : ""}`,
        text: f.label,
      });
      chip.addEventListener("click", () => {
        this.timelineFilter = f.id;
        this.renderListOnly();
      });
    }

    const matchesFilter = (frag: FragmentRecord): boolean => {
      switch (this.timelineFilter) {
        case "open":
          return frag.meta.status !== "done";
        case "done":
          return frag.meta.status === "done";
        case "margin":
          return frag.meta.targets.some((t) => t.includes("#"));
        case "images":
          return /!\[\[[^\]]+\.(?:png|jpe?g|gif|webp|svg|bmp|avif)\]\]|!\[[^\]]*\]\([^)]+\)/i.test(
            frag.body
          );
        case "links":
          return Boolean(frag.meta.source_url) || /https?:\/\//i.test(frag.body);
        default:
          return true;
      }
    };

    const items = this.store
      .getAllFragments()
      .filter((f) => matchesQuery(f) && matchesFilter(f));

    if (items.length === 0) {
      this.renderEmptyState(
        this.timelineFilter === "all"
          ? "No fragments yet"
          : `No matching ${this.timelineFilter} fragments`,
        "Every quote, painting, idea, and margin comment you collect lives as a Markdown file in your Pasteboard folder."
      );
      return;
    }

    const bucketOrder: TimeBucket[] = [
      "Today",
      "Yesterday",
      "This Week",
      "This Month",
      "Older",
    ];
    const grouped = new Map<TimeBucket, FragmentRecord[]>();
    const now = Date.now();
    for (const frag of items) {
      const bucket = getTimeBucket(frag.meta.created, now);
      const list = grouped.get(bucket) ?? [];
      list.push(frag);
      grouped.set(bucket, list);
    }

    for (const bucket of bucketOrder) {
      const group = grouped.get(bucket);
      if (!group || group.length === 0) continue;

      const sec = this.listEl.createDiv({ cls: "pb-section pb-timeline-group" });
      const title = sec.createDiv({ cls: "pb-section-header" });
      title.createSpan({ text: bucket });
      title.createSpan({ cls: "pb-section-count", text: String(group.length) });

      for (const frag of group) {
        renderFragmentCard(
          sec,
          {
            fragment: frag,
            isEditing: this.editingFragmentPath === frag.path,
            isCollapsed: this.collapsedPaths.has(frag.path),
            isHighlighted: this.highlightedFragmentPath === frag.path,
            allowReorder: false,
            showContextBadges: true,
            quickAttachNote: this.getQuickAttachCandidate(frag),
            onRequestEdit: (p) => {
              this.setEditingFragmentPath(p);
            },
            onToggleCollapse: (p) => this.toggleCardCollapsed(p),
          },
          baseCallbacks
        );
      }
    }
  }

  private renderEmptyState(title: string, desc: string): void {
    const empty = this.listEl.createDiv({ cls: "pb-empty-state" });
    const icon = empty.createDiv({ cls: "pb-empty-icon" });
    setIcon(icon, "clipboard-paste");
    empty.createDiv({ cls: "pb-empty-title", text: title });
    empty.createDiv({ cls: "pb-empty-desc", text: desc });
  }
}

function moveInArray(
  items: string[],
  dragged: string,
  target: string
): string[] | null {
  const fromIdx = items.indexOf(dragged);
  const toIdx = items.indexOf(target);
  if (fromIdx === -1 || toIdx === -1 || fromIdx === toIdx) return null;
  const copy = items.slice();
  const [item] = copy.splice(fromIdx, 1);
  copy.splice(toIdx, 0, item);
  return copy;
}
