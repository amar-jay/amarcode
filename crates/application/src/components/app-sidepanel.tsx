import { useAtom } from "jotai";
import {
  FileDiff,
  FileCode2,
  FilePenLine,
  Files,
  FoldVertical,
  ArrowLeft,
  GitBranch,
  GitCompareArrows,
  Search,
  Maximize2,
  Minimize2,
  Pin,
  PinOff,
  RotateCcw,
  UnfoldVertical,
  XIcon,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { toast } from "sonner";
import { daemonApi, WorkspaceDiff, type WorkspaceChange } from "@/api";
import {
  sidePanelOpenAtom,
  sidePanelMaximizedAtom,
  sidePanelPinnedAtom,
  workspaceFileOpenRequestAtom,
} from "@/state";
import { Sheet, SheetContent, SheetHeader, SheetTitle } from "./ui/sheet";
import {
  useWorkspaceFileTree,
  WorkspaceChangedFiles,
  WorkspaceFileTree,
} from "./workspace-file-tree";
import { useWorkspaceEditor } from "@/hooks/use-workspace-editor";
import { WorkspaceEditor } from "./workspace-editor";
import { WorkspaceDiffViewer } from "./workspace-diff-viewer";
import { TooltipButton as Button } from "./ui/tooltip-button";
import { cn, sameList } from "@/lib/utils";
import { useWorkspaceAutoRefresh } from "@/hooks/use-workspace-auto-refresh";
import {
  ResizableHandle,
  ResizablePanel,
  ResizablePanelGroup,
} from "./ui/resizable";
import { WorkspaceToolbarButton } from "./workspace-toolbar-button";
import {
  DropdownMenu,
  DropdownMenuTrigger,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
} from "./ui/dropdown-menu";
import { useAppCommands } from "@/hooks/use-app-shortcuts";
import { shortcutHint } from "@/lib/app-shortcuts";
import { WorkspaceSearch } from "./workspace-search";
import { useIsMobile } from "@/hooks/use-mobile";

interface AppSidePanelProps {
  workspacePath: string;
}
function AppSidePanel({ workspacePath }: AppSidePanelProps) {
  const isMobile = useIsMobile();
  const [sheetOpen, setSheetOpen] = useAtom(sidePanelOpenAtom);
  const [pinned, setPinned] = useAtom(sidePanelPinnedAtom);
  const [maximized, setMaximized] = useAtom(sidePanelMaximizedAtom);
  // A phone has no room beside the chat: the panel always overlays it there.
  const docked = !isMobile && (pinned || maximized);
  const PanelTitle = docked ? "h2" : SheetTitle;
  const [fileOpenRequest, setFileOpenRequest] = useAtom(
    workspaceFileOpenRequestAtom,
  );
  const [dirName, setDirName] = useState("No workspace selected");
  const [branchName, setBranchName] = useState<string | null>(null);
  const [gitWorkspacePath, setGitWorkspacePath] = useState<string | null>(null);
  const isGitRepository = !!workspacePath && gitWorkspacePath === workspacePath;
  const [changes, setChanges] = useState<WorkspaceChange[]>([]);
  const [changesLoading, setChangesLoading] = useState(false);
  const [changingStagePath, setChangingStagePath] = useState<string>();
  const [stagingAll, setStagingAll] = useState(false);
  const [commitMessage, setCommitMessage] = useState("");
  const [committing, setCommitting] = useState(false);
  const [navigatorView, setNavigatorView] = useState<
    "files" | "changes" | "search"
  >("files");
  const [searchMode, setSearchMode] = useState<"files" | "contents">("files");
  const [searchRefreshRevision, setSearchRefreshRevision] = useState(0);
  const reloadEditorRef = useRef<(() => void) | null>(null);
  const findInEditorRef = useRef<(() => void) | null>(null);
  const saveEditorRef = useRef<(() => void) | null>(null);
  const [diffExpanded, setDiffExpanded] = useState(false);
  const [selectedComparison, setSelectedComparison] = useState<
    "staged" | "unstaged"
  >();
  const [toolbarHost, setToolbarHost] = useState<HTMLDivElement | null>(null);
  const [searchBarHost, setSearchBarHost] = useState<HTMLDivElement | null>(
    null,
  );
  const [selectedLine, setSelectedLine] = useState<number>();
  useEffect(() => {
    let cancelled = false;
    queueMicrotask(() => {
      setGitWorkspacePath(null);
      setBranchName(null);
      setChanges([]);
      setSelectedComparison(undefined);
      setNavigatorView((view) => (view === "changes" ? "files" : view));
    });
    if (!workspacePath) {
      queueMicrotask(() => {
        setDirName("No workspace selected");
        setBranchName(null);
      });
      return;
    }

    void daemonApi
      .getWorkspaceInfo(workspacePath)
      .then((workspace) => {
        if (cancelled) return;
        setGitWorkspacePath(workspace.isGitRepository ? workspacePath : null);
        setDirName(workspace.displayName);
        setBranchName(workspace.branchName);
      })
      .catch(() => {
        if (cancelled) return;
        setDirName("Workspace");
        setBranchName(null);
      });
    return () => {
      cancelled = true;
    };
  }, [workspacePath]);

  // The branch can change outside Amarcode, so refreshes read it again.
  const currentWorkspace = useRef(workspacePath);
  useEffect(() => {
    currentWorkspace.current = workspacePath;
  }, [workspacePath]);
  const refreshBranch = useCallback(async () => {
    if (!workspacePath) return;
    try {
      const workspace = await daemonApi.getWorkspaceInfo(workspacePath);
      if (currentWorkspace.current === workspacePath)
        setBranchName(workspace.branchName);
    } catch {
      // Keep the branch shown; the next refresh tries again.
    }
  }, [workspacePath]);

  const workspaceFileTree = useWorkspaceFileTree(sheetOpen, workspacePath, "");

  const editor = useWorkspaceEditor(
    workspacePath,
    selectedComparison === undefined
      ? workspaceFileTree.selectedPath
      : undefined,
  );
  const workspaceDrafts = editor.dirtyDocuments.filter(
    (document) => document.workspace === workspacePath,
  );

  useEffect(() => {
    if (!fileOpenRequest || !workspacePath) return;
    queueMicrotask(() => {
      workspaceFileTree.setSelectedPath(fileOpenRequest.path);
      workspaceFileTree.setExpanded(
        new Set(
          fileOpenRequest.path
            .split("/")
            .slice(0, -1)
            .map((_, index, parts) => parts.slice(0, index + 1).join("/")),
        ),
      );
      setSelectedComparison(undefined);
      setSelectedLine(fileOpenRequest.line);
      setNavigatorView("files");
      setFileOpenRequest(null);
    });
  }, [fileOpenRequest, setFileOpenRequest, workspacePath]);

  const selectPath = useCallback(
    (
      value: Parameters<typeof workspaceFileTree.setSelectedPath>[0],
      comparison?: "staged" | "unstaged",
    ) => {
      const path =
        typeof value === "function"
          ? value(workspaceFileTree.selectedPath)
          : value;
      setSelectedComparison(comparison);
      setSelectedLine(undefined);
      setDiffExpanded(false);
      if (
        workspaceFileTree.selectedPath === path &&
        selectedComparison === comparison
      ) {
        workspaceFileTree.setSelectedPath(undefined);
        return;
      }
      workspaceFileTree.setSelectedPath(path);
    },
    [
      workspaceFileTree.setSelectedPath,
      workspaceFileTree.selectedPath,
      selectedComparison,
    ],
  );
  const changesRequest = useRef(0);
  /** `quiet`: a background refresh that keeps the list as is on failure. */
  const refreshChanges = useCallback(
    async ({ quiet = false }: { quiet?: boolean } = {}) => {
      const request = ++changesRequest.current;
      if (!isGitRepository) {
        setChanges([]);
        return;
      }
      if (!quiet) setChangesLoading(true);
      try {
        const next = await daemonApi.listWorkspaceChanges(workspacePath);
        if (request !== changesRequest.current) return;
        // Same changes keep the same array, so nothing re-renders.
        setChanges((previous) =>
          sameList(previous.map(changeKey), next.map(changeKey))
            ? previous
            : next,
        );
      } catch {
        if (!quiet && request === changesRequest.current) setChanges([]);
      } finally {
        if (!quiet && request === changesRequest.current)
          setChangesLoading(false);
      }
    },
    [workspacePath, isGitRepository],
  );

  useEffect(() => {
    if (sheetOpen) queueMicrotask(() => void refreshChanges());
  }, [refreshChanges, sheetOpen]);

  const changesByPath = useMemo(
    () => new Map(changes.map((change) => [change.path, change])),
    [changes],
  );

  const [diff, setDiff] = useState<WorkspaceDiff>();

  const stageFile = useCallback(
    async (path: string) => {
      setChangingStagePath(path);
      try {
        await daemonApi.stageWorkspaceFile(workspacePath, path);
        await refreshChanges();
        if (workspaceFileTree.selectedPath === path) {
          setSelectedComparison("staged");
          setDiff(
            await daemonApi.getWorkspaceFileDiff(workspacePath, path, "staged"),
          );
        }
      } catch (cause) {
        toast.error(
          cause instanceof Error ? cause.message : "Could not stage file.",
        );
      } finally {
        setChangingStagePath(undefined);
      }
    },
    [
      refreshChanges,
      workspaceFileTree.selectedPath,
      workspacePath,
      selectedComparison,
    ],
  );

  const unstageFile = useCallback(
    async (path: string) => {
      setChangingStagePath(path);
      try {
        await daemonApi.unstageWorkspaceFile(workspacePath, path);
        await refreshChanges();
        if (workspaceFileTree.selectedPath === path) {
          setSelectedComparison("unstaged");
          setDiff(
            await daemonApi.getWorkspaceFileDiff(
              workspacePath,
              path,
              "unstaged",
            ),
          );
        }
      } catch (cause) {
        toast.error(
          cause instanceof Error ? cause.message : "Could not unstage file.",
        );
      } finally {
        setChangingStagePath(undefined);
      }
    },
    [
      refreshChanges,
      workspaceFileTree.selectedPath,
      workspacePath,
      selectedComparison,
    ],
  );

  const stageAllFiles = useCallback(async () => {
    setStagingAll(true);
    try {
      await daemonApi.stageAllWorkspaceFiles(workspacePath);
      await refreshChanges();
      if (workspaceFileTree.selectedPath) {
        setSelectedComparison("staged");
        setDiff(
          await daemonApi.getWorkspaceFileDiff(
            workspacePath,
            workspaceFileTree.selectedPath,
            "staged",
          ),
        );
      }
    } catch (cause) {
      toast.error(
        cause instanceof Error ? cause.message : "Could not stage files.",
      );
    } finally {
      setStagingAll(false);
    }
  }, [
    refreshChanges,
    workspaceFileTree.selectedPath,
    workspacePath,
    selectedComparison,
  ]);

  const commitChanges = useCallback(async () => {
    const message = commitMessage.trim();
    if (!message) return;
    setCommitting(true);
    try {
      await daemonApi.commitWorkspaceChanges(workspacePath, message);
      setCommitMessage("");
      const nextChanges = await daemonApi.listWorkspaceChanges(workspacePath);
      setChanges(nextChanges);
      const selectedPath = workspaceFileTree.selectedPath;
      if (
        selectedPath &&
        nextChanges.some((change) => change.path === selectedPath)
      ) {
        setSelectedComparison("unstaged");
        setDiff(
          await daemonApi.getWorkspaceFileDiff(
            workspacePath,
            selectedPath,
            "unstaged",
          ),
        );
      } else {
        workspaceFileTree.setSelectedPath(undefined);
        setDiff(undefined);
      }
      toast.success("Changes committed.");
    } catch (cause) {
      toast.error(
        cause instanceof Error ? cause.message : "Could not commit changes.",
      );
    } finally {
      setCommitting(false);
    }
  }, [commitMessage, workspaceFileTree, workspacePath, selectedComparison]);

  const openSearch = (mode: "files" | "contents") => {
    if (!workspacePath) return false;
    setSheetOpen(true);
    setNavigatorView("search");
    setSearchMode(mode);
    requestAnimationFrame(() =>
      document
        .querySelector<HTMLInputElement>("[data-workspace-search]")
        ?.focus(),
    );
  };
  const refreshWorkspace = () => {
    if (!sheetOpen || !workspacePath) return false;
    void workspaceFileTree.refresh();
    void refreshChanges();
    void refreshBranch();
    setSearchRefreshRevision((value) => value + 1);
    reloadEditorRef.current?.();
  };
  const [diffRevision, setDiffRevision] = useState(0);
  const refreshTree = workspaceFileTree.refresh;
  useWorkspaceAutoRefresh(
    sheetOpen,
    workspacePath,
    useCallback(
      async ({ tree }: { tree: boolean }) => {
        await Promise.all([
          refreshChanges({ quiet: true }),
          tree && refreshTree({ quiet: true }),
          refreshBranch(),
        ]);
        // The open diff refreshes in place; it keeps its content if unchanged.
        setDiffRevision((value) => value + 1);
      },
      [refreshChanges, refreshTree, refreshBranch],
    ),
  );
  useAppCommands({
    workspace: {
      enabled: Boolean(workspacePath),
      run: () => setSheetOpen(!sheetOpen),
    },
    "find-files": {
      enabled: Boolean(workspacePath),
      run: () => openSearch("files"),
    },
    "search-content": {
      enabled: Boolean(workspacePath),
      run: () => openSearch("contents"),
    },
    "git-changes": {
      enabled: isGitRepository,
      run: () => {
        setSheetOpen(true);
        setNavigatorView("changes");
      },
    },
    "save-file": {
      enabled:
        sheetOpen &&
        selectedComparison === undefined &&
        Boolean(
          editor.document?.loaded &&
          !editor.document.loading &&
          !editor.document.saving &&
          editor.document.content !== editor.document.original,
        ),
      run: () => saveEditorRef.current?.(),
    },
    refresh: {
      enabled:
        sheetOpen && Boolean(workspacePath) && !workspaceFileTree.isLoading,
      run: refreshWorkspace,
    },
    "pin-workspace": { enabled: sheetOpen, run: () => setPinned(!pinned) },
    "maximize-workspace": {
      enabled: sheetOpen,
      run: () => setMaximized(!maximized),
    },
    "close-workspace": { enabled: sheetOpen, run: () => setSheetOpen(false) },
  });

  const navigatorContent =
    navigatorView === "search" ? (
      <WorkspaceSearch
        key={workspacePath}
        workspacePath={workspacePath}
        active={sheetOpen}
        refreshRevision={searchRefreshRevision}
        onFindInFile={
          selectedComparison === undefined &&
          editor.document?.loaded &&
          !editor.document.loading
            ? () => findInEditorRef.current?.()
            : undefined
        }
        mode={searchMode}
        onModeChange={setSearchMode}
        barHost={searchBarHost}
        onClose={() => setNavigatorView("files")}
        onSelect={(path, line) => {
          workspaceFileTree.setSelectedPath(path);
          setSelectedComparison(undefined);
          setSelectedLine(line);
        }}
      />
    ) : navigatorView === "files" ? (
      <WorkspaceFileTree
        {...workspaceFileTree}
        changes={changesByPath}
        searchQuery=""
        setSelectedPath={selectPath}
      />
    ) : (
      <WorkspaceChangedFiles
        changes={changes}
        isLoading={changesLoading}
        searchQuery=""
        selectedPath={workspaceFileTree.selectedPath}
        selectedComparison={selectedComparison}
        setSelectedPath={selectPath}
        onStage={stageFile}
        onUnstage={unstageFile}
        changingStagePath={changingStagePath}
        commitMessage={commitMessage}
        onCommitMessageChange={setCommitMessage}
        onStageAll={stageAllFiles}
        stagingAll={stagingAll}
        onCommit={commitChanges}
        committing={committing}
        validWorkspace={workspaceFileTree.validWorkspace}
      />
    );

  const selectedFileView =
    selectedComparison === undefined ? (
      <WorkspaceEditor
        key={`${workspacePath}:${workspaceFileTree.selectedPath}`}
        reloadRef={reloadEditorRef}
        saveRef={saveEditorRef}
        findRef={findInEditorRef}
        controller={editor}
        toolbarHost={toolbarHost}
        selectedLine={selectedLine}
        onSaved={() => {
          void refreshChanges();
          void workspaceFileTree.refresh();
        }}
      />
    ) : (
      <WorkspaceDiffViewer
        selectedPath={workspaceFileTree.selectedPath}
        comparison={selectedComparison}
        selectedLine={selectedLine}
        workspacePath={workspacePath}
        setDiff={setDiff}
        diff={diff}
        refreshRevision={searchRefreshRevision}
        quietRevision={diffRevision}
        expanded={diffExpanded}
      />
    );

  return (
    <Sheet open={sheetOpen} onOpenChange={setSheetOpen} modal={false}>
      {/* Keep resize drags from being treated as outside clicks by the sheet. */}
      {(!docked || sheetOpen) && (
        <SheetContent
          data-workspace-panel
          docked={docked}
          side="right"
          resizable={!maximized && !isMobile}
          style={maximized ? { width: "100%" } : undefined}
          onPointerDownOutside={(event) => event.preventDefault()}
          className={cn(
            "min-w-[min(24rem,100%)]",
            "max-md:!w-[calc(100vw-1px)] max-md:!max-w-none max-md:!min-w-0",
            maximized
              ? "w-full max-w-none!"
              : pinned
                ? workspaceFileTree.selectedPath
                  ? "w-[50%] max-w-[60%]!"
                  : "w-96 max-w-[60%]!"
                : workspaceFileTree.selectedPath
                  ? "data-[side=right]:w-160 max-w-[80vw]!"
                  : "data-[side=right]:w-96 max-w-[80vw]!",
          )}
          showCloseButton={false}
        >
          <SheetHeader className="relative flex-row items-center gap-2 px-3 py-1 select-none [&_button]:h-6 [&_button]:min-w-6 [&_button_svg]:size-3.5">
            {navigatorView === "search" ? (
              <div
                ref={setSearchBarHost}
                className="flex min-h-6 min-w-0 flex-1 items-center"
              />
            ) : (
              <>
                {isMobile && workspaceFileTree.selectedPath && (
                  <Button
                    variant="ghost"
                    size="icon-sm"
                    className="shrink-0"
                    aria-label="Back to files"
                    title="Back to files"
                    onClick={() => workspaceFileTree.setSelectedPath(undefined)}
                  >
                    <ArrowLeft className="size-3.5" />
                  </Button>
                )}
                <PanelTitle
                  className={cn(
                    "flex min-w-0 flex-1 flex-row items-center gap-1 overflow-hidden text-xs font-bold",
                    workspaceFileTree.selectedPath && "max-w-[25%]",
                    // On a phone the open file's name takes the whole title row.
                    isMobile && workspaceFileTree.selectedPath && "sr-only",
                  )}
                >
                  <span className="truncate">{dirName || ""}</span>
                  {branchName && (
                    <span
                      className="inline-flex min-w-0 max-w-24 shrink items-center gap-1 rounded bg-muted px-1.5 py-[3.5px] font-mono text-[0.65rem] font-normal text-muted-foreground"
                      title={`Git branch: ${branchName}`}
                    >
                      <GitBranch className="size-3 shrink-0" />
                      <span className="truncate">{branchName}</span>
                    </span>
                  )}
                </PanelTitle>
                {workspaceFileTree.selectedPath && (
                  <div
                    className={cn(
                      "flex min-w-0 flex-1 items-center gap-1",
                      !isMobile && "justify-center",
                    )}
                  >
                    <FileCode2
                      className={cn(
                        "size-3.5 shrink-0 text-muted-foreground",
                        diff?.status === "M" && diff?.comparison === "Unstaged"
                          ? "text-orange-500"
                          : diff?.status === "M" &&
                              diff?.comparison === "Staged"
                            ? "text-green-500"
                            : "",
                      )}
                    />
                    <span
                      className="min-w-0 truncate font-mono text-xs"
                      title={workspaceFileTree.selectedPath}
                    >
                      {/* Phones show just the file name; the path is in the title. */}
                      {(isMobile
                        ? workspaceFileTree.selectedPath.split("/").at(-1)
                        : workspaceFileTree.selectedPath) || ""}
                    </span>
                    {editor.dirtyDocuments.some(
                      (document) =>
                        document.workspace === workspacePath &&
                        document.path === workspaceFileTree.selectedPath,
                    ) && (
                      <span
                        className="size-1.5 shrink-0 rounded-full bg-orange-500"
                        title="Unsaved changes"
                      />
                    )}
                    <WorkspaceToolbarButton
                      disabled={!isGitRepository}
                      label={
                        !isGitRepository
                          ? "Diff requires a Git repository"
                          : selectedComparison === undefined
                            ? "Show unstaged diff"
                            : "Edit working file"
                      }
                      onClick={() =>
                        setSelectedComparison(
                          selectedComparison === undefined
                            ? "unstaged"
                            : undefined,
                        )
                      }
                    >
                      {selectedComparison === undefined ? (
                        <FileDiff className="size-3.5" />
                      ) : (
                        <FilePenLine className="size-3.5" />
                      )}
                    </WorkspaceToolbarButton>
                    {selectedComparison !== undefined && (
                      <Button
                        variant="ghost"
                        size="icon-sm"
                        className="size-6 shrink-0"
                        onClick={() => setDiffExpanded((expanded) => !expanded)}
                        aria-pressed={diffExpanded}
                        aria-label={
                          diffExpanded
                            ? "Collapse unchanged lines"
                            : "Show entire file"
                        }
                        title={
                          diffExpanded
                            ? "Collapse unchanged lines"
                            : "Show entire file"
                        }
                      >
                        {diffExpanded ? (
                          <FoldVertical className="size-3.5" />
                        ) : (
                          <UnfoldVertical className="size-3.5" />
                        )}
                      </Button>
                    )}
                  </div>
                )}
              </>
            )}
            <div className="ml-auto flex shrink-0 items-center gap-0">
              <Button
                variant={navigatorView === "search" ? "secondary" : "ghost"}
                size="icon-sm"
                aria-label="Search workspace"
                title={`Search workspace (${shortcutHint("find-files")} / ${shortcutHint("search-content")})`}
                aria-pressed={navigatorView === "search"}
                onClick={() =>
                  setNavigatorView((view) =>
                    view === "search" ? "files" : "search",
                  )
                }
              >
                <Search className="size-3.5" />
              </Button>
              <Button
                className="gap-1 px-1"
                disabled={!isGitRepository}
                variant={navigatorView === "changes" ? "secondary" : "ghost"}
                size="sm"
                onClick={() =>
                  setNavigatorView((view) =>
                    view === "changes" ? "files" : "changes",
                  )
                }
                aria-pressed={navigatorView === "changes"}
                aria-label={
                  navigatorView === "changes"
                    ? "Show all workspace files"
                    : "Show changed files"
                }
                title={
                  !isGitRepository
                    ? "Git changes require a Git repository"
                    : navigatorView === "changes"
                      ? `Show all files (${shortcutHint("git-changes")})`
                      : `Show changed files (${shortcutHint("git-changes")})`
                }
              >
                <GitCompareArrows className="size-3.5" />
                <span className="font-mono text-[0.65rem] tabular-nums">
                  {changes.length}
                </span>
              </Button>
              <span aria-hidden="true" className="mx-1 h-3 w-px bg-border" />
              {workspaceDrafts.length > 0 && (
                <DropdownMenu>
                  <DropdownMenuTrigger asChild>
                    <Button
                      size="sm"
                      variant="ghost"
                      className="gap-1 px-1"
                      aria-label={`Open unsaved files (${workspaceDrafts.length})`}
                      title={`Unsaved files (${workspaceDrafts.length})`}
                    >
                      <Files className="size-3.5" />
                      <span className="font-mono text-[0.65rem] tabular-nums">
                        {workspaceDrafts.length}
                      </span>
                    </Button>
                  </DropdownMenuTrigger>
                  <DropdownMenuContent
                    align="end"
                    className="w-80 max-w-[80vw]"
                  >
                    <DropdownMenuLabel>Unsaved files</DropdownMenuLabel>
                    {workspaceDrafts.map((document) => (
                      <DropdownMenuItem
                        key={document.path}
                        onSelect={() => {
                          workspaceFileTree.setSelectedPath(document.path);
                          setSelectedComparison(undefined);
                          setSelectedLine(undefined);
                        }}
                      >
                        <span className="size-1.5 shrink-0 rounded-full bg-orange-500" />
                        <span
                          className="truncate font-mono"
                          title={document.path}
                        >
                          {document.path}
                        </span>
                      </DropdownMenuItem>
                    ))}
                  </DropdownMenuContent>
                </DropdownMenu>
              )}
              <div ref={setToolbarHost} className="flex items-center gap-0" />
              <Button
                disabled={
                  !workspaceFileTree.validWorkspace ||
                  workspaceFileTree.isLoading
                }
                onClick={refreshWorkspace}
                size="icon-sm"
                variant="ghost"
                aria-label="Refresh workspace, search, and current file"
                title={`Refresh (${shortcutHint("refresh")})`}
              >
                <RotateCcw
                  className={cn(
                    "size-3.5",
                    // The arrow points anticlockwise, so spin that way too.
                    workspaceFileTree.isLoading &&
                      "animate-spin [animation-direction:reverse]",
                  )}
                />
              </Button>
              {!isMobile && (
                <>
                  <span
                    aria-hidden="true"
                    className="mx-1 h-3 w-px bg-border"
                  />
                  <Button
                    variant={pinned ? "secondary" : "ghost"}
                    size="icon-sm"
                    onClick={() => setPinned((value) => !value)}
                    aria-pressed={pinned}
                    aria-label={
                      pinned ? "Unpin workspace panel" : "Pin workspace panel"
                    }
                    title={`${pinned ? "Unpin workspace panel" : "Pin workspace panel"} (${shortcutHint("pin-workspace")})`}
                  >
                    {pinned ? (
                      <PinOff className="size-3.5" />
                    ) : (
                      <Pin className="size-3.5" />
                    )}
                  </Button>
                  <Button
                    variant="ghost"
                    size="icon-sm"
                    onClick={() => setMaximized((value) => !value)}
                    aria-pressed={maximized}
                    aria-label={
                      maximized
                        ? `Restore workspace panel (${shortcutHint("maximize-workspace")})`
                        : `Maximize workspace panel (${shortcutHint("maximize-workspace")})`
                    }
                    title={
                      maximized
                        ? `Restore workspace panel (${shortcutHint("maximize-workspace")})`
                        : `Maximize workspace panel (${shortcutHint("maximize-workspace")})`
                    }
                  >
                    {maximized ? (
                      <Minimize2 className="size-3.5" />
                    ) : (
                      <Maximize2 className="size-3.5" />
                    )}
                  </Button>
                </>
              )}
              <Button
                variant="ghost"
                size="icon-sm"
                onClick={() => setSheetOpen(false)}
                title={`Close workspace panel (${shortcutHint("close-workspace")})`}
              >
                <XIcon className="size-3.5" />
                <span className="sr-only">Close</span>
              </Button>
            </div>
          </SheetHeader>

          {isMobile ? (
            <div className="flex min-h-0 flex-1 flex-col border-t">
              {/* One view at a time: the file replaces the list; Back returns
                  to the same files, changes, or search results. */}
              {workspaceFileTree.selectedPath ? (
                <div className="min-h-0 flex-1 overflow-hidden">
                  {selectedFileView}
                </div>
              ) : (
                <div className="flex min-h-0 flex-1 flex-col">
                  {navigatorContent}
                </div>
              )}
            </div>
          ) : (
            <ResizablePanelGroup
              orientation="horizontal"
              className="min-h-0 flex-1 border-t"
            >
              <ResizablePanel
                defaultSize="256px"
                minSize="180px"
                maxSize="450px"
                groupResizeBehavior="preserve-pixel-size"
              >
                <div className="flex size-full min-h-0 flex-col">
                  {navigatorContent}
                </div>
              </ResizablePanel>
              <ResizableHandle withHandle />
              {!!workspaceFileTree.selectedPath && (
                <ResizablePanel
                  minSize="0px"
                  className="min-h-0 overflow-hidden"
                >
                  {selectedFileView}
                </ResizablePanel>
              )}
            </ResizablePanelGroup>
          )}
        </SheetContent>
      )}
    </Sheet>
  );
}

const changeKey = (change: WorkspaceChange) =>
  `${change.status}:${change.staged}:${change.unstaged}:${change.path}`;

export default AppSidePanel;
