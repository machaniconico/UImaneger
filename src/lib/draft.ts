/** 再読込で消えたくない入力途中の値だけを sessionStorage に退避する(失敗しても動作は変えない)。 */
export function readDraft(key: string): string {
  try {
    return sessionStorage.getItem(key) ?? "";
  } catch {
    return "";
  }
}

export function writeDraft(key: string, value: string): void {
  try {
    if (value) sessionStorage.setItem(key, value);
    else sessionStorage.removeItem(key);
  } catch {
    // 保存できなくても入力自体は続けられる
  }
}
