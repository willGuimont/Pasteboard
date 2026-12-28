import {
  Decoration,
  DecorationSet,
  EditorView,
  ViewPlugin,
  ViewUpdate,
  WidgetType,
} from "@codemirror/view";
import { RangeSetBuilder, StateEffect } from "@codemirror/state";
import { TFile, editorInfoField } from "obsidian";
import type { PasteboardSettings } from "../types";
import type { FragmentStore, NoteFragmentEntry } from "../store/fragmentStore";
import {
  computeSelectionOccurrence,
  findBlockLineRange,
} from "../utils/blocks";
import { CARD_DRAG_MIME } from "../ui/fragmentCard";

export const refreshMarginIndicatorsEffect = StateEffect.define<null>();

class MarginBadgeWidget extends WidgetType {
  private count: number;
  private previewTooltip: string;
  private inline: boolean;
  private onClick: () => void;

  constructor(
    count: number,
    previewTooltip: string,
    inline: boolean,
    onClick: () => void
  ) {
    super();
    this.count = count;
    this.previewTooltip = previewTooltip;
    this.inline = inline;
    this.onClick = onClick;
  }

  eq(other: MarginBadgeWidget): boolean {
    return (
      this.count === other.count &&
      this.previewTooltip === other.previewTooltip &&
      this.inline === other.inline
    );
  }

  toDOM(): HTMLElement {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = this.inline
      ? "pb-editor-margin-badge is-inline"
      : "pb-editor-margin-badge";
    btn.title = this.previewTooltip;
    btn.setAttribute("aria-label", this.previewTooltip);
    btn.textContent = this.count > 1 ? `¶ ${this.count}` : "¶";

    btn.addEventListener("mousedown", (e) => {
      e.preventDefault();
      e.stopPropagation();
    });
    btn.addEventListener("click", (e) => {
      e.preventDefault();
      e.stopPropagation();
      this.onClick();
    });
    return btn;
  }

  ignoreEvent(): boolean {
    return true;
  }
}

export interface MarginExtensionHooks {
  store: FragmentStore;
  getSettings: () => PasteboardSettings;
  onClickMarginBadge: (fragmentPath: string, noteFile: TFile) => void;
  onCursorLineChange: (filePath: string, line: number) => void;
  onCreateMarginFromSelection: (noteFile: TFile) => void;
  onClipSelection: (noteFile: TFile) => void;
  onDropCardIntoEditor: (fragmentPath: string, noteFile: TFile) => void;
}

interface PendingDeco {
  from: number;
  to: number;
  side: number;
  deco: Decoration;
}

interface TrackedInlineSpan {
  from: number;
  to: number;
  entry: NoteFragmentEntry;
}

/**
 * CodeMirror 6 extension that:
 * 1. Resolves margin anchors directly against the live CM6 document (zero stale-cache drift!)
 * 2. Maps inline word/sentence ranges across live edits inside the anchored span and syncs anchor_text
 * 3. Displays a floating ¶ button near selected text for 1-click margin note creation
 * 4. Reports cursor line updates to the Pasteboard sidebar
 */
