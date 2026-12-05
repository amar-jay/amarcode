import {
  Brain,
  FileText,
  Globe,
  ListChecks,
  LoaderCircle,
  Pencil,
  Search,
  Terminal,
  Wrench,
} from "lucide-react";
import type { TimelineStep } from "@/lib/message-parsing";

const reasoningActivities = [
  {
    kinds: ["read", "read_file"],
    past: "Read",
    unit: "file",
    live: "Reading files…",
    icon: FileText,
  },
  {
    kinds: ["search", "grep", "list_dir"],
    past: "Ran",
    unit: "search",
    plural: "searches",
    live: "Searching files…",
    icon: Search,
  },
  {
    kinds: ["edit", "search_replace"],
    past: "Made",
    unit: "edit",
    live: "Editing files…",
    icon: Pencil,
  },
  {
    kinds: ["move", "delete"],
    past: "Made",
    unit: "file change",
    live: "Changing files…",
    icon: Pencil,
  },
  {
    kinds: ["execute", "run_terminal_command"],
    past: "Ran",
    unit: "command",
    live: "Running a command…",
    icon: Terminal,
  },
  {
    kinds: ["fetch"],
    past: "Fetched",
    unit: "resource",
    live: "Fetching a resource…",
    icon: Globe,
  },
  {
    kinds: [],
    past: "Used",
    unit: "tool",
    live: "Using a tool…",
    icon: Wrench,
  },
];

export function summarizeReasoning(steps: TimelineStep[], running: boolean) {
  const activityFor = (kind: string) =>
    reasoningActivities.find((activity) => activity.kinds.includes(kind)) ??
    reasoningActivities[reasoningActivities.length - 1];
  const isThought = (step: TimelineStep) =>
    step.kind === "thinking" || step.kind === "think";
  if (running) {
    const active = steps.findLast((step) => step.status === "active");
    const current = active ?? steps.at(-1);
    return {
      label:
        current && !isThought(current) && active
          ? activityFor(current.kind).live
          : current && !isThought(current)
            ? "Working…"
            : "Reasoning…",
      icon: LoaderCircle,
    };
  }
  const counts = new Map<(typeof reasoningActivities)[number], number>();
  for (const step of steps) {
    if (isThought(step)) continue;
    const activity = activityFor(step.kind);
    counts.set(activity, (counts.get(activity) ?? 0) + 1);
  }
  if (counts.size === 0) {
    const firstLine = steps.at(-1)?.label.trim().split("\n", 1)[0];
    const heading = firstLine?.match(/^#{1,6}\s+(.+)$|^\*\*(.+)\*\*$/);
    const title = (heading?.[1] ?? heading?.[2])?.trim();
    return {
      label: title && title.length <= 80 ? title : "Reasoning",
      icon: Brain,
    };
  }
  const groups = [...counts];
  const label = groups
    .slice(0, 2)
    .map(
      ([activity, count]) =>
        `${activity.past} ${count} ${count === 1 ? activity.unit : (activity.plural ?? `${activity.unit}s`)}`,
    )
    .join(" · ");
  return {
    label: groups.length > 2 ? `${label} · +${groups.length - 2} more` : label,
    icon: groups.length === 1 ? groups[0][0].icon : ListChecks,
  };
}
