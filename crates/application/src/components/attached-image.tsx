import { daemonApi } from "@/api";
import { MessageDetail, MessagePart } from "@/types";
import { isWeb } from "@/lib/platform";
import { notify } from "@/lib/notify";
import { ExternalLink, FileTextIcon, LoaderCircle } from "lucide-react";
import { useState, useEffect } from "react";
import { Button } from "./ui/button";
import { Dialog, DialogContent, DialogTitle, DialogTrigger } from "./ui/dialog";

export type StoredImagePart = {
  attachmentId: string;
  filename?: string | null;
  mediaType: string;
};

async function openStoredAttachment(
  chatId: string,
  attachmentId: string,
  filename?: string | null,
) {
  let popup: Window | null = null;
  try {
    if (isWeb) {
      popup = window.open("", "_blank");
      if (!popup) {
        throw new Error("Allow pop-ups to open this attachment.");
      }
    } else {
      await daemonApi.openAttachmentInDefaultApp(
        chatId,
        attachmentId,
        filename,
      );
      return;
    }

    const attachment = await daemonApi.getAttachment(chatId, attachmentId);
    const bytes = Uint8Array.from(atob(attachment.data), (character) =>
      character.charCodeAt(0),
    );
    const url = URL.createObjectURL(
      new Blob([bytes], { type: attachment.media_type }),
    );
    const openedWindow = popup;
    const cleanup = window.setInterval(() => {
      if (openedWindow.closed) {
        window.clearInterval(cleanup);
        URL.revokeObjectURL(url);
      }
    }, 1_000);
    openedWindow.location.replace(url);
  } catch (error) {
    popup?.close();
    notify(
      error instanceof Error ? error.message : "Could not open attachment.",
      "error",
    );
  }
}

function StoredImage({
  chatId,
  image,
}: {
  chatId: string;
  image: StoredImagePart;
}) {
  const [source, setSource] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);
  const [previewFailed, setPreviewFailed] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const [opening, setOpening] = useState(false);

  const openImage = async () => {
    setOpening(true);
    await openStoredAttachment(chatId, image.attachmentId, image.filename);
    setOpening(false);
  };

  useEffect(() => {
    let active = true;
    queueMicrotask(() => {
      if (!active) return;
      setSource(null);
      setFailed(false);
    });
    void daemonApi
      .getAttachment(chatId, image.attachmentId)
      .then((result) => {
        if (active)
          setSource(`data:${result.media_type};base64,${result.data}`);
      })
      .catch(() => {
        if (active) setFailed(true);
      });
    return () => {
      active = false;
    };
  }, [chatId, image.attachmentId]);

  if (failed) {
    return (
      <div className="flex h-28 w-40 items-center justify-center rounded-lg border text-xs text-muted-foreground">
        Image unavailable
      </div>
    );
  }
  if (previewFailed) {
    return (
      <div className="flex h-28 w-40 flex-col items-center justify-center gap-2 rounded-lg border text-xs text-muted-foreground">
        <span>Preview unavailable</span>
        <Button
          aria-label={`Open ${image.filename || "attached image"}`}
          disabled={opening}
          onClick={() => void openImage()}
          size="sm"
          title={isWeb ? "Open in a new tab" : "Open with the default app"}
          variant="ghost"
        >
          {opening ? (
            <LoaderCircle className="size-3 animate-spin" />
          ) : (
            <ExternalLink className="size-3" />
          )}
          Open
        </Button>
      </div>
    );
  }
  return (
    <div className="h-40 max-w-64 overflow-hidden rounded-lg border bg-muted">
      {source ? (
        <Dialog open={expanded} onOpenChange={setExpanded}>
          <DialogTrigger asChild>
            <button
              type="button"
              className="size-full cursor-zoom-in rounded-lg outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2"
              aria-label={`Expand ${image.filename || "attached image"}`}
            >
              <img
                alt={image.filename || "Pasted image"}
                className="size-full object-contain"
                src={source}
                onError={() => setPreviewFailed(true)}
              />
            </button>
          </DialogTrigger>
          <DialogContent
            className="top-[calc(50%+1.125rem)] flex h-[85dvh] w-[90vw] max-w-none items-center justify-center overflow-hidden bg-transparent p-6 shadow-none ring-0 sm:max-w-none [&_[data-slot=dialog-close]]:top-3 [&_[data-slot=dialog-close]]:right-3 [&_[data-slot=dialog-close]]:bg-black/50 [&_[data-slot=dialog-close]]:text-white"
            onPointerDown={(event) => {
              const target = event.target;
              if (!(target instanceof HTMLImageElement)) {
                if (target === event.currentTarget) setExpanded(false);
                return;
              }

              const bounds = target.getBoundingClientRect();
              const imageRatio = target.naturalWidth / target.naturalHeight;
              const boxRatio = bounds.width / bounds.height;
              const renderedWidth =
                imageRatio > boxRatio
                  ? bounds.width
                  : bounds.height * imageRatio;
              const renderedHeight =
                imageRatio > boxRatio
                  ? bounds.width / imageRatio
                  : bounds.height;
              const left = bounds.left + (bounds.width - renderedWidth) / 2;
              const top = bounds.top + (bounds.height - renderedHeight) / 2;

              if (
                event.clientX < left ||
                event.clientX > left + renderedWidth ||
                event.clientY < top ||
                event.clientY > top + renderedHeight
              ) {
                setExpanded(false);
              }
            }}
          >
            <DialogTitle className="sr-only">
              {image.filename || "Attached image"}
            </DialogTitle>
            <img
              alt={image.filename || "Pasted image"}
              className="size-full object-contain"
              src={source}
              onError={() => setPreviewFailed(true)}
            />
          </DialogContent>
        </Dialog>
      ) : (
        <div className="flex size-full items-center justify-center">
          <LoaderCircle className="size-4 animate-spin text-muted-foreground" />
        </div>
      )}
    </div>
  );
}

