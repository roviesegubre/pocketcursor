import { javascript } from "@codemirror/lang-javascript";
import { unifiedMergeView } from "@codemirror/merge";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { basicSetup } from "codemirror";
import { useEffect, useRef } from "preact/hooks";

interface DiffViewProps {
  original: string;
  modified: string;
  onChange?: (next: string) => void;
}

export function DiffView({ original, modified, onChange }: DiffViewProps) {
  const containerRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const el = containerRef.current;
    if (!el) {
      return;
    }

    const state = EditorState.create({
      doc: modified,
      extensions: [
        basicSetup,
        javascript({ typescript: true }),
        unifiedMergeView({
          original,
          highlightChanges: true,
          gutter: true,
          syntaxHighlightDeletions: true,
          mergeControls: true,
          collapseUnchanged: { margin: 3, minSize: 4 },
        }),
        EditorView.theme(
          {
            "&": { backgroundColor: "#0d1117", color: "#e6edf3", fontSize: "13px" },
            ".cm-content": { fontFamily: "ui-monospace, SFMono-Regular, Menlo, monospace" },
            ".cm-gutters": { backgroundColor: "#161b22", color: "#8b949e", border: "none" },
          },
          { dark: true },
        ),
        EditorView.updateListener.of((update) => {
          if (update.docChanged && onChange) {
            onChange(update.state.doc.toString());
          }
        }),
      ],
    });

    const view = new EditorView({ state, parent: el });
    return () => {
      view.destroy();
    };
  }, [original, modified, onChange]);

  return <div ref={containerRef} class="diff-shell" aria-label="Unified diff editor" />;
}
