import {
  App,
  FuzzySuggestModal,
  Modal,
  Setting,
  TFile,
  setIcon,
} from "obsidian";
import type { FragmentRecord } from "../types";
import type { FragmentStore, FragmentUsageSummary } from "../store/fragmentStore";

/**
 * Fuzzy picker for selecting any Markdown note in the vault (excluding fragment files).
 */
export class NoteSuggestModal extends FuzzySuggestModal<TFile> {
  private files: TFile[];
  private onChoose: (file: TFile) => void;

  constructor(
    app: App,
    store: FragmentStore,
    placeholder: string,
    onChoose: (file: TFile) => void
  ) {
    super(app);
    this.files = app.vault
      .getMarkdownFiles()
      .filter((f) => !store.isFragmentFile(f))
      .sort((a, b) => b.stat.mtime - a.stat.mtime);
    this.onChoose = onChoose;
    this.setPlaceholder(placeholder);
  }

  getItems(): TFile[] {
    return this.files;
  }

  getItemText(file: TFile): string {
    return file.path.replace(/\.md$/i, "");
  }

  onChooseItem(file: TFile): void {
    this.onChoose(file);
  }
}

/**
 * Modal for editing a fragment's provenance metadata (source note, source URL, context).
 */
export class EditProvenanceModal extends Modal {
  private fragment: FragmentRecord;
  private store: FragmentStore;
  private source: string;
  private sourceUrl: string;
  private sourceContext: string;

  constructor(app: App, store: FragmentStore, fragment: FragmentRecord) {
    super(app);
    this.store = store;
    this.fragment = fragment;
    this.source = fragment.meta.source;
    this.sourceUrl = fragment.meta.source_url;
    this.sourceContext = fragment.meta.source_context;
  }

  onOpen(): void {
    const { contentEl } = this;
    contentEl.empty();
    contentEl.addClass("pb-modal");
    this.titleEl.setText("Edit fragment source & context");

    let sourceInputEl: HTMLInputElement | null = null;

    new Setting(contentEl)
      .setName("Source note")
      .setDesc("Internal Obsidian wikilink (e.g. [[Book Notes#Chapter 3]])")
      .addText((text) => {
        sourceInputEl = text.inputEl;
        text
          .setPlaceholder("[[Source Note]]")
          .setValue(this.source)
          .onChange((val) => {
            this.source = val;
          });
      })
      .addExtraButton((btn) => {
        btn
          .setIcon("file-search")
          .setTooltip("Pick a note from vault")
          .onClick(() => {
            new NoteSuggestModal(
              this.app,
              this.store,
              "Pick source note…",
              (file) => {
                this.source = this.store.makeWikilinkToFile(file);
                if (sourceInputEl) sourceInputEl.value = this.source;
              }
            ).open();
          });
      });

    new Setting(contentEl)
      .setName("Source URL")
      .setDesc("Web page, article, or image URL where this came from")
      .addText((text) => {
        text
          .setPlaceholder("https://…")
          .setValue(this.sourceUrl)
          .onChange((val) => {
            this.sourceUrl = val;
          });
      });

    new Setting(contentEl)
      .setName("Context note")
      .setDesc("Short reminder of where, when, or why you saved this")
      .addText((text) => {
        text
          .setPlaceholder("e.g. Mentioned in Guardian review")
          .setValue(this.sourceContext)
          .onChange((val) => {
            this.sourceContext = val;
          });
      });

    new Setting(contentEl)
      .addButton((btn) => {
        btn.setButtonText("Cancel").onClick(() => this.close());
      })
      .addButton((btn) => {
        btn
          .setButtonText("Save")
          .setCta()
          .onClick(async () => {
            await this.store.updateMeta(this.fragment.path, {
              source: this.source.trim(),
              source_url: this.sourceUrl.trim(),
              source_context: this.sourceContext.trim(),
            });
            this.close();
          });
      });
  }
}

/**
 * Modal for assigning a fragment to one or more notes and/or project shelves.
 */
export class AssignContextModal extends Modal {
  private fragmentPath: string;
  private store: FragmentStore;
  private onAddCustomShelf: (name: string) => Promise<void>;

  constructor(
    app: App,
    store: FragmentStore,
    fragmentPath: string,
    onAddCustomShelf: (name: string) => Promise<void>
  ) {
    super(app);
    this.store = store;
    this.fragmentPath = fragmentPath;
    this.onAddCustomShelf = onAddCustomShelf;
  }

  onOpen(): void {
    this.titleEl.setText("Assign fragment to notes & shelves");
    this.render();
  }

