import { App, PluginSettingTab, Setting, normalizePath } from "obsidian";
import type PasteboardPlugin from "./main";

export class PasteboardSettingTab extends PluginSettingTab {
  private plugin: PasteboardPlugin;

  constructor(app: App, plugin: PasteboardPlugin) {
    super(app, plugin);
    this.plugin = plugin;
  }

  display(): void {
    const { containerEl } = this;
    containerEl.empty();

    containerEl.createEl("h2", { text: "Pasteboard" });

    new Setting(containerEl)
      .setName("Fragments folder")
      .setDesc(
        "Vault folder where Pasteboard stores Markdown fragment files and their YAML properties."
      )
      .addText((text) =>
        text
          .setPlaceholder("Pasteboard")
          .setValue(this.plugin.settings.fragmentsFolder)
          .onChange(async (value) => {
            const clean = normalizePath(value.trim() || "Pasteboard");
            this.plugin.settings.fragmentsFolder = clean;
            await this.plugin.saveSettings();
            await this.plugin.store.reloadAll();
          })
      );

    new Setting(containerEl)
      .setName("Pasted images & files location")
      .setDesc(
        "Where to save images (e.g. paintings) or files pasted/dropped onto Pasteboard."
      )
      .addDropdown((dd) =>
        dd
          .addOption("obsidian", "Obsidian's default attachment folder")
          .addOption("custom", "Custom folder")
          .setValue(this.plugin.settings.attachmentStorageMode)
          .onChange(async (value) => {
            this.plugin.settings.attachmentStorageMode =
              value === "custom" ? "custom" : "obsidian";
            await this.plugin.saveSettings();
            this.display();
          })
      );

    if (this.plugin.settings.attachmentStorageMode === "custom") {
      new Setting(containerEl)
        .setName("Custom attachments folder")
        .setDesc("Folder path for external images and files added via Pasteboard.")
        .addText((text) =>
          text
            .setPlaceholder("Pasteboard/assets")
            .setValue(this.plugin.settings.customAttachmentsFolder)
            .onChange(async (value) => {
              this.plugin.settings.customAttachmentsFolder = normalizePath(
                value.trim() || "Pasteboard/assets"
              );
              await this.plugin.saveSettings();
            })
        );
    }

    new Setting(containerEl)
      .setName("Fragment filename style")
      .setDesc("Naming convention for newly created Markdown fragment files.")
      .addDropdown((dd) =>
        dd
          .addOption("date-slug", "Date + slug (2026-12-28-quote-title.md)")
          .addOption(
            "timestamp-slug",
            "Timestamp + slug (2026-12-28-131502-quote-title.md)"
          )
          .setValue(this.plugin.settings.filenameStyle)
          .onChange(async (value) => {
            this.plugin.settings.filenameStyle =
              value === "timestamp-slug" ? "timestamp-slug" : "date-slug";
            await this.plugin.saveSettings();
          })
      );

    new Setting(containerEl)
      .setName("Source citation template")
      .setDesc(
        "Appended when using “Insert with source citation” (or Shift+click Insert). Use {{source}} as placeholder."
      )
      .addText((text) =>
        text
          .setPlaceholder(" — {{source}}")
          .setValue(this.plugin.settings.citationTemplate)
          .onChange(async (value) => {
            this.plugin.settings.citationTemplate = value || " — {{source}}";
            await this.plugin.saveSettings();
          })
      );

    containerEl.createEl("h3", { text: "Margin & Sidebar" });

    new Setting(containerEl)
      .setName("Show margin indicators in editor")
      .setDesc(
        "Display a subtle clickable ¶ marker and highlight on paragraphs, headings, or selections that have margin notes."
      )
      .addToggle((toggle) =>
        toggle
          .setValue(this.plugin.settings.showEditorMarginIndicators)
          .onChange(async (value) => {
            this.plugin.settings.showEditorMarginIndicators = value;
            await this.plugin.saveSettings();
            this.plugin.refreshEditorIndicators();
          })
      );

    new Setting(containerEl)
      .setName("Show quick margin icon on text selection")
      .setDesc(
        "Display a small floating ¶ button near selected text so you can add a margin note in one click."
      )
      .addToggle((toggle) =>
        toggle
          .setValue(this.plugin.settings.showSelectionMarginButton)
          .onChange(async (value) => {
            this.plugin.settings.showSelectionMarginButton = value;
            await this.plugin.saveSettings();
            this.plugin.refreshEditorIndicators();
          })
      );

    new Setting(containerEl)
      .setName("Highlight nearby margin cards")
      .setDesc(
        "Subtly accent margin cards in the sidebar when your editor cursor moves near their anchored block."
      )
      .addToggle((toggle) =>
        toggle
          .setValue(this.plugin.settings.highlightNearbyMarginCards)
          .onChange(async (value) => {
            this.plugin.settings.highlightNearbyMarginCards = value;
            await this.plugin.saveSettings();
          })
      );

    new Setting(containerEl)
      .setName("Fragment sort order")
      .setDesc(
        "Order fragments from most recent to oldest, or chronologically (oldest first). Margin notes anchored in a note stay in document order."
      )
      .addDropdown((dd) =>
        dd
          .addOption("newest", "Most recent first")
          .addOption("oldest", "Chronological (oldest first)")
          .setValue(this.plugin.settings.sortOrder ?? "oldest")
          .onChange(async (value) => {
            this.plugin.settings.sortOrder =
              value === "oldest" ? "oldest" : "newest";
            await this.plugin.saveSettings();
            this.plugin.getExistingView()?.render();
          })
      );

    new Setting(containerEl)
      .setName("Expand “Checked off” drawer by default")
      .setDesc(
        "Keep completed fragments visible by default instead of tucked into a collapsed section."
      )
      .addToggle((toggle) =>
        toggle
          .setValue(this.plugin.settings.defaultExpandDone)
          .onChange(async (value) => {
            this.plugin.settings.defaultExpandDone = value;
            await this.plugin.saveSettings();
          })
      );
  }
}
