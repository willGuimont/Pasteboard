import {
  Editor,
  MarkdownView,
  Notice,
  Plugin,
  TFile,
  WorkspaceLeaf,
} from "obsidian";
import type { EditorView } from "@codemirror/view";
import { DEFAULT_SETTINGS, PasteboardSettings } from "./types";
import { FragmentStore } from "./store/fragmentStore";
import { PasteboardSettingTab } from "./settings";
import { PASTEBOARD_VIEW_TYPE, PasteboardView } from "./ui/pasteboardView";
import {
  anchorCurrentEditorBlock,
  buildSelectionSourceLink,
  isEmbeddableExtension,
} from "./utils/anchorNav";
import {
  createMarginExtension,
  refreshMarginIndicatorsEffect,
} from "./editor/marginExtension";

export default class PasteboardPlugin extends Plugin {
  settings: PasteboardSettings = { ...DEFAULT_SETTINGS };
  store!: FragmentStore;
  private unsubscribeEditorRefresh: (() => void) | null = null;

  async onload(): Promise<void> {
    await this.loadSettings();

    this.store = new FragmentStore(this.app, () => this.settings);

    // Register sidebar view
    this.registerView(
      PASTEBOARD_VIEW_TYPE,
      (leaf) =>
        new PasteboardView(
          leaf,
          this.store,
          () => this.settings,
          {
            addSavedShelf: async (name) => this.addSavedShelf(name),
            renameSavedShelf: async (oldName, newName) =>
              this.renameSavedShelf(oldName, newName),
            deleteSavedShelf: async (name) => this.deleteSavedShelf(name),
            addNoteShelf: async (notePath) => this.addNoteShelf(notePath),
            removeNoteShelf: async (notePath) => this.removeNoteShelf(notePath),
            setPinnedNote: async (notePath) => this.setPinnedNote(notePath),
          },
          async (sortOrder) => {
            this.settings.sortOrder = sortOrder;
            await this.saveSettings();
          }
        )
    );

    // Ribbon button to open Pasteboard sidebar
    this.addRibbonIcon("clipboard-paste", "Open Pasteboard", () => {
      void this.activateView();
    });

    // Settings tab
    this.addSettingTab(new PasteboardSettingTab(this.app, this));

    // CodeMirror 6 margin indicator extension
    this.registerEditorExtension(
      createMarginExtension({
        store: this.store,
        getSettings: () => this.settings,
        onClickMarginBadge: (fragmentPath, noteFile) => {
          void this.revealFragmentInSidebar(fragmentPath, noteFile);
        },
        onCursorLineChange: (filePath, line) => {
          const view = this.getExistingView();
          view?.setActiveEditorLine(filePath, line);
        },
        onCreateMarginFromSelection: (noteFile) => {
          const mdView = this.findMarkdownViewForFile(noteFile);
          if (mdView) {
            void this.createMarginNoteForEditor(mdView.editor, noteFile);
          }
        },
        onClipSelection: (noteFile) => {
          const mdView = this.findMarkdownViewForFile(noteFile);
          if (mdView) {
            void this.clipSelectionFromEditor(mdView.editor, noteFile);
          }
        },
        onDropCardIntoEditor: (fragmentPath, noteFile) => {
          void this.store.recordUsedIn(fragmentPath, noteFile);
        },
      })
    );

    // Reading View margin indicators (shows clickable ¶ badges when reviewing rendered notes)
    this.registerMarkdownPostProcessor((el, ctx) => {
      if (!this.settings.showEditorMarginIndicators) return;
      const file = this.app.vault.getAbstractFileByPath(ctx.sourcePath);
      if (!(file instanceof TFile) || this.store.isFragmentFile(file)) return;

      const sectionInfo = ctx.getSectionInfo(el);
      if (!sectionInfo) return;

      const entries = this.store
        .getAnchoredEntriesForFile(file)
        .filter(
          (entry) =>
            entry.anchor.line !== null &&
            entry.anchor.line >= sectionInfo.lineStart &&
            entry.anchor.line <= sectionInfo.lineEnd
        );

      if (entries.length === 0) return;

      const targetEl =
        (el.querySelector("p, h1, h2, h3, h4, h5, h6, li, blockquote") as HTMLElement | null) ??
        el;
      if (targetEl.querySelector(".pb-editor-margin-badge")) return;

      const first = entries[0];
      const badge = targetEl.createEl("button", {
        type: "button",
        cls: "pb-editor-margin-badge is-reading",
        text: entries.length > 1 ? `¶ ${entries.length}` : "¶",
        attr: {
          title:
            entries.length === 1
              ? `Pasteboard margin note: ${first.fragment.body.slice(0, 72) || "click to view"}`
              : `${entries.length} Pasteboard margin notes here (click to view)`,
        },
      });
      badge.addEventListener("click", (e) => {
        e.preventDefault();
        e.stopPropagation();
        void this.revealFragmentInSidebar(first.fragment.path, file);
      });
    });

    // Refresh CM6 margin badges whenever fragments change
    this.unsubscribeEditorRefresh = this.store.onChange(() => {
      this.refreshEditorIndicators();
    });

    // Vault & metadataCache listeners
    this.registerEvent(
      this.app.vault.on("create", (file) => {
        if (file instanceof TFile && this.store.isFragmentFile(file)) {
          void this.store.indexFile(file);
        }
      })
    );
    this.registerEvent(
      this.app.vault.on("modify", (file) => {
        if (file instanceof TFile && this.store.isFragmentFile(file)) {
          void this.store.indexFile(file);
        }
      })
    );
    this.registerEvent(
      this.app.vault.on("delete", (file) => {
        this.store.handleDelete(file);
        void this.handleVaultFileDeleted(file.path);
      })
    );
    this.registerEvent(
      this.app.vault.on("rename", (file, oldPath) => {
        void this.store.handleRename(file, oldPath);
        void this.handleVaultFileRenamed(file, oldPath);
      })
    );
    this.registerEvent(
      this.app.metadataCache.on("changed", (file) => {
        this.store.handleMetadataChanged(file);
      })
    );

    // Initial index once workspace & metadataCache are ready
    this.app.workspace.onLayoutReady(() => {
      void this.store.reloadAll();
    });

    this.registerCommands();
    this.registerContextMenus();
  }