  private render(): void {
    const { contentEl } = this;
    contentEl.empty();
    contentEl.addClass("pb-modal");

    const frag = this.store.getFragment(this.fragmentPath);
    if (!frag) {
      this.close();
      return;
    }

    // Current note targets
    contentEl.createEl("h4", { text: "Attached notes (targets)", cls: "pb-modal-heading" });
    const targetsWrap = contentEl.createDiv({ cls: "pb-chip-list" });
    if (frag.meta.targets.length === 0) {
      targetsWrap.createSpan({ text: "None (not attached to any note)", cls: "pb-muted" });
    } else {
      for (const target of frag.meta.targets) {
        const chip = targetsWrap.createDiv({ cls: "pb-chip" });
        chip.createSpan({ text: this.store.formatLinkLabel(target) });
        const rm = chip.createEl("button", {
          cls: "pb-chip-remove",
          attr: { "aria-label": "Remove target" },
        });
        setIcon(rm, "x");
        rm.addEventListener("click", async () => {
          await this.store.removeTarget(this.fragmentPath, target);
          this.render();
        });
      }
    }

    new Setting(contentEl)
      .setName("Attach to a note")
      .addButton((btn) => {
        btn.setButtonText("Pick note…").onClick(() => {
          new NoteSuggestModal(
            this.app,
            this.store,
            "Attach fragment to note…",
            async (file) => {
              const link = this.store.makeWikilinkToFile(file);
              await this.store.addTarget(this.fragmentPath, link);
              this.render();
            }
          ).open();
        });
      });

    // Current project shelves
    contentEl.createEl("h4", { text: "Project shelves", cls: "pb-modal-heading" });
    const shelvesWrap = contentEl.createDiv({ cls: "pb-chip-list" });
    const allShelves = this.store.getAllShelves();

    if (allShelves.length === 0) {
      shelvesWrap.createSpan({
        text: "No project shelves yet — create one below.",
        cls: "pb-muted",
      });
    } else {
      for (const shelf of allShelves) {
        const active = frag.meta.shelves.some(
          (s) => s.toLowerCase() === shelf.toLowerCase()
        );
        const btn = shelvesWrap.createEl("button", {
          cls: `pb-chip pb-chip-toggle ${active ? "is-active" : ""}`,
          text: shelf,
        });
        btn.addEventListener("click", async () => {
          if (active) {
            await this.store.removeShelf(this.fragmentPath, shelf);
          } else {
            await this.store.addShelf(this.fragmentPath, shelf);
          }
          this.render();
        });
      }
    }

    let newShelfName = "";
    new Setting(contentEl)
      .setName("Add to new project shelf")
      .addText((text) => {
        text.setPlaceholder("e.g. Film Reviews").onChange((v) => {
          newShelfName = v;
        });
      })
      .addButton((btn) => {
        btn.setButtonText("Add").onClick(async () => {
          const clean = newShelfName.trim();
          if (!clean) return;
          await this.onAddCustomShelf(clean);
          await this.store.addShelf(this.fragmentPath, clean);
          this.render();
        });
      });

    new Setting(contentEl).addButton((btn) => {
      btn
        .setButtonText("Done")
        .setCta()
        .onClick(() => this.close());
    });
  }
}

/**
 * Simple prompt modal to create a named project shelf.
 */
export class NewShelfModal extends Modal {
  private onCreate: (name: string) => void;
  private value = "";

  constructor(app: App, onCreate: (name: string) => void) {
    super(app);
    this.onCreate = onCreate;
  }

  onOpen(): void {
    const { contentEl } = this;
    contentEl.empty();
    contentEl.addClass("pb-modal");
    this.titleEl.setText("New project shelf");

    new Setting(contentEl)
      .setName("Shelf name")
      .setDesc("Standalone collection not tied to a single note")
      .addText((text) => {
        text.setPlaceholder("e.g. Renaissance Art, Essay Ideas").onChange((v) => {
          this.value = v;
        });
        text.inputEl.addEventListener("keydown", (e) => {
          if (e.key === "Enter" && this.value.trim()) {
            e.preventDefault();
            this.submit();
          }
        });
        window.setTimeout(() => text.inputEl.focus(), 20);
      });

    new Setting(contentEl)
      .addButton((btn) => btn.setButtonText("Cancel").onClick(() => this.close()))
      .addButton((btn) =>
        btn
          .setButtonText("Create shelf")
          .setCta()
          .onClick(() => this.submit())
      );
  }

  private submit(): void {
    const clean = this.value.trim();
    if (!clean) return;
    this.onCreate(clean);
    this.close();
  }
}

export interface ConfirmDeleteOptions {
  fragment: FragmentRecord;
  usages: FragmentUsageSummary;
  detachLabel?: string;
  onDetachOnly?: () => Promise<void>;
  onConfirmTrash: () => Promise<void>;
}

/**
 * Warning modal shown before deleting a fragment that is referenced elsewhere
 * (other notes, other shelves, used_in history, or vault backlinks).
 */
export class ConfirmDeleteFragmentModal extends Modal {
  private store: FragmentStore;
  private opts: ConfirmDeleteOptions;

  constructor(app: App, store: FragmentStore, opts: ConfirmDeleteOptions) {
    super(app);
    this.store = store;
    this.opts = opts;
  }