export function createMarginExtension(hooks: MarginExtensionHooks) {
  return ViewPlugin.fromClass(
    class {
      decorations: DecorationSet;
      private view: EditorView;
      private lastReportedLine = -1;
      private trackedInlineSpans = new Map<string, TrackedInlineSpan>();
      private syncAnchorTimers = new Map<string, number>();

      // Floating quick-margin + clip toolbar on text selection
      private floatBar: HTMLDivElement;
      private isPointerSelecting = false;
      private selectionBtnRaf: number | null = null;
      private onMouseDownBound: () => void;
      private onMouseUpBound: () => void;
      private onScrollBound: () => void;
      private onBlurBound: () => void;
      private onDropBound: (e: DragEvent) => void;

      constructor(view: EditorView) {
        this.view = view;
        this.floatBar = this.createSelectionToolbar();

        this.onMouseDownBound = () => {
          this.isPointerSelecting = true;
          this.hideSelectionButton();
        };
        this.onMouseUpBound = () => {
          if (!this.isPointerSelecting) return;
          this.isPointerSelecting = false;
          this.scheduleSelectionButtonUpdate(this.view);
        };
        this.onScrollBound = () => {
          this.scheduleSelectionButtonUpdate(this.view);
        };
        this.onBlurBound = () => {
          this.hideSelectionButton();
        };
        this.onDropBound = (e: DragEvent) => {
          const draggedPath = e.dataTransfer?.getData(CARD_DRAG_MIME);
          if (!draggedPath) return;
          const info = this.view.state.field(editorInfoField, false);
          const file = info?.file;
          if (file && !hooks.store.isFragmentFile(file)) {
            hooks.onDropCardIntoEditor(draggedPath, file);
          }
        };

        view.dom.addEventListener("mousedown", this.onMouseDownBound);
        const win = view.dom.ownerDocument.defaultView ?? window;
        win.addEventListener("mouseup", this.onMouseUpBound);
        view.scrollDOM.addEventListener("scroll", this.onScrollBound, {
          passive: true,
        });
        view.contentDOM.addEventListener("blur", this.onBlurBound);
        view.contentDOM.addEventListener("drop", this.onDropBound, true);

        this.decorations = this.buildDecorations(view, false);
        this.reportCursorLine(view);
      }

      destroy(): void {
        if (this.selectionBtnRaf !== null) {
          window.cancelAnimationFrame(this.selectionBtnRaf);
          this.selectionBtnRaf = null;
        }
        this.view.dom.removeEventListener("mousedown", this.onMouseDownBound);
        const win = this.view.dom.ownerDocument.defaultView ?? window;
        win.removeEventListener("mouseup", this.onMouseUpBound);
        this.view.scrollDOM.removeEventListener("scroll", this.onScrollBound);
        this.view.contentDOM.removeEventListener("blur", this.onBlurBound);
        this.view.contentDOM.removeEventListener("drop", this.onDropBound, true);
        this.floatBar.remove();
        for (const timer of this.syncAnchorTimers.values()) {
          window.clearTimeout(timer);
        }
        this.syncAnchorTimers.clear();
      }

      update(update: ViewUpdate): void {
        const forceRefresh = update.transactions.some((tr) =>
          tr.effects.some((e) => e.is(refreshMarginIndicatorsEffect))
        );

        // Map previously tracked inline spans through document changes so editing INSIDE
        // an anchored word/sentence stretches/shrinks the highlight smoothly!
        if (update.docChanged && this.trackedInlineSpans.size > 0) {
          for (const [fragPath, span] of this.trackedInlineSpans.entries()) {
            const nextFrom = update.changes.mapPos(span.from, 1);
            const nextTo = update.changes.mapPos(span.to, -1);
            if (nextTo > nextFrom) {
              span.from = nextFrom;
              span.to = nextTo;
            } else {
              this.trackedInlineSpans.delete(fragPath);
            }
          }
        }

        if (update.docChanged || update.viewportChanged || forceRefresh) {
          this.decorations = this.buildDecorations(update.view, update.docChanged);
        }

        if (update.selectionSet || update.docChanged || forceRefresh) {
          this.reportCursorLine(update.view);
        }

        if (
          update.selectionSet ||
          update.docChanged ||
          update.geometryChanged ||
          forceRefresh
        ) {
          if (update.docChanged) {
            this.hideSelectionButton();
          } else {
            this.scheduleSelectionButtonUpdate(update.view);
          }
        }
      }

      private createSelectionToolbar(): HTMLDivElement {
        const doc = this.view.dom.ownerDocument;
        const bar = doc.createElement("div");
        bar.className = "pb-selection-float-bar is-hidden";

        const preventBlur = (e: MouseEvent) => {
          e.preventDefault();
          e.stopPropagation();
        };

        // Action 1: Add margin note to selection
        const marginBtn = doc.createElement("button");
        marginBtn.type = "button";
        marginBtn.className = "pb-selection-float-btn";
        marginBtn.title = "Add Pasteboard margin note to selection";
        marginBtn.setAttribute("aria-label", "Add Pasteboard margin note to selection");
        marginBtn.textContent = "¶+";
        marginBtn.addEventListener("mousedown", preventBlur);
        marginBtn.addEventListener("click", (e) => {
          e.preventDefault();
          e.stopPropagation();
          const info = this.view.state.field(editorInfoField, false);
          const file = info?.file;
          this.hideSelectionButton();
          if (file && !hooks.store.isFragmentFile(file)) {
            hooks.onCreateMarginFromSelection(file);
          }
        });

        const sep = doc.createElement("span");
        sep.className = "pb-selection-float-sep";

        // Action 2: Clip selection to Pasteboard with source link
        const clipBtn = doc.createElement("button");
        clipBtn.type = "button";
        clipBtn.className = "pb-selection-float-btn";
        clipBtn.title = "Clip selection to Pasteboard (with source link)";
        clipBtn.setAttribute("aria-label", "Clip selection to Pasteboard");
        clipBtn.textContent = "Clip";
        clipBtn.addEventListener("mousedown", preventBlur);
        clipBtn.addEventListener("click", (e) => {
          e.preventDefault();
          e.stopPropagation();
          const info = this.view.state.field(editorInfoField, false);
          const file = info?.file;
          this.hideSelectionButton();
          if (file && !hooks.store.isFragmentFile(file)) {
            hooks.onClipSelection(file);
          }
        });

        bar.appendChild(marginBtn);
        bar.appendChild(sep);
        bar.appendChild(clipBtn);

        // Attach to document.body so CSS `contain`/`transform` on Obsidian panes
        // never offsets `position: fixed` viewport coordinates
        doc.body.appendChild(bar);
        return bar;
      }

      private hideSelectionButton(): void {
        if (this.selectionBtnRaf !== null) {
          window.cancelAnimationFrame(this.selectionBtnRaf);
          this.selectionBtnRaf = null;
        }
        this.floatBar.classList.add("is-hidden");
      }

      private scheduleSelectionButtonUpdate(view: EditorView): void {
        if (this.selectionBtnRaf !== null) {
          window.cancelAnimationFrame(this.selectionBtnRaf);
        }
        this.selectionBtnRaf = window.requestAnimationFrame(() => {
          this.selectionBtnRaf = null;
          this.updateSelectionButton(view);
        });
      }

      private updateSelectionButton(view: EditorView): void {
        if (
          this.isPointerSelecting ||
          !hooks.getSettings().showSelectionMarginButton
        ) {
          this.hideSelectionButton();
          return;
        }

        const info = view.state.field(editorInfoField, false);
        const file = info?.file;
        if (!file || hooks.store.isFragmentFile(file)) {
          this.hideSelectionButton();
          return;
        }

        const sel = view.state.selection.main;
        if (sel.empty || !view.hasFocus) {
          this.hideSelectionButton();
          return;
        }

        const selectedText = view.state.sliceDoc(sel.from, sel.to).trim();
        if (!selectedText) {
          this.hideSelectionButton();
          return;
        }

        // Anchor right next to the active text cursor (sel.head)
        const bias: -1 | 1 = sel.head >= sel.anchor ? -1 : 1;
        const cursorCoords =
          view.coordsAtPos(sel.head, bias) ?? view.coordsAtPos(sel.head);
        if (!cursorCoords) {
          this.hideSelectionButton();
          return;
        }

        const editorRect = view.dom.getBoundingClientRect();
        // Hide if cursor scrolled out of the visible editor area
        if (
          cursorCoords.bottom < editorRect.top ||
          cursorCoords.top > editorRect.bottom
        ) {
          this.hideSelectionButton();
          return;
        }

        // Position neatly right above the text cursor (or below if very close to top)
        const barWidth = 76;
        const barHeight = 24;
        let top = cursorCoords.top - barHeight - 6;
        if (top < editorRect.top + 4) {
          top = cursorCoords.bottom + 6;
        }
        const anchorX =
          sel.head >= sel.anchor ? cursorCoords.right : cursorCoords.left;
        const minLeft = editorRect.left + 8;
        const maxLeft = Math.max(minLeft, editorRect.right - barWidth - 8);
        const left = Math.max(
          minLeft,
          Math.min(anchorX - barWidth / 2, maxLeft)
        );

        this.floatBar.style.top = `${Math.round(top)}px`;
        this.floatBar.style.left = `${Math.round(left)}px`;
        this.floatBar.classList.remove("is-hidden");
      }

      private reportCursorLine(view: EditorView): void {
        const info = view.state.field(editorInfoField, false);
        const file = info?.file;
        if (!file || hooks.store.isFragmentFile(file)) return;

        const head = view.state.selection.main.head;
        const line = view.state.doc.lineAt(head).number - 1;
        if (line !== this.lastReportedLine) {
          this.lastReportedLine = line;
          hooks.onCursorLineChange(file.path, line);
        }
      }

      private scheduleAnchorTextSync(
        fragmentPath: string,
        newText: string,
        newOccurrence: number | null
      ): void {
        const prev = this.syncAnchorTimers.get(fragmentPath);
        if (prev !== undefined) window.clearTimeout(prev);

        const timer = window.setTimeout(() => {
          this.syncAnchorTimers.delete(fragmentPath);
          const current = hooks.store.getFragment(fragmentPath);
          if (!current) return;
          if (
            current.meta.anchor_text === newText &&
            current.meta.anchor_occurrence === newOccurrence
          ) {
            return;
          }
          void hooks.store.updateMeta(fragmentPath, {
            anchor_text: newText,
            anchor_occurrence: newOccurrence,
          });
        }, 650);

        this.syncAnchorTimers.set(fragmentPath, timer);
      }

      private buildDecorations(
        view: EditorView,
        docChanged: boolean
      ): DecorationSet {
        if (!hooks.getSettings().showEditorMarginIndicators) {
          this.trackedInlineSpans.clear();
          return Decoration.none;
        }

        const info = view.state.field(editorInfoField, false);
        const file = info?.file;
        if (!file || hooks.store.isFragmentFile(file)) {
          this.trackedInlineSpans.clear();
          return Decoration.none;
        }

        // Read exact current lines directly from CM6's live doc (never stale!)
        const doc = view.state.doc;
        const docLines: string[] = new Array(doc.lines);
        for (let i = 1; i <= doc.lines; i++) {
          docLines[i - 1] = doc.line(i).text;
        }

        const entries = hooks.store.getAnchoredEntriesForFile(file, docLines);
        if (entries.length === 0) {
          this.trackedInlineSpans.clear();
          return Decoration.none;
        }

        const nextTracked = new Map<string, TrackedInlineSpan>();
        const pending: PendingDeco[] = [];

        const inlineGroups = new Map<
          string,
          { from: number; to: number; items: NoteFragmentEntry[] }
        >();
        const blockLineGroups = new Map<number, NoteFragmentEntry[]>();

        for (const entry of entries) {
          const fragPath = entry.fragment.path;
          const inline = entry.anchor.inlineRange;

          let resolvedFrom: number | null = null;
          let resolvedTo: number | null = null;

          if (inline) {
            const fromLineNum = inline.fromLine + 1;
            const toLineNum = inline.toLine + 1;
            if (
              fromLineNum >= 1 &&
              fromLineNum <= doc.lines &&
              toLineNum >= 1 &&
              toLineNum <= doc.lines
            ) {
              const fromLineObj = doc.line(fromLineNum);
              const toLineObj = doc.line(toLineNum);
              const from = Math.min(fromLineObj.from + inline.fromCh, fromLineObj.to);
              const to = Math.min(toLineObj.from + inline.toCh, toLineObj.to);
              if (to > from) {
                resolvedFrom = from;
                resolvedTo = to;
              }
            }
          } else if (entry.anchor.anchorText) {
            // If the user just edited INSIDE the anchored phrase, use our live-mapped span
            // and keep anchor_text synced cleanly so the margin highlight never jumps!
            const prevSpan = this.trackedInlineSpans.get(fragPath);
            if (
              prevSpan &&
              prevSpan.to > prevSpan.from &&
              prevSpan.to <= doc.length
            ) {
              const slicedRaw = doc.sliceString(prevSpan.from, prevSpan.to);
              const trimmed = slicedRaw.trim();
              if (
                trimmed.length > 0 &&
                trimmed.length <= 500 &&
                !trimmed.includes("\n\n") &&
                !trimmed.includes("^")
              ) {
                const leadTrim = slicedRaw.length - slicedRaw.trimStart().length;
                const trailTrim = slicedRaw.length - slicedRaw.trimEnd().length;
                resolvedFrom = prevSpan.from + leadTrim;
                resolvedTo = prevSpan.to - trailTrim;

                if (docChanged && resolvedTo > resolvedFrom) {
                  const fromLineObj = doc.lineAt(resolvedFrom);
                  const blockRange = findBlockLineRange(
                    docLines,
                    fromLineObj.number - 1
                  );
                  const occ = computeSelectionOccurrence(
                    docLines,
                    blockRange.startLine,
                    blockRange.endLine,
                    fromLineObj.number - 1,
                    resolvedFrom - fromLineObj.from,
                    trimmed
                  );
                  this.scheduleAnchorTextSync(
                    fragPath,
                    trimmed,
                    occ > 1 ? occ : null
                  );
                }
              }
            }
          }

          if (resolvedFrom !== null && resolvedTo !== null && resolvedTo > resolvedFrom) {
            nextTracked.set(fragPath, {
              from: resolvedFrom,
              to: resolvedTo,
              entry,
            });
            const key = `${resolvedFrom}:${resolvedTo}`;
            const grp = inlineGroups.get(key) ?? {
              from: resolvedFrom,
              to: resolvedTo,
              items: [],
            };
            grp.items.push(entry);
            inlineGroups.set(key, grp);
            continue;
          }

          if (entry.anchor.line !== null) {
            const list = blockLineGroups.get(entry.anchor.line) ?? [];
            list.push(entry);
            blockLineGroups.set(entry.anchor.line, list);
          }
        }

        this.trackedInlineSpans = nextTracked;

        // Add inline highlight marks + inline ¶ badges
        for (const grp of inlineGroups.values()) {
          const tooltip = buildTooltip(grp.items);
          const firstPath = grp.items[0].fragment.path;

          pending.push({
            from: grp.from,
            to: grp.to,
            side: 0,
            deco: Decoration.mark({
              class: "pb-editor-margin-highlight",
              attributes: { title: tooltip },
            }),
          });

          pending.push({
            from: grp.to,
            to: grp.to,
            side: 1,
            deco: Decoration.widget({
              widget: new MarginBadgeWidget(grp.items.length, tooltip, true, () => {
                hooks.onClickMarginBadge(firstPath, file);
              }),
              side: 1,
            }),
          });
        }

        // Add block-level end-of-line ¶ badges
        for (const [zeroLine, list] of blockLineGroups.entries()) {
          const oneBased = zeroLine + 1;
          if (oneBased < 1 || oneBased > doc.lines) continue;
          const lineObj = doc.line(oneBased);
          const tooltip = buildTooltip(list);
          const firstPath = list[0].fragment.path;

          pending.push({
            from: lineObj.to,
            to: lineObj.to,
            side: 2,
            deco: Decoration.widget({
              widget: new MarginBadgeWidget(list.length, tooltip, false, () => {
                hooks.onClickMarginBadge(firstPath, file);
              }),
              side: 2,
            }),
          });
        }

        // CodeMirror RangeSetBuilder requires strict ascending (from, startSide, to) ordering
        pending.sort((a, b) => {
          if (a.from !== b.from) return a.from - b.from;
          if (a.side !== b.side) return a.side - b.side;
          return a.to - b.to;
        });

        const builder = new RangeSetBuilder<Decoration>();
        for (const item of pending) {
          builder.add(item.from, item.to, item.deco);
        }

        return builder.finish();
      }
    },
    {
      decorations: (v) => v.decorations,
    }
  );
}

function buildTooltip(entries: NoteFragmentEntry[]): string {
  const firstBody = entries[0].fragment.body
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 72);
  if (entries.length === 1) {
    return firstBody
      ? `Pasteboard margin note: ${firstBody}`
      : "Pasteboard margin note (click to open)";
  }
  return `${entries.length} Pasteboard margin notes here (click to view)`;
}
