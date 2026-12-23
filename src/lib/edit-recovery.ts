import type { EditErrorCode } from "./types.ts";

export const recoveryHints = {
  STALE_PROPOSAL: "対象ファイルが更新されました。最新の内容で差分を作り直せます。",
  PROPOSAL_EXPIRED: "提案の期限が切れました。前の指示を使って新しい差分を作れます。",
  PROJECT_CHANGED: "プロジェクトが変わりました。開いているプロジェクトと編集対象を確認してください。",
  OUTPUT_TRUNCATED: "出力が途中で切れました。変更範囲を絞って指示を分けてください。",
  RATE_LIMITED: "利用上限に達しました。時間をおいてから再試行してください。",
  ROLLBACK_INCOMPLETE: "一部の変更が残っている可能性があります。次の編集の前に Git で差分を確認してください。",
} satisfies Partial<Record<EditErrorCode, string>>;

export type Recovery = keyof typeof recoveryHints;

export function recoveryCode(value: unknown): Recovery | undefined {
  if (!value || typeof value !== "object") return;
  const { code, editCode } = value as { code?: unknown; editCode?: unknown };
  for (const key of [editCode, code]) {
    if (typeof key === "string" && Object.hasOwn(recoveryHints, key)) return key as Recovery;
  }
}

export function invalidatesProposal(code?: Recovery) {
  return code === "STALE_PROPOSAL" || code === "PROPOSAL_EXPIRED" ||
    code === "PROJECT_CHANGED" || code === "ROLLBACK_INCOMPLETE";
}
