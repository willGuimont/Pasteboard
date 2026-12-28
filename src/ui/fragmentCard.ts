import {
  App,
  Component,
  MarkdownRenderer,
  Menu,
  Notice,
  TFile,
  setIcon,
} from "obsidian";
import type {
  FragmentRecord,
  PasteboardSettings,
  ResolvedAnchorInfo,
} from "../types";
import type { FragmentStore, FragmentUsageContext } from "../store/fragmentStore";
import {
  buildCitedInsertion,
  formatRelativeTime,
  safeHostname,
} from "../utils/provenance";
import {
  anchorCurrentEditorBlock,
  getPreferredMarkdownView,
  jumpToWikilink,
} from "../utils/anchorNav";
import {
  AssignContextModal,
  ConfirmDeleteFragmentModal,
  EditProvenanceModal,
} from "./modals";

export const CARD_DRAG_MIME = "application/x-pasteboard-card";

export interface FragmentCardCallbacks {
  app: App;
  store: FragmentStore;
  component: Component;
  getSettings: () => PasteboardSettings;
  getPreferredNoteFile: () => TFile | null;
  getDeleteContext: () => FragmentUsageContext;
  onAddSavedShelf: (name: string) => Promise<void>;
  onNavigateToShelf: (shelfName: string) => void;
  onReorderDrop?: (draggedPath: string, targetPath: string) => Promise<void>;
}

export interface FragmentCardOptions {
  fragment: FragmentRecord;
  anchor?: ResolvedAnchorInfo;
  isEditing: boolean;
  isCollapsed?: boolean;
  isNearby?: boolean;
  isHighlighted?: boolean;
  allowReorder?: boolean;
  showContextBadges?: boolean;
  /** When set, shows a 1-click button to attach this card to the given active note */
  quickAttachNote?: TFile | null;
  onRequestEdit: (path: string | null) => void;
  onToggleCollapse?: (path: string) => void;
}

/**
 * Render an interactive Pasteboard fragment card into `container`.
 */
