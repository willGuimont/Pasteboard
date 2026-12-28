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

export const refreshMarginIndicatorsEffect = StateEffect.define<null>();

class MarginBadgeWidget extends WidgetType {
  private count: number;
  private previewTooltip: string;
  private onClick: () => void;

  constructor(count: number, previewTooltip: string, onClick: () => void) {
    super();
    this.count = count;
    this.previewTooltip = previewTooltip;
    this.onClick = onClick;
  }

  eq(other: MarginBadgeWidget): boolean {
    return (
      this.count === other.count &&
      this.previewTooltip === other.previewTooltip
    );
  }

  toDOM(): HTMLElement {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "pb-editor-margin-badge";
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
}

/**
 * CodeMirror 6 extension that renders subtle clickable margin badges on lines
 * with anchored Pasteboard cards and notifies the sidebar as the cursor moves.
 */
export function createMarginExtension(hooks: MarginExtensionHooks) {
  return ViewPlugin.fromClass(
    class {
      decorations: DecorationSet;
      private lastReportedLine = -1;

      constructor(view: EditorView) {
        this.decorations = this.buildDecorations(view);
        this.reportCursorLine(view);
      }

      update(update: ViewUpdate): void {
        const forceRefresh = update.transactions.some((tr) =>
          tr.effects.some((e) => e.is(refreshMarginIndicatorsEffect))
        );

        if (update.docChanged || update.viewportChanged || forceRefresh) {
          this.decorations = this.buildDecorations(update.view);
        }

        if (update.selectionSet || update.docChanged || forceRefresh) {
          this.reportCursorLine(update.view);
        }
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

      private buildDecorations(view: EditorView): DecorationSet {
        if (!hooks.getSettings().showEditorMarginIndicators) {
          return Decoration.none;
        }

        const info = view.state.field(editorInfoField, false);
        const file = info?.file;
        if (!file || hooks.store.isFragmentFile(file)) {
          return Decoration.none;
        }

        const anchoredMap = hooks.store.getAnchoredLinesForFile(file);
        if (anchoredMap.size === 0) {
          return Decoration.none;
        }

        const builder = new RangeSetBuilder<Decoration>();
        const doc = view.state.doc;
        const sortedLines = Array.from(anchoredMap.keys()).sort((a, b) => a - b);

        for (const zeroLine of sortedLines) {
          const oneBased = zeroLine + 1;
          if (oneBased < 1 || oneBased > doc.lines) continue;
          const entries = anchoredMap.get(zeroLine);
          if (!entries || entries.length === 0) continue;

          const lineObj = doc.line(oneBased);
          const tooltip = buildTooltip(entries);
          const firstPath = entries[0].fragment.path;

          const widget = Decoration.widget({
            widget: new MarginBadgeWidget(entries.length, tooltip, () => {
              hooks.onClickMarginBadge(firstPath, file);
            }),
            side: 1,
          });
          builder.add(lineObj.to, lineObj.to, widget);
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
  return `${entries.length} Pasteboard margin notes on this block (click to view)`;
}
