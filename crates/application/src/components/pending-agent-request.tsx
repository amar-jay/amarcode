import { useEffect, useMemo, useState } from "react";
import {
  ChevronDown,
  LoaderCircle,
  MessageCircleQuestion,
  ShieldAlert,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Input } from "@/components/ui/input";
import { cn } from "@/lib/utils";
import { notifyAttention } from "@/lib/notify";
import { exactCommand } from "@/lib/command-display";
import type { JsonValue } from "@/types";

export type PendingAgentRequest = {
  kind: "approval" | "input";
  requestId: string;
  details: JsonValue;
};

type Choice = { label: string; value: JsonValue };

type PermissionOption = {
  optionId: string;
  name: string;
  kind: string;
};

type ActionSummary = {
  title: string;
  command?: string;
  cwd?: string;
  path?: string;
};

type InputRequestPresentation = {
  message: string;
  field?: {
    key: string;
    label: string;
    description?: string;
    choices: Choice[];
  };
};

function asRecord(value: unknown): Record<string, unknown> | null {
  if (typeof value !== "object" || value === null || Array.isArray(value))
    return null;
  return value as Record<string, unknown>;
}

function inputRequestPresentation(
  details: JsonValue,
): InputRequestPresentation {
  const record = asRecord(details);
  if (!record) {
    return { message: "The agent needs one detail before it can continue." };
  }

  const message =
    typeof record.message === "string" && record.message.trim()
      ? record.message
      : "The agent needs one detail before it can continue.";

  const schema = asRecord(record.requestedSchema);
  const properties = schema ? asRecord(schema.properties) : null;
  if (!properties) return { message };

  const key = Object.keys(properties)[0];
  const field = key ? asRecord(properties[key]) : null;
  if (!key || !field) return { message };

  const enumChoices = Array.isArray(field.enum)
    ? field.enum
        .filter((value): value is string | number | boolean =>
          ["string", "number", "boolean"].includes(typeof value),
        )
        .map((value) => ({ label: String(value), value }))
    : [];

  const alternatives = [field.oneOf, field.anyOf].find(Array.isArray) as
    unknown[] | undefined;
  const choices =
    enumChoices.length > 0
      ? enumChoices
      : (alternatives ?? []).flatMap((option): Choice[] => {
          const choice = asRecord(option);
          if (!choice) return [];
          const value = choice.const;
          return ["string", "number", "boolean"].includes(typeof value)
            ? [
                {
                  label:
                    typeof choice.title === "string"
                      ? choice.title
                      : String(value),
                  value: value as JsonValue,
                },
              ]
            : [];
        });

  return {
    message,
    field: {
      key,
      label:
        typeof field.title === "string" && field.title.trim()
          ? field.title
          : key.replace(/[_-]+/g, " "),
      description:
        typeof field.description === "string" && field.description.trim()
          ? field.description
          : undefined,
      choices,
    },
  };
}

function actionSummary(details: JsonValue): ActionSummary | null {
  const record = asRecord(details);
  if (!record) return null;

  const tool = asRecord(record.toolCall) ?? record;
  const title =
    [tool.title, tool.name, record.message, record.title].find(
      (value): value is string =>
        typeof value === "string" && Boolean(value.trim()),
    ) ?? "Agent action";

  const rawInput =
    asRecord(tool.rawInput) ??
    asRecord(tool.input) ??
    asRecord(record.rawInput);
  const rawCommand =
    (rawInput && typeof rawInput.command === "string" && rawInput.command) ||
    (typeof tool.command === "string" && tool.command) ||
    undefined;
  const command = rawCommand
    ? exactCommand(rawCommand, rawInput?.args)
    : undefined;
  const cwd =
    (rawInput && typeof rawInput.cwd === "string" && rawInput.cwd) ||
    (typeof tool.cwd === "string" && tool.cwd) ||
    undefined;

  let path: string | undefined;
  const locations = Array.isArray(tool.locations) ? tool.locations : [];
  for (const location of locations) {
    const loc = asRecord(location);
    if (loc && typeof loc.path === "string") {
      path = loc.path;
      break;
    }
  }
  if (!path && typeof tool.path === "string") path = tool.path;

  return { title, command, cwd, path };
}