export function renderFragmentCard(
  container: HTMLElement,
  opts: FragmentCardOptions,
  cb: FragmentCardCallbacks
): HTMLElement {
  const { fragment, anchor } = opts;
  const isDone = fragment.meta.status === "done";
  const isCollapsed = Boolean(opts.isCollapsed && !opts.isEditing);

  const card = container.createDiv({
    cls: [
      "pb-card",
      isDone ? "is-done" : "",
      opts.isEditing ? "is-editing" : "",
      isCollapsed ? "is-collapsed" : "",
      opts.isNearby ? "is-nearby" : "",
      opts.isHighlighted ? "is-highlighted" : "",
      anchor && anchor.kind !== "note" && !anchor.isBroken ? "is-margin" : "",
    ]
      .filter(Boolean)
      .join(" "),
    attr: { "data-fragment-path": fragment.path },
  });

  // Enable drag-and-drop (both for reordering in pane AND dragging into Obsidian editor!)
  card.setAttr("draggable", opts.isEditing ? "false" : "true");
  card.addEventListener("dragstart", (e) => {
    if (opts.isEditing || !e.dataTransfer) return;
    e.dataTransfer.setData(CARD_DRAG_MIME, fragment.path);
    e.dataTransfer.setData("text/plain", fragment.body);
    e.dataTransfer.effectAllowed = "copyMove";
    card.addClass("is-dragging");
  });
  card.addEventListener("dragend", () => {
    card.removeClass("is-dragging");
    container
      .querySelectorAll(".pb-card.is-drop-target")
      .forEach((el) => el.removeClass("is-drop-target"));
  });

  if (opts.allowReorder && cb.onReorderDrop) {
    card.addEventListener("dragover", (e) => {
      if (e.dataTransfer?.types.includes(CARD_DRAG_MIME)) {
        e.preventDefault();
        e.stopPropagation();
        card.addClass("is-drop-target");
      }
    });
    card.addEventListener("dragleave", () => {
      card.removeClass("is-drop-target");
    });
    card.addEventListener("drop", async (e) => {
      const draggedPath = e.dataTransfer?.getData(CARD_DRAG_MIME);
      card.removeClass("is-drop-target");
      if (!draggedPath || draggedPath === fragment.path) return;
      e.preventDefault();
      e.stopPropagation();
      await cb.onReorderDrop?.(draggedPath, fragment.path);
    });
  }

  // --- Top bar: grip, check-off, anchor pill, action buttons ---
  const header = card.createDiv({ cls: "pb-card-header" });

  const leftGroup = header.createDiv({ cls: "pb-card-header-left" });

  if (!opts.isEditing) {
    const grip = leftGroup.createSpan({
      cls: "pb-drag-grip",
      attr: { "aria-label": "Drag to reorder or drop into note" },
    });
    setIcon(grip, "grip-vertical");
  }

  const checkBtn = leftGroup.createEl("button", {
    cls: `pb-icon-btn pb-check-btn ${isDone ? "is-checked" : ""}`,
    attr: {
      "aria-label": isDone ? "Mark active" : "Check off fragment",
      title: isDone ? "Mark active again" : "Check off (keeps file in vault)",
    },
  });
  setIcon(checkBtn, isDone ? "check-circle-2" : "circle");
  checkBtn.addEventListener("click", async (e) => {
    e.stopPropagation();
    await cb.store.toggleStatus(fragment.path);
  });

  // Margin anchor badge (when attached to a specific block or heading)
  if (anchor && anchor.kind !== "note") {
    const anchorBtn = leftGroup.createEl("button", {
      cls: `pb-anchor-pill ${anchor.isBroken ? "is-broken" : ""}`,
      attr: {
        title: anchor.isBroken
          ? "Original anchored block was removed — click to re-anchor to cursor block"
          : `Jump to ${anchor.kind === "heading" ? "section" : "block"}: ${anchor.previewText}`,
      },
    });
    const iconSpan = anchorBtn.createSpan({ cls: "pb-anchor-icon" });
    setIcon(
      iconSpan,
      anchor.isBroken
        ? "alert-triangle"
        : anchor.inlineRange
        ? "highlighter"
        : anchor.kind === "heading"
        ? "hash"
        : "pilcrow"
    );
    anchorBtn.createSpan({
      cls: "pb-anchor-text",
      text: anchor.previewText,
    });

    anchorBtn.addEventListener("click", async (e) => {
      e.stopPropagation();
      if (anchor.isBroken) {
        await reanchorToCurrentBlock(fragment, anchor.rawTarget, cb);
      } else {
        const ok = await jumpToWikilink(
          cb.app,
          anchor.rawTarget,
          fragment.path,
          fragment.meta.anchor_text,
          fragment.meta.anchor_occurrence
        );
        if (!ok) new Notice("Could not locate anchored block.");
      }
    });
  }

  // Action buttons on right
  const actions = header.createDiv({ cls: "pb-card-actions" });

  if (!opts.isEditing && opts.onToggleCollapse) {
    const collapseBtn = actions.createEl("button", {
      cls: "pb-icon-btn pb-collapse-btn",
      attr: {
        "aria-label": isCollapsed ? "Expand card" : "Collapse card",
        title: isCollapsed ? "Expand card" : "Collapse card",
      },
    });
    setIcon(collapseBtn, isCollapsed ? "chevron-right" : "chevron-down");
    collapseBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      opts.onToggleCollapse?.(fragment.path);
    });
  }

  if (!opts.isEditing && opts.quickAttachNote) {
    const targetNote = opts.quickAttachNote;
    const attachBtn = actions.createEl("button", {
      cls: "pb-icon-btn pb-quick-attach-btn",
      attr: {
        "aria-label": `Attach to ${targetNote.basename}`,
        title: `Attach to “${targetNote.basename}”`,
      },
    });
    setIcon(attachBtn, "file-input");
    attachBtn.addEventListener("click", async (e) => {
      e.stopPropagation();
      const link = cb.store.makeWikilinkToFile(targetNote);
      await cb.store.addTarget(fragment.path, link);
      new Notice(`Attached to ${targetNote.basename}`);
    });
  }

  let commitInlineEdit: (() => Promise<void>) | null = null;

  const editBtn = actions.createEl("button", {
    cls: "pb-icon-btn",
    attr: {
      "aria-label": opts.isEditing ? "Finish editing" : "Edit Markdown",
      title: opts.isEditing ? "Done editing (Cmd+Enter)" : "Edit inline",
    },
  });
  setIcon(editBtn, opts.isEditing ? "check" : "pencil");
  editBtn.addEventListener("mousedown", (e) => {
    // Prevent textarea blur from racing with clicking the Done button
    if (opts.isEditing) e.preventDefault();
  });
  editBtn.addEventListener("click", (e) => {
    e.stopPropagation();
    if (opts.isEditing) {
      if (commitInlineEdit) {
        void commitInlineEdit();
      } else {
        opts.onRequestEdit(null);
      }
    } else {
      opts.onRequestEdit(fragment.path);
    }
  });

  if (!opts.isEditing) {
    const insertBtn = actions.createEl("button", {
      cls: "pb-icon-btn",
      attr: {
        "aria-label": "Insert into note",
        title: "Insert into note (Shift+click to include source citation)",
      },
    });
    setIcon(insertBtn, "corner-down-left");
    insertBtn.addEventListener("click", async (e) => {
      e.stopPropagation();
      await insertFragmentIntoActiveNote(fragment, e.shiftKey, cb);
    });

    const deleteBtn = actions.createEl("button", {
      cls: "pb-icon-btn pb-delete-btn",
      attr: {
        "aria-label": "Delete fragment",
        title: "Delete fragment (warns if used elsewhere)",
      },
    });
    setIcon(deleteBtn, "trash-2");
    deleteBtn.addEventListener("click", async (e) => {
      e.stopPropagation();
      await requestDeleteFragment(fragment, cb);
    });

    const moreBtn = actions.createEl("button", {
      cls: "pb-icon-btn",
      attr: { "aria-label": "More actions", title: "More actions" },
    });
    setIcon(moreBtn, "more-horizontal");
    moreBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      openCardMenu(e, fragment, anchor, opts.onRequestEdit, cb);
    });
  }

  // --- Body: Collapsed summary OR Rendered Markdown OR Inline Textarea Editor ---
  const bodyContainer = card.createDiv({ cls: "pb-card-body" });

  if (opts.isEditing) {
    commitInlineEdit = renderInlineEditor(
      bodyContainer,
      fragment,
      opts.onRequestEdit,
      cb
    );
  } else if (isCollapsed) {
    const summaryText = summarizeCollapsedBody(fragment.body);
    const summaryEl = bodyContainer.createDiv({
      cls: "pb-card-collapsed-summary",
      text: summaryText,
      attr: { title: "Click to expand card" },
    });
    summaryEl.addEventListener("click", (e) => {
      e.stopPropagation();
      opts.onToggleCollapse?.(fragment.path);
    });
  } else {
    renderMarkdownPreview(bodyContainer, fragment, opts.onRequestEdit, cb);
  }

  // --- Context pills (targets & shelves) when viewing Inbox / Shelf / All ---
  if (
    opts.showContextBadges &&
    (fragment.meta.targets.length > 0 || fragment.meta.shelves.length > 0)
  ) {
    const ctxRow = card.createDiv({ cls: "pb-card-contexts" });
    for (const target of fragment.meta.targets) {
      const pill = ctxRow.createEl("button", {
        cls: "pb-meta-pill pb-meta-pill-target",
        text: cb.store.formatLinkLabel(target),
        attr: { title: `Open ${target}` },
      });
      pill.addEventListener("click", async (e) => {
        e.stopPropagation();
        await jumpToWikilink(cb.app, target, fragment.path);
      });
    }
    for (const shelf of fragment.meta.shelves) {
      const pill = ctxRow.createEl("button", {
        cls: "pb-meta-pill pb-meta-pill-shelf",
        text: shelf,
        attr: { title: `Open shelf: ${shelf}` },
      });
      pill.addEventListener("click", (e) => {
        e.stopPropagation();
        cb.onNavigateToShelf(shelf);
      });
    }
  }

  // --- Provenance Footer (when, where, used_in) ---
  renderProvenanceFooter(card, fragment, cb);

  return card;
}

