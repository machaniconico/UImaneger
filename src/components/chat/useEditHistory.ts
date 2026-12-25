import { useEffect, useRef, useState, type RefObject } from "react";
import { api, getErrorMessage } from "../../lib/api.ts";
import { recoveryCode, type Recovery } from "../../lib/edit-recovery.ts";
import type { Msg } from "./EditMessageLog.tsx";
import { fileLabel } from "./chat-utils.ts";

interface HistoryOptions {
  root: string;
  busy: boolean;
  projectBusy: boolean;
  aliveRef: RefObject<boolean>;
  setBusy: (busy: boolean) => void;
  setRecovery: (recovery: Recovery | undefined) => void;
  log: (message: Msg) => void;
  reportFailure: (error: unknown) => void;
}

export function useEditHistory({
  root, busy, projectBusy, aliveRef, setBusy, setRecovery, log, reportFailure,
}: HistoryOptions) {
  const [undoDepth, setUndoDepth] = useState(0);
  const [redoDepth, setRedoDepth] = useState(0);
  /** 操作の応答で undo/redo 件数を更新するたびに進める(初回 status の古い結果を捨てるため) */
  const depthVersionRef = useRef(0);

  useEffect(() => {
    let alive = true;
    // 初回取得より後に適用・undo・redo の応答で件数が確定していたら、古い取得結果では上書きしない
    const versionAtStart = depthVersionRef.current;
    const isStale = () => !alive || depthVersionRef.current !== versionAtStart;
    api
      .status()
      .then((s) => {
        if (isStale()) return;
        setUndoDepth(s.undoDepth ?? 0);
        setRedoDepth(s.redoDepth ?? 0);
      })
      .catch(() => {
        // 取得に失敗しても件数は初期値 0 のまま。後から確定した値を 0 で消さない
      });
    return () => {
      alive = false;
    };
  }, []);

  useEffect(() => {
    const onApplied = (event: Event) => {
      const detail = event instanceof CustomEvent ? event.detail : undefined;
      if (!detail || (detail.root ?? "") !== root ||
          typeof detail.undoDepth !== "number" || typeof detail.redoDepth !== "number") return;
      depthVersionRef.current++;
      setUndoDepth(detail.undoDepth);
      setRedoDepth(detail.redoDepth);
    };
    window.addEventListener("uim:applied", onApplied);
    return () => window.removeEventListener("uim:applied", onApplied);
  }, [root]);

  async function refreshUndoDepth() {
    const s = await api.status();
    depthVersionRef.current++;
    setUndoDepth(s.undoDepth ?? 0);
  }

  async function refreshDepths() {
    const s = await api.status();
    depthVersionRef.current++;
    setUndoDepth(s.undoDepth ?? 0);
    setRedoDepth(s.redoDepth ?? 0);
  }

  function recordApply(res: { undoDepth?: number }) {
    depthVersionRef.current++;
    setUndoDepth((depth) => res.undoDepth ?? depth + 1);
    setRedoDepth(0);
  }

  // 履歴操作の競合では、直前の指示を別の対象に再送しない。
  function reportHistoryFailure(error: unknown) {
    const code = recoveryCode(error);
    if (code === "ROLLBACK_INCOMPLETE" || code === "PROJECT_CHANGED") reportFailure(error);
  }

  async function undo() {
    if (busy || projectBusy || undoDepth <= 0) return;
    setBusy(true);
    try {
      const res = await (root ? api.undoEdit(root) : api.undoEdit());
      if (!aliveRef.current) return;
      if (res.ok) {
        setRecovery(undefined);
        log({
          role: "system",
          ok: true,
          text: `↩ ${fileLabel(res.relFile, res.relFiles)} を元に戻しました`,
        });
        window.dispatchEvent(new CustomEvent("uim:applied"));
        depthVersionRef.current++;
        setUndoDepth(res.undoDepth ?? 0);
        setRedoDepth((depth) => res.redoDepth ?? depth + 1);
      } else {
        reportHistoryFailure(res);
        log({ role: "system", ok: false, text: "✗ " + (res.error || "undo失敗") });
        if (res.undoDepth != null) {
          depthVersionRef.current++;
          setUndoDepth(res.undoDepth);
        } else {
          await refreshUndoDepth().catch((statusError) => {
            console.error(statusError);
          });
        }
      }
    } catch (e) {
      if (!aliveRef.current) return;
      reportHistoryFailure(e);
      log({ role: "system", ok: false, text: "✗ " + getErrorMessage(e) });
      await refreshUndoDepth().catch((statusError) => {
        console.error(statusError);
      });
    } finally {
      setBusy(false);
    }
  }

  async function redo() {
    if (busy || projectBusy || redoDepth <= 0) return;
    setBusy(true);
    try {
      const res = await (root ? api.redoEdit(root) : api.redoEdit());
      if (!aliveRef.current) return;
      if (res.ok) {
        setRecovery(undefined);
        log({
          role: "system",
          ok: true,
          text: `↪ ${fileLabel(res.relFile, res.relFiles)} をやり直しました`,
        });
        window.dispatchEvent(new CustomEvent("uim:applied"));
        depthVersionRef.current++;
        setUndoDepth((depth) => res.undoDepth ?? depth + 1);
        setRedoDepth(res.redoDepth ?? 0);
      } else {
        reportHistoryFailure(res);
        log({ role: "system", ok: false, text: "✗ " + (res.error || "redo失敗") });
        await refreshDepths().catch((statusError) => {
          console.error(statusError);
        });
      }
    } catch (e) {
      if (!aliveRef.current) return;
      reportHistoryFailure(e);
      log({ role: "system", ok: false, text: "✗ " + getErrorMessage(e) });
      await refreshDepths().catch((statusError) => {
        console.error(statusError);
      });
    } finally {
      setBusy(false);
    }
  }

  return { undoDepth, redoDepth, undo, redo, recordApply };
}
