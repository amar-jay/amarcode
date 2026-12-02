import { useState } from "react";
import { useAtomValue } from "jotai";
import {
  ArrowDownLeft,
  ArrowUpRight,
  Ban,
  ChevronRight,
  CircleAlert,
  CircleDashed,
  CircleX,
  LoaderCircle,
  Square,
  Users,
  Wrench,
} from "lucide-react";
import type { SubagentSession } from "@/types";
import {
  subagentTranscriptsAtom,
  type SubagentTranscriptItem,
} from "@/state/subagents";
import { cn } from "@/lib/utils";
import { notify } from "@/lib/notify";
import { TooltipButton } from "./ui/tooltip-button";

type Status = {
  label: string;
  icon: typeof LoaderCircle;
  className?: string;
};

/**
 * ACP states: `running`, `requires_action`, `idle` (with a stop reason) or
 * `unknown`. A missing state is unconfirmed, never idle or running.
 */
function subagentStatus(subagent: SubagentSession): Status {
  switch (subagent.state) {
    case "running":
      return {
        label: "Working",
        icon: LoaderCircle,
        className: "animate-spin text-primary",
      };
    case "requires_action":
      return {
        label: "Needs your input",
        icon: CircleAlert,
        className: "text-amber-500",
      };
    case "idle":
      if (subagent.stop_reason === "cancelled")
        return {
          label: "Stopped",
          icon: Ban,
          className: "text-muted-foreground",
        };
      if (subagent.stop_reason === "error" || subagent.error)
        return {
          label: "Failed",
          icon: CircleX,
          className: "text-destructive",
        };
      return {
        label: "Idle",
        icon: CircleDashed,
        className: "text-muted-foreground",
      };
    default:
      return {
        label: "Status unknown",
        icon: CircleDashed,
        className: "text-muted-foreground",
      };
  }
}

const errorMessage = (subagent: SubagentSession) => {
  const error = subagent.error;
  if (error && typeof error === "object" && !Array.isArray(error))
    return typeof error.message === "string" ? error.message : null;
  return typeof error === "string" ? error : null;
};

function latestActivity(items: SubagentTranscriptItem[] | undefined) {
  const item = items?.at(-1);
  if (!item) return null;
  if (item.kind === "tool") return item.title;
  return item.text.trim().split("\n").at(-1) ?? null;
}

function Transcript({ items }: { items: SubagentTranscriptItem[] }) {
  if (!items.length)
    return (
      <p className="px-3 py-2 text-muted-foreground">
        No activity seen yet. Activity from before this chat was opened isn't
        shown.
      </p>
    );
  return (
    <ol className="max-h-64 space-y-1.5 overflow-y-auto px-3 py-2">
      {items.map((item) => (
        <li key={`${item.kind}-${item.id}`} className="flex min-w-0 gap-2">
          {item.kind === "tool" ? (
            <>
              <Wrench className="mt-0.5 size-3 shrink-0 text-muted-foreground" />
              <span className="min-w-0 flex-1 truncate">{item.title}</span>
              <span className="shrink-0 text-[10px] text-muted-foreground">
                {item.status.replace("_", " ")}
              </span>
            </>
          ) : item.kind === "message" ? (
            <>
              {item.direction === "to" ? (
                <ArrowUpRight className="mt-0.5 size-3 shrink-0 text-muted-foreground" />
              ) : (
                <ArrowDownLeft className="mt-0.5 size-3 shrink-0 text-muted-foreground" />
              )}
              <p className="min-w-0 flex-1 whitespace-pre-wrap break-words text-muted-foreground">
                <span className="font-medium text-foreground">
                  {item.direction === "to"
                    ? "To subagent: "
                    : item.direction === "from"
                      ? "From subagent: "
                      : "Between sessions: "}
                </span>
                {item.text}
              </p>
            </>
          ) : (
            <p className="min-w-0 flex-1 whitespace-pre-wrap break-words pl-5">
              {item.text}
            </p>
          )}
        </li>
      ))}
    </ol>
  );
}