function renderMarkdownPreview(
  container: HTMLElement,
  fragment: FragmentRecord,
  onRequestEdit: (path: string | null) => void,
  cb: FragmentCardCallbacks
): void {
  const previewEl = container.createDiv({ cls: "pb-card-preview markdown-rendered" });

  if (!fragment.body) {
    previewEl.createSpan({
      cls: "pb-empty-body-hint",
      text: "Empty card — click to write…",
    });
    previewEl.addEventListener("click", () => onRequestEdit(fragment.path));
    return;
  }

  void MarkdownRenderer.render(
    cb.app,
    fragment.body,
    previewEl,
    fragment.path,
    cb.component
  ).then(() => {
    // Auto-clamp very tall cards with a clean "Show more" toggle
    const MAX_PREVIEW_PX = 260;
    window.requestAnimationFrame(() => {
      if (!previewEl.isConnected) return;
      if (previewEl.scrollHeight > MAX_PREVIEW_PX + 24) {
        previewEl.addClass("is-clamped");
        const moreBtn = container.createEl("button", {
          cls: "pb-show-more-btn",
          text: "Show more",
        });
        moreBtn.addEventListener("click", (e) => {
          e.stopPropagation();
          const expanded = !previewEl.hasClass("is-clamped");
          previewEl.toggleClass("is-clamped", expanded);
          moreBtn.setText(expanded ? "Show more" : "Show less");
        });
      }
    });
  });

  // Intercept internal Obsidian links inside rendered Markdown
  previewEl.addEventListener("click", (e) => {
    const target = e.target as HTMLElement | null;
    const internalLink = target?.closest("a.internal-link") as HTMLAnchorElement | null;
    if (internalLink) {
      e.preventDefault();
      e.stopPropagation();
      const href = internalLink.getAttribute("data-href") || internalLink.getAttribute("href");
      if (href) {
        void cb.app.workspace.openLinkText(href, fragment.path, e.metaKey || e.ctrlKey);
      }
    }
  });

  // Double-click anywhere on the rendered text to edit inline
  previewEl.addEventListener("dblclick", (e) => {
    const target = e.target as HTMLElement | null;
    if (target?.closest("a")) return;
    e.stopPropagation();
    onRequestEdit(fragment.path);
  });
}

