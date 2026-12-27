import { cn } from "@/lib/utils";

type StepProgressProps = {
  /** Step labels, in order. */
  steps: readonly string[];
  /** Index of the running step; `steps.length` once every step is done. */
  current: number;
  /** Progress through the running step, 0–1, when it is known. */
  fraction?: number;
  /** The running step went wrong (for example, a rollback). */
  failed?: boolean;
  className?: string;
};

/**
 * A segmented bar with one segment per step: finished steps are full, the
 * running step fills by `fraction` or pulses when its progress is unknown.
 */
export function StepProgress({
  steps,
  current,
  fraction,
  failed = false,
  className,
}: StepProgressProps) {
  const known = fraction !== undefined && Number.isFinite(fraction);
  const part = known ? Math.min(1, Math.max(0, fraction)) : 0;
  const overall = Math.round(
    ((Math.min(current, steps.length) + (current < steps.length ? part : 0)) /
      steps.length) *
      100,
  );
  return (
    <div
      role="progressbar"
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={overall}
      aria-valuetext={steps[current] ?? "Done"}
      className={cn("w-full", className)}
    >
      <div className="flex gap-1">
        {steps.map((step, index) => {
          const running = index === current;
          return (
            <div
              key={step}
              className="h-1 flex-1 overflow-hidden rounded-full bg-muted"
            >
              <div
                className={cn(
                  "h-full rounded-full transition-[width] duration-300 ease-out",
                  failed && running
                    ? "bg-destructive/70"
                    : running && !known
                      ? "animate-pulse bg-foreground/35"
                      : "bg-foreground/60",
                )}
                style={{
                  width:
                    index < current
                      ? "100%"
                      : running
                        ? known && !failed
                          ? `${part * 100}%`
                          : "100%"
                        : "0%",
                }}
              />
            </div>
          );
        })}
      </div>
      <div className="mt-1.5 flex gap-1 text-[0.6875rem] leading-none">
        {steps.map((step, index) => (
          <span
            key={step}
            className={cn(
              "flex-1 truncate text-center",
              index === current
                ? failed
                  ? "font-medium text-destructive"
                  : "font-medium text-foreground"
                : index < current
                  ? "text-muted-foreground"
                  : "text-muted-foreground/60",
            )}
          >
            {step}
          </span>
        ))}
      </div>
    </div>
  );
}
