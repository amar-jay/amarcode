import { useMemo, useRef, useState, useEffect } from "react";
import { Check } from "lucide-react";
import { DropdownMenuItem } from "./ui/dropdown-menu";
import type { SessionConfigOption, SessionConfigValue } from "@/types";
function needsOptionSearch(option: SessionConfigOption) {
  const choices = option.options ?? [];
  return (
    option.type === "select" &&
    (option.category === "model" ||
      /model/i.test(option.id) ||
      /model/i.test(option.name) ||
      choices.length > 7 ||
      choices.some((choice) => choice.name.length > 32))
  );
}

const pageSize = 50;
export function SessionOptionItems({
  option,
  disabled,
  onChange,
}: {
  option: SessionConfigOption;
  disabled?: boolean;
  onChange: (id: string, value: SessionConfigValue) => void;
}) {
  const input = useRef<HTMLInputElement>(null);
  const list = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const frame = requestAnimationFrame(() =>
      input.current?.focus({ preventScroll: true }),
    );
    return () => cancelAnimationFrame(frame);
  }, []);
  const [query, setQuery] = useState("");
  const [limit, setLimit] = useState(pageSize);
  const matches = useMemo(() => {
    const terms = query.trim().toLowerCase().split(/\s+/);
    const choices = option.options ?? [];
    if (!query.trim()) return choices;
    return choices.filter((choice) => {
      const text = [choice.name, choice.value, choice.description]
        .join(" ")
        .toLowerCase();
      return terms.every((term) => text.includes(term));
    });
  }, [query, option.options]);

  return (
    <>
      {needsOptionSearch(option) && (
        <input
          ref={input}
          aria-label={`Filter ${option.name}`}
          placeholder="Filter…"
          className="mb-1 h-8 w-60 max-w-full border-b border-border bg-transparent px-2 text-xs outline-none"
          value={query}
          onChange={(e) => {
            setQuery(e.target.value);
            setLimit(pageSize);
            list.current?.scrollTo(0, 0);
          }}
          onKeyDown={(e) => {
            if (e.key === "Escape" || e.key === "Tab") return;
            e.stopPropagation();
            if (e.nativeEvent.isComposing) return;
            const first =
              list.current?.querySelector<HTMLElement>('[role="menuitem"]');
            if (e.key === "Enter") {
              e.preventDefault();
              first?.click();
            }
            if (e.key === "ArrowDown") {
              e.preventDefault();
              first?.focus();
            }
          }}
        />
      )}
      <div
        ref={list}
        className="max-h-[min(15rem,45dvh,calc(var(--radix-dropdown-menu-content-available-height)-3rem))] overflow-y-auto overscroll-contain"
        onScroll={(e) => {
          const el = e.currentTarget;
          if (
            el.scrollHeight - el.scrollTop - el.clientHeight < 60 &&
            limit < matches.length
          )
            setLimit((n) => n + pageSize);
        }}
      >
        {!matches.length && (
          <p className="p-2 text-xs text-muted-foreground">
            No matching options
          </p>
        )}
        {matches.slice(0, limit).map((choice) => (
          <DropdownMenuItem
            key={choice.value}
            disabled={disabled}
            title={
              choice.description
                ? `${choice.name} — ${choice.description}`
                : choice.name
            }
            onSelect={() =>
              onChange(option.id, { type: "id", value: choice.value })
            }
          >
            <span className="min-w-0 flex-1 line-clamp-2 [overflow-wrap:anywhere]">
              {choice.name}
            </span>
            {choice.value === option.current_value && (
              <Check className="size-3.5 shrink-0" />
            )}
          </DropdownMenuItem>
        ))}
      </div>
    </>
  );
}