function renderInlineEditor(
  container: HTMLElement,
  fragment: FragmentRecord,
  onRequestEdit: (path: string | null) => void,
  cb: FragmentCardCallbacks
): () => Promise<void> {
  const editorWrap = container.createDiv({ cls: "pb-inline-editor" });
  const textarea = editorWrap.createEl("textarea", {
    cls: "pb-inline-textarea",
    attr: {
      placeholder: "Write Markdown, paste quotes or images…",
      rows: "3",
    },
  });
  textarea.value = fragment.body;

  const mountedAt = Date.now();
  const autoResize = () => {
    textarea.style.height = "auto";
    textarea.style.height = `${Math.max(68, Math.min(textarea.scrollHeight + 4, 380))}px`;
  };

  let saved = false;
  const commit = async (closeAfter: boolean) => {
    if (saved && closeAfter) return;
    if (closeAfter) saved = true;
    const nextVal = textarea.value.trim();
    if (nextVal !== fragment.body) {
      await cb.store.updateBody(fragment.path, nextVal);
    }
    if (closeAfter) {
      onRequestEdit(null);
    }
  };

  textarea.addEventListener("input", autoResize);

  // Support pasting images directly into a card while editing!
  textarea.addEventListener("paste", async (e) => {
    const items = e.clipboardData?.items;
    if (!items) return;
    for (let i = 0; i < items.length; i++) {
      const item = items[i];
      if (item.kind === "file" && item.type.startsWith("image/")) {
        e.preventDefault();
        e.stopPropagation();
        const file = item.getAsFile();
        if (!file) return;
        const ext = file.type.split("/")[1]?.replace("jpeg", "jpg") || "png";
        const name = file.name && file.name !== "image.png"
          ? file.name
          : `pasteboard-${Date.now()}.${ext}`;
        const buf = await file.arrayBuffer();
        const savedFile = await cb.store.saveExternalFile(buf, name, fragment.path);
        const embed = `![[${savedFile.name}]]`;
        const start = textarea.selectionStart;
        const end = textarea.selectionEnd;
        textarea.setRangeText(embed, start, end, "end");
        autoResize();
        return;
      }
    }
  });

  textarea.addEventListener("keydown", (e) => {
    if ((e.metaKey || e.ctrlKey) && e.key === "Enter") {
      e.preventDefault();
      void commit(true);
    } else if (e.key === "Escape") {
      e.preventDefault();
      void commit(true);
    }
  });

  textarea.addEventListener("blur", () => {
    // Ignore transient blurs while context menu / command palette finishes closing
    if (!textarea.isConnected || Date.now() - mountedAt < 280) {
      return;
    }
    window.setTimeout(() => {
      if (!saved && textarea.isConnected && document.activeElement !== textarea) {
        void commit(true);
      }
    }, 120);
  });

  const hintRow = editorWrap.createDiv({ cls: "pb-editor-hint" });
  hintRow.createSpan({ text: "Markdown · Paste image supported · Cmd+Enter to save" });

  const focusEditor = () => {
    if (!textarea.isConnected || saved) return;
    autoResize();
    textarea.focus({ preventScroll: false });
    textarea.setSelectionRange(textarea.value.length, textarea.value.length);
  };

  window.requestAnimationFrame(focusEditor);
  // Re-assert focus once after Obsidian's context menu / command palette finishes closing
  window.setTimeout(focusEditor, 90);

  return () => commit(true);
}

