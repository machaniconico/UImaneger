import type { LlmProviderId } from "../lib/types.ts";
import { useEffect, useRef, useState } from "react";
import type {
  Candidate,
  DomDescriptor,
  EditProposal,
} from "../lib/types.ts";
import { api, getErrorMessage } from "../lib/api.ts";
import {
  instructionDraftKey,
  pruneInstructionDrafts,
  readDraft,
  writeDraft,
} from "../lib/draft.ts";
import type { EditModel } from "../lib/api.ts";
import { DIFF_LINE_LIMIT, DiffView, splitDiffLines } from "./DiffView.tsx";
import { Candidates } from "./Candidates.tsx";
import { FilePicker } from "./FilePicker.tsx";
import {
  IMAGE_ACCEPT,
  IMAGE_MAX_BYTES_EACH,
  IMAGE_MAX_COUNT,
  base64Bytes,
  checkNewImage,
  imageDataUrl,
  imageFilesFromTransfer,
  newImageId,
  readFileAsBase64,
  shrinkToLimit,
} from "../lib/image-attach.ts";
import type { AttachedImage } from "../lib/image-attach.ts";

interface Msg {
  role: "user" | "system";
  text: string;
  ok?: boolean;
}

interface Props {
  selected: DomDescriptor | null;
  /** 要素を選んだプレビューペイン */
  selectedFrom?: "before" | "after" | null;
  hasKey: boolean;
  provider?: LlmProviderId;
  providerLabel?: string;
  llmModel?: string;
  onOpenSettings?: () => void;
  selectionModeActive?: boolean;
  onDeselect?: () => void;
  /** プロジェクトを開く/clone/停止している間は旧プロジェクトへの操作を止める */
  projectBusy?: boolean;
  /** 指示文の下書きをプロジェクトごとに退避するためのキー */
  root?: string;
  /** 明示的な停止時に未送信の指示文下書きだけをクリアするためのカウンタ */
  clearDraftNonce?: number;
  /** ストリームプレビュー(CDP / Flutter / Android)に接続中なら現在フレームを添付できる */
  streamConnected?: boolean;
}

function sameList(a: readonly string[], b: readonly string[]) {
  return a.length === b.length && a.every((value, i) => value === b[i]);
}

/** 適用・取り消し・やり直しの表示名(複数ファイルは「a, b」)。 */
function fileLabel(relFile?: string, relFiles?: string[]) {
  return relFiles && relFiles.length > 1 ? relFiles.join(", ") : relFile || "";
}

