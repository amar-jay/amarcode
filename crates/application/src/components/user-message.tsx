import {
  splitLeadingWarning,
  assistantMessageTone,
  cleanThinking,
  ChatBlock,
  groupChatBlocks,
  mergeCompletedReasoning,
} from "@/lib/message-parsing";
import { summarizeReasoning } from "@/lib/reasoning-summary";
import { memo, useCallback, useMemo, useRef, useState } from "react";
import { daemonApi } from "@/api";
import { notify } from "@/lib/notify";
import { LoaderCircle, AlertTriangle, CircleX } from "lucide-react";
import {
  ChainOfThought,
  ChainOfThoughtHeader,
  ChainOfThoughtContent,
  ChainOfThoughtStep,
} from "./ai-elements/chain-of-thought";
import {
  Message,
  MessageContent,
  MessageResponse,
} from "./ai-elements/message";
import { Shimmer } from "./ai-elements/shimmer";
import { AttachedFiles, AttachedImages } from "./attached-image";
import { DiffArtifactCard } from "./diff-artifact-card";
import { ModelHandoff } from "./model-handoff";
import { StreamingCaret } from "./streaming-caret";
import { TerminalArtifactCard } from "./terminal-artifact-card";

const messageTimeFormatter = new Intl.DateTimeFormat(undefined, {
  hour: "numeric",
  minute: "2-digit",
});

function formatDuration(start: string, end: string): string {
  const milliseconds = Math.max(
    0,
    new Date(end).getTime() - new Date(start).getTime(),
  );
  const seconds = Math.round(milliseconds / 1000);
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  const remainder = seconds % 60;
  return remainder ? `${minutes}m ${remainder}s` : `${minutes}m`;
}

function reasoningLabel(
  text: string,
  kind: string,
  verbose: boolean,
): React.ReactNode {
  const display = verbose ? text : `${text.slice(0, 320)}…`;
  const toolTitle =
    verbose || text.length <= 320 ? text : `${text.slice(0, 320)}…`;
  const normalizedKind = kind.trim().replaceAll("_", " ").toLowerCase();
  const normalizedTitle = text.trim().replaceAll("_", " ").toLowerCase();
  const showToolTitle =
    kind !== "execute" &&
    kind !== "thinking" &&
    normalizedTitle !== normalizedKind;
  return (
    <div className="whitespace-pre-wrap space-x-2 space-y-2 mt-1">
      {kind && <span className="font-bold">{kind.replaceAll("_", " ")}</span>}
      {showToolTitle && (
        <>
          <br />
          <span className="text-xs font-mono">{toolTitle}</span>
        </>
      )}
      {kind === "execute" && verbose && (
        <>
          <br />
          <code className="font-mono">{display}</code>
        </>
      )}
      {kind === "thinking" && (
        <>
          <br />
          <code className="ml-1 text-xs">{cleanThinking(display)}</code>
        </>
      )}
    </div>
  );
}
function AssistantText({
  content,
  streaming,
}: {
  content: string;
  streaming: boolean;
}) {
  const warning = splitLeadingWarning(content);
  const response = warning?.response ?? content;
  const tone = assistantMessageTone(response);
  return (
    <>
      {warning && (
        <div className="flex gap-2 rounded-md py-2 text-xs text-amber-700 dark:text-amber-300">
          <AlertTriangle className="mt-0.5 size-4 shrink-0" />
          <MessageResponse>{warning.warning}</MessageResponse>
        </div>
      )}
      {tone ? (
        <div
          className={
            tone === "error"
              ? "flex gap-2 rounded-md px-3 py-2 text-xs text-destructive"
              : "flex gap-2 rounded-md py-2 text-xs text-amber-700 dark:text-amber-300"
          }
        >
          {tone === "error" ? (
            <CircleX className="mt-0.5 size-4 shrink-0" />
          ) : (
            <AlertTriangle className="mt-0.5 size-4 shrink-0" />
          )}
          <MessageResponse>{response}</MessageResponse>
        </div>
      ) : (
        <div>
          <MessageResponse>{response}</MessageResponse>
          {streaming && <StreamingCaret />}
        </div>
      )}
    </>
  );
}

