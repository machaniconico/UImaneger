import { useEffect, useRef, useState } from "react";
import { api, getErrorMessage } from "../../lib/api.ts";
import type { EditRecipe } from "../../lib/types.ts";

interface Props {
  root: string;
  instruction: string;
  disabled: boolean;
  onPick: (text: string) => void;
}

const labels = { builtin: "標準", project: "プロジェクト", user: "自分" };

export function RecipePicker({ root, instruction, disabled, onPick }: Props) {
  const [open, setOpen] = useState(false);
  const [recipes, setRecipes] = useState<EditRecipe[] | null>(null);
  const [title, setTitle] = useState("");
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  const trigger = useRef<HTMLButtonElement>(null);
  const panel = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    let active = true;
    setRecipes(null);
    setError("");
    api.editRecipes(root || undefined).then(
      result => { if (active) setRecipes(result.recipes); },
      e => { if (active) setError(getErrorMessage(e)); },
    );
    function escape(event: KeyboardEvent) {
      if (event.key !== "Escape" || event.isComposing || event.keyCode === 229) return;
      event.preventDefault();
      setOpen(false);
      trigger.current?.focus();
    }
    function outside(event: PointerEvent) {
      if (event.target instanceof Node && !panel.current?.contains(event.target) &&
          !trigger.current?.contains(event.target)) setOpen(false);
    }
    document.addEventListener("keydown", escape, true);
    document.addEventListener("pointerdown", outside);
    return () => {
      active = false;
      document.removeEventListener("keydown", escape, true);
      document.removeEventListener("pointerdown", outside);
    };
  }, [open, root]);

  async function update(removeId?: string) {
    setPending(true);
    setError("");
    try {
      if (removeId) {
        await api.deleteEditRecipe(removeId);
        setRecipes(prev => prev?.filter(item => item.id !== removeId) ?? null);
      } else {
        const { recipe } = await api.createEditRecipe({ title: title.trim(), instruction });
        setRecipes(prev => [...(prev ?? []), recipe]);
        setTitle("");
      }
    } catch (e) {
      setError(getErrorMessage(e));
    } finally {
      setPending(false);
    }
  }

  return <>
    <button ref={trigger} type="button" className="uim-chip aria-expanded:border-accent-400 aria-expanded:bg-accent-950 aria-expanded:text-accent-300"
      aria-expanded={open}
      disabled={disabled || pending} onClick={() => setOpen(!open)}>レシピ</button>
    {open && <div ref={panel} role="dialog" aria-label="編集レシピ"
      className="absolute inset-x-2 bottom-full z-30 max-h-[45dvh] overflow-auto rounded-lg border border-neutral-700 bg-surface p-2 text-xs shadow-xl">
      <div className="mb-2 flex gap-1">
        <input aria-label="レシピのタイトル" placeholder="現在の指示にタイトルを付ける"
          className="min-w-0 flex-1 rounded-md border border-neutral-700 bg-raised px-2 focus:outline-accent-400"
          value={title} maxLength={80} onChange={e => setTitle(e.target.value)} disabled={pending} />
        <button type="button" className="uim-chip" disabled={disabled || pending || !recipes || !title.trim() || !instruction.trim()}
          onClick={() => void update()}>保存</button>
      </div>
      {error && <p role="alert" className="text-red-400">{error}</p>}
      {!recipes && !error && <p>読み込み中…</p>}
      {recipes?.map(recipe => (
        <div key={recipe.id} className="flex items-center gap-1 border-t border-neutral-800">
          <button type="button" disabled={disabled || pending} aria-label={recipe.title}
            className="min-w-0 flex-1 rounded p-2 text-left hover:bg-raised focus-visible:outline-accent-400"
            onClick={() => { setOpen(false); onPick(recipe.instruction); }}>
            <span className="break-words font-medium">{recipe.title}</span>
            <span className="ml-2 inline-block rounded-full border border-neutral-700 bg-neutral-900 px-1.5 text-[11px] text-neutral-400">{labels[recipe.source]}</span>
            <span className="mt-1 line-clamp-2 leading-relaxed text-neutral-400 [overflow-wrap:anywhere]" title={recipe.instruction}>{recipe.instruction}</span>
          </button>
          {recipe.source === "user" && <button type="button" className="uim-chip" disabled={disabled || pending}
            aria-label={`${recipe.title} を削除`} onClick={() => void update(recipe.id)}>削除</button>}
        </div>
      ))}
    </div>}
  </>;
}