function descriptorLabel(d: DomDescriptor) {
  return `<${d.tag}${d.id ? ` #${d.id}` : ""}>${
    d.textSnippet ? ` "${d.textSnippet}"` : ""
  }`;
}

function sameDescriptor(a: DomDescriptor, b: DomDescriptor) {
  return (
    a.domPath === b.domPath &&
    a.tag === b.tag &&
    (a.id ?? "") === (b.id ?? "")
  );
}

export function Chat({
  selected,
  selectedFrom,
  hasKey,
  provider = "anthropic",
  providerLabel = "Anthropic",
  llmModel,
  onOpenSettings,
  selectionModeActive = false,
  onDeselect,
  projectBusy = false,
  root = "",
  clearDraftNonce = 0,
  streamConnected = false,
}: Props) {
  const draftKey = root ? instructionDraftKey(root) : "";
  const [instruction, setInstruction] = useState(() =>
    draftKey ? readDraft(draftKey) : ""
  );
  const clearDraftNonceRef = useRef(clearDraftNonce);
  clearDraftNonceRef.current = clearDraftNonce;
  const lastClearDraftNonceRef = useRef(clearDraftNonce);
  // unmount(= プロジェクト切替)後に届いた応答で状態・イベントを動かさない
  const aliveRef = useRef(true);
  useEffect(() => {
    aliveRef.current = true;
    return () => {
      aliveRef.current = false;
    };
  }, []);
  useEffect(() => {
    if (clearDraftNonce !== lastClearDraftNonceRef.current) {
      lastClearDraftNonceRef.current = clearDraftNonce;
      setInstruction("");
    }
  }, [clearDraftNonce]);
  useEffect(() => {
    if (root) pruneInstructionDrafts(root);
  }, [root]);
  useEffect(() => {
    if (draftKey) writeDraft(draftKey, instruction);
  }, [draftKey, instruction]);
  const [msgs, setMsgs] = useState<Msg[]>([]);
  const [busy, setBusy] = useState(false);
  const [proposal, setProposal] = useState<EditProposal | null>(null);
  const [diffExpanded, setDiffExpanded] = useState(false);
  const [candidates, setCandidates] = useState<Candidate[]>([]);
  const [lastInstruction, setLastInstruction] = useState("");
  // 参考画像(Vision)・ファイル直接指定
  const [images, setImages] = useState<AttachedImage[]>([]);
  const imagesRef = useRef<AttachedImage[]>([]);
  imagesRef.current = images;
  const lastImagesRef = useRef<AttachedImage[]>([]);
  /** 送信失敗で lastImagesRef の画像を入力欄へ戻した後か(以後は入力欄に残っている分だけを送る) */
  const lastImagesRestoredRef = useRef(false);
  const addQueueRef = useRef<Promise<void>>(Promise.resolve());
  const [imageError, setImageError] = useState("");
  const [dragActive, setDragActive] = useState(false);
  const [capturing, setCapturing] = useState(false);
  // 非同期読み込み中の添付(ファイル読込・画面スクショ取得)の数。0 より大きい間は送信できない
  // (読込中の画像が送信から漏れたり、失敗時の復元で消えたりしないようにする)。
  const [attachingCount, setAttachingCount] = useState(0);
  const attachingCountRef = useRef(0);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const [targetFiles, setTargetFiles] = useState<string[]>([]);
  // 提案を生成した時点のファイル指定(要素指定の提案では空)
  const [editFiles, setEditFiles] = useState<string[]>([]);
  const [undoDepth, setUndoDepth] = useState(0);
  const [redoDepth, setRedoDepth] = useState(0);
  /** 操作の応答で undo/redo 件数を更新するたびに進める(初回 status の古い結果を捨てるため) */
  const depthVersionRef = useRef(0);
  const [editModels, setEditModels] = useState<EditModel[]>([]);
  const [editModel, setEditModel] = useState("");
  const editModelRef = useRef("");
  // 実行中の生成・適用・undo/redo を中止するためのコントローラ
  const abortRef = useRef<AbortController | null>(null);
  const [cancellable, setCancellable] = useState(false);
  const logRef = useRef<HTMLDivElement>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const [generation, setGeneration] = useState<{
    stage: "resolving" | "generating";
    file?: string;
    chars?: number;
    tail?: string;
  } | null>(null);
  // 提案/候補を生成した時点の要素を固定保持 (その後 selected が変わっても誤マッチを防ぐ)
  const [editDescriptor, setEditDescriptor] = useState<DomDescriptor | null>(
    null
  );
  /** 編集の対象がある: 要素を選択済み、または編集するファイルを直接指定済み */
  const canEdit = Boolean(selected) || targetFiles.length > 0;
  const hasPendingSuggestion =
    candidates.length > 0 || Boolean(proposal && proposal.diff);
  const descriptorMismatch = Boolean(
    hasPendingSuggestion &&
      editDescriptor &&
      selected &&
      !sameDescriptor(editDescriptor, selected)
  );

  useEffect(() => {
    const el = logRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [msgs, busy, proposal, candidates]);

  useEffect(() => {
    let alive = true;
    editModelRef.current = "";
    setEditModels([]);
    setEditModel("");
    api
      .getModels()
      .then(({ models, default: defaultModel }) => {
        if (!alive) return;
        const stored = provider === "anthropic" ? localStorage.getItem("uim:edit-model") : null;
        const selectedModel =
          stored && models.some((model) => model.id === stored)
            ? stored
            : defaultModel;
        if (provider === "anthropic") localStorage.setItem("uim:edit-model", selectedModel);
        editModelRef.current = selectedModel;
        setEditModels(models);
        setEditModel(selectedModel);
      })
      .catch(() => {
        if (alive) {
          editModelRef.current = "";
          setEditModels([]);
          setEditModel("");
        }
      });
    return () => {
      alive = false;
    };
  }, [provider, llmModel]);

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

  useEffect(() => () => abortRef.current?.abort(), []);

  function beginAbortable() {
    const ac = new AbortController();
    abortRef.current = ac;
    setCancellable(true);
    return ac;
  }

  function endAbortable(ac: AbortController) {
    if (abortRef.current !== ac) return;
    abortRef.current = null;
    setCancellable(false);
  }

  function cancelCurrent() {
    abortRef.current?.abort();
  }

  function log(m: Msg) {
    setMsgs((prev) => [...prev, m]);
  }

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

  /** 添付一覧を差し替える。ref も同時に更新し、非同期処理が常に最新の一覧を基準にできるようにする。 */
  function replaceImages(next: AttachedImage[]) {
    imagesRef.current = next;
    setImages(next);
  }

  function changeAttachingCount(delta: number) {
    attachingCountRef.current += delta;
    setAttachingCount(attachingCountRef.current);
  }

  /**
   * 送信失敗時に送った画像を入力欄へ戻す。送信後に新しく添付された画像(現在の一覧)は消さず、
   * 送った画像をその前に戻す。上限(枚数・合計バイト数)を超える分の送信済み画像だけは戻さない。
   */
  function restoreSentImages(sent: AttachedImage[]) {
    // 戻した後は入力欄が正。ユーザーが入力欄から消した画像を候補の再選択で再送しない
    lastImagesRestoredRef.current = true;
    const current = imagesRef.current;
    const currentIds = new Set(current.map((image) => image.id));
    const kept: AttachedImage[] = [];
    let dropped = false;
    for (const image of sent) {
      if (currentIds.has(image.id)) continue;
      const problem = checkNewImage([...current, ...kept], {
        name: image.name,
        type: image.mediaType,
        bytes: image.bytes,
      });
      if (problem) {
        dropped = true;
        continue;
      }
      kept.push(image);
    }
    replaceImages([...kept, ...current]);
    if (dropped) {
      setImageError("添付の上限を超えるため、送信した画像の一部を入力欄へ戻せませんでした");
    }
  }

  /** 選択・ペースト・ドロップされたファイルを検証して添付する(同時実行は直列化して取りこぼさない)。 */
  function addImageFiles(files: File[]) {
    if (files.length === 0) return;
    changeAttachingCount(1);
    addQueueRef.current = addQueueRef.current.then(async () => {
      let error = "";
      for (const file of files) {
        const candidate = { name: file.name, type: file.type, bytes: file.size };
        // 読み込み前の確認(明らかに添付できないファイルは読まない)
        const early = checkNewImage(imagesRef.current, candidate);
        if (early) {
          error = early;
          break;
        }
        let data: string;
        try {
          data = await readFileAsBase64(file);
        } catch {
          error = `「${file.name || "画像"}」を読み込めませんでした`;
          break;
        }
        // 読み込み中に別の画像が削除・追加・送信されていることがある。読み込み開始時点の一覧ではなく
        // 現在の一覧を基準に、最大枚数・合計バイト数を確認して追加する(削除済みの画像を復活させない)。
        const latest = imagesRef.current;
        const problem = checkNewImage(latest, candidate);
        if (problem) {
          error = problem;
          break;
        }
        replaceImages([
          ...latest,
          {
            id: newImageId(),
            name: file.name || "画像",
            mediaType: file.type as AttachedImage["mediaType"],
            data,
            bytes: file.size,
          },
        ]);
      }
      setImageError(error);
    }).finally(() => changeAttachingCount(-1));
  }

  /** ストリームプレビューの現在フレームを参考画像として添付する。 */
  async function attachStreamFrame() {
    if (capturing || busy || projectBusy) return;
    setCapturing(true);
    changeAttachingCount(1);
    setImageError("");
    try {
      const { frame } = await api.streamFrame();
      let image: { mediaType: AttachedImage["mediaType"]; data: string } = {
        mediaType: frame.mimeType,
        data: frame.dataBase64,
      };
      if (base64Bytes(image.data) > IMAGE_MAX_BYTES_EACH) {
        const shrunk = await shrinkToLimit(image, IMAGE_MAX_BYTES_EACH);
        if (!shrunk) {
          setImageError(
            "画面スクショが大きすぎるため添付できません(1 枚 1 MiB まで)。画面サイズを小さくしてお試しください"
          );
          return;
        }
        image = shrunk;
      }
      const bytes = base64Bytes(image.data);
      const problem = checkNewImage(imagesRef.current, {
        name: "画面スクショ",
        type: image.mediaType,
        bytes,
      });
      if (problem) {
        setImageError(problem);
        return;
      }
      replaceImages([
        ...imagesRef.current,
        { id: newImageId(), name: "画面スクショ", ...image, bytes },
      ]);
    } catch (e) {
      setImageError("画面スクショを取得できませんでした: " + getErrorMessage(e));
    } finally {
      setCapturing(false);
      changeAttachingCount(-1);
    }
  }

  function removeImage(id: string) {
    replaceImages(imagesRef.current.filter((image) => image.id !== id));
    // 失敗で戻した画像を消した場合、候補の再選択で再送しない
    lastImagesRef.current = lastImagesRef.current.filter(
      (image) => image.id !== id
    );
    setImageError("");
  }

  function handleProposal(
    res: EditProposal,
    originalText?: string,
    restoreImages?: AttachedImage[]
  ) {
    if (res.ok && res.proposalId && res.diff) {
      setProposal(res);
      setCandidates(res.candidates ?? []);
      log({
        role: "system",
        text: "差分の準備ができました。承認または却下してください。",
      });
    } else if (res.candidates && res.candidates.length) {
      setProposal(null);
      setCandidates(res.candidates);
      log({ role: "system", ok: false, text: "候補から選んでください。" });
    } else {
      setProposal(null);
      setCandidates([]);
      if (originalText) {
        setInstruction(originalText);
        if (restoreImages) restoreSentImages(restoreImages);
      }
      log({
        role: "system",
        ok: false,
        text: "✗ " + (res.error || res.summary || "提案を作成できませんでした"),
      });
    }
  }

  async function send() {
    const text = instruction.trim();
    if (!text || !canEdit || busy || projectBusy) return;
    // 画像の読み込み中は送らない(読込中の画像が送信から漏れ、失敗時の復元で消えるのを防ぐ)
    if (attachingCountRef.current > 0) return;
    const startClearNonce = clearDraftNonceRef.current;
    const previousProposal = proposal;
    const previousEditDescriptor = editDescriptor;
    const previousEditFiles = editFiles;
    const sentImages = imagesRef.current;
    // 要素を選んでいれば要素編集を優先し、無ければ直接指定したファイルを編集する
    const fileMode = !selected;
    const sentFiles = fileMode ? targetFiles : [];
    setInstruction("");
    replaceImages([]);
    setImageError("");
    lastImagesRef.current = sentImages;
    lastImagesRestoredRef.current = false;
    setLastInstruction(text);
    setEditDescriptor(fileMode ? null : selected);
    setEditFiles(sentFiles);
    // 追い込みは同じ要素、または同じ 1 ファイルへの単一ファイル提案に限る
    const previousProposalId =
      proposal?.proposalId &&
      !proposal.files &&
      (fileMode
        ? !editDescriptor &&
          sentFiles.length === 1 &&
          sameList(editFiles, sentFiles)
        : editDescriptor && sameDescriptor(editDescriptor, selected))
        ? proposal.proposalId
        : undefined;
    setProposal(null);
    setCandidates([]);
    log({ role: "user", text });
    setBusy(true);
    setGeneration({ stage: "resolving" });
    const ac = beginAbortable();
    try {
      const result = await api.editStream(
        {
          ...(fileMode ? { targetFiles: sentFiles } : { descriptor: selected }),
          instruction: text,
          ...(previousProposalId ? { previousProposalId } : {}),
          ...(editModelRef.current ? { model: editModelRef.current } : {}),
          ...(root ? { expectedRoot: root } : {}),
          ...(sentImages.length
            ? {
                images: sentImages.map(({ mediaType, data }) => ({
                  mediaType,
                  data,
                })),
              }
            : {}),
        },
        {
          onStage: ({ stage, file }) =>
            setGeneration((current) => ({
              stage,
              file,
              chars: stage === "generating" ? current?.chars : undefined,
              tail: stage === "generating" ? current?.tail : undefined,
            })),
          onProgress: ({ chars, tail }) =>
            setGeneration((current) => ({
              stage: "generating",
              file: current?.file,
              chars,
              tail,
            })),
        },
        { signal: ac.signal }
      );
      handleProposal(
        result,
        clearDraftNonceRef.current === startClearNonce ? text : undefined,
        sentImages
      );
      // 前の提案を戻すのは同じ要素への追い込み失敗だけ。別要素への指示や候補選択待ち
      // (low) では前の提案を破棄し、候補確定がこの指示の descriptor を使うようにする
      if (!result.ok && previousProposalId && !result.candidates?.length) {
        setProposal(previousProposal);
        setEditDescriptor(previousEditDescriptor);
        setEditFiles(previousEditFiles);
      }
    } catch (e) {
      if (clearDraftNonceRef.current === startClearNonce) {
        setInstruction(text);
        restoreSentImages(sentImages);
      }
      if (previousProposalId) {
        setProposal(previousProposal);
        setEditDescriptor(previousEditDescriptor);
        setEditFiles(previousEditFiles);
      }
      if (ac.signal.aborted) log({ role: "system", text: "中止しました" });
      else log({ role: "system", ok: false, text: "✗ " + getErrorMessage(e) });
    } finally {
      endAbortable(ac);
      setGeneration(null);
      setBusy(false);
    }
  }

  async function pickCandidate(c: Candidate) {
    const desc = editDescriptor ?? selected;
    if (!desc || busy || projectBusy) return;
    setBusy(true);
    const ac = beginAbortable();
    const startClearNonce = clearDraftNonceRef.current;
    // 候補選択の失敗時に指示文と一緒に戻せるよう、送信した画像を保持しておく
    // 失敗で入力欄へ戻した後は、入力欄に残っている画像だけを送る(削除済みの画像を再送しない)
    const draftIds = new Set(imagesRef.current.map((image) => image.id));
    const sentImages = lastImagesRestoredRef.current
      ? lastImagesRef.current.filter((image) => draftIds.has(image.id))
      : lastImagesRef.current;
    lastImagesRef.current = sentImages;
    const sentInstruction = lastInstruction;
    try {
      const candidateImages = sentImages.map(({ mediaType, data }) => ({
        mediaType,
        data,
      }));
      const args: Parameters<typeof api.editCandidate> = [
        c,
        desc,
        lastInstruction,
        editModelRef.current || undefined,
        ac.signal,
      ];
      if (root || candidateImages.length) args.push(root || undefined);
      if (candidateImages.length) args.push(candidateImages);
      handleProposal(
        await api.editCandidate(...args),
        clearDraftNonceRef.current === startClearNonce ? sentInstruction : undefined,
        sentImages
      );
    } catch (e) {
      if (clearDraftNonceRef.current === startClearNonce && sentInstruction) {
        setInstruction(sentInstruction);
        restoreSentImages(sentImages);
      }
      if (ac.signal.aborted) log({ role: "system", text: "中止しました" });
      else log({ role: "system", ok: false, text: "✗ " + getErrorMessage(e) });
    } finally {
      endAbortable(ac);
      setBusy(false);
    }
  }

  async function apply() {
    if (!proposal?.proposalId || busy || projectBusy) return;
    setBusy(true);
    try {
      const res = await (root
        ? api.applyEdit(proposal.proposalId, root)
        : api.applyEdit(proposal.proposalId));
      if (!aliveRef.current) return;
      if (res.ok) {
        log({
          role: "system",
          ok: true,
          text: `✓ ${fileLabel(res.relFile || proposal.relFile, res.relFiles)} に適用しました`,
        });
        depthVersionRef.current++;
        setUndoDepth((depth) => res.undoDepth ?? depth + 1);
        setRedoDepth(0);
        window.dispatchEvent(new CustomEvent("uim:applied"));
        setProposal(null);
        setCandidates([]);
      } else {
        log({ role: "system", ok: false, text: "✗ " + (res.error || "適用失敗") });
        // proposal を保持したまま → 再試行可能
      }
    } catch (e) {
      if (!aliveRef.current) return;
      log({ role: "system", ok: false, text: "✗ " + getErrorMessage(e) });
      // proposal を保持したまま → 再試行可能
    } finally {
      setBusy(false);
    }
  }

  async function reject() {
    if (busy || projectBusy) return; // apply とのレースを防ぐ
    setBusy(true);
    try {
      if (proposal?.proposalId) {
        const res = await (root
          ? api.rejectEdit(proposal.proposalId, root)
          : api.rejectEdit(proposal.proposalId));
        if (!aliveRef.current) return;
        if (!res.ok) {
          log({ role: "system", ok: false, text: "✗ " + (res.error || "却下失敗") });
          return;
        }
      }
      if (!aliveRef.current) return;
      setProposal(null);
      setCandidates([]);
      log({ role: "system", text: "提案を却下しました" });
    } catch (e) {
      if (!aliveRef.current) return;
      log({ role: "system", ok: false, text: "✗ " + getErrorMessage(e) });
    } finally {
      setBusy(false);
    }
  }

  async function undo() {
    if (busy || projectBusy || undoDepth <= 0) return;
    setBusy(true);
    try {
      const res = await (root ? api.undoEdit(root) : api.undoEdit());
      if (!aliveRef.current) return;
      if (res.ok) {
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
        log({ role: "system", ok: false, text: "✗ " + (res.error || "redo失敗") });
        await refreshDepths().catch((statusError) => {
          console.error(statusError);
        });
      }
    } catch (e) {
      log({ role: "system", ok: false, text: "✗ " + getErrorMessage(e) });
      await refreshDepths().catch((statusError) => {
        console.error(statusError);
      });
    } finally {
      setBusy(false);
    }
  }

  useEffect(() => {
    setDiffExpanded(false);
  }, [proposal?.proposalId, proposal?.diff]);

  const isDiffCollapsed = Boolean(
    proposal?.diff &&
      !diffExpanded &&
      splitDiffLines(proposal.diff).length > DIFF_LINE_LIMIT
  );

  function applyFromShortcut() {
    if (isDiffCollapsed) {
      setDiffExpanded(true);
      log({
        role: "system",
        text: "未表示の差分を展開しました。内容を確認してから再度承認してください。",
      });
      return;
    }
    void apply();
  }

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.isComposing || event.keyCode === 229) return;
      const target = event.target as HTMLElement | null;
      const isTextInput = Boolean(
        target &&
          (target instanceof HTMLInputElement ||
            target instanceof HTMLTextAreaElement ||
            target.isContentEditable)
      );
      const isModifierEnter =
        event.key === "Enter" && (event.metaKey || event.ctrlKey);

      if (isModifierEnter && event.repeat) {
        event.preventDefault();
        return;
      }

      if (isModifierEnter && target === textareaRef.current) {
        event.preventDefault();
        if (instruction.trim()) void send();
        else if (proposal?.diff) applyFromShortcut();
        return;
      }
      if (isTextInput) return;
      if (isModifierEnter && (selected || editFiles.length > 0) && proposal?.diff) {
        event.preventDefault();
        applyFromShortcut();
      } else if (
        event.key === "Escape" &&
        (selectionModeActive || selected)
      ) {
        event.preventDefault();
        onDeselect?.();
      }
    };
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  });

  return (
    <div className="flex h-full flex-col bg-neutral-950 text-neutral-200">
      <div className="flex items-center justify-between border-b border-neutral-800 px-3 py-2 text-sm font-semibold">
        <div className="flex min-w-0 items-center gap-2">
          <span className="shrink-0">自然言語で編集</span>
          {editModels.length > 0 && editModel && (
            <select
              aria-label="編集モデル"
              value={editModel}
              onChange={(event) => {
                const model = event.target.value;
                editModelRef.current = model;
                setEditModel(model);
                if (provider === "anthropic") localStorage.setItem("uim:edit-model", model);
              }}
              className="h-5 min-w-0 max-w-28 rounded-md border border-neutral-700 bg-neutral-900 px-1.5 text-xs font-normal text-neutral-300 outline-none transition-colors duration-150 hover:border-neutral-600 focus:border-accent-500 focus:ring-1 focus:ring-accent-500/30"
            >
              {editModels.map((model) => (
                <option key={model.id} value={model.id}>
                  {model.label} · {model.note}
                </option>
              ))}
            </select>
          )}
        </div>
        <div className="flex items-center gap-1">
          {undoDepth > 0 && (
            <button
              type="button"
              onClick={undo}
              disabled={busy || projectBusy}
              className="cursor-pointer rounded-md border border-neutral-700 bg-neutral-800 px-2 py-0.5 text-xs text-neutral-300 transition-colors duration-150 hover:border-neutral-600 hover:bg-neutral-700 disabled:cursor-default disabled:opacity-50"
            >
              ↩ undo ({undoDepth})
            </button>
          )}
          {redoDepth > 0 && (
            <button
              type="button"
              onClick={redo}
              disabled={busy || projectBusy}
              className="cursor-pointer rounded-md border border-neutral-700 bg-neutral-800 px-2 py-0.5 text-xs text-neutral-300 transition-colors duration-150 hover:border-neutral-600 hover:bg-neutral-700 disabled:cursor-default disabled:opacity-50"
            >
              ↪ redo ({redoDepth})
            </button>
          )}
        </div>
      </div>

      {/* 選択中の要素 */}
      <div className="border-b border-neutral-800 px-3 py-2 text-xs">
        {selected ? (
          <div className="space-y-1.5 rounded-lg border border-neutral-800 bg-neutral-900 p-2.5 shadow-sm">
            <div className="flex items-center justify-between gap-2">
              <div className="truncate font-mono text-accent-300" title={descriptorLabel(selected)}>
                &lt;{selected.tag}
                {selected.id ? ` #${selected.id}` : ""}&gt;
              </div>
              <span
                className={`shrink-0 rounded-full px-2 py-0.5 text-[10px] font-semibold ${
                  selected.source
                    ? "bg-green-500/10 text-green-400 ring-1 ring-inset ring-green-500/20"
                    : "bg-cyan-500/10 text-cyan-400 ring-1 ring-inset ring-cyan-500/20"
                }`}
              >
                {selected.source ? "層A" : "層B"}
              </span>
            </div>
            {selectedFrom && (
              <div className="text-[10px] font-medium text-accent-300">
                {selectedFrom === "after" ? "変更後" : "編集前"}のプレビューから選択
              </div>
            )}
            {selected.textSnippet && (
              <div className="truncate text-neutral-400" title={selected.textSnippet}>
                “{selected.textSnippet}”
              </div>
            )}
            {selected.classes.length > 0 && (
              <div className="truncate text-neutral-500" title={`.${selected.classes.join(" .")}`}>
                .{selected.classes.join(" .")}
              </div>
            )}
            <div className="text-[10px] text-neutral-500">
              {selected.source
                ? `層A: ${selected.source.fileName
                    .split(/[\\/]/)
                    .slice(-1)}:${selected.source.lineNumber}`
                : "層B: 特徴検索で解決"}
            </div>
          </div>
        ) : (
          <div className="text-neutral-500">
            「要素を選択」で対象をクリックするか、下でファイルを直接指定してください
          </div>
        )}
      </div>

      {/* ファイル直接指定(要素を選ばずに編集) */}
      <div className="border-b border-neutral-800 px-3 py-2">
        <FilePicker
          selected={targetFiles}
          onChange={setTargetFiles}
          disabled={busy || projectBusy}
          elementSelected={Boolean(selected)}
          root={root || undefined}
        />
      </div>

      {/* ログ + 提案 */}
      <div
        ref={logRef}
        className="flex-1 space-y-2 overflow-y-auto px-3 py-2 text-sm"
      >
        <div
          role="log"
          aria-live="polite"
          aria-relevant="additions"
          className="space-y-2"
        >
          {msgs.map((m, i) => (
            <div
              key={i}
              className={`break-words [overflow-wrap:anywhere] ${
                m.role === "user"
                  ? "ml-8 rounded-lg rounded-br-sm bg-neutral-800 px-2.5 py-1.5 text-neutral-200"
                  : m.ok === true
                  ? "mr-8 rounded-lg rounded-bl-sm bg-green-500/10 px-2.5 py-1.5 text-green-400"
                  : m.ok === false
                  ? "mr-8 rounded-lg rounded-bl-sm bg-red-500/10 px-2.5 py-1.5 text-red-400"
                  : "mr-8 rounded-lg rounded-bl-sm bg-neutral-900 px-2.5 py-1.5 text-neutral-400"
              }`}
            >
              {m.text}
            </div>
          ))}
        </div>
        {generation ? (
          <div
            role="status"
            className="mr-8 rounded-lg rounded-bl-sm bg-neutral-900 px-2.5 py-2 text-neutral-500"
          >
            <div>
              {generation.stage === "resolving"
                ? "解決中…"
                : `生成中: ${generation.file ?? ""}${
                    generation.chars != null
                      ? ` (${generation.chars}文字)`
                      : ""
                  }`}
            </div>
            <div className="h-4 truncate font-mono text-xs text-neutral-600">
              {generation.tail ?? ""}
            </div>
          </div>
        ) : busy ? (
          <div
            role="status"
            className="mr-8 flex items-center gap-1 rounded-lg rounded-bl-sm bg-neutral-900 px-2.5 py-2 text-neutral-500"
          >
            <span className="sr-only">処理中…</span>
            {[0, 1, 2].map((index) => (
              <span
                key={index}
                className="h-1.5 w-1.5 animate-bounce rounded-full bg-neutral-500 motion-reduce:animate-none"
                style={{ animationDelay: `${index * 120}ms` }}
              />
            ))}
          </div>
        ) : null}
        {cancellable && (
          <button
            type="button"
            onClick={cancelCurrent}
            className="cursor-pointer rounded-md border border-neutral-700 bg-neutral-800 px-2.5 py-1 text-xs text-neutral-300 transition-colors duration-150 hover:border-neutral-600 hover:bg-neutral-700"
          >
            中止
          </button>
        )}

        {hasPendingSuggestion && (editDescriptor || editFiles.length > 0) && (
          <div className="rounded-lg border border-neutral-800 bg-neutral-900 px-2.5 py-2 text-xs text-neutral-400">
            <div className="break-words [overflow-wrap:anywhere]">
              提案対象:{" "}
              {editDescriptor ? descriptorLabel(editDescriptor) : editFiles.join(", ")}
            </div>
            {descriptorMismatch && (
              <div className="mt-1 text-amber-300">
                この差分は別の選択要素のものです
              </div>
            )}
          </div>
        )}

        {candidates.length > 0 && (
          <Candidates candidates={candidates} busy={busy || projectBusy} onPick={pickCandidate} />
        )}

        {proposal && proposal.diff && (
          <DiffView
            diff={proposal.diff}
            relFile={proposal.relFile}
            files={proposal.files}
            confidence={proposal.confidence}
            busy={busy || projectBusy}
            expanded={diffExpanded}
            onExpand={() => setDiffExpanded(true)}
            onApply={apply}
            onReject={reject}
          />
        )}
      </div>

      {/* 入力 */}
      <div className="border-t border-neutral-800 p-2">
        {!hasKey && (
          <div className="mb-1 text-xs text-red-400">
            <span>{providerLabel} の API キーが未設定です</span>{" "}
            <button type="button" onClick={onOpenSettings} className="rounded px-1 py-1 text-accent-300 underline underline-offset-2">設定を開く</button>
          </div>
        )}
        {proposal?.diff && (
          <div className="mb-1 text-xs text-neutral-500">
            続けて指示すると提案を追い込めます（例: もっと大きく）
          </div>
        )}
        <div
          onDragEnter={(e) => {
            if (busy || projectBusy || !e.dataTransfer?.types?.includes("Files")) return;
            e.preventDefault();
            setDragActive(true);
          }}
          onDragOver={(e) => {
            if (busy || projectBusy || !e.dataTransfer?.types?.includes("Files")) return;
            e.preventDefault();
            e.dataTransfer.dropEffect = "copy";
            setDragActive(true);
          }}
          onDragLeave={(e) => {
            if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
              setDragActive(false);
            }
          }}
          onDrop={(e) => {
            setDragActive(false);
            if (busy || projectBusy || !e.dataTransfer?.files?.length) return;
            e.preventDefault();
            addImageFiles(Array.from(e.dataTransfer.files));
          }}
          className={`overflow-hidden rounded-lg border bg-neutral-900 transition-colors duration-150 focus-within:border-accent-500 focus-within:ring-2 focus-within:ring-accent-500/30 ${
            dragActive
              ? "border-accent-500 ring-2 ring-accent-500/40"
              : "border-neutral-700"
          }`}
        >
          {images.length > 0 && (
            <ul aria-label="添付画像" className="flex flex-wrap gap-2 px-2.5 pt-2.5">
              {images.map((image, i) => (
                <li key={image.id} className="relative">
                  <img
                    src={imageDataUrl(image)}
                    alt={`添付画像 ${i + 1}: ${image.name}`}
                    title={`${image.name}(${Math.max(1, Math.round(image.bytes / 1024))} KB)`}
                    className="h-14 w-14 rounded-md border border-neutral-700 bg-neutral-950 object-cover"
                  />
                  <button
                    type="button"
                    aria-label={`添付画像 ${i + 1}(${image.name})を削除`}
                    disabled={busy || projectBusy}
                    onClick={() => removeImage(image.id)}
                    className="absolute -right-1.5 -top-1.5 flex h-5 w-5 cursor-pointer items-center justify-center rounded-full border border-neutral-600 bg-raised text-neutral-200 shadow-sm transition-colors duration-150 hover:bg-neutral-600 disabled:cursor-default disabled:opacity-50"
                  >
                    <svg aria-hidden="true" viewBox="0 0 16 16" className="h-2.5 w-2.5" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round">
                      <path d="M4 4l8 8M12 4l-8 8" />
                    </svg>
                  </button>
                </li>
              ))}
            </ul>
          )}
          <textarea
            ref={textareaRef}
            value={instruction}
            onChange={(e) => setInstruction(e.target.value)}
            onPaste={(e) => {
              const files = imageFilesFromTransfer(e.clipboardData);
              if (files.length === 0) return;
              // 画像がある貼り付けだけ奪う。テキストの貼り付けは通常どおり
              e.preventDefault();
              if (!busy && !projectBusy) addImageFiles(files);
            }}
            aria-label="編集指示"
            placeholder={
              selected
                ? "例: この見出しを大きく赤くして / 余白を広げて / 角を丸く"
                : targetFiles.length > 0
                ? "指定したファイルへの変更を入力(画像のペーストも可)"
                : "先に要素を選択、またはファイルを指定"
            }
            disabled={!canEdit || busy || projectBusy}
            rows={3}
            className="w-full resize-none border-0 bg-transparent px-2.5 py-2 text-sm outline-none disabled:opacity-50"
          />
          <div className="flex flex-wrap items-center gap-1.5 border-t border-neutral-800 px-2 py-1.5">
            <input
              ref={fileInputRef}
              type="file"
              accept={IMAGE_ACCEPT}
              multiple
              aria-label="添付する画像ファイル"
              tabIndex={-1}
              className="sr-only"
              onChange={(e) => {
                addImageFiles(Array.from(e.target.files ?? []));
                e.target.value = "";
              }}
            />
            <button
              type="button"
              onClick={() => fileInputRef.current?.click()}
              disabled={busy || projectBusy || images.length >= IMAGE_MAX_COUNT}
              className="inline-flex cursor-pointer items-center gap-1.5 rounded-md border border-neutral-700 bg-neutral-800 px-2 py-1 text-xs text-neutral-300 transition-colors duration-150 hover:border-neutral-600 hover:bg-neutral-700 disabled:cursor-default disabled:opacity-50"
            >
              <svg aria-hidden="true" viewBox="0 0 16 16" className="h-3.5 w-3.5" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
                <rect x="1.75" y="2.75" width="12.5" height="10.5" rx="1.5" />
                <circle cx="5.5" cy="6.25" r="1.1" />
                <path d="M2.5 12l3.5-3.5 2.5 2.5 2-2 3 3" />
              </svg>
              画像を添付
            </button>
            {streamConnected && (
              <button
                type="button"
                onClick={() => void attachStreamFrame()}
                disabled={
                  capturing || busy || projectBusy || images.length >= IMAGE_MAX_COUNT
                }
                className="inline-flex cursor-pointer items-center gap-1.5 rounded-md border border-neutral-700 bg-neutral-800 px-2 py-1 text-xs text-neutral-300 transition-colors duration-150 hover:border-neutral-600 hover:bg-neutral-700 disabled:cursor-default disabled:opacity-50"
              >
                <svg aria-hidden="true" viewBox="0 0 16 16" className="h-3.5 w-3.5" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
                  <rect x="4.25" y="1.75" width="7.5" height="12.5" rx="1.5" />
                  <path d="M7 12.25h2" />
                </svg>
                {capturing ? "取得中…" : "画面スクショを添付"}
              </button>
            )}
            <span className="ml-auto text-[10px] tabular-nums text-neutral-500">
              {images.length}/{IMAGE_MAX_COUNT} 枚・ペースト/ドロップも可
            </span>
          </div>
          <button
            onClick={send}
            disabled={
              !canEdit || busy || projectBusy || !instruction.trim() || attachingCount > 0
            }
            className="w-full border-t border-accent-500/30 bg-accent-600 py-1.5 text-sm font-medium text-white transition-colors duration-150 hover:bg-accent-500 disabled:bg-neutral-800 disabled:text-neutral-500 disabled:opacity-70"
          >
            差分を生成 (⌘/Ctrl+Enter)
          </button>
        </div>
        {imageError && (
          <div role="alert" className="mt-1 text-xs text-red-400">
            ✗ {imageError}
          </div>
        )}
      </div>
    </div>
  );
}
