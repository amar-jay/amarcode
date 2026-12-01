import { useEffect, useRef, useState } from "react";
import { EditorState, type Extension } from "@codemirror/state";
import {
  defaultHighlightStyle,
  syntaxHighlighting,
} from "@codemirror/language";
import { unifiedMergeView } from "@codemirror/merge";
import { languageForPath } from "@/lib/editor-language";
import { lineNumbers, EditorView } from "@codemirror/view";
import { LoaderCircle } from "lucide-react";
import { daemonApi, type WorkspaceDiff } from "@/api";

const readOnlyExtensions = (path: string): Extension[] => [
  lineNumbers(),
  EditorState.readOnly.of(true),
  EditorView.editable.of(false),
  EditorView.lineWrapping,
  syntaxHighlighting(defaultHighlightStyle),
  languageForPath(path),
  EditorView.theme(
    {
      "&": {
        backgroundColor: "transparent",
        color: "var(--foreground)",
        fontSize: "12px",
      },
      ".cm-content": {
        fontFamily: "var(--font-mono)",
        caretColor: "transparent",
      },
      ".cm-gutters": {
        backgroundColor: "transparent",
        borderRight: "1px solid var(--border)",
        color: "var(--muted-foreground)",
      },
      ".cm-activeLineGutter": { backgroundColor: "transparent" },
      ".cm-collapsedLines": {
        display: "flex",
        alignItems: "center",
        gap: "6px",
        // Block widget heights exclude vertical margins, which offsets gutters.
        margin: "0",
        padding: "4px 8px",
        border: "none",
        borderRadius: "0",
        background: "color-mix(in oklab, var(--primary) 50%, transparent)",
        color: "var(--foreground)",
        fontFamily: "var(--font-sans)",
        fontSize: "11px",
        fontWeight: "500",
        lineHeight: "18px",
        userSelect: "none",
      },
      ".cm-collapsedLines::before": {
        content: '"↕"',
        margin: "0",
        fontSize: "14px",
      },
      ".cm-collapsedLines::after": {
        content: "none",
      },
      ".cm-collapsedLines:hover": {
        background: "color-mix(in oklab, var(--primary) 60%, transparent)",
        color: "var(--foreground)",
      },
    },
    { dark: true },
  ),
];

function DiffCanvas({
  diff,
  selectedLine,
  expanded,
}: {
  diff: WorkspaceDiff;
  selectedLine?: number;
  expanded: boolean;
}) {
  const host = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!host.current) return;
    const container = host.current;
    const editor = new EditorView({
      state: EditorState.create({
        doc: diff.after,
        extensions: [
          ...readOnlyExtensions(diff.path),
          ...(diff.before === diff.after
            ? []
            : unifiedMergeView({
                allowInlineDiffs: true,
                collapseUnchanged: expanded
                  ? undefined
                  : { margin: 3, minSize: 8 },
                gutter: true,
                highlightChanges: true,
                mergeControls: false,
                original: diff.before,
                syntaxHighlightDeletions: true,
              })),
        ],
      }),
      parent: container,
    });
    const resetScroll = () => {
      container.scrollTo({ left: 0, top: 0 });
      let ancestor = container.parentElement;
      while (ancestor && ancestor.dataset.slot !== "sheet-content") {
        ancestor.scrollTo({ left: 0, top: 0 });
        ancestor = ancestor.parentElement;
      }
      editor.scrollDOM.scrollTo({ left: 0, top: 0 });
      const line = Math.min(
        Math.max(selectedLine ?? 1, 1),
        editor.state.doc.lines,
      );
      const position = editor.state.doc.line(line).from;
      editor.dispatch({
        selection: { anchor: position },
        effects: EditorView.scrollIntoView(position, {
          x: "start",
          y: "center",
        }),
      });
    };
    resetScroll();
    const animationFrame = window.requestAnimationFrame(resetScroll);
    return () => {
      window.cancelAnimationFrame(animationFrame);
      editor.destroy();
    };
  }, [diff, selectedLine, expanded]);

  return (
    <div
      className="min-h-0 flex-1 overflow-auto"
      style={{ overflowAnchor: "none" }}
      ref={host}
    />
  );
}

export function WorkspaceDiffViewer({
  selectedPath,
  comparison,
  selectedLine,
  workspacePath,
  diff,
  setDiff,
  expanded = false,
  refreshRevision = 0,
  quietRevision = 0,
}: {
  selectedPath?: string;
  comparison?: "staged" | "unstaged";
  selectedLine?: number;
  workspacePath: string;
  diff?: WorkspaceDiff;
  setDiff: (diff?: WorkspaceDiff) => void;
  expanded?: boolean;
  refreshRevision?: number;
  /** Background refreshes: no loading state, and kept as is on failure. */
  quietRevision?: number;
}) {
  const [error, setError] = useState<string>();
  const [loading, setLoading] = useState(false);

  useEffect(() => {
    if (!workspacePath || !selectedPath) return;

    let cancelled = false;
    queueMicrotask(() => {
      if (cancelled) return;
      setDiff(undefined);
      setError(undefined);
      setLoading(true);
    });
    void daemonApi
      .getWorkspaceFileDiff(workspacePath, selectedPath, comparison)
      .then((nextDiff) => {
        if (!cancelled) setDiff(nextDiff);
      })
      .catch((cause) => {
        if (!cancelled) {
          setError(
            cause instanceof Error
              ? cause.message
              : "Could not load this diff.",
          );
        }
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [selectedPath, workspacePath, comparison, refreshRevision]);

  const latestDiff = useRef(diff);
  useEffect(() => {
    latestDiff.current = diff;
  }, [diff]);
  useEffect(() => {
    if (!quietRevision || !workspacePath || !selectedPath) return;
    let cancelled = false;
    void daemonApi
      .getWorkspaceFileDiff(workspacePath, selectedPath, comparison)
      .then((nextDiff) => {
        // Only a real change replaces the diff, keeping scroll and selection.
        if (
          !cancelled &&
          latestDiff.current &&
          JSON.stringify(nextDiff) !== JSON.stringify(latestDiff.current)
        )
          setDiff(nextDiff);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
    // Only background ticks trigger this; selection changes load above.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [quietRevision]);

  return (
    <section
      className="flex h-full min-h-0 min-w-0 flex-1 flex-col overflow-hidden border-l"
      aria-label="Uncommitted file diff"
    >
      {/* <header className="flex h-10 shrink-0 items-center gap-2 border-b px-3">
        <FileDiff className="size-4 text-muted-foreground" />
        <span className="truncate font-mono text-xs" title={title}>
          {title}
        </span>
        {diff && (
          <span className="ml-auto text-[0.65rem] font-medium tracking-wide text-muted-foreground uppercase">
            {diff.comparison} · {diff.status}
          </span>
        )}
      </header> */}
      {loading ? (
        <div className="flex flex-1 items-center justify-center gap-2 text-xs text-muted-foreground">
          <LoaderCircle className="size-4 animate-spin" /> Loading diff
        </div>
      ) : diff ? (
        <DiffCanvas
          key={`${diff.path}:${selectedLine ?? ""}`}
          diff={diff}
          selectedLine={selectedLine}
          expanded={expanded}
        />
      ) : (
        <div className="flex flex-1 items-center justify-center px-8 text-center text-xs text-muted-foreground">
          {error ?? "Select a file to preview it here."}
        </div>
      )}
    </section>
  );
}
