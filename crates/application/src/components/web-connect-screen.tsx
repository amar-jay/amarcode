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

  return (
    <main className="flex h-dvh w-full flex-col overflow-y-auto bg-background px-5 py-10 text-foreground [background-image:radial-gradient(ellipse_at_top,color-mix(in_oklab,var(--primary)_7%,transparent),transparent_65%)]">
      <div className="m-auto w-full max-w-sm shrink-0">
        <header className="mb-8 text-center">
          <img
            src="/acp-mark.svg"
            alt=""
            className="mx-auto mb-4 size-12 shadow-sm rounded-xl"
          />
          <h1 className="text-2xl font-semibold tracking-tight">
            Amarcode Remote
          </h1>
          <p className="mt-1.5 text-sm text-muted-foreground">
            {busy
              ? "Connecting to your machine"
              : showForm
                ? "Connect to your machine"
                : "Choose a machine to reconnect"}
          </p>
        </header>
        {busy ? (
          <section className="flex flex-col items-center gap-5">
            <p
              role="status"
              className="flex max-w-full items-center gap-2 text-sm font-medium"
            >
              <LoaderCircle className="size-4 shrink-0 motion-safe:animate-spin text-primary" />
              <span className="truncate">{host(url)}</span>
            </p>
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
          <section aria-label="Recent connections" className="space-y-4">
            <ul className="divide-y overflow-hidden rounded-xl border bg-card shadow-sm">
              {saved.map((item) => (
                <li
                  key={item.url}
                  className="flex items-center hover:bg-muted/60"
                >
                  <button
                    type="button"
                    className="group flex min-w-0 flex-1 items-center gap-3 p-4 text-left focus-visible:outline-offset-[-3px]"
                    title={item.url}
                    onClick={() =>
                      item.token
                        ? void connect(item.url, item.token, true)
                        : edit(item.url)
                    }
                  >
                    <span className="grid size-9 shrink-0 place-items-center rounded-lg bg-primary/10 text-primary">
                      <Server className="size-4" />
                    </span>
                    <span className="min-w-0 flex-1">
                      <span className="block truncate text-sm font-medium">
                        {host(item.url)}
                      </span>
                      <span className="mt-1 flex items-center gap-1 text-xs text-muted-foreground">
                        {item.token ? (
                          <>
                            <KeyRound className="size-3" />
                            Token saved
                          </>
                        ) : (
                          "Access token required"
                        )}
                      </span>
                    </span>
                    <ChevronRight className="size-4 shrink-0 text-muted-foreground group-hover:text-foreground" />
                  </button>
                  <DropdownMenu>
                    <DropdownMenuTrigger asChild>
                      <Button
                        variant="ghost"
                        size="icon-lg"
                        className="mr-1 text-muted-foreground"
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
              className="h-11 w-full"
              variant="outline"
              onClick={() => edit()}
            >
              <Plus />
              Connect to another machine
            </Button>
          </section>
        ) : (
          <>
            <form
              className="space-y-5 rounded-2xl border bg-card p-5 shadow-sm sm:p-6"
              onSubmit={(event) => {
                event.preventDefault();
                void connect(url, token, remember);
              }}
            >
              <div className="space-y-2">
                <label className="text-sm font-medium" htmlFor="remote-url">
                  Remote URL
                </label>
                <Input
                  id="remote-url"
                  className="h-11"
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
              </div>
              <div className="space-y-2">
                <label className="text-sm font-medium" htmlFor="remote-token">
                  Access token
                </label>
                <div className="relative">
                  <Input
                    id="remote-token"
                    ref={tokenInput}
                    autoFocus={Boolean(url && !token)}
                    className="h-11 pr-20"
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
                  <div className="absolute inset-y-0 right-1 flex items-center text-muted-foreground">
                    <Button
                      type="button"
                      size="icon"
                      variant="ghost"
                      aria-label="Paste token"
                      onClick={pasteToken}
                    >
                      <Clipboard />
                    </Button>
                    <Button
                      type="button"
                      size="icon"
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
              <label className="flex items-center gap-2 text-sm">
                <Checkbox
                  checked={remember}
                  onCheckedChange={(value) => setRemember(value === true)}
                />
                Remember token on this device
              </label>
              {error && (
                <p role="alert" className="text-sm text-destructive">
                  {error}
                </p>
              )}
              <Button type="submit" className="h-11 w-full">
                {error ? "Try again" : "Connect"}
                <ArrowRight />
              </Button>
            </form>
            <details className="mt-5 text-sm text-muted-foreground">
              <summary className="cursor-pointer text-center hover:text-foreground">
                Where do I find my connection details?
              </summary>
              <div className="mt-3 space-y-2 px-2 leading-relaxed">
                <p>
                  On the remote machine, open a terminal in your project folder
                  and run
                </p>
                <code className="block rounded-lg bg-muted p-3 text-foreground">
                  amarcoded --remote .
                </code>
                <p>
                  Leave the command running. Copy the Remote URL and access
                  token it prints, or use the “Open in browser” link.
                </p>
              </div>
            </details>
            {saved.length > 0 && (
              <Button
                variant="ghost"
                className="mx-auto mt-4 flex"
                onClick={() => {
                  edit();
                  setEditing(false);
                }}
              >
                <ArrowLeft />
                Recent connections
              </Button>
            )}
          </>
        )}
      </div>
    </main>
  );
}
