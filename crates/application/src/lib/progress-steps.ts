import type { DaemonBootstrapStatus } from "@/api";
import type { UpdateProgress } from "@/lib/updates";

/** What a step progress bar shows: the steps, the running one, and how far it is. */
export type StepState = {
  steps: readonly string[];
  current: number;
  fraction?: number;
  failed?: boolean;
};

/** Download progress, only once bytes have actually arrived. */
function downloaded(status: { received: number; total: number }) {
  return status.total > 0 && status.received > 0
    ? status.received / status.total
    : undefined;
}

const daemonUpdate = ["Download", "Verify", "Install", "Restart"] as const;
const appUpdate = ["Download", "Install", "Restart"] as const;

/** Steps of the component being updated; null when there is nothing to show. */
export function updateSteps(progress: UpdateProgress | null): StepState | null {
  if (!progress || progress.component === "complete") return null;
  if (progress.component === "daemon") {
    const status = progress.status;
    switch (status.status) {
      case "downloading":
        return {
          steps: daemonUpdate,
          current: 0,
          fraction: downloaded(status),
        };
      case "verifying":
        return { steps: daemonUpdate, current: 1 };
      case "installing":
        return { steps: daemonUpdate, current: 2 };
      case "restarting":
        return { steps: daemonUpdate, current: 3 };
      case "rollingBack":
        return { steps: daemonUpdate, current: 3, failed: true };
      case "ready":
        return { steps: daemonUpdate, current: daemonUpdate.length };
      case "failed":
        return null;
    }
  }
  const status = progress.status;
  switch (status.status) {
    case "downloading":
      return { steps: appUpdate, current: 0, fraction: downloaded(status) };
    case "installing":
      return { steps: appUpdate, current: 1 };
    case "restarting":
      return { steps: appUpdate, current: 2 };
    case "failed":
      return null;
  }
}

/**
 * Which kind of daemon setup is under way. A plain start after "checking" is
 * not an installation and shows no steps; "starting" after verifying or
 * installing is the last step of one.
 */
export type BootstrapFlow = "download" | "install" | null;

export function nextBootstrapFlow(
  flow: BootstrapFlow,
  status: DaemonBootstrapStatus,
): BootstrapFlow {
  switch (status.status) {
    case "downloading":
      return "download";
    case "verifying":
    case "installing":
      return flow ?? "install";
    case "starting":
      return flow;
    default:
      return null;
  }
}

const bootstrapDownload = ["Download", "Verify", "Install", "Start"] as const;
const bootstrapInstall = ["Verify", "Install", "Start"] as const;

export function bootstrapSteps(
  flow: BootstrapFlow,
  status: DaemonBootstrapStatus,
): StepState | null {
  if (!flow) return null;
  const steps = flow === "download" ? bootstrapDownload : bootstrapInstall;
  const offset = flow === "download" ? 0 : 1;
  switch (status.status) {
    case "downloading":
      return { steps, current: 0, fraction: downloaded(status) };
    case "verifying":
      return { steps, current: 1 - offset };
    case "installing":
      return { steps, current: 2 - offset };
    case "starting":
      return { steps, current: 3 - offset };
    default:
      return null;
  }
}