  onunload(): void {
    if (this.unsubscribeEditorRefresh) {
      this.unsubscribeEditorRefresh();
      this.unsubscribeEditorRefresh = null;
    }
    this.store?.destroy();
  }

  async loadSettings(): Promise<void> {
    const loaded = await this.loadData();
    this.settings = Object.assign({}, DEFAULT_SETTINGS, loaded);
  }

  async saveSettings(): Promise<void> {
    await this.saveData(this.settings);
  }

  async addSavedShelf(name: string): Promise<void> {
    const clean = name.trim();
    if (!clean) return;
    if (
      !this.settings.savedShelves.some(
        (s) => s.toLowerCase() === clean.toLowerCase()
      )
    ) {
      this.settings.savedShelves.push(clean);
      await this.saveSettings();
    }
  }

  async renameSavedShelf(oldName: string, newName: string): Promise<void> {
    const cleanNew = newName.trim();
    if (!cleanNew) return;
    const oldKey = oldName.trim().toLowerCase();
    const updated = this.settings.savedShelves.map((s) =>
      s.trim().toLowerCase() === oldKey ? cleanNew : s
    );
    if (!updated.some((s) => s.trim().toLowerCase() === cleanNew.toLowerCase())) {
      updated.push(cleanNew);
    }
    this.settings.savedShelves = Array.from(new Set(updated));
    await this.saveSettings();
    const count = await this.store.renameShelf(oldName, cleanNew);
    new Notice(
      `Renamed shelf to “${cleanNew}” (${count} fragment${count === 1 ? "" : "s"} updated)`
    );
  }

  async deleteSavedShelf(name: string): Promise<void> {
    const key = name.trim().toLowerCase();
    this.settings.savedShelves = this.settings.savedShelves.filter(
      (s) => s.trim().toLowerCase() !== key
    );
    await this.saveSettings();
    const count = await this.store.deleteShelf(name);
    new Notice(
      count > 0
        ? `Deleted shelf “${name}” (removed from ${count} fragment${count === 1 ? "" : "s"})`
        : `Deleted shelf “${name}”`
    );
  }

  async addNoteShelf(notePath: string): Promise<void> {
    const clean = notePath.trim();
    if (!clean) return;
    if (!Array.isArray(this.settings.savedNoteShelves)) {
      this.settings.savedNoteShelves = [];
    }
    if (!this.settings.savedNoteShelves.includes(clean)) {
      this.settings.savedNoteShelves.push(clean);
      await this.saveSettings();
    }
  }

  async removeNoteShelf(notePath: string): Promise<void> {
    if (!Array.isArray(this.settings.savedNoteShelves)) return;
    const next = this.settings.savedNoteShelves.filter((p) => p !== notePath);
    if (next.length !== this.settings.savedNoteShelves.length) {
      this.settings.savedNoteShelves = next;
      await this.saveSettings();
    }
  }

