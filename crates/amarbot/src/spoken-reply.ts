// Voice playback follows the reply while the chat retains its full Markdown.
export function createSpokenReplyFormatter() {
  let atLineStart = true;
  let fence: string | undefined;
  let announcedCode = false;
  let pending = "";

  return (chunk: string, final = false): string => {
    const input = pending + chunk;
    pending = "";
    const prose: string[] = [];
    for (const line of input.match(/[^\n]*\n|[^\n]+/gu) ?? []) {
      // Wait for the rest of a Markdown link, table row, or fence before
      // formatting it. Plain sentences can still play as soon as they arrive.
      if (!final && !line.endsWith("\n") && /[\[|]|^ {0,3}(?:`{1,}|~{1,})/u.test(line)) {
        pending = line;
        break;
      }
      const startingLine = atLineStart;
      atLineStart = line.endsWith("\n");
      const opening = startingLine
        ? /^ {0,3}(`{3,}|~{3,})([^\r\n]*)/u.exec(line)
        : null;
      const marker = opening?.[1];

      if (fence) {
        if (
          marker &&
          marker[0] === fence[0] &&
          marker.length >= fence.length &&
          !opening?.[2]?.trim()
        ) {
          fence = undefined;
        }
        continue;
      }
      if (marker) {
        fence = marker;
        if (!announcedCode) {
          prose.push("The code is in the chat.");
          announcedCode = true;
        }
        continue;
      }

      const text = startingLine
        ? line.replace(/^ {0,3}(?:#{1,6}\s+|>\s*|[-+*]\s+|\d{1,9}[.)]\s+)/u, "")
        : line;
      if (/^\s*\|?\s*:?-{3,}:?(?:\s*\|\s*:?-{3,}:?)+\s*\|?\s*$/u.test(text))
        continue;
      prose.push(
        text
          .replace(/!?\[([^\]\n]+)\]\((?:[^()\n]|\([^()\n]*\))*\)/gu, "$1")
          .replace(/`+([^`\n]+)`+/gu, "$1")
          .replace(/(\*\*|__|~~)(\S[^\n]*?)\1/gu, "$2")
          .replace(/(^|[\s(])([*_])(\S[^\n]*?)\2(?=$|[\s.,!?:;)])/gu, "$1$3")
          .replace(/(?:https?:|file:)\/\/[^\s<>]+/gu, "")
          .replace(/\/?(?:[\w.-]+\/)+([\w.-]+)\/?/gu, "$1")
          .replace(/\s*\|\s*/gu, ", ")
          .replace(/^[,\s]+|[,\s]+$/gu, "")
          .trim(),
      );
    }
    return prose.filter(Boolean).join(" ");
  };
}
