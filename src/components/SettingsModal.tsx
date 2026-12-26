import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type KeyboardEvent,
} from "react";
import { createPortal } from "react-dom";
import { api, getErrorMessage } from "../lib/api.ts";
import type {
  LlmProviderId,
  LlmSettingsPatch,
  LlmSettingsView,
} from "../lib/types.ts";

interface Props {
  open: boolean;
  onClose: () => void;
  onSaved: (view: LlmSettingsView) => void;
  onOpenerFocus?: () => void;
}

const ids = ["anthropic", "openai", "gemini"] as const;
const warnings = {
  ok: "",
  missing: "",
  insecure:
    "設定ファイルの権限が緩いため保存済みキーを使用していません。保存し直すと修復されます。",
  invalid: "設定ファイルを読み込めません。保存すると現在の内容を置き換えます。",
  symlink: "保存先がシンボリックリンクです。通常のファイルを指定してください。",
  "unsupported-version": "設定ファイルのバージョンが新しいため保存できません。",
  "invalid-path": "設定ファイルの保存先には絶対パスを指定してください。",
};
const secondary =
  "min-h-11 rounded-lg border border-neutral-600 px-3 hover:bg-raised disabled:opacity-50";
const field =
  "mt-1.5 block min-h-11 w-full rounded-lg border border-neutral-600 bg-base px-3 font-mono text-sm placeholder:text-neutral-400 disabled:opacity-60";

export function SettingsModal(props: Props) {
  return props.open
    ? createPortal(<SettingsDialog {...props} />, document.body)
    : null;
}

