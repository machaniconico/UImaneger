import { useState } from "react";
import type { QuickEditOperation } from "../../lib/types.ts";

interface Props {
  text: string;
  disabled: boolean;
  onSubmit: (operation: QuickEditOperation) => Promise<string | undefined>;
}

const tokens = (value: string) => value.split(/[ \t\r\n\f]+/).filter(Boolean);

export function QuickEditBar({ text, disabled, onSubmit }: Props) {
  const [open, setOpen] = useState(false);
  const [mode, setMode] = useState<QuickEditOperation["kind"]>("text");
  const [oldText, setOldText] = useState(text);
  const [newText, setNewText] = useState("");
  const [add, setAdd] = useState("");
  const [remove, setRemove] = useState("");
  const [error, setError] = useState("");
  const field = "min-w-0 w-full rounded border border-neutral-700 bg-neutral-950 px-2 py-1";

  async function submit() {
    setError("");
    const message = await onSubmit(mode === "text"
      ? { kind: "text", oldText, newText }
      : { kind: "class", add: tokens(add), remove: tokens(remove) });
    if (message) setError(message);
    else setOpen(false);
  }

  return (
    <div className="max-h-[35vh] overflow-auto border-b border-neutral-800 px-3 py-2 text-xs">
      <button type="button" className="uim-chip" aria-expanded={open}
        onClick={() => setOpen(!open)}>即時編集 (LLM不要)</button>
      {open && (
        <form onSubmit={event => { event.preventDefault(); if (!disabled) void submit(); }}>
          <fieldset disabled={disabled} className="mt-2 grid gap-2">
            <div className="flex flex-wrap gap-2">
              {(["text", "class"] as const).map(kind =>
                <button key={kind} type="button" aria-pressed={mode === kind}
                  className="uim-chip aria-pressed:text-accent-300"
                  onClick={() => { setMode(kind); setError(""); }}>
                  {kind === "text" ? "文言置換" : "クラス追加/削除"}
                </button>)}
            </div>
            {mode === "text" ? <>
              <label>置換前の文言<input className={field} required value={oldText}
                onChange={e => setOldText(e.target.value)} /></label>
              <label>置換後の文言<input className={field} value={newText} placeholder="空欄で削除"
                onChange={e => setNewText(e.target.value)} /></label>
            </> : <>
              <label>追加するクラス<input className={field} value={add} placeholder="空白区切り"
                onChange={e => setAdd(e.target.value)} /></label>
              <label>削除するクラス<input className={field} value={remove} placeholder="空白区切り"
                onChange={e => setRemove(e.target.value)} /></label>
            </>}
            {error && <p role="alert" className="text-warning">{error}</p>}
            <button className="uim-chip" disabled={mode === "class" && !tokens(add).length && !tokens(remove).length}>
              即時差分を作成
            </button>
          </fieldset>
        </form>
      )}
    </div>
  );
}
