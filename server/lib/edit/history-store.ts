import { isAbsolute, resolve } from "node:path";
import { configPath, writePrivateJson } from "../llm-settings.ts";
import { privateLocation, readRegularText } from "./private-file.ts";
import { sliceUtf8Bytes } from "../utf8.ts";

export interface HistoryRecord {
  id: string;
  relFile: string;
  relFiles?: string[];
  summary?: string;
  instruction?: string;
  diff?: string;
  appliedAt: string;
  kind: "apply" | "undo" | "redo";
}
type Project = { root: string; entries: HistoryRecord[] };
export const DIFF_LIMIT = 16 * 1024;

function location(root: string) {
  const override = process.env.UIM_HISTORY_PATH;
  const file = override && isAbsolute(override) ? resolve(override) : configPath("history.json");
  const loc = privateLocation(file, root);
  if (loc?.project) return { file, project: loc.project };
}

// 保存・再読込ともに許可したフィールドだけを通す。
function record(value: HistoryRecord): HistoryRecord {
  const { id, relFile, relFiles, summary, instruction, diff, appliedAt, kind } = value;
  if (![id, relFile, appliedAt].every(s => typeof s === "string") ||
      !["apply", "undo", "redo"].includes(kind) ||
      (relFiles !== undefined && (!Array.isArray(relFiles) || !relFiles.every(f => typeof f === "string"))) ||
      ![summary, instruction, diff].every(s => s === undefined || typeof s === "string"))
    throw new Error("Invalid history");
  return { id, relFile, relFiles, summary, instruction, appliedAt, kind,
    diff: diff && sliceUtf8Bytes(diff, DIFF_LIMIT) };
}

function parseHistory(raw: string): Project[] {
  try {
    const data = JSON.parse(raw);
    if (data.version !== 1 || !Array.isArray(data.projects)) throw new Error("Invalid history");
    return data.projects.slice(0, 20).map(({ root, entries }: Project) => {
      if (typeof root !== "string" || !Array.isArray(entries)) throw new Error("Invalid project");
      return { root, entries: entries.slice(0, 100).map(record) };
    });
  } catch {
    // JSON・構造の破損だけを空の履歴として扱い、次の追記で再構築する。
    return [];
  }
}

function load(file: string): Project[] {
  const raw = readRegularText(file, 128 * 1024 * 1024);
  return raw === undefined ? [] : parseHistory(raw);
}

export function readHistory(root: string): HistoryRecord[] {
  try {
    const loc = location(root);
    if (loc) return load(loc.file).find(p => p.root === loc.project)?.entries ?? [];
  } catch { /* 破損・読込失敗時はメモリ内履歴だけを表示 */ }
  return [];
}

export function appendHistory(root: string, entry: HistoryRecord) {
  try {
    const loc = location(root);
    if (!loc) return;
    const projects = load(loc.file);
    const previous = projects.find(p => p.root === loc.project)?.entries ?? [];
    const entries = [record(entry), ...previous.filter(e => e.id !== entry.id)].slice(0, 100);
    const others = projects.filter(p => p.root !== loc.project).slice(0, 19);
    writePrivateJson(loc.file, { version: 1, projects: [{ root: loc.project, entries }, ...others] });
  } catch { /* 履歴の保存失敗で適用済みの操作を失敗扱いにしない */ }
}
