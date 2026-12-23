import type { CompareMode } from "./comparison.ts";

export const sidebarTabs = ["編集", "Git", "履歴"] as const;
export type SidebarTab = typeof sidebarTabs[number];

export interface Command {
  label: string;
  key?: string;
  disabled?: boolean;
  run: () => void;
}

export const comparisonCommands = [
  { mode: "side-by-side", label: "比較表示　左右並列", key: "1" },
  { mode: "wipe", label: "比較表示　ワイプ", key: "2" },
  { mode: "opacity", label: "比較表示　透過", key: "3" },
  { mode: "multi", label: "比較表示　マルチ幅", key: "4" },
] as const satisfies readonly { mode: CompareMode; label: string; key: string }[];

export function shortcut(event: KeyboardEvent, commands: Command[], toggle: () => void) {
  if (event.defaultPrevented || event.isComposing || event.keyCode === 229 ||
      event.altKey || event.shiftKey) return;
  const key = event.key.toLowerCase();
  if (event.ctrlKey || event.metaKey) {
    if (key === "k") {
      event.preventDefault();
      if (!event.repeat) toggle();
    }
    return;
  }
  if (event.repeat || document.querySelector("dialog[open], [role=alertdialog]")) return;
  const target = event.target instanceof Element ? event.target : document.activeElement;
  if (target?.closest('input,textarea,select,[contenteditable],[role="textbox"],[role="combobox"]')) return;
  const command = commands.find(c => c.key === key && !c.disabled);
  if (command) {
    event.preventDefault();
    command.run();
  }
}
