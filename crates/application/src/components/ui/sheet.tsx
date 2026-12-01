import * as React from "react";
import { Dialog as SheetPrimitive } from "radix-ui";

import { cn } from "@/lib/utils";
import { Button } from "@/components/ui/button";
import { XIcon } from "lucide-react";

function Sheet({ ...props }: React.ComponentProps<typeof SheetPrimitive.Root>) {
  return <SheetPrimitive.Root data-slot="sheet" {...props} />;
}

function SheetTrigger({
  ...props
}: React.ComponentProps<typeof SheetPrimitive.Trigger>) {
  return <SheetPrimitive.Trigger data-slot="sheet-trigger" {...props} />;
}

function SheetClose({
  ...props
}: React.ComponentProps<typeof SheetPrimitive.Close>) {
  return <SheetPrimitive.Close data-slot="sheet-close" {...props} />;
}

function SheetPortal({
  ...props
}: React.ComponentProps<typeof SheetPrimitive.Portal>) {
  return <SheetPrimitive.Portal data-slot="sheet-portal" {...props} />;
}

function SheetOverlay({
  className,
  ...props
}: React.ComponentProps<typeof SheetPrimitive.Overlay>) {
  return (
    <SheetPrimitive.Overlay
      data-slot="sheet-overlay"
      className={cn(
        "fixed top-9 right-0 bottom-0 left-0 z-50 bg-black/80 duration-100 supports-backdrop-filter:backdrop-blur-xs data-open:animate-in data-open:fade-in-0 data-closed:animate-out data-closed:fade-out-0",
        className,
      )}
      {...props}
    />
  );
}

function SheetContent({
  className,
  children,
  side = "right",
  showCloseButton = true,
  resizable = false,
  docked = false,
  style,
  ...props
}: React.ComponentProps<typeof SheetPrimitive.Content> & {
  side?: "top" | "right" | "bottom" | "left";
  showCloseButton?: boolean;
  resizable?: boolean;
  /** Render in the application layout instead of an overlay portal. */
  docked?: boolean;
}) {
  const [width, setWidth] = React.useState<number>();
  const resizeStart = React.useRef<{ x: number; width: number } | undefined>(
    undefined,
  );

  const startResize = (event: React.PointerEvent<HTMLDivElement>) => {
    if (side !== "left" && side !== "right") return;
    const sheet = event.currentTarget.parentElement;
    if (!sheet) return;
    event.preventDefault();
    resizeStart.current = { x: event.clientX, width: sheet.clientWidth };
    event.currentTarget.setPointerCapture(event.pointerId);
  };

  const resize = (event: React.PointerEvent<HTMLDivElement>) => {
    const start = resizeStart.current;
    if (!start) return;
    const direction = side === "right" ? -1 : 1;
    const next = start.width + (event.clientX - start.x) * direction;
    setWidth(Math.max(280, Math.min(next, window.innerWidth - 80)));
  };

  const stopResize = () => {
    resizeStart.current = undefined;
  };

  const resizeHandle = resizable && (side === "left" || side === "right") && (
    <div
      aria-label="Resize panel"
      aria-orientation="vertical"
      className={cn(
        "absolute top-0 bottom-0 z-10 w-2 cursor-col-resize touch-none",
        "after:absolute after:inset-y-0 after:left-1/2 after:w-px after:bg-border after:opacity-0 after:transition-opacity hover:after:opacity-100",
        side === "right" ? "left-0" : "right-0",
      )}
      onPointerDown={startResize}
      onPointerMove={resize}
      onPointerUp={stopResize}
      onPointerCancel={stopResize}
      role="separator"
    />
  );

  if (docked) {
    return (
      <aside
        aria-label="Workspace panel"
        data-slot="docked-workspace-panel"
        style={{ ...(width ? { width: `${width}px` } : {}), ...style }}
        className={cn(
          "relative flex min-h-0 shrink-0 flex-col border-l bg-popover text-xs/relaxed text-popover-foreground",
          className,
        )}
      >
        {children}
        {resizeHandle}
      </aside>
    );
  }

  return (
    <SheetPortal>
      <SheetOverlay />
      {/* Inset 1px so the sheet sits inside the window frame drawn on #root. */}
      <SheetPrimitive.Content
        data-slot="sheet-content"
        data-side={side}
        style={
          width
            ? { ...style, width: `${width}px`, maxWidth: "calc(100vw - 5rem)" }
            : style
        }
        className={cn(
          "fixed z-50 flex flex-col bg-popover bg-clip-padding text-xs/relaxed text-popover-foreground shadow-lg transition duration-200 ease-in-out data-[side=bottom]:inset-x-px data-[side=bottom]:bottom-px data-[side=bottom]:h-auto data-[side=bottom]:border-t data-[side=left]:top-9 data-[side=left]:bottom-px data-[side=left]:left-px data-[side=left]:h-auto data-[side=left]:w-3/4 data-[side=left]:border-r data-[side=right]:top-9 data-[side=right]:right-px data-[side=right]:bottom-px data-[side=right]:h-auto data-[side=right]:w-3/4 data-[side=right]:border-l data-[side=top]:inset-x-px data-[side=top]:top-9 data-[side=top]:h-auto data-[side=top]:border-b data-[side=left]:sm:max-w-sm data-[side=right]:sm:max-w-sm data-open:animate-in data-open:fade-in-0 data-[side=bottom]:data-open:slide-in-from-bottom-10 data-[side=left]:data-open:slide-in-from-left-10 data-[side=right]:data-open:slide-in-from-right-10 data-[side=top]:data-open:slide-in-from-top-10 data-closed:animate-out data-closed:fade-out-0 data-[side=bottom]:data-closed:slide-out-to-bottom-10 data-[side=left]:data-closed:slide-out-to-left-10 data-[side=right]:data-closed:slide-out-to-right-10 data-[side=top]:data-closed:slide-out-to-top-10",
          className,
        )}
        {...props}
      >
        {children}
        {resizeHandle}
        {showCloseButton && (
          <SheetPrimitive.Close data-slot="sheet-close" asChild>
            <Button
              variant="ghost"
              className="absolute top-4 right-4"
              size="icon-sm"
            >
              <XIcon />
              <span className="sr-only">Close</span>
            </Button>
          </SheetPrimitive.Close>
        )}
      </SheetPrimitive.Content>
    </SheetPortal>
  );
}

function SheetHeader({ className, ...props }: React.ComponentProps<"div">) {
  return (
    <div
      data-slot="sheet-header"
      className={cn("flex flex-col gap-1.5 p-6", className)}
      {...props}
    />
  );
}

function SheetFooter({ className, ...props }: React.ComponentProps<"div">) {
  return (
    <div
      data-slot="sheet-footer"
      className={cn("mt-auto flex flex-col gap-2 p-6", className)}
      {...props}
    />
  );
}

function SheetTitle({
  className,
  ...props
}: React.ComponentProps<typeof SheetPrimitive.Title>) {
  return (
    <SheetPrimitive.Title
      data-slot="sheet-title"
      className={cn(
        "font-heading text-sm font-medium text-foreground",
        className,
      )}
      {...props}
    />
  );
}

function SheetDescription({
  className,
  ...props
}: React.ComponentProps<typeof SheetPrimitive.Description>) {
  return (
    <SheetPrimitive.Description
      data-slot="sheet-description"
      className={cn("text-xs/relaxed text-muted-foreground", className)}
      {...props}
    />
  );
}

export {
  Sheet,
  SheetTrigger,
  SheetClose,
  SheetContent,
  SheetHeader,
  SheetFooter,
  SheetTitle,
  SheetDescription,
};
