import { useState, useEffect } from "react";
import { daemonApi } from "@/api";
import { DaemonConnectionSettings } from "./daemon-connection-settings";
import { Button } from "@/components/ui/button";
import { Spinner } from "@/components/ui/spinner";
import { StepProgress } from "@/components/step-progress";
import {
  bootstrapSteps,
  nextBootstrapFlow,
  type BootstrapFlow,
} from "@/lib/progress-steps";
import { X } from "lucide-react";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import type { DaemonBootstrapStatus } from "@/api";

type DaemonConnectionDialogProps = {
  status: Exclude<DaemonBootstrapStatus, { status: "ready" }>;
  onRetry: () => void;
  onInstall: () => void;
  onCloseApplication: () => void;
};

export function DaemonConnectionDialog({
  status,
  onRetry,
  onInstall,
  onCloseApplication,
}: DaemonConnectionDialogProps) {
  const [configure, setConfigure] = useState(false);
  const [remote, setRemote] = useState(false);
  useEffect(() => {
    void daemonApi
      .getConnection()
      .then((value) => setRemote(value.remote))
      .catch(() => {});
  }, []);
  // Remembers whether an installation is under way, so its final "starting"
  // shows as the last step rather than as a plain start.
  const [flow, setFlow] = useState<BootstrapFlow>(null);
  const nextFlow = nextBootstrapFlow(flow, status);
  if (nextFlow !== flow) setFlow(nextFlow);
  const steps = bootstrapSteps(nextFlow, status);
  const isError = status.status === "failed";
  const requiresInstall = status.status === "installRequired";
  const waiting = !isError && !requiresInstall;
  const illustration = connectionIllustration(status);
  const title = configure
    ? "Choose a daemon"
    : requiresInstall
      ? "Background service required"
      : status.status === "downloading"
        ? "Downloading daemon..."
        : status.status === "verifying"
          ? "Verifying daemon..."
          : status.status === "installing"
            ? "Installing daemon..."
            : status.status === "starting"
              ? "Starting daemon..."
              : isError
                ? "Connection failed"
                : "Checking daemon...";
  const description = configure
    ? "Use a local service or connect to another host."
    : requiresInstall
      ? "Agents run in a background service that starts when you log in."
      : status.status === "downloading"
        ? "Downloading the daemon for this platform."
        : isError
          ? // The error itself is shown in a toast when the attempt fails.
            remote
            ? "Amarcode couldn't reach the remote daemon."
            : "Amarcode couldn't reach its background service."
          : remote
            ? "Connecting to the remote daemon."
            : "Preparing the local daemon service.";

  return (
    <Dialog open>
      <DialogContent
        showCloseButton={false}
        // Nothing works until the daemon is ready, so the app behind is
        // hidden rather than dimmed under a grey veil.
        overlayClassName="bg-background supports-backdrop-filter:backdrop-blur-none"
        onEscapeKeyDown={(event) => event.preventDefault()}
        // Focusing the corner close button on open draws a stray focus ring.
        onOpenAutoFocus={(event) => event.preventDefault()}
      >
        <button
          type="button"
          aria-label="Close application"
          onClick={onCloseApplication}
          className="absolute top-3 right-3 grid size-7 place-items-center rounded-md text-muted-foreground/70 transition-colors outline-none hover:bg-muted hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/30"
        >
          <X className="size-3.5" />
        </button>
        {!configure && (
          <img
            key={illustration}
            src={illustration}
            alt=""
            className="mx-auto size-28 object-contain dark:invert"
          />
        )}
        <DialogHeader>
          <DialogTitle>{title}</DialogTitle>
          <DialogDescription
            // The daemon's reason or error stays available on hover, after
            // the toast is gone, without lengthening the dialog.
            title={
              configure
                ? undefined
                : status.status === "installRequired"
                  ? status.reason
                  : status.status === "failed"
                    ? status.error
                    : undefined
            }
          >
            {description}
          </DialogDescription>
        </DialogHeader>
        {configure ? (
          <div className="flex flex-col gap-2">
            <DaemonConnectionSettings />
            <Button variant="ghost" onClick={() => setConfigure(false)}>
              Back
            </Button>
          </div>
        ) : (
          <div className="flex flex-col items-center gap-3">
            {/* One row of fixed height in every state, so the dialog keeps
                its size as the daemon moves between them. */}
            <div className="flex h-8 w-full items-center justify-center gap-2">
              {steps ? (
                <StepProgress {...steps} />
              ) : waiting ? (
                <Spinner className="size-4 text-muted-foreground" />
              ) : (
                <>
                  {/* Secondary action first, as in every dialog footer. */}
                  {isError && !remote && (
                    <Button
                      size="lg"
                      variant="outline"
                      className="flex-1"
                      onClick={onInstall}
                    >
                      Repair service
                    </Button>
                  )}
                  <Button
                    size="lg"
                    className="flex-1"
                    onClick={requiresInstall && !remote ? onInstall : onRetry}
                  >
                    {requiresInstall && !remote
                      ? "Install and start service"
                      : "Try again"}
                  </Button>
                </>
              )}
            </div>
            <Button
              variant="ghost"
              size="sm"
              className="text-muted-foreground"
              onClick={() => setConfigure(true)}
            >
              Connection settings
            </Button>
          </div>
        )}
      </DialogContent>
    </Dialog>
  );
}

function connectionIllustration(
  status: Exclude<DaemonBootstrapStatus, { status: "ready" }>,
): string {
  switch (status.status) {
    case "checking":
      return "/illustrations/daemon-checking.png";
    case "installRequired":
      return "/illustrations/daemon-service-required.png";
    case "verifying":
      return "/illustrations/daemon-verifying.png";
    case "downloading":
      return "/illustrations/daemon-downloading.png";
    case "installing":
      return "/illustrations/daemon-installing.png";
    case "starting":
      return "/illustrations/daemon-starting.png";
    case "failed":
      return "/illustrations/daemon-connection-failed.png";
  }
}