function parseStoredImage(part: MessagePart): StoredImagePart | null {
  if (part.kind !== "image") return null;
  try {
    const value = JSON.parse(part.content_json) as Partial<StoredImagePart>;
    return typeof value.attachmentId === "string" &&
      typeof value.mediaType === "string"
      ? {
          attachmentId: value.attachmentId,
          filename: typeof value.filename === "string" ? value.filename : null,
          mediaType: value.mediaType,
        }
      : null;
  } catch {
    return null;
  }
}

export function AttachedImages({ item }: { item: MessageDetail }) {
  const images = item.parts
    .map(parseStoredImage)
    .filter((image): image is StoredImagePart => image !== null);
  if (images.length === 0) return null;
  return (
    <div className="mt-2 flex flex-wrap gap-2">
      {images.map((image) => (
        <StoredImage
          chatId={item.message.chat_id}
          image={image}
          key={image.attachmentId}
        />
      ))}
    </div>
  );
}

type StoredFilePart = {
  attachmentId: string;
  filename?: string | null;
  mediaType: string;
};

function parseStoredFile(part: MessagePart): StoredFilePart | null {
  if (part.kind !== "file") return null;
  try {
    const value = JSON.parse(part.content_json) as Partial<StoredFilePart>;
    return typeof value.attachmentId === "string" &&
      typeof value.mediaType === "string"
      ? {
          attachmentId: value.attachmentId,
          filename: typeof value.filename === "string" ? value.filename : null,
          mediaType: value.mediaType,
        }
      : null;
  } catch {
    return null;
  }
}

export function AttachedFiles({ item }: { item: MessageDetail }) {
  const files = item.parts
    .map(parseStoredFile)
    .filter((file): file is StoredFilePart => file !== null);
  if (files.length === 0) return null;

  return (
    <div className="mt-2 flex flex-wrap gap-2">
      {files.map((file) => (
        <StoredFileAttachment
          chatId={item.message.chat_id}
          key={file.attachmentId}
          file={file}
        />
      ))}
    </div>
  );
}

function StoredFileAttachment({
  chatId,
  file,
}: {
  chatId: string;
  file: StoredFilePart;
}) {
  const [opening, setOpening] = useState(false);
  const label = file.filename || "Text attachment";

  const open = async () => {
    setOpening(true);
    await openStoredAttachment(chatId, file.attachmentId, file.filename);
    setOpening(false);
  };

  return (
    <div className="flex items-center gap-1.5 rounded-md border px-2 py-1 text-sm">
      <FileTextIcon className="size-4 shrink-0 text-muted-foreground" />
      <span className="max-w-56 truncate" title={label}>
        {label}
      </span>
      <Button
        aria-label={`Open ${label}`}
        className="h-6 gap-1 px-1.5"
        disabled={opening}
        onClick={() => void open()}
        size="sm"
        title={isWeb ? "Open in a new tab" : "Open with the default app"}
        variant="ghost"
      >
        {opening ? (
          <LoaderCircle className="size-3 animate-spin" />
        ) : (
          <ExternalLink className="size-3" />
        )}
        <span>Open</span>
      </Button>
    </div>
  );
}