function renderProvenanceFooter(
  card: HTMLElement,
  fragment: FragmentRecord,
  cb: FragmentCardCallbacks
): void {
  const footer = card.createDiv({ cls: "pb-card-footer" });
  const left = footer.createDiv({ cls: "pb-provenance-left" });

  // Relative timestamp
  const relTime = formatRelativeTime(fragment.meta.created);
  if (relTime) {
    left.createSpan({
      cls: "pb-time-badge",
      text: relTime,
      attr: { title: `Captured: ${fragment.meta.created}` },
    });
  }

  // Internal source wikilink
  if (fragment.meta.source) {
    const srcBtn = left.createEl("button", {
      cls: "pb-source-link",
      text: cb.store.formatLinkLabel(fragment.meta.source),
      attr: { title: `Jump to source: ${fragment.meta.source}` },
    });
    const icon = srcBtn.createSpan({ cls: "pb-source-icon" });
    setIcon(icon, "book-open");
    srcBtn.prepend(icon);

    srcBtn.addEventListener("click", async (e) => {
      e.stopPropagation();
      const ok = await jumpToWikilink(cb.app, fragment.meta.source, fragment.path);
      if (!ok) {
        new Notice(`Could not open source ${fragment.meta.source}`);
      }
    });
  }

  // External source URL
  if (fragment.meta.source_url) {
    const host = safeHostname(fragment.meta.source_url) || fragment.meta.source_url;
    const urlLink = left.createEl("a", {
      cls: "pb-source-link pb-source-url",
      text: host,
      href: fragment.meta.source_url,
      attr: {
        title: fragment.meta.source_url,
        target: "_blank",
        rel: "noopener noreferrer",
      },
    });
    const icon = urlLink.createSpan({ cls: "pb-source-icon" });
    setIcon(icon, "external-link");
    urlLink.prepend(icon);
  }

  // Freeform source context note (if different from bare hostname)
  const host = fragment.meta.source_url ? safeHostname(fragment.meta.source_url) : "";
  if (fragment.meta.source_context && fragment.meta.source_context !== host) {
    const ctxSpan = left.createSpan({
      cls: "pb-source-context",
      text: fragment.meta.source_context,
      attr: { title: "Click to edit source & context" },
    });
    ctxSpan.addEventListener("click", (e) => {
      e.stopPropagation();
      new EditProvenanceModal(cb.app, cb.store, fragment).open();
    });
  }

  // If no source info yet, offer a subtle "+ source" trigger
  if (
    !fragment.meta.source &&
    !fragment.meta.source_url &&
    !fragment.meta.source_context
  ) {
    const addSrc = left.createEl("button", {
      cls: "pb-add-source-btn",
      text: "+ source",
      attr: { title: "Add source note, URL, or context" },
    });
    addSrc.addEventListener("click", (e) => {
      e.stopPropagation();
      new EditProvenanceModal(cb.app, cb.store, fragment).open();
    });
  }

  // Used-in lineage indicator
  if (fragment.meta.used_in.length > 0) {
    const usedText = fragment.meta.used_in
      .map((u) => cb.store.formatLinkLabel(u))
      .join(", ");
    footer.createSpan({
      cls: "pb-used-badge",
      text: `Used (${fragment.meta.used_in.length})`,
      attr: { title: `Inserted into: ${usedText}` },
    });
  }
}