export const UserMessage = memo(function UserMessage({
  block,
  verboseReasoning,
  waitingLabel,
  agentNames,
}: {
  block: ChatBlock;
  verboseReasoning: boolean;
  waitingLabel: string;
  agentNames: Map<string, string>;
}) {
  const [reasoningOpen, setReasoningOpen] = useState<Record<string, boolean>>(
    {},
  );
  const [detailedBlock, setDetailedBlock] = useState<ChatBlock | null>(null);
  const detailRequest = useRef<Promise<void> | null>(null);

  // Deferred details enrich content, but liveness always comes from live state.
  const displayedBlock =
    detailedBlock?.kind === "assistant" && block.kind === "assistant"
      ? {
          ...detailedBlock,
          streaming: block.streaming,
          status: block.status,
          startedAt: block.startedAt,
          completedAt: block.completedAt,
        }
      : block;
  const hasDeferredParts = useMemo(
    () =>
      block.kind === "assistant" &&
      block.items.some((item) =>
        item.parts.some(
          (part) =>
            part.kind === "tool_call" &&
            part.content_json.includes('"_deferred":true'),
        ),
      ),
    [block],
  );
  const loadDetails = useCallback((): Promise<void> => {
    if (block.kind !== "assistant" || !hasDeferredParts || detailedBlock) {
      return Promise.resolve();
    }
    if (detailRequest.current) return detailRequest.current;
    const request = daemonApi
      .getMessageParts(block.items.map((item) => item.message.id))
      .then((parts) => {
        const byMessage = new Map<string, typeof parts>();
        for (const part of parts) {
          const current = byMessage.get(part.message_id) ?? [];
          current.push(part);
          byMessage.set(part.message_id, current);
        }
        const items = block.items.map((item) => ({
          ...item,
          parts: byMessage.get(item.message.id) ?? [],
        }));
        const detailed = groupChatBlocks(
          items,
          block.streaming,
          verboseReasoning,
        ).find((candidate) => candidate.kind === "assistant");
        if (detailed) setDetailedBlock(detailed);
      })
      .catch((cause: unknown) => {
        notify(
          cause instanceof Error
            ? cause.message
            : "Could not load reasoning details.",
          "error",
        );
        throw cause;
      })
      .finally(() => {
        detailRequest.current = null;
      });
    detailRequest.current = request;
    return request;
  }, [block, detailedBlock, hasDeferredParts, verboseReasoning]);

  if (displayedBlock.kind === "user") {
    const { message } = displayedBlock.item;
    return (
      <Message from="user" key={block.key} className="space-between">
        <MessageContent className="w-full">
          {message.content && (
            <p className="whitespace-pre-wrap">
              <span className="mr-2 select-none text-muted-foreground">
                &gt;
              </span>
              {message.content}
            </p>
          )}
          <AttachedImages item={displayedBlock.item} />
          <AttachedFiles item={displayedBlock.item} />
        </MessageContent>
      </Message>
    );
  }

  const visibleEntries = mergeCompletedReasoning(
    displayedBlock.entries.filter(
      (entry) => verboseReasoning || entry.kind !== "terminal",
    ),
    displayedBlock.streaming,
  );
  const hasVisibleContent = visibleEntries.some(
    (entry) => entry.kind === "text" && entry.content.trim(),
  );
  const interruption =
    displayedBlock.status === "failed"
      ? "Response failed before completion."
      : displayedBlock.status === "interrupted"
        ? "Response was interrupted before completion."
        : null;

  return (
    <Message from="assistant" key={block.key} className="space-between">
      <MessageContent className="w-full space-y-2">
        {visibleEntries.map((entry, index) => {
          const running =
            displayedBlock.streaming && index === visibleEntries.length - 1;
          const summary =
            entry.kind === "reasoning"
              ? summarizeReasoning(entry.steps, running)
              : null;
          return (
            <div key={entry.key}>
              {entry.kind === "reasoning" && summary && (
                <ChainOfThought
                  open={
                    reasoningOpen[entry.key] ??
                    (displayedBlock.streaming &&
                      index === visibleEntries.length - 1)
                  }
                  defaultOpen={false}
                  onOpenChange={(open) => {
                    setReasoningOpen((current) => ({
                      ...current,
                      [entry.key]: open,
                    }));
                    if (open) void loadDetails().catch(() => {});
                  }}
                  className="space-y-0"
                >
                  <ChainOfThoughtHeader
                    className="py-1"
                    icon={summary.icon}
                    busy={running}
                  >
                    {summary.label}
                  </ChainOfThoughtHeader>
                  <ChainOfThoughtContent className="mt-0 space-y-1">
                    {entry.steps.map((step, stepIndex) => (
                      <ChainOfThoughtStep
                        key={step.key}
                        icon={step.icon}
                        kind={step.kind}
                        label={reasoningLabel(
                          step.label,
                          step.kind,
                          verboseReasoning,
                        )}
                        description={step.description}
                        status={
                          displayedBlock.streaming &&
                          index === visibleEntries.length - 1 &&
                          stepIndex === entry.steps.length - 1
                            ? "active"
                            : "complete"
                        }
                      />
                    ))}
                  </ChainOfThoughtContent>
                </ChainOfThought>
              )}
              {entry.kind === "handoff" && <ModelHandoff model={entry.model} />}
              {entry.kind === "diff" && (
                <DiffArtifactCard
                  artifact={entry.artifact}
                  onExpand={loadDetails}
                />
              )}
              {entry.kind === "terminal" && (
                <TerminalArtifactCard
                  terminal={entry.terminal}
                  onExpand={loadDetails}
                />
              )}
              {entry.kind === "text" && (
                <AssistantText
                  content={entry.content}
                  streaming={
                    displayedBlock.streaming &&
                    index === visibleEntries.length - 1
                  }
                />
              )}
            </div>
          );
        })}
        {!hasVisibleContent && displayedBlock.streaming && (
          <div className="mt-1 flex items-center gap-2 text-sm text-muted-foreground">
            <LoaderCircle className="size-3.5 shrink-0 animate-spin" />
            <Shimmer
              className="text-sm"
              duration={1.4}
            >{`${waitingLabel}…`}</Shimmer>
          </div>
        )}
        {interruption && (
          <div className="flex items-center gap-2 text-xs text-destructive">
            <CircleX className="size-3.5 shrink-0" />
            <span>{interruption}</span>
          </div>
        )}
        {!displayedBlock.streaming && (
          <footer
            className="flex items-center gap-1.5 pt-1 font-mono text-[0.65rem] text-muted-foreground/70"
            title={new Date(displayedBlock.completedAt).toLocaleString()}
          >
            <time dateTime={displayedBlock.completedAt}>
              {messageTimeFormatter.format(
                new Date(displayedBlock.completedAt),
              )}
            </time>
            <span aria-hidden="true">·</span>
            <span>
              {formatDuration(
                displayedBlock.startedAt,
                displayedBlock.completedAt,
              )}
            </span>
            <span aria-hidden="true">·</span>
            <span>
              {(displayedBlock.agentId &&
                agentNames.get(displayedBlock.agentId)) ??
                displayedBlock.agentId ??
                "Unknown ACP"}
            </span>
            {displayedBlock.model && (
              <>
                <span aria-hidden="true">·</span>
                <span className="min-w-0 truncate">{displayedBlock.model}</span>
              </>
            )}
          </footer>
        )}
      </MessageContent>
    </Message>
  );
});