  async setPinnedNote(notePath: string | null): Promise<void> {
    this.settings.pinnedNotePath = notePath;
    await this.saveSettings();
  }

  private async handleVaultFileRenamed(file: unknown, oldPath: string): Promise<void> {
    if (!(file instanceof TFile)) return;
    let changed = false;

    if (this.settings.pinnedNotePath === oldPath) {
      this.settings.pinnedNotePath = file.path;
      changed = true;
    }

    if (Array.isArray(this.settings.savedNoteShelves)) {
      const idx = this.settings.savedNoteShelves.indexOf(oldPath);
      if (idx !== -1) {
        this.settings.savedNoteShelves[idx] = file.path;
        this.settings.savedNoteShelves = Array.from(
          new Set(this.settings.savedNoteShelves)
        );
        changed = true;
      }
    }

    if (changed) {
      await this.saveSettings();
      this.getExistingView()?.render();
    }
  }

  private async handleVaultFileDeleted(path: string): Promise<void> {
    let changed = false;

    if (this.settings.pinnedNotePath === path) {
      this.settings.pinnedNotePath = null;
      changed = true;
    }

    if (Array.isArray(this.settings.savedNoteShelves)) {
      const next = this.settings.savedNoteShelves.filter((p) => p !== path);
      if (next.length !== this.settings.savedNoteShelves.length) {
        this.settings.savedNoteShelves = next;
        changed = true;
      }
    }

    if (changed) {
      await this.saveSettings();
      this.getExistingView()?.render();
    }
  }

  private findMarkdownViewForFile(file: TFile): MarkdownView | null {
    const active = this.app.workspace.getActiveViewOfType(MarkdownView);
    if (active && active.file?.path === file.path) return active;
    const leaves = this.app.workspace.getLeavesOfType("markdown");
    const match = leaves.find(
      (leaf) => leaf.view instanceof MarkdownView && leaf.view.file?.path === file.path
    );
    return match && match.view instanceof MarkdownView ? match.view : null;
  }

  getExistingView(): PasteboardView | null {
    const leaves = this.app.workspace.getLeavesOfType(PASTEBOARD_VIEW_TYPE);
    for (const leaf of leaves) {
      if (leaf.view instanceof PasteboardView) {
        return leaf.view;
      }
    }
    return null;
  }

  async activateView(): Promise<PasteboardView> {
    const existing = this.app.workspace.getLeavesOfType(PASTEBOARD_VIEW_TYPE);
    let leaf: WorkspaceLeaf;

    if (existing.length > 0) {
      leaf = existing[0];
    } else {
      const rightLeaf = this.app.workspace.getRightLeaf(false);
      leaf = rightLeaf ?? this.app.workspace.getLeaf(true);
      await leaf.setViewState({ type: PASTEBOARD_VIEW_TYPE, active: true });
    }

    this.app.workspace.revealLeaf(leaf);
    return leaf.view as PasteboardView;
  }

  private async revealFragmentInSidebar(
    fragmentPath: string,
    noteFile: TFile
  ): Promise<void> {
    const view = await this.activateView();
    await view.revealFragmentCard(fragmentPath, noteFile);
  }

  /**
   * Dispatch a CM6 effect to all open Markdown editors so margin badges stay in sync.
   */
  refreshEditorIndicators(): void {
    const leaves = this.app.workspace.getLeavesOfType("markdown");
    for (const leaf of leaves) {
      if (!(leaf.view instanceof MarkdownView)) continue;
      const cm = (leaf.view.editor as unknown as { cm?: EditorView }).cm;
      if (cm && typeof cm.dispatch === "function") {
        try {
          cm.dispatch({ effects: refreshMarginIndicatorsEffect.of(null) });
        } catch {
          // ignore editors mid-teardown
        }
      }
    }
  }

