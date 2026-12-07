// Voice playback follows the reply while the chat retains its full Markdown.
export function createSpokenReplyFormatter() {
  let atLineStart = true;
  let fence: string | undefined;
  let announcedCode = false;

  return (chunk: string): string => {
    const prose: string[] = [];
    for (const line of chunk.match(/[^\n]*\n|[^\n]+/gu) ?? []) {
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
      prose.push(
        text
          .replace(/!?\[([^\]\n]+)\]\((?:[^()\n]|\([^()\n]*\))*\)/gu, "$1")
          .replace(/`+([^`\n]+)`+/gu, "$1")
          .replace(/(\*\*|__|~~)(\S[^\n]*?)\1/gu, "$2")
          .replace(/(^|[\s(])([*_])(\S[^\n]*?)\2(?=$|[\s.,!?:;)])/gu, "$1$3")
          .trim(),
      );
    }
    return prose.filter(Boolean).join(" ");
  };
}
