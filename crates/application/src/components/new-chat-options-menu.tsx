import { PermissionMode, permissionModeAtom } from "@/state";
import { SessionConfigOption, SessionConfigValue } from "@/types";
import { SessionOptionItems } from "./session-option-picker";
import {
  Ellipsis,
  ShieldQuestion,
  ShieldCheck,
  Check,
  FolderOpen,
} from "lucide-react";
import { PromptInputButton } from "./ai-elements/prompt-input";
import {
  DropdownMenu,
  DropdownMenuTrigger,
  DropdownMenuContent,
  DropdownMenuSub,
  DropdownMenuSubTrigger,
  DropdownMenuSubContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuCheckboxItem,
} from "./ui/dropdown-menu";
import { useAtom } from "jotai/react";

function NewChatOptionsMenu({
  options,
  showPermissionFallback,
  onConfigChange,
  disabled,
  workspacePath,
}: {
  options: SessionConfigOption[];
  /** Locks the choices; the menu still opens so current values can be read. */
  disabled?: boolean;
  /** Shown read-only at the top of the menu, truncated from the start. */
  workspacePath?: string;
  showPermissionFallback: boolean;
  onConfigChange: (configId: string, value: SessionConfigValue) => void;
}) {
  const visibleOptions = options.filter(
    (option) => option.type === "boolean" || option.type === "select",
  );

  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <PromptInputButton tooltip="More options" aria-label="More options">
          <Ellipsis className="size-4" />
        </PromptInputButton>
      </DropdownMenuTrigger>
      <DropdownMenuContent
        align="end"
        className="w-max min-w-[min(11rem,50vw)] max-w-[min(20rem,50vw)] max-h-[min(22rem,var(--radix-dropdown-menu-content-available-height))]"
      >
        {workspacePath && (
          <>
            <div
              title={workspacePath}
              className="flex min-w-0 items-center gap-2 px-2 py-1.5 text-xs text-muted-foreground"
            >
              <FolderOpen className="size-4 shrink-0" />
              <span className="min-w-0 truncate text-left [direction:rtl]">
                {workspacePath}
              </span>
            </div>
            {(showPermissionFallback || visibleOptions.length > 0) && (
              <DropdownMenuSeparator />
            )}
          </>
        )}
        {showPermissionFallback && (
          <PermissionFallbackMenuSub visibleOptions={visibleOptions} />
        )}
        {visibleOptions.map((option) =>
          option.type === "boolean" ? (
            <DropdownMenuCheckboxItem
              key={option.id}
              checked={Boolean(option.current_value)}
              disabled={disabled}
              title={option.description ?? undefined}
              onCheckedChange={(checked) =>
                onConfigChange(option.id, {
                  type: "boolean",
                  value: checked === true,
                })
              }
            >
              <span className="truncate">{option.name}</span>
            </DropdownMenuCheckboxItem>
          ) : (
            <DropdownMenuSub key={option.id}>
              <DropdownMenuSubTrigger title={option.description ?? undefined}>
                <span className="min-w-0 truncate">{option.name}</span>
                <span className="ml-auto max-w-20 truncate text-[10px] text-muted-foreground">
                  {
                    (option.options ?? []).find(
                      (choice) => choice.value === option.current_value,
                    )?.name
                  }
                </span>
              </DropdownMenuSubTrigger>
              <DropdownMenuSubContent className="min-w-0 max-w-[min(18rem,var(--radix-dropdown-menu-content-available-width))] max-h-[min(18rem,60dvh)] overflow-y-auto">
                <SessionOptionItems
                  option={option}
                  onChange={onConfigChange}
                  disabled={disabled}
                />
              </DropdownMenuSubContent>
            </DropdownMenuSub>
          ),
        )}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

const permissionModes: Array<{
  value: PermissionMode;
  label: string;
}> = [
  {
    value: "confirm",
    label: "Confirm",
  },
  {
    value: "autoedit",
    label: "Autoedit",
  },
  {
    value: "full-agentic",
    label: "Agentic",
  },
];

function PermissionFallbackMenuSub({
  visibleOptions,
}: {
  visibleOptions: SessionConfigOption[];
}) {
  const [permissionMode, setPermissionMode] = useAtom(permissionModeAtom);
  return (
    <>
      <DropdownMenuSub>
        <DropdownMenuSubTrigger>
          {permissionMode === "confirm" ? <ShieldQuestion /> : <ShieldCheck />}
          <span>Permissions</span>
          <span className="ml-auto text-[10px] text-muted-foreground">
            {
              permissionModes.find((item) => item.value === permissionMode)
                ?.label
            }
          </span>
        </DropdownMenuSubTrigger>
        <DropdownMenuSubContent className="min-w-32">
          {permissionModes.map((item) => (
            <DropdownMenuItem
              key={item.value}
              onSelect={() => setPermissionMode(item.value)}
            >
              <span className="min-w-0 flex-1 [overflow-wrap:anywhere]">
                {item.label}
              </span>
              {permissionMode === item.value && <Check />}
            </DropdownMenuItem>
          ))}
        </DropdownMenuSubContent>
      </DropdownMenuSub>
      {visibleOptions.length > 0 && <DropdownMenuSeparator />}
    </>
  );
}
export default NewChatOptionsMenu;