function permissionOptions(details: JsonValue): PermissionOption[] {
  const record = asRecord(details);
  if (!record || !Array.isArray(record.options)) return [];
  return record.options.flatMap((option): PermissionOption[] => {
    const item = asRecord(option);
    if (!item) return [];
    const optionId =
      (typeof item.optionId === "string" && item.optionId) ||
      (typeof item.option_id === "string" && item.option_id) ||
      "";
    if (!optionId) return [];
    return [
      {
        optionId,
        name:
          typeof item.name === "string" && item.name.trim()
            ? item.name
            : optionId,
        kind: typeof item.kind === "string" ? item.kind : "",
      },
    ];
  });
}

function selectedPermissionResult(optionId: string): JsonValue {
  return {
    outcome: {
      outcome: "selected",
      optionId,
    },
  };
}

function isRejectKind(kind: string, optionId: string): boolean {
  return kind.startsWith("reject") || /reject|deny|no/i.test(optionId);
}

function isAllowKind(kind: string, optionId: string): boolean {
  return kind.startsWith("allow") || /allow|yes|approve/i.test(optionId);
}

function defaultOptionId(options: PermissionOption[]): string {
  const allowOnce = options.find(
    (option) =>
      option.kind === "allow_once" || /allow[-_]?once/i.test(option.optionId),
  );
  if (allowOnce) return allowOnce.optionId;
  const firstAllow = options.find((option) =>
    isAllowKind(option.kind, option.optionId),
  );
  return firstAllow?.optionId ?? options[0]?.optionId ?? "";
}

/** Whether a key press belongs to a text field rather than to the panel. */
function typingInField(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  return (
    target.isContentEditable ||
    ["INPUT", "TEXTAREA", "SELECT"].includes(target.tagName)
  );
}

/**
 * An agent request shown inline above the prompt input, like other coding
 * agents do, instead of a modal: the conversation stays readable and
 * scrollable, and the prompt input stays usable, while the agent waits.
 * Permission options answer in one click, or with their number key when no
 * text field has focus.
 */
