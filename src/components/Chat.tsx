import { IdeLink } from "./IdeLink.tsx";
import { createPortal } from "react-dom";
import { ReviewDock } from "./ReviewDock.tsx";
import { recoveryCode, recoveryHints, invalidatesProposal, type Recovery } from "../lib/edit-recovery.ts";
import type { LlmProviderId } from "../lib/types.ts";
import { useEffect, useRef, useState } from "react";
import type {
  Candidate,
  DomDescriptor,
  EditContextPreview,
  EditProposal,
} from "../lib/types.ts";
import { api, getErrorMessage } from "../lib/api.ts";
import {
  instructionDraftKey,
  pruneInstructionDrafts,
  readDraft,
  writeDraft,
} from "../lib/draft.ts";
import type { InspectorRuntimeError } from "../lib/types.ts";
import type { EditModel, EditSelection } from "../lib/api.ts";
import { DIFF_LINE_LIMIT, DiffView, splitDiffLines } from "./DiffView.tsx";
import { Candidates, toRelativePath } from "./Candidates.tsx";
import { FileChips, FilePicker, FILE_PICKER_MAX } from "./FilePicker.tsx";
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
  draftRequest?: { instruction: string };
  descriptors?: DomDescriptor[];
  onAddElement?: () => void;
  onRemoveElement?: (index: number) => void;
  onSelectPath?: (path: string) => void;
  runtimeError?: InspectorRuntimeError | null;
  onDismissError?: () => void;
  referenceId?: string;
  onReference?: (image: AttachedImage | null) => void;
  openFiles?: number;
  active?: boolean;
  dock?: HTMLElement | null;
  onShowEdit?: () => void;
  onShowGit?: () => void;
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
    (a.id ?? "") === (b.id ?? "") &&
    (a.textSnippet ?? "") === (b.textSnippet ?? "") &&
    a.source?.fileName === b.source?.fileName &&
    a.source?.lineNumber === b.source?.lineNumber
  );
}

/** 提案に紐づく参考画像へ追加分を足す。同じ内容は除き、添付上限(枚数・合計バイト数)内で古い順に残す。 */
function mergeImages(chain: AttachedImage[], added: AttachedImage[]) {
  const merged = [...chain];
  for (const image of added) {
    if (merged.some((m) => m.mediaType === image.mediaType && m.data === image.data)) continue;
    const problem = checkNewImage(merged, {
      name: image.name,
      type: image.mediaType,
      bytes: image.bytes,
    });
    if (!problem) merged.push(image);
  }
  return merged;
}

/**
 * 要素が画面に出ているか。jsdom では offsetParent が使えないため祖先をたどって判定する。
 * ignoreHiddenClass: 広域幅では `hidden lg:flex` の祖先が表示されているので、クラス名では判定しない。
 */
function isShown(el: HTMLElement | null, ignoreHiddenClass: boolean) {
  if (!el || el.closest("[hidden]")) return false;
  if (!ignoreHiddenClass && el.closest(".hidden")) return false;
  for (let node: HTMLElement | null = el; node; node = node.parentElement) {
    const style = getComputedStyle(node);
    if (
      style.display === "none" ||
      style.visibility === "hidden" ||
      style.visibility === "collapse"
    ) {
      return false;
    }
  }
  return true;
}

