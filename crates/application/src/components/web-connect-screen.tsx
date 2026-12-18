import { useEffect, useRef, useState } from "react";
import {
  ArrowLeft,
  ArrowRight,
  ChevronRight,
  Clipboard,
  Ellipsis,
  Eye,
  EyeOff,
  KeyRound,
  LoaderCircle,
  Plus,
  Server,
  Trash2,
} from "lucide-react";
import {
  disconnectWeb,
  forgetConnection,
  openSession,
  savedConnections,
} from "@/lib/web-connections";
import { disconnectBrowserDaemon } from "@/lib/browser-daemon";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";

export type WebConnectTarget = { url?: string; token?: string; keep?: boolean };

function host(url: string) {
  try {
    return new URL(url).host;
  } catch {
    return url;
  }
}

export function WebConnectScreen({
  initial,
  onConnected,
}: {
  initial: WebConnectTarget;
  onConnected: () => void;
}) {
  const [saved, setSaved] = useState(() => savedConnections());
  const [editing, setEditing] = useState(Boolean(initial.url));
  const [url, setUrl] = useState(initial.url ?? "");
  const [token, setToken] = useState(initial.token ?? "");
  const [remember, setRemember] = useState(initial.keep ?? true);
  const [visible, setVisible] = useState(false);
  const [busy, setBusy] = useState(Boolean(initial.url && initial.token));
  const [error, setError] = useState("");
  const [pasteFailed, setPasteFailed] = useState(false);
  const tokenInput = useRef<HTMLInputElement>(null);
  const started = useRef(false);
  const showForm = editing || !saved.length;

  function edit(address = "") {
    setUrl(address);
    setToken("");
    setVisible(false);
    setRemember(true);
    setError("");
    setPasteFailed(false);
    setEditing(true);
  }

  function connect(address: string, secret: string, keep: boolean) {
    setUrl(address);
    setToken(secret);
    setRemember(keep);
    setVisible(false);
    setBusy(true);
    setError("");
    return start(address, secret, keep);
  }

  async function start(address: string, secret: string, keep: boolean) {
    try {
      await openSession(address, secret, keep);
    } catch (cause) {
      setError(
        cause instanceof Error
          ? cause.message
          : "Check the remote URL and try again.",
      );
      setEditing(true);
      setBusy(false);
      return;
    }
    onConnected();
  }

  useEffect(() => {
    if (started.current) return;
    started.current = true;
    if (initial.url && initial.token)
      void start(initial.url, initial.token, initial.keep ?? true);
    // Launch links and resumed sessions run once, including under StrictMode.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  async function pasteToken() {
    const input = tokenInput.current;
    try {
      const value = await navigator.clipboard.readText();
      if (input !== tokenInput.current) return;
      setToken(value.trim());
      setPasteFailed(false);
      setError("");
    } catch {
      setPasteFailed(true);
      input?.focus();
    }
  }

  const title = busy
    ? "Connecting"
    : showForm
      ? "Connect to a machine"
      : "Recent machines";
  const description = busy
    ? "Opening a session with the daemon on your machine."
    : showForm
      ? "Enter the Remote URL and access token printed by the daemon."
      : "Reconnect to a machine you used before.";

  return (
    <main className="flex h-dvh w-full overflow-y-auto bg-background px-4 py-10 text-foreground">
      <div className="m-auto w-full max-w-md shrink-0 pb-[8vh]">
        <div className="mb-6 flex items-center gap-2 select-none">
          <img src="/acp-mark.svg" alt="" className="size-5" />
          <span className="text-xs font-medium">Amarcode</span>
          <span className="text-xs text-muted-foreground">Remote</span>
        </div>
        <div className="mb-5 space-y-1">
          <h1 className="text-base font-medium">{title}</h1>
          <p className="text-xs text-muted-foreground">{description}</p>
        </div>
        {busy ? (
          <section className="flex items-center gap-3 rounded-lg border border-border px-3 py-2.5">
            <LoaderCircle className="size-4 shrink-0 text-muted-foreground motion-safe:animate-spin" />
            <span
              role="status"
              className="min-w-0 flex-1 truncate font-mono text-xs"
              title={url}
            >
              {host(url)}
            </span>
            <Button
              variant="outline"
              onClick={() => {
                disconnectBrowserDaemon();
                disconnectWeb();
              }}
            >
              Cancel
            </Button>
          </section>
        ) : !showForm ? (
          <section aria-label="Recent connections" className="space-y-3">
            <ul className="divide-y divide-border overflow-hidden rounded-lg border border-border">
              {saved.map((item) => (
                <li
                  key={item.url}
                  className="flex items-center hover:bg-muted/60"
                >
                  <button
                    type="button"
                    className="group flex min-w-0 flex-1 items-center gap-3 px-3 py-2.5 text-left outline-none focus-visible:bg-muted"
                    title={item.url}
                    onClick={() =>
                      item.token
                        ? void connect(item.url, item.token, true)
                        : edit(item.url)
                    }
                  >
                    <Server className="size-4 shrink-0 text-muted-foreground" />
                    <span className="min-w-0 flex-1 truncate font-mono text-xs">
                      {host(item.url)}
                    </span>
                    <ChevronRight className="size-3.5 shrink-0 text-muted-foreground group-hover:text-foreground" />
                  </button>
                  <DropdownMenu>
                    <DropdownMenuTrigger asChild>
                      <Button
                        variant="ghost"
                        size="icon"
                        className="mr-1.5 text-muted-foreground"
                        aria-label={`Manage ${host(item.url)}`}
                      >
                        <Ellipsis />
                      </Button>
                    </DropdownMenuTrigger>
                    <DropdownMenuContent align="end">
                      <DropdownMenuItem onSelect={() => edit(item.url)}>
                        <KeyRound />
                        Enter new token
                      </DropdownMenuItem>
                      <DropdownMenuItem
                        variant="destructive"
                        onSelect={() => {
                          forgetConnection(item.url);
                          setSaved(savedConnections());
                        }}
                      >
                        <Trash2 />
                        Forget connection
                      </DropdownMenuItem>
                    </DropdownMenuContent>
                  </DropdownMenu>
                </li>
              ))}
            </ul>
            <Button
              variant="outline"
              size="lg"
              className="w-full"
              onClick={() => edit()}
            >
              <Plus />
              Connect to another machine
            </Button>
          </section>
        ) : (
          <>
            <form
              className="space-y-3"
              onSubmit={(event) => {
                event.preventDefault();
                void connect(url, token, remember);
              }}
            >
              <label className="block space-y-1 text-sm" htmlFor="remote-url">
                <span>Remote URL</span>
                <Input
                  id="remote-url"
                  className="h-8"
                  type="url"
                  autoComplete="url"
                  autoCapitalize="none"
                  spellCheck={false}
                  required
                  placeholder="https://your-machine.example.com"
                  value={url}
                  onChange={(event) => {
                    setUrl(event.target.value);
                    setError("");
                    if (error) setToken("");
                  }}
                />
              </label>
              <div className="space-y-1 text-sm">
                <label htmlFor="remote-token">Access token</label>
                <div className="relative">
                  <Input
                    id="remote-token"
                    ref={tokenInput}
                    autoFocus={Boolean(url && !token)}
                    className="h-8 pr-16"
                    type={visible ? "text" : "password"}
                    autoComplete="off"
                    autoCapitalize="none"
                    spellCheck={false}
                    required
                    placeholder="Paste your access token"
                    value={token}
                    onChange={(event) => {
                      setToken(event.target.value);
                      setPasteFailed(false);
                      setError("");
                    }}
                  />
                  <div className="absolute inset-y-0 right-0.5 flex items-center text-muted-foreground">
                    <Button
                      type="button"
                      size="icon-sm"
                      variant="ghost"
                      aria-label="Paste token"
                      onClick={pasteToken}
                    >
                      <Clipboard />
                    </Button>
                    <Button
                      type="button"
                      size="icon-sm"
                      variant="ghost"
                      aria-label={visible ? "Hide token" : "Show token"}
                      onClick={() => setVisible(!visible)}
                    >
                      {visible ? <EyeOff /> : <Eye />}
                    </Button>
                  </div>
                </div>
                {pasteFailed && (
                  <p role="status" className="text-xs text-muted-foreground">
                    Clipboard unavailable. Paste directly into the token field.
                  </p>
                )}
              </div>
              <label className="flex items-center gap-2 text-xs">
                <Checkbox
                  checked={remember}
                  onCheckedChange={(value) => setRemember(value === true)}
                />
                Remember token on this device
              </label>
              {error && (
                <p
                  role="alert"
                  className="break-words text-xs text-destructive"
                >
                  {error}
                </p>
              )}
              <div className="flex items-center gap-2 pt-1">
                {saved.length > 0 && (
                  <Button
                    type="button"
                    variant="ghost"
                    size="lg"
                    className="text-muted-foreground"
                    onClick={() => {
                      edit();
                      setEditing(false);
                    }}
                  >
                    <ArrowLeft />
                    Recent machines
                  </Button>
                )}
                <Button type="submit" size="lg" className="ml-auto">
                  {error ? "Try again" : "Connect"}
                  <ArrowRight data-icon="inline-end" />
                </Button>
              </div>
            </form>
            <details className="mt-6 border-t border-border pt-4 text-xs text-muted-foreground">
              <summary className="cursor-pointer hover:text-foreground">
                Where do I find my connection details?
              </summary>
              <div className="mt-3 space-y-2 leading-5">
                <p>
                  On the remote machine, open a terminal in your project folder
                  and run
                </p>
                <code className="block rounded-md border border-border bg-muted/50 px-2.5 py-2 font-mono text-foreground">
                  amarcoded --remote .
                </code>
                <p>
                  Leave the command running. Copy the Remote URL and access
                  token it prints, or use the “Open in browser” link.
                </p>
              </div>
            </details>
          </>
        )}
      </div>
    </main>
  );
}