export function PendingAgentRequestCard({
  chatId,
  request,
  requester,
  onRespond,
}: {
  chatId?: string;
  request: PendingAgentRequest;
  /** Set when an ACP subagent, not the chat's agent, is asking. */
  requester?: string;
  onRespond: (result: JsonValue) => Promise<void>;
}) {
  const isApproval = request.kind === "approval";
  const presentation = useMemo(
    () => (isApproval ? null : inputRequestPresentation(request.details)),
    [isApproval, request.details],
  );
  const options = useMemo(
    () => (isApproval ? permissionOptions(request.details) : []),
    [isApproval, request.details],
  );
  const action = useMemo(
    () => (isApproval ? actionSummary(request.details) : null),
    [isApproval, request.details],
  );
  useEffect(() => {
    const title = isApproval ? "Permission required" : "Input needed";
    const body = isApproval
      ? (action?.command ??
        action?.path ??
        action?.title ??
        "Amarcode is waiting for your approval.")
      : (presentation?.message ?? "Amarcode is waiting for your response.");
    notifyAttention(`agent-request:${request.requestId}`, title, body, chatId);
  }, [action, chatId, isApproval, presentation, request.requestId]);

  const orderedOptions = useMemo(() => {
    if (options.length === 0) {
      return [
        { optionId: "allow-once", name: "Allow once", kind: "allow_once" },
        { optionId: "reject-once", name: "Reject", kind: "reject_once" },
      ] satisfies PermissionOption[];
    }
    return [...options].sort((left, right) => {
      // The default (allow once) first, so key 1 is the least permissive
      // approval; reject options last.
      const rank = (option: PermissionOption) => {
        if (isRejectKind(option.kind, option.optionId)) return 3;
        if (
          option.kind === "allow_once" ||
          /allow[-_]?once/i.test(option.optionId)
        )
          return 0;
        if (isAllowKind(option.kind, option.optionId)) return 1;
        return 2;
      };
      return rank(left) - rank(right);
    });
  }, [options]);
  const primaryOptionId = defaultOptionId(orderedOptions);
  const actions = orderedOptions.flatMap((option) => {
    const kind = option.kind;
    const onceKind =
      kind === "allow_always"
        ? "allow_once"
        : kind === "reject_always"
          ? "reject_once"
          : null;
    if (onceKind && orderedOptions.some((other) => other.kind === onceKind))
      return [];
    const alwaysKind =
      kind === "allow_once"
        ? "allow_always"
        : kind === "reject_once"
          ? "reject_always"
          : null;
    return [
      {
        option,
        alternatives: alwaysKind
          ? orderedOptions.filter((other) => other.kind === alwaysKind)
          : [],
      },
    ];
  });

  const [answer, setAnswer] = useState("");
  // The option or choice being sent, so only its button shows progress.
  const [sending, setSending] = useState<string | null>(null);

  const submit = async (key: string, result: JsonValue) => {
    if (sending !== null) return;
    setSending(key);
    try {
      await onRespond(result);
    } finally {
      setSending(null);
    }
  };

  const field = presentation?.field;
  const choices = field?.choices ?? [];
  const answerFor = (value: JsonValue) => ({
    action: "accept",
    content: field ? { [field.key]: value } : { answer: value },
  });

  // Number keys pick an option or choice, unless the user is typing.
  const shortcuts = isApproval
    ? actions.map(
        ({ option }) =>
          () =>
            void submit(
              option.optionId,
              selectedPermissionResult(option.optionId),
            ),
      )
    : choices.map(
        (item, index) => () =>
          void submit(`choice-${index}`, answerFor(item.value)),
      );
  useEffect(() => {
    if (shortcuts.length === 0 || shortcuts.length > 9) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (
        event.defaultPrevented ||
        event.metaKey ||
        event.ctrlKey ||
        event.altKey ||
        typingInField(event.target)
      )
        return;
      const index = Number(event.key) - 1;
      if (Number.isInteger(index) && shortcuts[index]) {
        event.preventDefault();
        shortcuts[index]();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  });

  const Icon = isApproval ? ShieldAlert : MessageCircleQuestion;
  const optionButton = (
    key: string,
    label: string,
    index: number,
    tone: "preferred" | "reject" | "neutral",
    onClick: () => void,
    split = false,
  ) => (
    <Button
      key={key}
      type="button"
      size="sm"
      variant={tone === "preferred" ? "secondary" : "outline"}
      disabled={sending !== null}
      onClick={onClick}
      className={cn(
        "h-7 max-w-full gap-1.5 text-xs",
        split && "rounded-r-none",
        tone === "reject" &&
          "text-destructive hover:bg-destructive/10 hover:text-destructive",
      )}
    >
      {sending === key ||
      (split &&
        actions.some(
          ({ option, alternatives }) =>
            option.optionId === key &&
            alternatives.some((item) => item.optionId === sending),
        )) ? (
        <LoaderCircle className="size-3 animate-spin" />
      ) : (
        shortcuts.length <= 9 && (
          <kbd className="font-mono text-[10px] opacity-60">{index + 1}</kbd>
        )
      )}
      <span className="truncate">{label}</span>
    </Button>
  );

  return (
    <section
      role="region"
      aria-live="polite"
      aria-label={isApproval ? "Permission required" : "Input needed"}
      className="mb-2 overflow-hidden rounded-lg border border-border bg-muted/20 text-sm"
    >
      <header className="flex items-center gap-2 px-3 pt-2 text-xs font-medium">
        <Icon className="size-3.5 shrink-0 text-muted-foreground" />
        {isApproval ? "Permission required" : "Input needed"}
        <span className="font-normal text-muted-foreground">
          · {requester ? `subagent “${requester}”` : "the agent"} is waiting
        </span>
      </header>

      <div className="space-y-2 px-3 py-2">
        {isApproval ? (
          (action?.command || action?.path || action?.title) && (
            <div className="rounded-md border border-border/60 bg-background/40 px-2.5 py-1.5">
              {action?.command ? (
                <pre className="max-h-32 overflow-auto font-mono text-xs leading-relaxed whitespace-pre-wrap break-all">
                  {action.command}
                </pre>
              ) : (
                <p className="text-xs break-all">
                  {action?.path ?? action?.title}
                </p>
              )}
              {action?.command && action.title !== action.command && (
                <p className="mt-0.5 truncate text-[0.7rem] text-muted-foreground">
                  {action.title}
                </p>
              )}
              {action?.cwd && (
                <p className="truncate font-mono text-[0.7rem] text-muted-foreground">
                  {action.cwd}
                </p>
              )}
            </div>
          )
        ) : (
          <div className="space-y-1">
            <p className="max-h-32 overflow-auto text-sm whitespace-pre-wrap">
              {presentation?.message}
            </p>
            {field?.label && (
              <p className="text-xs font-medium capitalize">{field.label}</p>
            )}
            {field?.description && (
              <p className="text-xs whitespace-pre-wrap text-muted-foreground">
                {field.description}
              </p>
            )}
          </div>
        )}

        <div className="flex flex-wrap items-center gap-1.5">
          {isApproval ? (
            actions.map(({ option, alternatives }, index) => {
              const label =
                option.kind === "allow_once"
                  ? "Allow"
                  : option.kind === "reject_once"
                    ? "Deny"
                    : option.name;
              const tone = isRejectKind(option.kind, option.optionId)
                ? "reject"
                : option.optionId === primaryOptionId
                  ? "preferred"
                  : "neutral";
              const button = optionButton(
                option.optionId,
                label,
                index,
                tone,
                shortcuts[index],
                alternatives.length > 0,
              );
              if (alternatives.length === 0) return button;
              return (
                <div key={option.optionId} className="inline-flex max-w-full">
                  {button}
                  <DropdownMenu modal={false}>
                    <DropdownMenuTrigger asChild>
                      <Button
                        type="button"
                        size="sm"
                        variant={tone === "preferred" ? "secondary" : "outline"}
                        aria-label={`${label} options`}
                        disabled={sending !== null}
                        className="h-7 shrink-0 rounded-l-none border-l border-l-border px-1.5"
                      >
                        <ChevronDown className="size-3" />
                      </Button>
                    </DropdownMenuTrigger>
                    <DropdownMenuContent align="end" className="w-max max-w-64">
                      {alternatives.map((item) => (
                        <DropdownMenuItem
                          key={item.optionId}
                          disabled={sending !== null}
                          onSelect={() =>
                            void submit(
                              item.optionId,
                              selectedPermissionResult(item.optionId),
                            )
                          }
                        >
                          {alternatives.length === 1
                            ? item.kind === "allow_always"
                              ? "Allow always"
                              : "Deny always"
                            : item.name}
                        </DropdownMenuItem>
                      ))}
                    </DropdownMenuContent>
                  </DropdownMenu>
                </div>
              );
            })
          ) : choices.length > 0 ? (
            choices.map((item, index) =>
              optionButton(
                `choice-${index}`,
                item.label,
                index,
                "neutral",
                shortcuts[index],
              ),
            )
          ) : (
            <form
              className="flex w-full items-center gap-1.5"
              onSubmit={(event) => {
                event.preventDefault();
                const value = answer.trim();
                if (value) void submit("answer", answerFor(value));
              }}
            >
              <Input
                value={answer}
                onChange={(event) => setAnswer(event.target.value)}
                placeholder="Type your answer"
                aria-label={field?.label ?? "Answer"}
                className="h-7 flex-1 bg-background text-xs"
                disabled={sending !== null}
              />
              <Button
                type="submit"
                variant="secondary"
                size="sm"
                className="h-7 text-xs"
                disabled={!answer.trim() || sending !== null}
              >
                {sending === "answer" ? (
                  <LoaderCircle className="size-3 animate-spin" />
                ) : (
                  "Send"
                )}
              </Button>
            </form>
          )}
        </div>
      </div>
    </section>
  );
}
