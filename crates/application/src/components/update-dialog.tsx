import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import { Spinner } from "@/components/ui/spinner";
import { StepProgress } from "@/components/step-progress";
import { connectionIdentity } from "@/lib/daemon-connection-form";
import { updateSteps } from "@/lib/progress-steps";
import {
  hasUpdates,
  type UpdatePlan,
  type UpdateProgress,
} from "@/lib/updates";

type Props = {
  open: boolean;
  plan: UpdatePlan | null;
  progress: UpdateProgress | null;
  error: string | null;
  updating: boolean;
  onConfirm: () => void;
  onClose: () => void;
};
export function UpdateDialog({
  open,
  plan,
  progress,
  error,
  updating,
  onConfirm,
  onClose,
}: Props) {
  const complete = progress?.component === "complete" && !error;
  const target = plan?.connection?.remote
    ? (connectionIdentity(plan.connection) ?? "remote host")
    : "this computer";
  const stage =
    progress && progress.component !== "complete"
      ? progress.status.status
      : null;
  const steps = updating && !error ? updateSteps(progress) : null;
  // Versions are not shown: the application is not versioned per build.
  const hasDetails =
    !complete &&
    ((!updating && !error && hasUpdates(plan)) ||
      !!plan?.issues.length ||
      (!!plan?.app?.notes && !updating));
  const illustration = error
    ? "error"
    : stage === "rollingBack"
      ? "rollback"
      : stage === "verifying"
        ? "verifying"
        : stage === "downloading"
          ? "downloading"
          : stage === "installing"
            ? "installing"
            : stage === "restarting" || stage === "ready" || complete
              ? "starting"
              : "update";
  return (
    <AlertDialog
      open={open}
      onOpenChange={(value) => {
        if (!value && !updating) onClose();
      }}
    >
      <AlertDialogContent>
        <div
          aria-hidden
          className="mx-auto flex size-28 items-center justify-center"
        >
          <img
            src={`/illustrations/daemon-${illustration}.png`}
            alt=""
            className="size-full object-contain dark:invert"
          />
        </div>
        <AlertDialogHeader>
          <AlertDialogTitle>
            {error
              ? "Update interrupted"
              : complete
                ? "Amarcode updated"
                : updating
                  ? "Updating Amarcode…"
                  : "Update Amarcode?"}
          </AlertDialogTitle>
          <AlertDialogDescription>
            {error ??
              progressDescription(progress) ??
              "A new version of Amarcode is ready to install."}
          </AlertDialogDescription>
        </AlertDialogHeader>
        {hasDetails && (
          <div className="space-y-3 text-center text-muted-foreground">
            {!updating && !error && (
              <p className="text-balance">{restartNotice(plan, target)}</p>
            )}
            {plan?.issues.map((issue) => (
              <p key={issue}>{issue}</p>
            ))}
            {plan?.app?.notes && !updating && (
              <p className="max-h-32 overflow-y-auto rounded-md bg-muted p-3 text-left whitespace-pre-wrap">
                {plan.app.notes}
              </p>
            )}
          </div>
        )}
        {steps ? (
          <StepProgress {...steps} className="py-1" />
        ) : (
          <AlertDialogFooter>
            {updating ? (
              // A disabled primary button fades to a pale orange bar; a
              // spinner covers the moment before the first progress report.
              <Spinner className="mx-auto size-4 text-muted-foreground" />
            ) : complete ? (
              <Button onClick={onClose}>Done</Button>
            ) : error ? (
              <>
                <Button variant="outline" onClick={onClose}>
                  Close
                </Button>
                {hasUpdates(plan) && (
                  <Button onClick={onConfirm}>Retry update</Button>
                )}
              </>
            ) : (
              <>
                <AlertDialogCancel>Later</AlertDialogCancel>
                <AlertDialogAction
                  onClick={(event) => {
                    event.preventDefault();
                    onConfirm();
                  }}
                >
                  Update
                </AlertDialogAction>
              </>
            )}
          </AlertDialogFooter>
        )}
      </AlertDialogContent>
    </AlertDialog>
  );
}

/** What restarts, and what that means for running work. */
function restartNotice(plan: UpdatePlan | null, target: string): string {
  if (plan?.daemon && plan.app)
    return `Amarcode and the background service on ${target} will restart. Running agent turns stop; saved chats are kept.`;
  if (plan?.daemon)
    return `The background service on ${target} will restart. Running agent turns stop; saved chats are kept.`;
  return "Amarcode will restart to finish installing.";
}

function progressDescription(progress: UpdateProgress | null): string | null {
  if (!progress) return null;
  if (progress.component === "complete")
    return "The available updates have been installed.";
  const name =
    progress.component === "application" ? "application" : "background service";
  const status = progress.status;
  switch (status.status) {
    case "downloading":
      return `Downloading ${name}…`;
    case "verifying":
      return "Verifying the background service release…";
    case "installing":
      return `Installing ${name}…`;
    case "restarting":
      return `Restarting ${name}…`;
    case "rollingBack":
      return "Restoring the previous background service version…";
    case "ready":
      return "Background service updated. Reconnecting…";
    case "failed":
      return status.error;
  }
}