  onOpen(): void {
    const { contentEl } = this;
    contentEl.empty();
    contentEl.addClass("pb-modal");
    this.titleEl.setText("Delete fragment?");

    const { usages, detachLabel, onDetachOnly, onConfirmTrash } = this.opts;

    const warnBox = contentEl.createDiv({ cls: "pb-delete-warning" });
    const warnHeader = warnBox.createDiv({ cls: "pb-delete-warning-title" });
    const icon = warnHeader.createSpan({ cls: "pb-delete-warning-icon" });
    setIcon(icon, "alert-triangle");
    warnHeader.createSpan({
      text: "This fragment is also used or referenced elsewhere:",
    });

    const list = warnBox.createEl("ul", { cls: "pb-delete-usage-list" });

    if (usages.otherTargets.length > 0) {
      const li = list.createEl("li");
      li.createEl("strong", { text: "Other notes: " });
      li.createSpan({
        text: usages.otherTargets
          .map((t) => this.store.formatLinkLabel(t))
          .join(", "),
      });
    }

    if (usages.otherShelves.length > 0) {
      const li = list.createEl("li");
      li.createEl("strong", { text: "Project shelves: " });
      li.createSpan({ text: usages.otherShelves.join(", ") });
    }

    if (usages.usedIn.length > 0) {
      const li = list.createEl("li");
      li.createEl("strong", { text: "Inserted into: " });
      li.createSpan({
        text: usages.usedIn.map((u) => this.store.formatLinkLabel(u)).join(", "),
      });
    }

    if (usages.backlinks.length > 0) {
      const li = list.createEl("li");
      li.createEl("strong", { text: "Linked from notes: " });
      li.createSpan({ text: usages.backlinks.join(", ") });
    }

    contentEl.createEl("p", {
      cls: "pb-muted",
      text: "Moving the fragment file to trash will remove it from every note and shelf above.",
    });

    const setting = new Setting(contentEl);
    setting.addButton((btn) =>
      btn.setButtonText("Cancel").onClick(() => this.close())
    );

    if (detachLabel && onDetachOnly) {
      setting.addButton((btn) =>
        btn.setButtonText(detachLabel).onClick(async () => {
          await onDetachOnly();
          this.close();
        })
      );
    }

    setting.addButton((btn) =>
      btn
        .setButtonText("Move to trash")
        .setWarning()
        .onClick(async () => {
          await onConfirmTrash();
          this.close();
        })
    );
  }
}

/**
 * Modal to rename an existing project shelf across all its fragments.
 */
export class RenameShelfModal extends Modal {
  private currentName: string;
  private value: string;
  private onRename: (newName: string) => Promise<void>;

  constructor(
    app: App,
    currentName: string,
    onRename: (newName: string) => Promise<void>
  ) {
    super(app);
    this.currentName = currentName;
    this.value = currentName;
    this.onRename = onRename;
  }

  onOpen(): void {
    const { contentEl } = this;
    contentEl.empty();
    contentEl.addClass("pb-modal");
    this.titleEl.setText(`Rename shelf “${this.currentName}”`);

    new Setting(contentEl)
      .setName("New shelf name")
      .setDesc("Updates the shelf label across all fragments on this shelf.")
      .addText((text) => {
        text.setValue(this.value).onChange((v) => {
          this.value = v;
        });
        text.inputEl.addEventListener("keydown", (e) => {
          if (e.key === "Enter" && this.value.trim()) {
            e.preventDefault();
            void this.submit();
          }
        });
        window.setTimeout(() => {
          text.inputEl.focus();
          text.inputEl.select();
        }, 20);
      });

    new Setting(contentEl)
      .addButton((btn) => btn.setButtonText("Cancel").onClick(() => this.close()))
      .addButton((btn) =>
        btn
          .setButtonText("Rename")
          .setCta()
          .onClick(() => void this.submit())
      );
  }

  private async submit(): Promise<void> {
    const clean = this.value.trim();
    if (!clean || clean === this.currentName) {
      this.close();
      return;
    }
    await this.onRename(clean);
    this.close();
  }
}

/**
 * Confirmation modal for deleting a project shelf label (fragments are kept in vault).
 */
export class ConfirmDeleteShelfModal extends Modal {
  private shelfName: string;
  private fragmentCount: number;
  private onConfirm: () => Promise<void>;

  constructor(
    app: App,
    shelfName: string,
    fragmentCount: number,
    onConfirm: () => Promise<void>
  ) {
    super(app);
    this.shelfName = shelfName;
    this.fragmentCount = fragmentCount;
    this.onConfirm = onConfirm;
  }

  onOpen(): void {
    const { contentEl } = this;
    contentEl.empty();
    contentEl.addClass("pb-modal");
    this.titleEl.setText(`Delete shelf “${this.shelfName}”?`);

    contentEl.createEl("p", {
      text:
        this.fragmentCount > 0
          ? `This removes the “${this.shelfName}” shelf label from ${this.fragmentCount} fragment${this.fragmentCount === 1 ? "" : "s"}. Your fragment Markdown files will NOT be deleted (unassigned ones will move to Inbox).`
          : `Remove the empty project shelf “${this.shelfName}”?`,
    });

    new Setting(contentEl)
      .addButton((btn) => btn.setButtonText("Cancel").onClick(() => this.close()))
      .addButton((btn) =>
        btn
          .setButtonText("Delete shelf")
          .setWarning()
          .onClick(async () => {
            await this.onConfirm();
            this.close();
          })
      );
  }
}
