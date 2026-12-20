import { Check, ShieldCheck, ShieldQuestion } from "lucide-react";
import { PromptInputButton } from "@/components/ai-elements/prompt-input";
import { SessionConfigControls } from "@/components/session-config-controls";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import type { PermissionMode } from "@/state/permission-mode";
import type { SessionConfigOption, SessionConfigValue } from "@/types";

const approvalModes: { value: PermissionMode; label: string }[] = [
  { value: "full-agentic", label: "Approve all" },
  { value: "autoedit", label: "Approve edits" },
  { value: "confirm", label: "Ask me" },
];

/**
 * The agent's ACP options for the voice session, plus how Amarbot answers
 * approval requests the agent still sends.
 */
export function AmarbotSessionOptions({
  options,
  permissionMode,
  disabled,
  onConfigChange,
  onPermissionModeChange,
}: {
  options: SessionConfigOption[];
  permissionMode: PermissionMode;
  disabled?: boolean;
  onConfigChange: (configId: string, value: SessionConfigValue) => void;
  onPermissionModeChange: (mode: PermissionMode) => void;
}) {
  const approvalLabel =
    approvalModes.find((mode) => mode.value === permissionMode)?.label ??
    "Approvals";

  return (
    <div
      aria-label="Voice session options"
      className="flex max-w-full min-w-0 flex-wrap items-center justify-center gap-1"
    >
      <SessionConfigControls
        options={options}
        disabled={disabled}
        onChange={onConfigChange}
      />
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <PromptInputButton
            size="sm"
            disabled={disabled}
            className="gap-0 px-1.5 sm:gap-1 sm:px-2"
            aria-label={`Approval mode: ${approvalLabel}`}
            tooltip={`How Amarbot answers approval requests: ${approvalLabel}`}
          >
            {permissionMode === "confirm" ? (
              <ShieldQuestion />
            ) : (
              <ShieldCheck />
            )}
            <span className="hidden sm:inline">
              {approvalLabel}
            </span>
          </PromptInputButton>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end" className="min-w-36">
          {approvalModes.map((mode) => (
            <DropdownMenuItem
              key={mode.value}
              onSelect={() => onPermissionModeChange(mode.value)}
            >
              <span className="min-w-0 flex-1">{mode.label}</span>
              {permissionMode === mode.value && <Check />}
            </DropdownMenuItem>
          ))}
        </DropdownMenuContent>
      </DropdownMenu>
    </div>
  );
}