async function insertFragmentIntoActiveNote(
  fragment: FragmentRecord,
  withCitation: boolean,
  cb: FragmentCardCallbacks
): Promise<void> {
  const preferredFile = cb.getPreferredNoteFile();
  const mdView = getPreferredMarkdownView(cb.app, preferredFile?.path);
  if (!mdView || !mdView.file) {
    new Notice("Open a Markdown note to insert this fragment.");
    return;
  }

  const textToInsert = withCitation
    ? buildCitedInsertion(
        fragment.body,
        fragment.meta.source,
        fragment.meta.source_url,
        fragment.meta.source_context,
        cb.getSettings().citationTemplate
      )
    : fragment.body;

  mdView.editor.replaceSelection(textToInsert);
  await cb.store.recordUsedIn(fragment.path, mdView.file);
  new Notice(
    withCitation
      ? `Inserted with source into ${mdView.file.basename}`
      : `Inserted into ${mdView.file.basename}`
  );
}

async function reanchorToCurrentBlock(
  fragment: FragmentRecord,
  oldTarget: string | null,
  cb: FragmentCardCallbacks
): Promise<void> {
  const preferredFile = cb.getPreferredNoteFile();
  const mdView = getPreferredMarkdownView(cb.app, preferredFile?.path);
  if (!mdView || !mdView.file) {
    new Notice("Place your cursor in a Markdown note to anchor this fragment.");
    return;
  }

  const result = anchorCurrentEditorBlock(mdView.editor, mdView.file, cb.store);
  if (!result) {
    new Notice("Could not find a block to anchor in the current note.");
    return;
  }

  if (oldTarget) {
    await cb.store.replaceTarget(fragment.path, oldTarget, result.targetLink);
  } else {
    // Upgrade any plain note link for this file to the anchored block link
    const noteLink = cb.store.makeWikilinkToFile(mdView.file);
    if (fragment.meta.targets.includes(noteLink)) {
      await cb.store.replaceTarget(fragment.path, noteLink, result.targetLink);
    } else {
      await cb.store.addTarget(fragment.path, result.targetLink);
    }
  }

  await cb.store.updateMeta(fragment.path, {
    anchor_text: result.anchorText,
    anchor_occurrence: result.anchorOccurrence,
  });

  new Notice(`Anchored to ${result.snippet}`);
}

