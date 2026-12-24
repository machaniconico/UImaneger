import { buildIdeUrl } from "../lib/ide-link.ts";

export function IdeLink({ root, file, line, compact }: {
  root?: string; file?: string; line?: number; compact?: boolean;
}) {
  const url = root && file && buildIdeUrl(root, file, line);
  if (!url) return null;
  const label = `${file} を IDE で開く`;
  return <a href={url} title={label} aria-label={compact ? label : undefined}
    className="inline-flex h-6 shrink-0 items-center self-center rounded px-1 text-[11px] text-accent-300 hover:bg-raised hover:underline focus-visible:outline-2 focus-visible:outline-accent-400">
    {compact ? "IDE" : "IDE で開く"}
  </a>;
}
