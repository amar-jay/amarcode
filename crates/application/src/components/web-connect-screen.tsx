import { useEffect, useRef, useState } from "react";
import { KeyRound, LoaderCircle, Server, Trash2 } from "lucide-react";
import {
  forgetConnection,
  openSession,
  savedConnections,
  type SavedConnection,
} from "@/lib/web-connections";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";

export type WebConnectTarget = {
  url?: string;
  /** Already connecting without waiting for the user (launch link or resumed tab). */
  connecting?: Promise<void>;
};

const host = (url: string) => {
  try {
    return new URL(url).host;
  } catch {
    return url;
  }
};

export function WebConnectScreen({
  initial,
  onConnected,
}: {
  initial: WebConnectTarget;
  onConnected: () => void;
}) {
  const [saved, setSaved] = useState<SavedConnection[]>(() =>
    savedConnections(),
  );
  const [url, setUrl] = useState(initial.url ?? "");
  const [token, setToken] = useState("");
  const [remember, setRemember] = useState(true);
  const [busy, setBusy] = useState<string | null>(
    initial.connecting ? (initial.url ?? "") : null,
  );
  const [error, setError] = useState<string | null>(null);
  const tokenInput = useRef<HTMLInputElement>(null);
  const started = useRef(false);

  const fail = (target: string, cause: unknown) => {
    setError(cause instanceof Error ? cause.message : "Could not connect.");
    setUrl(target);
    setSaved(savedConnections());
    setBusy(null);
  };
  const connect = (target: string, secret: string, keep: boolean) => {
    setBusy(target);
    setError(null);
    openSession(target, secret, keep).then(onConnected, (cause) =>
      fail(target, cause),
    );
  };

  useEffect(() => {
    if (started.current) return;
    started.current = true;
    if (initial.connecting)
      initial.connecting.then(onConnected, (cause) =>
        fail(initial.url ?? "", cause),
      );
    else if (initial.url) tokenInput.current?.focus();
    // Run once for the address the page was opened with.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const choose = (item: SavedConnection) => {
    if (item.token) {
      connect(item.url, item.token, true);
      return;
    }
    setUrl(item.url);
    setError(null);
    tokenInput.current?.focus();
  };

  return (
    <main className="flex min-h-dvh w-full items-center justify-center bg-background p-6 text-foreground">
      <div className="w-full max-w-sm space-y-6">
        <div className="space-y-2">
          <img src="/acp-mark.svg" alt="" className="size-8" />
          <h1 className="text-xl font-medium">Amarcode remote</h1>
          <p className="text-sm text-muted-foreground">
            Connect to the daemon running on your remote machine.
          </p>
        </div>

        {saved.length > 0 && (
          <section aria-labelledby="saved-connections" className="space-y-2">
            <h2
              id="saved-connections"
              className="text-xs font-medium tracking-wide text-muted-foreground uppercase"
            >
              Recent connections
            </h2>
            <ul className="divide-y overflow-hidden rounded-lg border">
              {saved.map((item) => (
                <li key={item.url} className="flex items-center">
                  <button
                    type="button"
                    className="flex min-w-0 flex-1 items-center gap-3 px-3 py-2.5 text-left text-sm hover:bg-muted disabled:opacity-60"
                    onClick={() => choose(item)}
                    disabled={busy !== null}
                    title={item.url}
                  >
                    {busy === item.url ? (
                      <LoaderCircle className="size-4 shrink-0 animate-spin text-muted-foreground" />
                    ) : (
                      <Server className="size-4 shrink-0 text-muted-foreground" />
                    )}
                    <span className="min-w-0 flex-1">
                      <span className="block truncate font-medium">
                        {host(item.url)}
                      </span>
                      <span className="flex items-center gap-1 text-xs text-muted-foreground">
                        {item.token ? (
                          <>
                            <KeyRound className="size-3" /> Token saved
                          </>
                        ) : (
                          "Needs access token"
                        )}
                      </span>
                    </span>
                  </button>
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon"
                    className="mr-1 shrink-0 text-muted-foreground hover:text-destructive"
                    aria-label={`Forget ${host(item.url)}`}
                    title="Forget this connection and its saved token"
                    disabled={busy !== null}
                    onClick={() => {
                      forgetConnection(item.url);
                      setSaved(savedConnections());
                    }}
                  >
                    <Trash2 className="size-4" />
                  </Button>
                </li>
              ))}
            </ul>
          </section>
        )}

        <form
          className="space-y-5"
          onSubmit={(event) => {
            event.preventDefault();
            if (busy === null) connect(url, token, remember);
          }}
        >
          <label className="block space-y-2 text-sm">
            <span>Daemon URL</span>
            <Input
              type="url"
              autoComplete="url"
              value={url}
              onChange={(event) => setUrl(event.target.value)}
              placeholder="https://your-daemon.example.com"
              required
              disabled={busy !== null}
            />
          </label>
          <label className="block space-y-2 text-sm">
            <span>Access token</span>
            <Input
              ref={tokenInput}
              type="password"
              autoComplete="off"
              value={token}
              onChange={(event) => setToken(event.target.value)}
              required
              disabled={busy !== null}
            />
          </label>
          <label className="flex items-start gap-2 text-sm">
            <Checkbox
              checked={remember}
              onCheckedChange={(value) => setRemember(value === true)}
              disabled={busy !== null}
              className="mt-0.5"
            />
            <span>
              Remember the token on this device
              <span className="block text-xs text-muted-foreground">
                Otherwise it is kept only until this tab closes. You can forget
                saved connections at any time.
              </span>
            </span>
          </label>
          {error && (
            <p role="alert" className="text-sm text-destructive">
              {error}
            </p>
          )}
          <Button type="submit" className="w-full" disabled={busy !== null}>
            {busy !== null ? "Connecting…" : "Connect"}
          </Button>
        </form>
      </div>
    </main>
  );
}
