import { relative, resolve } from "node:path";

export const EXPECTED_ROOT_MISMATCH_ERROR =
  "開いているプロジェクトが切り替わっています。画面を更新してからやり直してください。";

export function isSameProjectRoot(currentRoot: string, expectedRoot: string): boolean {
  if (!expectedRoot.trim()) return false;
  return resolve(currentRoot) === resolve(expectedRoot);
}

export function parseExpectedRoot(
  value: unknown
):
  | { ok: true; expectedRoot: string | undefined }
  | { ok: false; error: string } {
  if (value === undefined) return { ok: true, expectedRoot: undefined };
  if (typeof value !== "string") {
    return { ok: false, error: "expectedRoot は文字列である必要があります" };
  }
  return { ok: true, expectedRoot: value };
}

export function checkExpectedRoot(
  currentRoot: string | null,
  expectedRoot: string | undefined,
  entryRoot?: string | null
): { status: 409; error: string } | null {
  if (expectedRoot !== undefined) {
    if (!currentRoot || !isSameProjectRoot(currentRoot, expectedRoot)) {
      return { status: 409, error: EXPECTED_ROOT_MISMATCH_ERROR };
    }
    return null;
  }
  if (entryRoot !== undefined && currentRoot !== entryRoot) {
    return { status: 409, error: EXPECTED_ROOT_MISMATCH_ERROR };
  }
  return null;
}

export function portableRelative(parent: string, child: string): string {
  const rel = relative(parent, child);
  // POSIX の "\\" はファイル名の一部なので、区切りの正規化は Windows だけで行う
  // ("a\\b.ts" と "a/b.ts" を同じパスに潰さない)。
  return process.platform === "win32" ? rel.replace(/\\/g, "/") : rel;
}
