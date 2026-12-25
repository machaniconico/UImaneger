import { afterEach, expect, it } from "vitest";
import {
  CheckpointValidationError, clearCheckpoints, createCheckpoint, deleteCheckpoint,
  getCheckpoint, isCheckpointValid, listCheckpoints, shiftCheckpoints,
} from "./checkpoint-store.ts";

afterEach(clearCheckpoints);

it("名前を整え、作成時の深さと最新の提案を保持する", () => {
  const stack = [{ proposalId: "a" }, { proposalId: "b" }];
  const cp = createCheckpoint(" 前半 ", stack);
  expect(cp).toMatchObject({ label: "前半", undoDepth: 2, anchorId: "b" });
  expect(new Date(cp.createdAt).toISOString()).toBe(cp.createdAt);
  expect(isCheckpointValid(cp, [...stack, { proposalId: "c" }])).toBe(true);
  expect(isCheckpointValid(cp, stack.slice(0, 1))).toBe(false);
  expect(isCheckpointValid(cp, [stack[0], { proposalId: "c" }])).toBe(false);
});

it("空の履歴から始められ、古い手の脱落後は復元できない", () => {
  const cp = createCheckpoint("開始", []);
  expect(cp.anchorId).toBeNull();
  const stack = [{ proposalId: "a" }];
  expect(isCheckpointValid(cp, stack)).toBe(true);
  shiftCheckpoints("a");
  expect(isCheckpointValid(cp, stack)).toBe(false);
  expect(isCheckpointValid(createCheckpoint("今", stack), stack)).toBe(true);
});

it("最古の手が脱落するたびに保存位置をずらし、復元可能な境界まで保持する", () => {
  const stack = [{ proposalId: "a" }, { proposalId: "b" }, { proposalId: "c" }];
  const cp = createCheckpoint("2手目", stack.slice(0, 2));
  shiftCheckpoints("a");
  expect(cp).toMatchObject({ undoDepth: 1, anchorId: "b" });
  expect(isCheckpointValid(cp, stack.slice(1))).toBe(true);
  shiftCheckpoints("b");
  expect(cp).toMatchObject({ undoDepth: 0, anchorId: null });
  expect(isCheckpointValid(cp, stack.slice(2))).toBe(true);
  shiftCheckpoints("c");
  expect(isCheckpointValid(cp, [])).toBe(false);
});

it("別分岐の1手目は脱落時に深さ0として復活しない", () => {
  const cp = createCheckpoint("元の分岐", [{ proposalId: "a" }]);
  shiftCheckpoints("b");
  expect(isCheckpointValid(cp, [])).toBe(false);
  shiftCheckpoints("a");
  expect(isCheckpointValid(cp, [])).toBe(false);
});

it("不正な名前と21件目を拒否し、削除・クリアを反映する", () => {
  for (const value of [null, 1, " ", "あ".repeat(81)])
    expect(() => createCheckpoint(value, [])).toThrow(CheckpointValidationError);
  const cp = createCheckpoint(" " + "あ".repeat(80) + " ", []);
  for (let i = 1; i < 20; i++) createCheckpoint(String(i), []);
  expect(() => createCheckpoint("超過", [])).toThrow(CheckpointValidationError);
  expect(listCheckpoints()).toHaveLength(20);
  expect(getCheckpoint(cp.id)).toEqual(cp);
  expect(deleteCheckpoint(cp.id)).toBe(true);
  expect(deleteCheckpoint(cp.id)).toBe(false);
  expect(getCheckpoint(cp.id)).toBeUndefined();
  createCheckpoint("追加", []);
  clearCheckpoints();
  expect(listCheckpoints()).toEqual([]);
});