function SettingsDialog({ onClose, onSaved, onOpenerFocus }: Props) {
  const dialog = useRef<HTMLDialogElement>(null);
  const previousFocus = useRef<HTMLElement | null>(null);
  const [view, setView] = useState<LlmSettingsView>();
  const [id, setId] = useState<LlmProviderId>("anthropic");
  const [model, setModel] = useState("");
  const [key, setKey] = useState("");
  const [busy, setBusy] = useState<
    "load" | "save" | "delete" | "verify" | null
  >("load");
  const [error, setError] = useState("");
  const [result, setResult] = useState("");
  const [attempt, retry] = useState(0);
  const saving = busy === "save" || busy === "delete";
  const current = view?.providers[id];
  function clear() {
    setError("");
    setResult("");
  }
  function select(next: LlmProviderId, data: LlmSettingsView) {
    clear();
    setId(next);
    const item = data.providers[next];
    setModel(item.modelSource === "file" ? item.model : "");
    setKey("");
  }
  useLayoutEffect(() => {
    const node = dialog.current!;
    if (node.showModal) node.showModal();
    else node.open = true;
    const overflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    return () => {
      node.close?.();
      document.body.style.overflow = overflow;
    };
  }, []);
  useEffect(() => {
    let live = true;
    api
      .getLlmSettings()
      .then((data) => {
        if (!live) return;
        setView(data);
        select(data.activeProvider, data);
      })
      .catch((e) => {
        if (live) setError(getErrorMessage(e));
      })
      .finally(() => {
        if (live) setBusy(null);
      });
    return () => {
      live = false;
    };
  }, [attempt]);
  useLayoutEffect(() => {
    const node = dialog.current!;
    if (busy) {
      node.focus();
      return;
    }
    if (
      !node.contains(document.activeElement) ||
      document.activeElement === node
    ) {
      const previous = previousFocus.current;
      if (previous && node.contains(previous)) previous.focus();
      else node.querySelector<HTMLElement>("input,button:enabled")?.focus();
      previousFocus.current = null;
    }
  }, [busy]);
  function close() {
    if (saving) return;
    dialog.current?.close?.();
    onClose();
    onOpenerFocus?.();
  }
  function keyboard(e: KeyboardEvent<HTMLDialogElement>) {
    e.stopPropagation();
    if (e.key === "Escape") {
      e.preventDefault();
      if (!e.nativeEvent.isComposing && e.keyCode !== 229) close();
    }
    if (e.key !== "Tab") return;
    const items = Array.from(
      e.currentTarget.querySelectorAll<HTMLElement>(
        "input:not([type=radio]),input[type=radio]:checked,button",
      ),
    ).filter(item => !item.matches(":disabled"));
    const first = items[0],
      last = items.at(-1);
    const focused = document.activeElement;
    if (
      !items.length ||
      focused === e.currentTarget ||
      (!e.shiftKey && focused === last) ||
      (e.shiftKey &&
        (focused === first || !items.includes(focused as HTMLElement)))
    ) {
      e.preventDefault();
      (e.shiftKey ? last : first)?.focus();
    }
  }
  async function run(action: "save" | "verify" | "delete") {
    if (!view || !current || busy) return;
    clear();
    previousFocus.current = document.activeElement as HTMLElement | null;
    setBusy(action);
    const value = model.trim(),
      apiKey = key.trim();
    try {
      if (action === "verify") {
        const res = await api.verifyLlm({
          provider: id,
          ...(value
            ? { model: value }
            : current.modelSource === "file"
              ? { model: current.defaultModel }
              : {}),
          ...(apiKey ? { apiKey } : {}),
        });
        setResult(res.ok ? "✓ 接続できました" : "✗ " + res.error);
        return;
      }
      const patch: LlmSettingsPatch = {};
      const changes: { model?: string | null; apiKey?: string | null } = {};
      if (action === "delete") changes.apiKey = null;
      else {
        if (id !== view.activeProvider) patch.activeProvider = id;
        if (apiKey) changes.apiKey = apiKey;
        if (value && value !== current.model) changes.model = value;
        if (!value && current.modelSource === "file") changes.model = null;
      }
      if (Object.keys(changes).length) patch.providers = { [id]: changes };
      const saved = await api.saveLlmSettings(patch);
      onSaved(saved);
      if (action === "save") close();
      else {
        setView(saved);
        setKey("");
        setResult("保存済みのキーを削除しました。");
      }
    } catch (e) {
      setError(getErrorMessage(e));
    } finally {
      setBusy(null);
    }
  }
  return (
    <dialog
      role="dialog"
      aria-modal="true"
      aria-labelledby="llm-title"
      ref={dialog}
      tabIndex={-1}
      onKeyDown={keyboard}
      onCancel={(e) => {
        e.preventDefault();
        close();
      }}
      onClick={(e) => {
        if (e.target === e.currentTarget) close();
      }}
      className="m-auto max-h-[92dvh] w-[min(30rem,94vw)] overflow-y-auto rounded-2xl border border-neutral-700 bg-surface p-0 text-sm text-neutral-100 shadow-2xl backdrop:bg-black/70"
    >
      <form
        className="space-y-5 p-5 sm:p-6"
        onSubmit={(e) => {
          e.preventDefault();
          void run("save");
        }}
      >
        <h2 id="llm-title" className="text-lg font-semibold">
          LLM 設定
        </h2>
        {busy === "load" && <p role="status">設定を読み込んでいます…</p>}
        {view && current && (
          <>
            <fieldset disabled={!!busy} className="min-w-0 space-y-4">
              <div
                role="radiogroup"
                aria-label="プロバイダ"
                className="flex flex-wrap gap-1 rounded-xl bg-base p-1"
              >
                {ids.map((p) => (
                  <label
                    key={p}
                    className={`flex min-h-11 flex-1 cursor-pointer items-center justify-center gap-1.5 rounded-lg px-1 text-xs font-medium focus-within:ring-2 focus-within:ring-accent-400 sm:text-sm ${id === p ? "bg-raised text-white" : "text-neutral-400 hover:text-white"}`}
                  >
                    <input
                      type="radio"
                      name="provider"
                      className="size-3 accent-accent-400"
                      value={p}
                      checked={id === p}
                      onChange={() => select(p, view)}
                    />
                    {view.providers[p].label}
                  </label>
                ))}
              </div>
              <label className="block">
                モデル ID
                <input
                  className={field}
                  value={model}
                  placeholder={current.defaultModel}
                  spellCheck={false}
                  autoComplete="off"
                  onChange={(e) => {
                    clear();
                    setModel(e.target.value);
                  }}
                />
              </label>
              <div>
                <label className="block">
                  API キー
                  <input
                    className={field}
                    type="password"
                    autoComplete="off"
                    spellCheck={false}
                    value={key}
                    aria-describedby="key-state"
                    placeholder={
                      current.hasKey ? "変更する場合のみ入力" : "API キーを入力"
                    }
                    onChange={(e) => {
                      clear();
                      setKey(e.target.value);
                    }}
                  />
                </label>
                <div className="mt-1 flex flex-wrap items-center justify-between gap-x-2 text-xs">
                  <span id="key-state" className="py-2 text-neutral-300">
                    {current.keySource === "file"
                      ? "保存済みのキーを使用中"
                      : current.keySource === "env"
                        ? `環境変数 ${current.envVar} を使用中`
                        : "未設定"}
                  </span>
                  {current.keySource === "file" && (
                    <button
                      type="button"
                      disabled={!!busy}
                      className="rounded py-2 text-red-300 hover:underline disabled:opacity-50"
                      onClick={() => run("delete")}
                    >
                      キーを削除
                    </button>
                  )}
                </div>
              </div>
            </fieldset>
            {warnings[view.storage.status] && (
              <p className="max-w-[34em] text-pretty text-amber-300">{warnings[view.storage.status]}</p>
            )}
          </>
        )}
        <p className="max-w-[34em] border-l-2 border-accent-400 pl-3 text-xs leading-5 text-neutral-300 text-balance">
          編集時は対象ファイル全文・指示・添付画像が、選択したプロバイダへ送信されます。DOM
          の補助情報も含まれます。キーはこの端末に平文で保存されます。
        </p>
        {error && (
          <p role="alert" className="break-words text-red-300">
            {error}
          </p>
        )}
        {(result || (busy && busy !== "load")) && (
          <p role="status" className="text-accent-300">
            {result ||
              (busy === "verify"
                ? "接続を検証中…"
                : busy === "delete"
                  ? "削除中…"
                  : "保存中…")}
          </p>
        )}
        <div className="flex flex-wrap items-center justify-end gap-2">
          {view && (
            <button
              type="button"
              disabled={!!busy}
              className={secondary + " mr-auto"}
              onClick={() => run("verify")}
            >
              接続を検証
            </button>
          )}
          {!view && error && (
            <button
              type="button"
              className={secondary}
              onClick={() => {
                clear();
                setBusy("load");
                retry((n) => n + 1);
              }}
            >
              再試行
            </button>
          )}
          <button
            type="button"
            className="min-h-11 rounded-lg px-2 text-neutral-300 hover:bg-raised disabled:opacity-50"
            disabled={saving}
            onClick={close}
          >
            閉じる
          </button>
          {view && (
            <button
              type="submit"
              disabled={!!busy}
              className="min-h-11 rounded-lg bg-accent-600 px-5 font-medium text-white hover:bg-accent-500 disabled:opacity-50"
            >
              保存
            </button>
          )}
        </div>
      </form>
    </dialog>
  );
}
