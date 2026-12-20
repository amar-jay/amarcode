import { useEffect, useRef, useState } from "react";
import { Copy, Square, Waves } from "lucide-react";
import type { EchoPassResult } from "@amarcode/amarbot";
import { Button } from "@/components/ui/button";
import {
  describeEchoResult,
  runEchoCheck,
  type EchoCheckReport,
} from "@/lib/amarbot-echo-check";
import { notify } from "@/lib/notify";

function pass(label: string, result: EchoPassResult | undefined) {
  if (!result) return null;
  const reported =
    result.reportedEchoCancellation === undefined
      ? "not reported"
      : result.reportedEchoCancellation
        ? "reported on"
        : "reported off";
  return (
    <tr>
      <th scope="row" className="py-0.5 pr-3 text-left font-normal">
        {label}
        <span className="block text-muted-foreground">{reported}</span>
      </th>
      <td className="px-2 text-right tabular-nums">
        {result.echoAboveNoiseDb.toFixed(1)} dB
      </td>
      <td className="px-2 text-right tabular-nums">
        {Math.round(result.voicedPlaybackMs)} ms
      </td>
      <td className="pl-2 text-right tabular-nums">
        {result.falseTurns.auto} / {result.falseTurns.playback} /{" "}
        {result.falseTurns.normal}
      </td>
    </tr>
  );
}

/**
 * Measures whether Amarbot's own speech reaches the microphone. Results are
 * for diagnosing echo on this device; they change nothing.
 */
export function AmarbotEchoCheck() {
  const [running, setRunning] = useState(false);
  const [progress, setProgress] = useState("");
  const [error, setError] = useState("");
  const [report, setReport] = useState<EchoCheckReport>();
  const controller = useRef<AbortController | null>(null);

  useEffect(() => () => controller.current?.abort(), []);

  function run() {
    if (controller.current) return;
    const current = new AbortController();
    controller.current = current;
    setRunning(true);
    setError("");
    setReport(undefined);
    // Starts the speech engines inside this click so their audio can play.
    runEchoCheck({ signal: current.signal, onProgress: setProgress })
      .then((result) => {
        if (controller.current === current) setReport(result);
      })
      .catch((cause: unknown) => {
        if (controller.current !== current || current.signal.aborted) return;
        setError(cause instanceof Error ? cause.message : String(cause));
      })
      .finally(() => {
        if (controller.current !== current) return;
        controller.current = null;
        setRunning(false);
        setProgress("");
      });
  }

  function cancel() {
    controller.current?.abort(new Error("Echo check cancelled."));
    controller.current = null;
    setRunning(false);
    setProgress("");
  }

  async function copy() {
    if (!report) return;
    try {
      await navigator.clipboard.writeText(JSON.stringify(report, null, 2));
      notify("Echo check results copied.", "success");
    } catch {
      notify("Could not copy the results.", "error");
    }
  }

  return (
    <section aria-labelledby="amarbot-echo-check" className="mt-6">
      <h3 id="amarbot-echo-check" className="text-sm font-medium">
        Echo check
      </h3>
      <p className="mt-1 text-xs leading-5 text-muted-foreground">
        Plays a short phrase through each speech engine while recording the
        microphone, with echo cancellation on and then off. Use your speakers
        at your usual volume, not headphones, and stay quiet for about half a
        minute. Streamed speech sends the phrase to Amarcode's speech service.
      </p>
      <div className="mt-3 flex items-center gap-2">
        {running ? (
          <Button variant="outline" size="sm" onClick={cancel}>
            <Square data-icon="inline-start" />
            Cancel
          </Button>
        ) : (
          <Button variant="outline" size="sm" onClick={run}>
            <Waves data-icon="inline-start" />
            Run echo check
          </Button>
        )}
        {report && !running && (
          <Button variant="ghost" size="sm" onClick={() => void copy()}>
            <Copy data-icon="inline-start" />
            Copy results
          </Button>
        )}
        <p role="status" className="min-w-0 truncate text-xs text-muted-foreground">
          {progress}
        </p>
      </div>
      {error && (
        <p role="alert" className="mt-2 text-xs text-destructive">
          {error}
        </p>
      )}
      {report && (
        <div className="mt-3 flex flex-col gap-3">
          {report.results.length === 0 && (
            <p className="text-xs text-muted-foreground">
              No speech engine is available in this window.
            </p>
          )}
          {report.results.map((result) => {
            const on = result.passes.find((p) => p.requestedEchoCancellation);
            const off = result.passes.find((p) => !p.requestedEchoCancellation);
            return (
              <div
                key={result.engine}
                className="rounded-lg border border-border p-3 text-xs"
              >
                <p className="font-medium">{result.label}</p>
                <ul className="mt-1 list-disc space-y-0.5 pl-4 text-muted-foreground">
                  {describeEchoResult(result).map((line) => (
                    <li key={line}>{line}</li>
                  ))}
                </ul>
                {on && (
                  <table className="mt-2 w-full">
                    <thead className="text-muted-foreground">
                      <tr>
                        <th className="pr-3 text-left font-normal">
                          Browser echo cancellation
                        </th>
                        <th className="px-2 text-right font-normal">
                          Above noise
                        </th>
                        <th className="px-2 text-right font-normal">Heard</th>
                        <th className="pl-2 text-right font-normal">
                          False turns
                        </th>
                      </tr>
                    </thead>
                    <tbody>
                      {pass("Requested on", on)}
                      {pass("Requested off", off)}
                    </tbody>
                  </table>
                )}
              </div>
            );
          })}
          <p className="text-[11px] leading-4 text-muted-foreground">
            All after Amarbot's echo cancellation. Above noise: how far the
            playback rose above the quiet lead-in. Heard: playback the speech
            detector scored as speech. False turns: hands-free turns the echo
            would start with Amarbot's barge-in rules (the default) / with
            barge-in always allowed / with the thresholds used when nothing
            plays.
          </p>
        </div>
      )}
    </section>
  );
}