export function Chat({
  active = true,
  dock,
  onShowEdit,
  onShowGit,
  selected: primary,
  selectedFrom,
  descriptors = primary ? [primary] : [],
  onAddElement,
  onRemoveElement,
  onSelectPath,
  runtimeError,
  onDismissError,
  referenceId,
  onReference,
  openFiles,
  hasKey,
  provider = "anthropic",
  providerLabel = "Anthropic",
  llmModel,
  onOpenSettings,
  selectionModeActive = false,
  onDeselect,
  projectBusy = false,
  root = "",
  draftRequest,
  clearDraftNonce = 0,
  streamConnected = false,
}: Props) {
  const selected = primary ?? descriptors.at(-1) ?? null;
  const [wide, setWide] = useState(false);
  const [minimized, setMinimized] = useState(false);
  const [recovery, setRecovery] = useState<Recovery>();
  useEffect(() => {
    if (!dock || !window.matchMedia) return;
    const media = window.matchMedia("(min-width: 64rem)");
    const change = () => setWide(media.matches);
    change();
    media.addEventListener?.("change", change);
    return () => media.removeEventListener?.("change", change);
  }, [dock]);
  const draftKey = root ? instructionDraftKey(root) : "";
  const [instruction, setInstruction] = useState(() =>
    draftKey ? readDraft(draftKey) : ""
  );
  const instructionRef = useRef(instruction);
  instructionRef.current = instruction;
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
  const [selectionDraft, setSelectionDraft] = useState<{ id?: string; selections: EditSelection[] }>();
  const selections = selectionDraft?.id === proposal?.proposalId ? selectionDraft?.selections : undefined;
  const [editTargets, setEditTargets] = useState<DomDescriptor[]>([]);
  const sameElements = descriptors.length === editTargets.length &&
    descriptors.every((d, i) => sameDescriptor(d, editTargets[i]));
  const [diffExpanded, setDiffExpanded] = useState(false);
  const [candidates, setCandidates] = useState<Candidate[]>([]);
  const [lastInstruction, setLastInstruction] = useState("");
  const [instructionChain, setInstructionChain] = useState<string[]>([]);
  /** instructionChain の各指示に添付した参考画像。失効後の再提案で送り直す */
  const [imageChain, setImageChain] = useState<AttachedImage[]>([]);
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
  // 提案を生成した時点のピン留めファイル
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
  const rootRef = useRef<HTMLDivElement>(null);
  const logRef = useRef<HTMLDivElement>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const lastRequest = useRef(draftRequest);
  useEffect(() => {
    if (!draftRequest || draftRequest === lastRequest.current || busy || projectBusy) return;
    lastRequest.current = draftRequest;
    setInstruction(draftRequest.instruction);
    if (textareaRef.current?.disabled) {
      rootRef.current?.querySelector<HTMLButtonElement>("button[aria-controls][aria-expanded]")?.focus();
    } else textareaRef.current?.focus();
  }, [draftRequest, busy, projectBusy]);

  const [preview, setPreview] = useState<EditContextPreview>();
  useEffect(() => {
    let current = true;
    setPreview(undefined);
    if (root) {
      Promise.resolve().then(() => api.editContext?.(root)).then(context => {
        if (current) setPreview(context);
      }).catch(() => {}); // サマリーが取得できなくても送信可能
    }
    return () => { current = false; };
  }, [root]);

  // sentContext のない旧形式は新規生成を既定にし、明示的な追加修正も許可する。
  const [continueMulti, setContinueMulti] = useState(false);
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
      !sameElements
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
    if (referenceId === id) onReference?.(null);
    replaceImages(imagesRef.current.filter((image) => image.id !== id));
    // 失敗で戻した画像を消した場合、候補の再選択で再送しない
    lastImagesRef.current = lastImagesRef.current.filter(
      (image) => image.id !== id
    );
    setImageChain((chain) => chain.filter((image) => image.id !== id));
    setImageError("");
  }

  function reportFailure(value: unknown) {
    const code = recoveryCode(value);
    setRecovery(code);
    if (code === "ROLLBACK_INCOMPLETE") {
      window.dispatchEvent(new CustomEvent("uim:applied"));
    }
    if (invalidatesProposal(code)) {
      setProposal(null);
      setEditDescriptor(null);
      setCandidates([]);
    }
    return code;
  }

  function handleProposal(
    res: EditProposal,
    originalText?: string,
    restoreImages?: AttachedImage[],
    candidateMode: "single" | "hybrid" | "multiple" = "single"
  ) {
    if (!res.ok) reportFailure(res);
    if (res.ok && res.proposalId && res.diff) {
      setProposal(res);
      setContinueMulti(Boolean(res.sentContext));
      setCandidates(res.candidates ?? []);
      log({
        role: "system",
        text: "差分の準備ができました。承認または却下してください。",
      });
    } else if (res.candidates && res.candidates.length) {
      setProposal(null);
      setCandidates(res.candidates);
      if (candidateMode === "multiple" && originalText) {
        setInstruction(originalText);
        if (restoreImages) restoreSentImages(restoreImages);
      }
      log({ role: "system", ok: false, text: candidateMode === "multiple"
        ? "複数要素の一部を特定できませんでした。要素を1つに絞るか、下の候補ファイルを直接指定して編集してください"
        : candidateMode === "hybrid"
          ? "選択した要素のソースを候補から選んでください。ピン留めしたファイルと一緒に再送します。"
          : "候補から選んでください。" });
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

  async function send(retry = false, resolved?: DomDescriptor) {
    const regenerate = !resolved && retry && (recovery === "STALE_PROPOSAL" || recovery === "PROPOSAL_EXPIRED");
    const text = regenerate ? instructionChain.join("\n") : retry ? lastInstruction : instruction.trim();
    if (!text || (!resolved && !canEdit) || busy || projectBusy) return;
    // 画像の読み込み中は送らない(読込中の画像が送信から漏れ、失敗時の復元で消えるのを防ぐ)
    if (attachingCountRef.current > 0) return;
    const startClearNonce = clearDraftNonceRef.current;
    function canRestoreDraft() {
      return clearDraftNonceRef.current === startClearNonce &&
        (!resolved || (!instructionRef.current.trim() && imagesRef.current.length === 0));
    }
    const previousProposal = proposal;
    const previousEditDescriptor = editDescriptor;
    const previousEditFiles = editFiles;
    function restorePreviousProposal() {
      setProposal(previousProposal);
      setInstructionChain(instructionChain);
      setImageChain(imageChain);
      setEditTargets(editTargets);
      setEditDescriptor(previousEditDescriptor);
      setEditFiles(previousEditFiles);
    }
    setRecovery(undefined);
    const sentImages = regenerate ? imageChain
      : resolved || (retry && !lastImagesRestoredRef.current) ? lastImagesRef.current : imagesRef.current;
    const previousProposalId = !resolved && !regenerate && sameTarget && (!proposal?.files || continueMulti)
      ? proposal?.proposalId : undefined;
    // 候補で確定したソース位置は、同じ単一要素への追加修正にだけ引き継ぐ。
    const sentDescriptor = resolved ?? (previousProposalId && descriptors.length === 1 && editDescriptor ? editDescriptor : selected);
    const sentTargets = resolved ? editTargets : descriptors;
    const sentFiles = resolved ? editFiles : targetFiles;
    if (!resolved) {
      setInstruction("");
      replaceImages([]);
      setImageError("");
    }
    lastImagesRef.current = sentImages;
    lastImagesRestoredRef.current = false;
    setLastInstruction(text);
    setEditTargets(sentTargets);
    setEditDescriptor(sentDescriptor);
    setEditFiles(sentFiles);
    function restoreAfterFailure(code?: Recovery) {
      if (invalidatesProposal(code)) return;
      if (resolved) setEditDescriptor(previousEditDescriptor);
      else if (previousProposalId) restorePreviousProposal();
    }
    // 元の提案がない再送では、再生成用に保持した連鎖をそのまま使う。
    if (previousProposalId) setInstructionChain([...instructionChain, text]);
    else if (!retry || resolved) setInstructionChain([text]);
    setImageChain(previousProposalId ? mergeImages(imageChain, sentImages) : sentImages);
    setProposal(null);
    setCandidates([]);
    log({ role: "user", text });
    setBusy(true);
    setGeneration({ stage: "resolving" });
    const ac = beginAbortable();
    try {
      const result = await api.editStream(
        {
          ...(sentTargets.length > 1 ? { descriptors: sentTargets } : sentDescriptor ? { descriptor: sentDescriptor } : {}),
          ...(sentFiles.length ? { targetFiles: sentFiles } : {}),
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
        canRestoreDraft() ? text : undefined,
        sentImages,
        sentTargets.length > 1 ? "multiple" : sentDescriptor && sentFiles.length ? "hybrid" : "single"
      );
      // 前の提案を戻すのは同じ対象への追い込み失敗だけ。別要素への指示や候補選択待ち
      // (low) では前の提案を破棄し、候補確定がこの指示の descriptor を使うようにする
      if (!result.ok && !result.candidates?.length) {
        restoreAfterFailure(recoveryCode(result));
      }
      // 候補選択待ちでは前の提案を破棄したので、その指示と画像も再提案に含めない
      if (!result.ok && result.candidates?.length) {
        setInstructionChain([text]);
        setImageChain(sentImages);
      }
    } catch (e) {
      if (canRestoreDraft()) {
        setInstruction(text);
        restoreSentImages(sentImages);
      }
      restoreAfterFailure(reportFailure(e));
      if (ac.signal.aborted) log({ role: "system", text: "中止しました" });
      else log({ role: "system", ok: false, text: "✗ " + getErrorMessage(e) });
    } finally {
      endAbortable(ac);
      setGeneration(null);
      setBusy(false);
    }
  }

  async function pickCandidate(c: Candidate) {
    if (busy || projectBusy) return;
    if (editDescriptor && editTargets.length === 1 && editFiles.length > 0) {
      return send(true, { ...editDescriptor, source: { fileName: c.file, lineNumber: c.line ?? 1 } });
    }
    // 送信後に選択が変わっても、複数要素の候補を単一要素として再送しない。
    if (editTargets.length > 1 || editFiles.length > 0) {
      const file = toRelativePath(c.file, root);
      if (!targetFiles.includes(file)) {
        if (targetFiles.length >= FILE_PICKER_MAX) {
          log({ role: "system", ok: false, text: "ファイルの選択上限です。追加するには他のファイルを外してください。" });
          return;
        }
        setTargetFiles([...targetFiles, file]);
      }
      onDeselect?.();
      setCandidates(prev => prev.filter(item => toRelativePath(item.file, root) !== file));
      return;
    }
    const desc = editDescriptor ?? selected;
    if (!desc) return;
    setRecovery(undefined);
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
    // 候補の選択は別ファイルへの新規提案なので、破棄した提案の指示と画像を再提案に含めない
    function resetChains() {
      setInstructionChain([sentInstruction]);
      setImageChain(sentImages);
    }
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
      resetChains();
    } catch (e) {
      // 失効しない失敗では元の提案が残るため、その連鎖も保つ
      if (invalidatesProposal(reportFailure(e))) resetChains();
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

  async function derive(choices: EditSelection[]) {
    if (!proposal?.proposalId || !root || busy || projectBusy) return;
    setBusy(true);
    setRecovery(undefined);
    onShowEdit?.();
    try {
      const result = await api.editDerive({ proposalId: proposal.proposalId, expectedRoot: root, selections: choices });
      if (!aliveRef.current) return;
      if (result.ok && result.proposalId && result.diff) {
        handleProposal(result);
        setSelectionDraft(undefined);
      } else {
        reportFailure(result);
        log({ role: "system", ok: false, text: result.error || "派生提案を作成できませんでした" });
      }
    } catch (error) {
      if (!aliveRef.current) return;
      reportFailure(error);
      log({ role: "system", ok: false, text: getErrorMessage(error) });
    } finally {
      if (aliveRef.current) setBusy(false);
    }
  }

  async function apply() {
    if (selections) return;
    if (!proposal?.proposalId || proposal.validation?.blocking || busy || projectBusy) return;
    setBusy(true);
    setRecovery(undefined);
    onShowEdit?.();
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
        setEditDescriptor(null);
        setInstructionChain([]);
        setImageChain([]);
        setCandidates([]);
      } else {
        reportFailure(res);
        log({ role: "system", ok: false, text: "✗ " + (res.error || "適用失敗") });
      }
    } catch (e) {
      if (!aliveRef.current) return;
      reportFailure(e);
      log({ role: "system", ok: false, text: "✗ " + getErrorMessage(e) });
    } finally {
      setBusy(false);
    }
  }

  async function reject() {
    if (busy || projectBusy) return; // apply とのレースを防ぐ
    setBusy(true);
    setRecovery(undefined);
    onShowEdit?.();
    try {
      if (proposal?.proposalId) {
        const res = await (root
          ? api.rejectEdit(proposal.proposalId, root)
          : api.rejectEdit(proposal.proposalId));
        if (!aliveRef.current) return;
        if (!res.ok) {
          reportFailure(res);
          log({ role: "system", ok: false, text: "✗ " + (res.error || "却下失敗") });
          return;
        }
      }
      if (!aliveRef.current) return;
      setProposal(null);
      setInstructionChain([]);
      setImageChain([]);
      setCandidates([]);
      setEditDescriptor(null);
      log({ role: "system", text: "提案を却下しました" });
    } catch (e) {
      if (!aliveRef.current) return;
      reportFailure(e);
      log({ role: "system", ok: false, text: "✗ " + getErrorMessage(e) });
    } finally {
      setBusy(false);
    }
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

  useEffect(() => {
    setMinimized(false);
    setDiffExpanded(false);
  }, [proposal?.proposalId, proposal?.diff]);

  const isDiffCollapsed = Boolean(
    proposal?.diff &&
      !diffExpanded &&
      splitDiffLines(proposal.diff).length > DIFF_LINE_LIMIT
  );

  function applyFromShortcut() {
    // モバイル幅でプレビューのタブを開いている間など、見えていない差分は承認しない
    const inDock = wide && Boolean(dock);
    if (!isShown(inDock ? dock! : rootRef.current, inDock)) return;
    if (wide && minimized) {
      setMinimized(false);
      return;
    }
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
      if (event.defaultPrevented || document.querySelector("dialog[open], [role=alertdialog]")) return;
      if (!active && !(event.target instanceof Node && dock?.contains(event.target))) return;
      if (event.isComposing || event.keyCode === 229) return;
      const target = event.target as HTMLElement | null;
      const isTextInput = Boolean(
        target &&
          (target instanceof HTMLInputElement ||
            target instanceof HTMLTextAreaElement ||
            target instanceof HTMLSelectElement ||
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

  const sameTarget = canEdit && sameElements && sameList(editFiles, targetFiles);
  const sent = proposal?.sentContext;
  const hasDraft = Boolean((instruction && instruction !== lastInstruction) ||
    images.some(image => !lastImagesRef.current.includes(image)));
  const canRetry = recovery === "STALE_PROPOSAL" || recovery === "PROPOSAL_EXPIRED" || recovery === "RATE_LIMITED";
  function appendInstruction(text: string) {
    setInstruction(prev => prev ? prev + "\n" + text : text);
    textareaRef.current?.focus();
  }
  const errorText = runtimeError && [
    runtimeError.message,
    runtimeError.source && runtimeError.source + (runtimeError.line != null ? ":" + runtimeError.line : ""),
  ].filter(Boolean).join(" ");
  const review = proposal?.diff && (
    <DiffView
      key={proposal.proposalId}
      partial={proposal.partial}
      selections={selections}
      onSelections={next => setSelectionDraft(next ? { id: proposal.proposalId, selections: next } : undefined)}
      onDerive={root ? derive : undefined}
      projectRoot={root}
      diff={proposal.diff}
      relFile={proposal.relFile ?? (proposal.file && toRelativePath(proposal.file, root))}
      files={proposal.files}
      confidence={proposal.confidence}
      validation={proposal.validation}
      usage={proposal.usage}
      evidence={proposal.evidence}
      busy={busy || projectBusy}
      expanded={diffExpanded}
      onExpand={() => setDiffExpanded(true)}
      onApply={apply}
      onReject={reject}
    />
  );

  return (
    <div ref={rootRef} className="flex flex-auto flex-col bg-neutral-950 text-neutral-200">
      <div className="flex flex-wrap items-center justify-between gap-1 border-b border-neutral-800 px-3 py-2 text-sm font-semibold">
        <div className="flex min-w-0 flex-1 flex-wrap items-center gap-x-2 gap-y-1.5">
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
              className="h-7 min-w-56 max-w-full flex-1 rounded-md border border-neutral-700 bg-neutral-900 px-1 text-xs font-normal text-neutral-300 outline-none transition-colors duration-150 hover:border-neutral-600 focus:border-accent-500 focus:ring-1 focus:ring-accent-500/30"
            >
              {editModels.map((model) => (
                <option key={model.id} value={model.id}>
                  {model.note ? `${model.label} · ${model.note}` : model.label}
                </option>
              ))}
            </select>
          )}
        </div>
        <div className="ml-auto flex items-center gap-1">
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

      {runtimeError && (
        <div role="status" className="flex flex-wrap items-center gap-1 border-b border-amber-900 bg-amber-950/50 px-3 py-2 text-xs text-warning">
          <strong className="flex-1">プレビューの実行時エラー</strong>
          <button className="uim-chip" aria-label="実行時エラーを閉じる" onClick={onDismissError}>×</button>
          <p className="max-h-24 w-full overflow-auto font-mono leading-relaxed [overflow-wrap:anywhere]">{errorText}</p>
          <button className="uim-chip" disabled={busy || projectBusy} onClick={() => {
            appendInstruction(`次の実行時エラーを修正してください。\n[${runtimeError.kind}] ${errorText}`);
            onDismissError?.();
          }}>エラーを渡して修正案を作成</button>
        </div>
      )}
      {/* 選択中の要素 */}
      <div className="border-b border-neutral-800 px-3 py-2 text-xs">
        {selected ? (
          <div className="space-y-1.5 rounded-lg border border-neutral-800 bg-neutral-900 p-2.5 shadow-sm">
            {!!selected.ancestors?.length && (
              <nav aria-label="選択要素の階層" className="flex flex-wrap items-center gap-1 font-mono">
                {[...selected.ancestors].reverse().map((a, i) => (
                  <span key={i} className="flex min-w-0 items-center gap-1">
                    <button className="uim-chip truncate" title={a.domPath}
                      disabled={!onSelectPath || projectBusy || selectionModeActive}
                      onClick={() => onSelectPath?.(a.domPath)}>
                      {a.componentName || a.tag}{a.id && "#" + a.id}
                    </button>
                    <span aria-hidden="true">›</span>
                  </span>
                ))}
                <span aria-current="true" className="truncate text-accent-300">{selected.tag}</span>
              </nav>
            )}
            <div className="flex items-center justify-between gap-2">
              <div className="truncate font-mono text-accent-300" title={descriptorLabel(selected)}>
                &lt;{selected.tag}
                {selected.id ? ` #${selected.id}` : ""}&gt;
              </div>
              <span
                className={`shrink-0 rounded-full px-2 py-0.5 text-[11px] font-semibold ${
                  selected.source
                    ? "bg-green-500/10 text-green-400 ring-1 ring-inset ring-green-500/20"
                    : "bg-cyan-500/10 text-cyan-400 ring-1 ring-inset ring-cyan-500/20"
                }`}
              >
                {selected.source ? "ソース特定済み" : "推定候補"}
              </span>
            </div>
            {selectedFrom && (
              <div className="text-[11px] font-medium text-accent-300">
                {selectedFrom === "after" ? "変更後" : "編集前"}のプレビューから選択
              </div>
            )}
            {selected.textSnippet && (
              <div className="truncate text-neutral-300" title={selected.textSnippet}>
                “{selected.textSnippet}”
              </div>
            )}
            {selected.classes.length > 0 && (
              <div className="truncate text-neutral-300" title={`.${selected.classes.join(" .")}`}>
                .{selected.classes.join(" .")}
              </div>
            )}
            <div className="text-[11px] text-neutral-300">
              {selected.source
                ? `${selected.source.fileName
                    .split(/[\\/]/)
                    .slice(-1)}:${selected.source.lineNumber}`
                : "要素の特徴からソースを検索します"}
            </div>
            {selected.styles && <div className="flex flex-wrap gap-1 font-mono [overflow-wrap:anywhere]">
              {(["fontSize", "color", "backgroundColor", "padding", "borderRadius", "gap"] as const).map(key =>
                selected.styles?.[key] && <span key={key} className="rounded bg-raised px-1.5 py-1">
                  <span className="text-neutral-400">{key}</span> {selected.styles[key]}
                </span>)}
              {selected.styles.contrastPassAA === false &&
                <strong className="rounded bg-amber-950 px-2 py-1 text-warning">
                  AA 未達 {selected.styles.contrastRatio != null && selected.styles.contrastRatio + ":1"}
                </strong>}
            </div>}
            <div className="flex flex-wrap items-center gap-1">
              {selected.source && <IdeLink root={root} file={toRelativePath(selected.source.fileName, root)}
                line={selected.source.lineNumber} />}
              {onAddElement && <button className="uim-chip" onClick={onAddElement}
                disabled={descriptors.length >= 5 || projectBusy || selectionModeActive}>＋要素を追加</button>}
              {onAddElement && <span className="tabular-nums text-neutral-400">{descriptors.length}/5</span>}
            </div>
          </div>
        ) : (
          <div className="text-neutral-400">
            「要素を選択」で対象をクリックするか、下でファイルを直接指定してください
          </div>
        )}
      </div>

      {/* ファイルのピン留め */}
      <div className="border-b border-neutral-800 px-3 py-2">
        <FilePicker
          openRequest={openFiles}
          selected={targetFiles}
          onChange={setTargetFiles}
          disabled={busy || projectBusy}
          hideChips
          root={root || undefined}
        />
      </div>

      {/* ログ + 提案 */}
      <div
        ref={logRef}
        className="min-h-28 h-0 flex-1 space-y-2 overflow-y-auto px-3 py-2 text-sm"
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
            className="mr-8 rounded-lg rounded-bl-sm bg-neutral-900 px-2.5 py-2 text-neutral-400"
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
            className="mr-8 flex items-center gap-1 rounded-lg rounded-bl-sm bg-neutral-900 px-2.5 py-2 text-neutral-400"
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
            {proposal?.summary && <p className="mb-1 font-medium text-neutral-200 [overflow-wrap:anywhere]">{proposal.summary}</p>}
            <div className="break-words [overflow-wrap:anywhere]">
              提案対象:{" "}
              {[...editTargets.map(descriptorLabel), ...editFiles].join(", ")}
            </div>
            {sent && <div role="group" aria-label="送信済みコンテキスト" className="mt-1 flex flex-wrap gap-1 text-[11px] text-neutral-300 [&_span]:rounded [&_span]:bg-raised [&_span]:px-1.5 [&_span]:py-0.5 [overflow-wrap:anywhere]">
              <span title={sent.targetFiles.join("\n")}>対象 {sent.targetFiles.length} 件</span>
              {!!sent.conventions.length && <span>規約 {sent.conventions.join(", ")}</span>}
              {!!sent.attachedTokens.length && <span>トークン {sent.attachedTokens.join(", ")}</span>}
              {sent.patchMode != null && <span>{sent.patchMode ? "パッチ" : "全文"}</span>}
            </div>}
            {descriptorMismatch && (
              <div className="mt-1 text-amber-300">
                この差分は別の選択要素のものです
              </div>
            )}
          </div>
        )}

        {candidates.length > 0 && (
          <Candidates candidates={candidates} busy={busy || projectBusy || selectionModeActive} onPick={pickCandidate} />
        )}

        {review && (wide && dock ? (
          <>
            <button className="w-full rounded border border-accent-500 py-1.5 text-xs text-accent-300 hover:bg-accent-950"
              onClick={() => {
                setMinimized(false);
                requestAnimationFrame(() => dock.querySelector("pre")?.focus());
              }}>差分を広域レビュー</button>
            {createPortal(
              <ReviewDock projectRoot={root} relFile={proposal?.files?.length ? undefined : proposal?.relFile} selecting={!!selections} key={proposal?.proposalId} minimized={minimized} onMinimize={setMinimized} summary={proposal?.summary}>
                {descriptorMismatch && <p className="text-sm text-warning">この差分は別の選択要素のものです</p>}
                {review}
              </ReviewDock>, dock)}
          </>
        ) : review)}
        {recovery && (
          <div role="alert" className="space-y-2 rounded border border-warning/40 bg-surface p-2 text-xs leading-relaxed text-warning">
            <p>{recoveryHints[recovery]}</p>
            {canRetry && (
              <>
                {!sameTarget && <p>元の編集対象を選び直してください。</p>}
                {hasDraft && <p>新しい下書きや添付があるため、内容を確認してから送信してください。</p>}
                <button disabled={!sameTarget || hasDraft || busy || projectBusy || attachingCount > 0 || !hasKey}
                  className="rounded bg-accent-600 px-3 py-2 text-white hover:bg-accent-500 disabled:opacity-50"
                  onClick={() => void send(true)}>
                  {recovery === "STALE_PROPOSAL" ? "最新の内容から再提案"
                    : recovery === "PROPOSAL_EXPIRED" ? "指示を復元して再生成" : "再試行"}
                </button>
              </>
            )}
            {recovery === "OUTPUT_TRUNCATED" && <button className="underline" onClick={() => textareaRef.current?.focus()}>指示を修正</button>}
            {recovery === "ROLLBACK_INCOMPLETE" && onShowGit && <button className="underline" onClick={onShowGit}>Git で確認</button>}
          </div>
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
          <div className="mb-1 text-xs text-neutral-400">
            {proposal.files ? <label className="flex min-h-7 items-center gap-2">
              <input type="checkbox" checked={sameTarget && continueMulti} disabled={!sameTarget || busy || projectBusy}
                className="accent-accent-400 focus-visible:outline-accent-400"
                onChange={e => setContinueMulti(e.target.checked)} />
              同じ対象の提案に追加修正する
            </label> : "続けて指示すると提案を追い込めます（例: もっと大きく）"}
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
                  {onReference && !streamConnected &&
                    <button className="uim-chip mt-1" aria-pressed={referenceId === image.id}
                      onClick={() => onReference(referenceId === image.id ? null : image)}>
                      プレビューに重ねる
                    </button>}
                </li>
              ))}
            </ul>
          )}
          {selected && <div className="flex flex-wrap gap-1 px-2 pt-2">
            {["余白を広げる", "文字を大きく", "角を丸く", "コントラスト改善"].map(action =>
              <button key={action} className="uim-chip" disabled={busy || projectBusy}
                onClick={() => appendInstruction(action)}>{action}</button>)}
          </div>}
          <div role="group" aria-label="送信コンテキスト"
            className="flex max-h-32 flex-wrap items-center gap-1 overflow-auto px-2 pt-1 text-[11px] text-neutral-400 [&_button:focus-visible]:outline-accent-400">
            {descriptors.map((d, i) => (
              <button key={i} className="uim-chip max-w-full truncate font-mono" title={descriptorLabel(d)}
                aria-label={`選択要素 ${i + 1} ${d.tag} を解除`}
                disabled={busy || projectBusy || selectionModeActive || !(onRemoveElement || onDeselect)}
                onClick={() => onRemoveElement ? onRemoveElement(i) : onDeselect?.()}>
                {d.id ? "#" + d.id : d.tag} ×
              </button>
            ))}
            <FileChips selected={targetFiles} onChange={setTargetFiles} root={root} disabled={busy || projectBusy} />
            {!!preview?.conventions?.length && <span className="[overflow-wrap:anywhere]">規約 {preview.conventions.join(", ")}</span>}
            {!!preview?.attachedTokens?.length && <span className="[overflow-wrap:anywhere]">トークン {preview.attachedTokens.join(", ")}</span>}
            {(preview || images.length > 0) && <span>画像 {images.length} 枚</span>}
          </div>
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
            className="w-full resize-none border-0 bg-transparent px-2.5 py-2 text-sm outline-none placeholder:text-neutral-400 disabled:text-neutral-400"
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
            <span className="ml-auto text-[11px] tabular-nums text-neutral-300">
              {images.length}/{IMAGE_MAX_COUNT} 枚・ペースト/ドロップも可
            </span>
          </div>
          <button
            onClick={() => void send()}
            disabled={
              !canEdit || busy || projectBusy || !instruction.trim() || attachingCount > 0
            }
            className="w-full border-t border-accent-500/30 bg-accent-600 py-1.5 text-sm font-medium text-white transition-colors duration-150 hover:bg-accent-500 disabled:cursor-default disabled:bg-neutral-800 disabled:text-neutral-300"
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
