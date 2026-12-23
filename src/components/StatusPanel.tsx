import type { StatusResp } from "../lib/api.ts";

/** エラーログを分類して分かりやすい日本語ヒントにする。 */
function classify(logs: string[]): string | null {
  const text = logs.join("\n").toLowerCase();
  if (!text) return null;
  if (text.includes("eaddrinuse") || text.includes("port") && text.includes("use"))
    return "ポートが使用中です。別プロセスを停止するか再起動してください。";
  if (text.includes("command not found") || text.includes("enoent"))
    return "起動コマンドが見つかりません。対象プロジェクトの依存をインストールしてください。";
  if (text.includes("cannot find module") || text.includes("module not found"))
    return "依存が不足しています。対象プロジェクトで npm install 等を実行してください。";
  if (text.includes("error") && text.includes("install"))
    return "依存のインストールに失敗した可能性があります。";
  return null;
}

interface Props {
  /** App が 3 秒ごとに取得して保持する最新ステータス(取得は App 1 か所) */
  status: StatusResp | null;
  /** 取得に失敗している間は古い running / API key OK を出さない */
  offline: boolean;
}

export function StatusPanel({ status: st, offline }: Props) {
  const info = offline ? null : st?.info;
  const logs = offline ? [] : st?.logs ?? [];
  const hint = classify(logs);

  const gitModeLabel: Record<string, string> = {
    worktree: "git worktree",
    snapshot: "スナップショット",
    none: "git無し",
  };

  return (
    <div className="border-t border-neutral-800 bg-neutral-950 px-3 pb-2.5 pt-2 text-[11px] text-neutral-400">
      <div className="mb-1 flex items-center justify-between">
        <span className="text-[10px] font-semibold uppercase tracking-wide text-neutral-400">ステータス</span>
        {offline ? (
          <span className="rounded-full bg-red-500/10 px-2 py-0.5 text-[10px] font-medium text-red-400 ring-1 ring-inset ring-red-500/20">
            接続不可
          </span>
        ) : st?.hasKey ? (
          // 上部の ProjectBar に同じバッジがあるので、ここは控えめな補助表示にする
          <span className="inline-flex items-center gap-1 text-[10px] text-neutral-400">
            <span aria-hidden="true" className="h-1.5 w-1.5 rounded-full bg-green-500" />
            API key OK
          </span>
        ) : (
          <span className="rounded-full bg-red-500/10 px-2 py-0.5 text-[10px] font-medium text-red-400 ring-1 ring-inset ring-red-500/20">
            API key 未設定
          </span>
        )}
      </div>

      {offline ? (
        <div role="alert" className="rounded bg-red-950/50 px-2 py-1 text-red-300">
          サーバに接続できません
        </div>
      ) : info ? (
        <div className="space-y-0.5">
          <div>
            FW: <span className="text-neutral-300">{info.framework}</span>
            {info.gitMode && (
              <span className="ml-2">
                ({gitModeLabel[info.gitMode] ?? info.gitMode})
              </span>
            )}
          </div>
          <div>
            前: {info.beforeProxyPort ?? "—"} / 後: {info.afterProxyPort ?? "—"}{" "}
            <span className={info.running ? "text-green-400" : "text-neutral-400"}>
              {info.running ? "● running" : "○ stopped"}
            </span>
          </div>
        </div>
      ) : (
        <div className="text-neutral-400">プロジェクト未オープン</div>
      )}

      {hint && (
        <div className="mt-1 rounded bg-red-950/50 px-2 py-1 text-red-300">
          {hint}
        </div>
      )}

      {logs.length > 0 && (
        <details className="mt-1">
          <summary className="cursor-pointer text-[10px] font-semibold uppercase tracking-wide text-neutral-400 transition-colors duration-150 hover:text-neutral-300">
            起動ログ ({logs.length})
          </summary>
          <pre className="mt-1 max-h-28 overflow-auto rounded bg-black/40 p-1 text-[10px] text-neutral-400">
            {logs.slice(-12).join("\n")}
          </pre>
        </details>
      )}
    </div>
  );
}
