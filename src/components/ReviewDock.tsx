import { IdeLink } from "./IdeLink.tsx";
import { useState, type ReactNode } from "react";
import { ResizeHandle } from "./ResizeHandle.tsx";

interface Props {
  children: ReactNode;
  minimized: boolean;
  onMinimize: (value: boolean) => void;
  projectRoot?: string;
  relFile?: string;
  summary?: string;
  selecting?: boolean;
}

export function ReviewDock({ children, minimized, onMinimize, summary, projectRoot, relFile, selecting }: Props) {
  const [height, setHeight] = useState(340);
  const [large, setLarge] = useState(false);
  const button = "min-h-7 shrink-0 rounded px-2 text-neutral-300 hover:bg-raised hover:text-white";
  return (
    <section aria-label="変更レビュー"
      className="flex max-h-[80dvh] min-w-0 shrink-0 flex-col bg-surface"
      style={{ height: minimized ? "auto" : large ? "80dvh" : height }}>
      {!minimized && !large && (
        <ResizeHandle label="レビューの高さ" min={180} max={800} value={height} onChange={setHeight} />
      )}
      <header className="flex shrink-0 items-center gap-2 border-b border-raised px-3 py-1 text-xs">
        <h2 className="shrink-0 font-semibold text-accent-300">変更レビュー</h2>
        {selecting && <span className="shrink-0 text-info">部分選択中</span>}
        <span className="flex-1 truncate" title={summary}>{summary}</span>
        {/* 展開中は DiffView 側がファイル単位のリンクを出すので、最小化中だけ表示する */}
        {minimized && <IdeLink root={projectRoot} file={relFile} />}
        {!minimized && <button className={button} onClick={() => setLarge(!large)}>{large ? "元の高さに戻す" : "拡大"}</button>}
        <button className={button} aria-expanded={!minimized} aria-controls="review-body"
          onClick={() => onMinimize(!minimized)}>{minimized ? "展開" : "最小化"}</button>
      </header>
      <div id="review-body" hidden={minimized} className="review-content min-h-0 flex-1 overflow-auto p-2">
        {children}
      </div>
    </section>
  );
}