function SubagentRow({
  chatId,
  subagent,
  items,
  onCancel,
}: {
  chatId: string;
  subagent: SubagentSession;
  items: SubagentTranscriptItem[] | undefined;
  onCancel: (chatId: string, sessionId: string) => Promise<unknown>;
}) {
  const [open, setOpen] = useState(false);
  const [stopping, setStopping] = useState(false);
  const status = subagentStatus(subagent);
  const Icon = status.icon;
  const title = subagent.title?.trim() || "Subagent";
  const active =
    subagent.state === "running" || subagent.state === "requires_action";
  const detail =
    errorMessage(subagent) ?? latestActivity(items) ?? subagent.description;

  return (
    <li className="border-b border-border/40 last:border-b-0">
      <div className="flex items-center gap-2 px-3 py-1.5">
        <button
          type="button"
          aria-expanded={open}
          onClick={() => setOpen((value) => !value)}
          className="flex min-w-0 flex-1 items-center gap-2 text-left"
          title={subagent.description ?? undefined}
        >
          <ChevronRight
            className={cn(
              "size-3 shrink-0 text-muted-foreground transition-transform",
              open && "rotate-90",
            )}
          />
          <Icon
            className={cn("size-3.5 shrink-0", status.className)}
            aria-label={status.label}
          />
          <span className="shrink-0 font-medium">{title}</span>
          {detail && (
            <span className="min-w-0 truncate text-muted-foreground">
              {detail}
            </span>
          )}
        </button>
        {subagent.can_cancel && active && (
          <TooltipButton
            type="button"
            size="icon-sm"
            variant="ghost"
            title={`Stop ${title}`}
            aria-label={`Stop ${title}`}
            disabled={stopping}
            onClick={() => {
              setStopping(true);
              onCancel(chatId, subagent.session_id)
                .catch((cause: unknown) =>
                  notify(`Couldn't stop ${title}: ${String(cause)}`, "error"),
                )
                .finally(() => setStopping(false));
            }}
          >
            {stopping ? (
              <LoaderCircle className="size-3 animate-spin" />
            ) : (
              <Square className="size-3" />
            )}
          </TooltipButton>
        )}
      </div>
      {open && (
        <div className="border-t border-border/40 bg-background/40">
          {subagent.description && (
            <p className="px-3 pt-2 text-muted-foreground">
              {subagent.description}
            </p>
          )}
          <Transcript items={items ?? []} />
        </div>
      )}
    </li>
  );
}

/** The ACP subagents working for this chat's agent, above the prompt box. */
export function SubagentsPanel({
  chatId,
  runId,
  subagents,
  onCancel,
}: {
  chatId: string;
  runId: string | null;
  subagents: SubagentSession[];
  onCancel: (chatId: string, sessionId: string) => Promise<unknown>;
}) {
  const transcripts = useAtomValue(subagentTranscriptsAtom);
  const [collapsed, setCollapsed] = useState(false);
  if (!subagents.length) return null;
  const bySession =
    transcripts?.chatId === chatId && transcripts.runId === runId
      ? transcripts.bySession
      : {};
  const working = subagents.filter(
    (subagent) =>
      subagent.state === "running" || subagent.state === "requires_action",
  ).length;

  return (
    <section
      aria-label="Subagents"
      className="mb-2 overflow-hidden rounded-lg border border-border bg-muted/20 text-xs"
    >
      <button
        type="button"
        aria-expanded={!collapsed}
        onClick={() => setCollapsed((value) => !value)}
        className="flex w-full items-center gap-2 px-3 py-1.5 text-left text-muted-foreground"
      >
        <Users className="size-3.5" />
        <span aria-live="polite">
          {subagents.length} subagent{subagents.length === 1 ? "" : "s"}
          {working > 0 && ` · ${working} working`}
        </span>
        <ChevronRight
          className={cn(
            "ml-auto size-3 transition-transform",
            !collapsed && "rotate-90",
          )}
        />
      </button>
      {!collapsed && (
        <ol className="max-h-80 overflow-y-auto border-t border-border/60">
          {subagents.map((subagent) => (
            <SubagentRow
              key={subagent.session_id}
              chatId={chatId}
              subagent={subagent}
              items={bySession[subagent.session_id]}
              onCancel={onCancel}
            />
          ))}
        </ol>
      )}
    </section>
  );
}
