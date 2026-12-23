import type { Candidate } from "../lib/types.ts";

interface Props {
  candidates: Candidate[];
  busy?: boolean;
  /** プロジェクトルート。指定時は絶対パスからプロジェクト相対パスを導出して表示・title に使う。 */
  root?: string;
  onPick: (c: Candidate) => void;
}

function splitPathSegments(file: string): string[] {
  return file.split(/[\\/]/).filter(Boolean);
}

/**
 * root が指定されている場合、file の先頭から root プレフィックスを除去した
 * プロジェクト相対パス（`/` 区切り）を返す。一致しない場合は元の file を返す。
 */
export function toRelativePath(file: string, root?: string): string {
  if (!root) return file;
  const normFile = file.replace(/\\/g, "/");
  const normRoot = root.replace(/\\/g, "/").replace(/\/+$/, "");
  if (!normRoot) return file;
  const prefix = `${normRoot}/`;
  if (normFile.startsWith(prefix)) {
    return normFile.slice(prefix.length);
  }
  return file;
}

/**
 * 候補ファイル一覧に対して、基本は末尾 2 セグメントを表示しつつ、
 * 異なるファイル間で表示が衝突する場合は区別できる最小の末尾パスまで拡張する。
 */
function buildDisplayPaths(files: string[]): Map<string, string> {
  const uniqueFiles = Array.from(new Set(files));
  const segmentsByFile = new Map<string, string[]>();
  const depthByFile = new Map<string, number>();

  for (const file of uniqueFiles) {
    const segs = splitPathSegments(file);
    segmentsByFile.set(file, segs);
    depthByFile.set(file, Math.min(2, segs.length));
  }

  const format = (file: string): string => {
    const segs = segmentsByFile.get(file) ?? [];
    if (segs.length === 0) return file;
    const depth = depthByFile.get(file) ?? Math.min(2, segs.length);
    return segs.slice(-depth).join("/");
  };

  while (true) {
    const groups = new Map<string, string[]>();
    for (const file of uniqueFiles) {
      const label = format(file);
      const list = groups.get(label);
      if (list) list.push(file);
      else groups.set(label, [file]);
    }

    let expanded = false;
    for (const group of groups.values()) {
      if (group.length <= 1) continue;
      for (const file of group) {
        const segs = segmentsByFile.get(file) ?? [];
        const current = depthByFile.get(file) ?? 0;
        if (current < segs.length) {
          depthByFile.set(file, current + 1);
          expanded = true;
        }
      }
    }
    if (!expanded) break;
  }

  const result = new Map<string, string>();
  for (const file of uniqueFiles) {
    result.set(file, format(file));
  }
  return result;
}

/** 確度が低い/複数候補のとき、ソース候補をユーザーに選ばせる。 */
export function Candidates({ candidates, busy, root, onPick }: Props) {
  if (!candidates.length) return null;
  const fullPaths = candidates.map((c) => toRelativePath(c.file, root));
  const displayPaths = buildDisplayPaths(fullPaths);
  return (
    <div
      role="region"
      aria-label="編集候補ファイル一覧"
      className="flex flex-col gap-1 rounded border border-amber-700/60 bg-amber-950/30 p-2 text-xs"
    >
      <div className="text-amber-300">
        確定できませんでした。対象の箇所を選んでください:
      </div>
      <div className="flex flex-col gap-1">
        {candidates.map((c, i) => {
          const fullPath = fullPaths[i];
          const rel = displayPaths.get(fullPath) ?? fullPath;
          return (
            <button
              key={`${c.file}:${c.line}:${i}`}
              type="button"
              title={`${fullPath}:${c.line}`}
              onClick={() => onPick(c)}
              disabled={busy}
              className="rounded border border-neutral-700 bg-neutral-900 px-2 py-1 text-left hover:border-amber-500 disabled:opacity-50"
            >
              <div className="flex items-baseline text-neutral-300">
                <span className="min-w-0 truncate">{rel}</span>
                <span className="shrink-0">:{c.line}</span>
              </div>
              <div className="truncate text-neutral-500">{c.preview}</div>
            </button>
          );
        })}
      </div>
    </div>
  );
}