function openCardMenu(
  event: MouseEvent,
  fragment: FragmentRecord,
  anchor: ResolvedAnchorInfo | undefined,
  onRequestEdit: (path: string | null) => void,
  cb: FragmentCardCallbacks
): void {
  const menu = new Menu();

  menu.addItem((item) =>
    item
      .setTitle("Edit inline")
      .setIcon("pencil")
      .onClick(() => onRequestEdit(fragment.path))
  );

  menu.addItem((item) =>
    item
      .setTitle("Insert into note")
      .setIcon("corner-down-left")
      .onClick(() => void insertFragmentIntoActiveNote(fragment, false, cb))
  );

  menu.addItem((item) =>
    item
      .setTitle("Insert with source citation")
      .setIcon("quote")
      .onClick(() => void insertFragmentIntoActiveNote(fragment, true, cb))
  );

  menu.addItem((item) =>
    item
      .setTitle("Copy Markdown")
      .setIcon("copy")
      .onClick(async () => {
        await navigator.clipboard.writeText(fragment.body);
        new Notice("Copied fragment Markdown");
      })
  );

  menu.addSeparator();

  menu.addItem((item) =>
    item
      .setTitle("Anchor to selection or block in note")
      .setIcon("pilcrow")
      .onClick(() =>
        void reanchorToCurrentBlock(fragment, anchor?.rawTarget ?? null, cb)
      )
  );

  if (anchor && anchor.kind !== "note") {
    menu.addItem((item) =>
      item
        .setTitle("Detach anchor (keep on note pasteboard)")
        .setIcon("unlink")
        .onClick(async () => {
          const preferred = cb.getPreferredNoteFile();
          if (!preferred) return;
          const wholeNoteLink = cb.store.makeWikilinkToFile(preferred);
          await cb.store.replaceTarget(fragment.path, anchor.rawTarget, wholeNoteLink);
          await cb.store.updateMeta(fragment.path, {
            anchor_text: "",
            anchor_occurrence: null,
          });
        })
    );
  }

  menu.addItem((item) =>
    item
      .setTitle("Edit source & context…")
      .setIcon("book-open")
      .onClick(() => new EditProvenanceModal(cb.app, cb.store, fragment).open())
  );

  menu.addItem((item) =>
    item
      .setTitle("Assign to notes & shelves…")
      .setIcon("layers")
      .onClick(() =>
        new AssignContextModal(
          cb.app,
          cb.store,
          fragment.path,
          cb.onAddSavedShelf
        ).open()
      )
  );

  menu.addSeparator();

  menu.addItem((item) =>
    item
      .setTitle("Open as Markdown file")
      .setIcon("file-text")
      .onClick(async () => {
        const file = cb.app.vault.getAbstractFileByPath(fragment.path);
        if (file instanceof TFile) {
          await cb.app.workspace.getLeaf(false).openFile(file);
        }
      })
  );

  menu.addItem((item) =>
    item
      .setTitle("Delete fragment")
      .setIcon("trash-2")
      .onClick(() => void requestDeleteFragment(fragment, cb))
  );

  menu.showAtMouseEvent(event);
}

async function requestDeleteFragment(
  fragment: FragmentRecord,
  cb: FragmentCardCallbacks
): Promise<void> {
  const ctx = cb.getDeleteContext();
  const usages = cb.store.getFragmentUsages(fragment, ctx);

  const performTrash = async () => {
    await cb.store.trashFragment(fragment.path);
    new Notice("Moved fragment to trash");
  };

  if (!usages.hasOtherUsage) {
    await performTrash();
    return;
  }

  let detachLabel: string | undefined;
  let onDetachOnly: (() => Promise<void>) | undefined;

  if (ctx.currentNoteFile) {
    const noteFile = ctx.currentNoteFile;
    detachLabel = `Remove from “${noteFile.basename}” only`;
    onDetachOnly = async () => {
      await cb.store.removeTargetsForNote(fragment.path, noteFile);
      new Notice(`Removed from ${noteFile.basename}`);
    };
  } else if (ctx.currentShelf) {
    const shelfName = ctx.currentShelf;
    detachLabel = `Remove from “${shelfName}” only`;
    onDetachOnly = async () => {
      await cb.store.removeShelf(fragment.path, shelfName);
      new Notice(`Removed from shelf “${shelfName}”`);
    };
  }

  new ConfirmDeleteFragmentModal(cb.app, cb.store, {
    fragment,
    usages,
    detachLabel,
    onDetachOnly,
    onConfirmTrash: performTrash,
  }).open();
}

function summarizeCollapsedBody(body: string): string {
  const clean = body
    .replace(/!\[\[[^\]]+\]\]/g, "[Image]")
    .replace(/!\[[^\]]*\]\([^)]+\)/g, "[Image]")
    .replace(/\[\[([^\]|]+)(?:\|([^\]]+))?\]\]/g, (_, target, alias) => alias || target)
    .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
    .replace(/^#+\s*/gm, "")
    .replace(/^>\s*/gm, "")
    .replace(/\s+/g, " ")
    .trim();
  if (!clean) return "(Empty card)";
  return clean.length > 90 ? `${clean.slice(0, 89).trimEnd()}…` : clean;
}
