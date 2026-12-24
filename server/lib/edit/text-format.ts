export function withBom(content: string, hadBom: boolean): string {
  const withoutBom = content.startsWith("\uFEFF") ? content.slice(1) : content;
  return hadBom ? `\uFEFF${withoutBom}` : withoutBom;
}

function countEols(content: string): { crlf: number; bareLf: number } {
  let crlf = 0;
  let bareLf = 0;
  for (let i = 0; i < content.length; i++) {
    if (content[i] !== "\n") continue;
    if (i > 0 && content[i - 1] === "\r") crlf++;
    else bareLf++;
  }
  return { crlf, bareLf };
}

export function restoreDominantCrLf(original: string, edited: string): string {
  const { crlf, bareLf } = countEols(original);
  if (crlf <= bareLf) return edited;

  let restored = "";
  for (let i = 0; i < edited.length; i++) {
    const ch = edited[i];
    if (ch === "\n" && (i === 0 || edited[i - 1] !== "\r")) {
      restored += "\r\n";
    } else {
      restored += ch;
    }
  }
  return restored;
}
