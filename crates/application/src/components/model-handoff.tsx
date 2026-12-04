import { ArrowRightLeft } from "lucide-react";

/** A system line in the chat marking where another agent or model took over. */
export function ModelHandoff({
  agent,
  model,
}: {
  agent?: string | null;
  model?: string | null;
}) {
  const to = [agent, model].filter(Boolean).join(" · ");
  if (!to) return null;
  return (
    <div
      role="note"
      className="my-2 flex items-center gap-2 text-[11px] text-muted-foreground"
    >
      <span aria-hidden="true" className="h-px flex-1 bg-border" />
      <ArrowRightLeft aria-hidden="true" className="size-3 shrink-0" />
      <span className="min-w-0 truncate">Switched to {to}</span>
      <span aria-hidden="true" className="h-px flex-1 bg-border" />
    </div>
  );
}
