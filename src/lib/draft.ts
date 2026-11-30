export const INSTRUCTION_DRAFT_PREFIX = "uim:draft:instruction:";

export function instructionDraftKey(root: string): string {
  return `${INSTRUCTION_DRAFT_PREFIX}${root}`;
}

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

/** 指定した root 以外の指示文下書きキーを sessionStorage から削除する。root が空なら全て削除する。 */
export function pruneInstructionDrafts(activeRoot?: string): void {
  try {
    const keepKey = activeRoot ? instructionDraftKey(activeRoot) : null;
    const keysToRemove: string[] = [];
    for (let i = 0; i < sessionStorage.length; i++) {
      const key = sessionStorage.key(i);
      if (key && key.startsWith(INSTRUCTION_DRAFT_PREFIX) && key !== keepKey) {
        keysToRemove.push(key);
      }
    }
    for (const key of keysToRemove) {
      sessionStorage.removeItem(key);
    }
  } catch {
    // 保存できなくても入力自体は続けられる
  }
}
