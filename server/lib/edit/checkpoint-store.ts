import { randomUUID } from "node:crypto";
import type { EditCheckpoint } from "../../../src/lib/types.ts";

export type { EditCheckpoint };
export class CheckpointValidationError extends Error {}

type UndoStack = readonly { proposalId: string }[];
const checkpoints = new Map<string, EditCheckpoint>();
const stale = new WeakSet<EditCheckpoint>();

export function createCheckpoint(value: unknown, undoStack: UndoStack): EditCheckpoint {
  const label = typeof value === "string" ? value.trim() : "";
  if (!label || label.length > 80)
    throw new CheckpointValidationError("名前は1〜80文字で入力してください。");
  if (checkpoints.size >= 20)
    throw new CheckpointValidationError("チェックポイントは20件までです。不要なものを削除してください。");
  const checkpoint = {
    id: randomUUID(), label, createdAt: new Date().toISOString(),
    undoDepth: undoStack.length, anchorId: undoStack.at(-1)?.proposalId ?? null,
  };
  checkpoints.set(checkpoint.id, checkpoint);
  return checkpoint;
}

export function listCheckpoints() {
  return [...checkpoints.values()].reverse();
}

export function getCheckpoint(id: string) {
  return checkpoints.get(id);
}

export function deleteCheckpoint(id: string) {
  return checkpoints.delete(id);
}

export function clearCheckpoints() {
  checkpoints.clear();
}

// 深さ0では分岐を識別できないため、最後のアンカーを外す前に照合する。
export function shiftCheckpoints(droppedEntryId: string) {
  for (const cp of checkpoints.values()) {
    if (stale.has(cp)) continue;
    if (cp.undoDepth === 0 || (cp.undoDepth === 1 && cp.anchorId !== droppedEntryId)) {
      stale.add(cp);
      continue;
    }
    cp.undoDepth--;
    if (cp.undoDepth === 0) cp.anchorId = null;
  }
}

export function isCheckpointValid(cp: EditCheckpoint, undoStack: UndoStack) {
  return !stale.has(cp) && undoStack.length >= cp.undoDepth &&
    (cp.undoDepth === 0 ? null : undoStack[cp.undoDepth - 1]?.proposalId) === cp.anchorId;
}