  private registerCommands(): void {
    this.addCommand({
      id: "open-pasteboard",
      name: "Open Pasteboard sidebar",
      callback: () => {
        void this.activateView();
      },
    });

    this.addCommand({
      id: "add-margin-note",
      name: "Add margin note to selection or block",
      editorCallback: (editor, ctx) => {
        if (!ctx.file) return;
        void this.createMarginNoteForEditor(editor, ctx.file);
      },
    });

    this.addCommand({
      id: "clip-selection-to-pasteboard",
      name: "Clip selection to Pasteboard",
      editorCallback: (editor, ctx) => {
        if (!ctx.file) return;
        void this.clipSelectionFromEditor(editor, ctx.file);
      },
    });

    this.addCommand({
      id: "paste-clipboard-to-pasteboard",
      name: "Paste clipboard to Pasteboard",
      callback: async () => {
        const view = await this.activateView();
        await view.pasteFromSystemClipboard();
      },
    });

    this.addCommand({
      id: "new-blank-card",
      name: "New blank card on current shelf",
      callback: async () => {
        const view = await this.activateView();
        const ctx = view.getCaptureContext();
        const frag = await this.store.createFragment({
          body: "",
          targets: ctx.targets,
          shelves: ctx.shelves,
        });
        await view.focusAndEditFragment(frag.path, null, true);
      },
    });

    this.addCommand({
      id: "cleanup-unused-block-ids",
      name: "Clean up unused Pasteboard block IDs in current note",
      editorCallback: async (editor, ctx) => {
        if (!ctx.file || this.store.isFragmentFile(ctx.file)) return;
        const removed = await this.store.cleanupUnusedBlockIdsInNote(
          ctx.file,
          editor
        );
        new Notice(
          removed > 0
            ? `Cleaned up ${removed} unused Pasteboard block ID${removed === 1 ? "" : "s"}`
            : "No unused Pasteboard block IDs found in this note"
        );
      },
    });
  }

  private registerContextMenus(): void {
    // Editor right-click menu
    this.registerEvent(
      this.app.workspace.on("editor-menu", (menu, editor, info) => {
        const file = info.file;
        if (!file || this.store.isFragmentFile(file)) return;

        menu.addSeparator();

        const sel = editor.getSelection().trim();

        menu.addItem((item) =>
          item
            .setTitle(
              sel
                ? "Pasteboard: Add margin note to selection"
                : "Pasteboard: Add margin note to block"
            )
            .setIcon(sel ? "highlighter" : "pilcrow")
            .onClick(() => {
              void this.createMarginNoteForEditor(editor, file);
            })
        );

        if (sel) {
          menu.addItem((item) =>
            item
              .setTitle("Pasteboard: Clip selection")
              .setIcon("clipboard-paste")
              .onClick(() => {
                void this.clipSelectionFromEditor(editor, file);
              })
          );
        }
      })
    );

    // File explorer / tab right-click menu
    this.registerEvent(
      this.app.workspace.on("file-menu", (menu, file) => {
        if (!(file instanceof TFile) || this.store.isFragmentFile(file)) return;

        menu.addItem((item) =>
          item
            .setTitle("Send to Pasteboard")
            .setIcon("clipboard-paste")
            .onClick(async () => {
              const view = this.getExistingView();
              const ctx = view
                ? view.getCaptureContext()
                : { targets: [], shelves: [], label: "Inbox" };

              const body = isEmbeddableExtension(file.extension)
                ? `![[${file.name}]]`
                : this.store.makeWikilinkToFile(file);
              const sourceLink = this.store.makeWikilinkToFile(file);

              await this.store.createFragment({
                body,
                source: sourceLink,
                targets: ctx.targets,
                shelves: ctx.shelves,
                titleHint: file.basename,
              });
              new Notice(`Sent ${file.basename} to Pasteboard (${ctx.label})`);
            })
        );
      })
    );
  }

  private async createMarginNoteForEditor(
    editor: Editor,
    file: TFile
  ): Promise<void> {
    if (this.store.isFragmentFile(file)) {
      new Notice("Cannot anchor a margin note to a Pasteboard fragment.");
      return;
    }

    const anchored = anchorCurrentEditorBlock(editor, file, this.store);
    if (!anchored) {
      new Notice("Place cursor on a paragraph, list item, or heading first.");
      return;
    }

    const frag = await this.store.createFragment({
      body: "",
      targets: [anchored.targetLink],
      titleHint: anchored.snippet,
      anchorText: anchored.anchorText,
      anchorOccurrence: anchored.anchorOccurrence,
    });

    const view = await this.activateView();
    await view.focusAndEditFragment(frag.path, file, true);
  }

  private async clipSelectionFromEditor(
    editor: Editor,
    file: TFile
  ): Promise<void> {
    const selection = editor.getSelection().trim();
    if (!selection) {
      new Notice("Select some text to clip to Pasteboard.");
      return;
    }

    const sourceLink = buildSelectionSourceLink(editor, file, this.store);
    const existingView = this.getExistingView();
    const ctx = existingView
      ? existingView.getCaptureContext()
      : {
          targets: [this.store.makeWikilinkToFile(file)],
          shelves: [],
          label: file.basename,
        };

    await this.store.createFragment({
      body: selection,
      source: sourceLink,
      targets: ctx.targets,
      shelves: ctx.shelves,
      titleHint: selection,
    });

    new Notice(`Clipped selection to Pasteboard (${ctx.label})`);
  }
}
