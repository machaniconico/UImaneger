import type { LlmProviderId } from "../../src/lib/types.ts";
import { TruncatedError, complete, streamComplete, stripCodeFence } from "../lib/claude.ts";
import { createUnifiedDiff } from "../lib/diff.ts";
import { collectEditContext, type SentContext } from "../lib/edit/context-collector.ts";
import { applySearchReplacePatches, canPatch } from "../lib/edit/patch-engine.ts";
import { restoreDominantCrLf, withBom } from "../lib/edit/text-format.ts";
import { LlmProviderError, editError, type ImageAttachment } from "../lib/llm-provider.ts";
import { supportsAdaptiveThinking } from "../lib/models.ts";
import { validateEditOutput, validationResult } from "../lib/output-validator.ts";
import type { DomDescriptor, EditErrorCode, GenerationUsage, OutputValidationResult } from "../lib/types.ts";
import { __limits } from "./api-limits.ts";
import {
  EditFileReadError,
  PROJECT_SWITCHED_ERROR,
  decodeEditableUtf8,
  editFailure,
  editFileReadErrorMessage,
  enforceStoreByteLimit,
  isCurrentProject,
  nonEvictableBytesForProposal,
  proposalBytes,
  proposalStore,
  pruneProposals,
  readEditableFile,
  realFileOf,
  type Confidence,
  type ProposalEntry,
  type ProposalFile,
} from "./api-shared.ts";
import {
  MULTI_FILE_MARKER,
  buildEditPrompt,
  buildMultiFileEditPrompt,
  parseMultiFileOutput,
} from "./edit-prompts.ts";
import { portableRelative } from "./project-paths.ts";
import { randomUUID } from "node:crypto";
import { resolve } from "node:path";

const usageByError = new WeakMap<object, GenerationUsage>();

export function takeAttachedUsage(error: unknown): GenerationUsage | undefined {
  if (typeof error !== "object" || error === null) return undefined;
  const usage = usageByError.get(error);
  usageByError.delete(error);
  return usage;
}

function restoreTrailingNewline(original: string, edited: string): string {
  if (!edited || !original.endsWith("\n") || edited.endsWith("\n")) {
    return edited;
  }
  return edited + (original.endsWith("\r\n") ? "\r\n" : "\n");
}

export interface EditFlowHooks {
  signal?: AbortSignal;
  onResolving?: () => void;
  onGenerating?: (relFile: string) => void;
  onProgress?: (info: { chars: number; tail: string }) => void;
}

type ProposalSuccess = {
  sentContext?: SentContext;
  validation: OutputValidationResult;
  usage?: GenerationUsage;
  ok: true;
  proposalId: string;
  file: string;
  relFile: string;
  line?: number;
  confidence: Confidence;
  diff: string;
  summary: string;
  /** 複数ファイル提案のときだけ付く。file は project root 相対パス。 */
  files?: Array<{ file: string; diff: string }>;
};

type ProposalFailure = {
  code?: EditErrorCode;
  usage?: GenerationUsage;
  ok: false;
  status?: 413;
  file: string;
  relFile: string;
  line?: number;
  confidence: Confidence;
  error: string;
};

interface GenerationOptions {
  previousProposalId?: string;
  selectionContext?: string;
  provider: LlmProviderId;
  model: string;
  onProgress?: EditFlowHooks["onProgress"];
  signal?: AbortSignal;
  images?: ImageAttachment[];
  projectEpoch?: number;
}

async function generateEdit(
  prompt: string, options: GenerationOptions, onUsage: (usage: GenerationUsage) => void
) {
  const { provider, model, signal, images, onProgress } = options;
  const opts = {
    provider, model, signal, maxTokens: 64000, onUsage,
    adaptive: supportsAdaptiveThinking(model),
    ...(images?.length ? { images } : {}),
  };
  try {
    // Anthropic の長い出力は従来どおり SDK のストリームで受け取る。
    return provider === "anthropic" || onProgress
      ? await streamComplete(prompt, opts, onProgress)
      : await complete(prompt, opts);
  } catch (e) {
    if ((e as { status?: number })?.status === 429 && !(e instanceof LlmProviderError))
      throw new LlmProviderError(provider, "RATE_LIMITED");
    throw editError(e);
  }
}

export type ProposalResult = ProposalSuccess | ProposalFailure;

/**
 * 指定ファイルに対する編集提案を生成し、メモリストアに保存して
 * 提案レスポンス({ok, proposalId, file, relFile, line, confidence, diff})を返す。
 * ファイルへの書き込みは行わない。
 */
export async function buildProposalForFile(
  root: string,
  file: string,
  line: number | undefined,
  descriptor: DomDescriptor,
  instruction: string,
  confidence: Confidence,
  options: GenerationOptions & {
    direct?: boolean;
  }
): Promise<ProposalResult> {
  let usage: GenerationUsage | undefined;
  const relFile = portableRelative(root, file);
  // 読み取り時の実体パスを記録する(適用時に別ファイルへの symlink 差し替えを検出する)
  const realFile = realFileOf(file) ?? resolve(file);
  let originalBytes: Buffer;
  try {
    originalBytes = await readEditableFile(file, root);
  } catch (e) {
    if (e instanceof EditFileReadError) {
      return {
        ok: false,
        ...(e.kind === "too-large" ? { status: 413 as const } : {}),
        file,
        relFile,
        line,
        confidence,
        error: editFileReadErrorMessage(relFile, e),
      };
    }
    throw e;
  }
  const decoded = decodeEditableUtf8(originalBytes);
  if (!decoded.ok) {
    return {
      ok: false,
      file,
      relFile,
      line,
      confidence,
      error: decoded.error,
    };
  }
  const original = decoded.text;
  pruneProposals();
  const hasPreviousProposalId = options.previousProposalId !== undefined;
  const previous = hasPreviousProposalId
    ? proposalStore.get(options.previousProposalId!)
    : undefined;
  if (
    hasPreviousProposalId &&
    (!previous || previous.files || resolve(previous.file) !== resolve(file))
  ) {
    return {
      ok: false,
      file,
      relFile,
      line,
      confidence,
      code: "PROPOSAL_EXPIRED",
      error:
        "追い込み元の提案が見つかりませんでした（期限切れの可能性）。もう一度通常の指示からやり直してください。",
    };
  }
  const isRefinement = Boolean(
    previous &&
      resolve(previous.file) === resolve(file) &&
      originalBytes.equals(previous.originalBytes)
  );
  const promptContent = previous && isRefinement ? previous.proposed : original;
  const { promptAppendix, sentContext } = collectEditContext(root, [relFile]);
  sentContext.imageCount = options.images?.length ?? 0;
  sentContext.patchMode = canPatch(original, promptContent);
  const generate = (patch: boolean) => generateEdit(buildEditPrompt(
    relFile, promptContent, descriptor, line, instruction, isRefinement, {
      direct: options.direct, patch, imageCount: sentContext.imageCount,
      selectionContext: (options.selectionContext ?? "") + promptAppendix,
    }
  ), options, info => {
    const prior = usage;
    usage = { ...info, provider: options.provider, model: options.model };
    if (!prior) return;
    usage.durationMs += prior.durationMs;
    if (typeof prior.inputTokens === "number") {
      usage.inputTokens = prior.inputTokens + (typeof info.inputTokens === "number" ? info.inputTokens : 0);
    }
    if (typeof prior.outputTokens === "number") {
      usage.outputTokens = prior.outputTokens + (typeof info.outputTokens === "number" ? info.outputTokens : 0);
    }
  });
  let edited: string | undefined;
  try {
    if (sentContext.patchMode) {
      const raw = await generate(true);
      try {
        edited = applySearchReplacePatches(promptContent, raw);
      } catch { /* 不正なパッチだけを全文生成で再試行する */ }
      if (edited !== undefined && validateEditOutput(relFile, original, edited).blocking)
        edited = undefined;
    }
    if (edited === undefined) {
      if (options.projectEpoch !== undefined && !isCurrentProject(root, options.projectEpoch)) {
        return {
          file, relFile, line, confidence,
          ...editFailure("PROJECT_CHANGED", PROJECT_SWITCHED_ERROR),
          ...(usage ? { usage } : {}),
        };
      }
      sentContext.patchMode = false;
      options.signal?.throwIfAborted();
      const raw = await generate(false);
      edited = restoreTrailingNewline(
        original, restoreDominantCrLf(original, withBom(stripCodeFence(raw), false))
      );
    }
  } catch (e) {
    if (e instanceof TruncatedError) {
      return {
        ok: false,
        file,
        relFile,
        line,
        confidence,
        code: "OUTPUT_TRUNCATED",
        usage,
        error:
          "ファイルが大きすぎて完全な編集を生成できませんでした。ファイルを分割するか対象箇所を絞ってください。",
      };
    }
    if (usage && typeof e === "object" && e !== null) usageByError.set(e, usage);
    throw e;
  }

  // diff に現れない変更(CR / LF だけの差など、createUnifiedDiff が "" を返すもの)は
  // 表示されないまま書き換わらないよう「変更なし」として扱う
  const diff =
    edited && edited !== original ? createUnifiedDiff(original, edited, relFile) : "";
  if (!edited || edited === original || diff === "") {
    return {
      ok: false,
      file,
      relFile,
      line,
      confidence,
      usage,
      code: "INVALID_OUTPUT",
      error: "変更が生成されませんでした。指示をより具体的にしてください。",
    };
  }

  if (
    options.projectEpoch !== undefined &&
    !isCurrentProject(root, options.projectEpoch)
  ) {
    return {
      file,
      relFile,
      line,
      confidence,
      ...editFailure("PROJECT_CHANGED", PROJECT_SWITCHED_ERROR),
      ...(usage ? { usage } : {}),
    };
  }
  const target = { file, realFile, relFile, originalBytes, original, proposed: edited, hadBom: decoded.hadBom };
  return storeFileProposal(root, [target], new Map([[relFile, diff]]), {
    instruction, confidence, usage, line, multi: false, sentContext,
  });
}

/**
 * 複数ファイル(2〜5 件)の直接指定編集。選択中のモデルに変更が必要なファイルだけを区切り形式で
 * 返させ、ファイルごとの unified diff を持つ 1 つの提案としてストアに保存する(書き込みはしない)。
 */
export async function buildMultiFileProposal(
  root: string,
  targets: Array<{ abs: string; rel: string }>,
  instruction: string,
  confidence: Confidence,
  options: GenerationOptions
): Promise<ProposalResult> {
  let usage: GenerationUsage | undefined;
  const head = { file: targets[0].abs, relFile: targets[0].rel, confidence };
  const fail = (error: string, status?: 413, code?: EditErrorCode): ProposalFailure => ({
    code,
    usage,
    ok: false,
    ...(status ? { status } : {}),
    ...head,
    error,
  });

  pruneProposals();
  const previous = options.previousProposalId === undefined
    ? undefined : proposalStore.get(options.previousProposalId);
  const priorFiles = previous ? previous.files ?? [previous] : [];
  const expired = () => fail("前回の提案が期限切れか、対象ファイルが変更されました。", undefined, "PROPOSAL_EXPIRED");
  if (options.previousProposalId !== undefined) {
    // 前回の提案には変更されたファイルだけが保存されている。
    const targetPaths = new Set(targets.map(t => resolve(t.abs)));
    if (!priorFiles.length || priorFiles.some(f => !targetPaths.has(resolve(f.file)))) return expired();
  }
  const working = new Map(priorFiles.map(f => [resolve(f.file), f]));
  const sources: Array<{
    abs: string;
    rel: string;
    realFile: string;
    originalBytes: Buffer;
    original: string;
    hadBom: boolean;
  }> = [];
  for (const target of targets) {
    const realFile = realFileOf(target.abs) ?? resolve(target.abs);
    let originalBytes: Buffer;
    try {
      originalBytes = await readEditableFile(target.abs, root);
    } catch (e) {
      if (e instanceof EditFileReadError) {
        return fail(
          editFileReadErrorMessage(target.rel, e),
          e.kind === "too-large" ? 413 : undefined
        );
      }
      throw e;
    }
    const prior = working.get(resolve(target.abs));
    if (prior && (prior.realFile !== realFile || !originalBytes.equals(prior.originalBytes))) return expired();
    const decoded = decodeEditableUtf8(originalBytes);
    if (!decoded.ok) return fail(`${target.rel}: ${decoded.error}`);
    if (MULTI_FILE_MARKER.test(decoded.text)) {
      return fail(
        `${target.rel} に複数ファイル編集の区切り文字列が含まれているため、同時には編集できません。1 ファイルずつ指定してください。`
      );
    }
    sources.push({
      abs: target.abs,
      rel: target.rel,
      realFile,
      originalBytes,
      original: decoded.text,
      hadBom: decoded.hadBom,
    });
  }

  const { promptAppendix, sentContext } = collectEditContext(root, sources.map(f => f.rel));
  sentContext.imageCount = options.images?.length ?? 0;
  const prompt = buildMultiFileEditPrompt(
    sources.map((f) => ({ rel: f.rel, content: working.get(resolve(f.abs))?.proposed ?? f.original })),
    instruction,
    sentContext.imageCount,
    (options.selectionContext ?? "") + promptAppendix,
    Boolean(previous)
  );
  let raw: string;
  try {
    raw = await generateEdit(prompt, options, info => {
      usage = { ...info, provider: options.provider, model: options.model };
    });
  } catch (e) {
    if (e instanceof TruncatedError) {
      return fail(
        "ファイルが大きすぎて完全な編集を生成できませんでした。対象ファイルを減らすか対象箇所を絞ってください。",
        undefined, "OUTPUT_TRUNCATED"
      );
    }
    throw e;
  }

  const invalid = (error: string) => fail(error, undefined, "INVALID_OUTPUT");
  const parsed = parseMultiFileOutput(raw);
  if (!parsed.ok) return invalid(parsed.error);
  const byRel = new Map(sources.map((f) => [f.rel, f]));
  const edits = new Map<string, string>();
  for (const out of parsed.files) {
    const source = byRel.get(out.path);
    if (!source) {
      return invalid(`指定していないファイルの変更が含まれていたため中断しました: ${out.path}`);
    }
    const edited = restoreTrailingNewline(
      source.original,
      restoreDominantCrLf(source.original, withBom(out.content, false))
    );
    if (!edited.trim() && source.original.trim()) {
      return invalid(`空のファイルが返されたため中断しました: ${out.path}`);
    }
    edits.set(source.rel, edited);
  }

  // 依頼順を保ち、内容が変わったファイルだけを提案に含める。diff 表示に現れない変更
  // (CR / LF だけの差など、createUnifiedDiff が "" を返すもの)は「変更なし」として除外し、
  // diff 一覧と実際に書き換わるファイル集合を常に一致させる。
  const files: ProposalFile[] = [];
  const diffByRel = new Map<string, string>();
  for (const source of sources) {
    const edited = edits.get(source.rel) ?? working.get(resolve(source.abs))?.proposed;
    if (edited === undefined || edited === source.original) continue;
    const diff = createUnifiedDiff(source.original, edited, source.rel);
    if (diff === "") continue;
    diffByRel.set(source.rel, diff);
    files.push({
      file: source.abs,
      relFile: source.rel,
      realFile: source.realFile,
      originalBytes: source.originalBytes,
      original: source.original,
      proposed: edited,
      hadBom: source.hadBom,
    });
  }
  if (files.length === 0) {
    return invalid("変更が生成されませんでした。指示をより具体的にしてください。");
  }

  if (
    options.projectEpoch !== undefined &&
    !isCurrentProject(root, options.projectEpoch)
  ) {
    return fail(PROJECT_SWITCHED_ERROR, undefined, "PROJECT_CHANGED");
  }
  return storeFileProposal(root, files, diffByRel, { instruction, confidence, usage, multi: true, sentContext });
}

/** 生成・派生で検証とストア容量制限を共有。元のバイト列・実体パスは再取得しない。 */
export function storeFileProposal(
  expectedRoot: string,
  files: ProposalFile[],
  diffByRel: Map<string, string>,
  options: Pick<ProposalEntry, "instruction" | "confidence" | "usage" | "line"> & { multi: boolean; sentContext?: SentContext }
): ProposalResult {
  const { instruction, confidence, usage, multi, line } = options;
  const fileDiffs = files.map((f) => ({
    file: f.relFile,
    diff: diffByRel.get(f.relFile)!,
  }));
  const first = files[0];
  const proposalId = randomUUID();
  pruneProposals();
  const validation = validationResult(files.flatMap(f =>
    validateEditOutput(f.relFile, f.original, f.proposed).issues
  ));
  const entry: ProposalEntry = {
    sentContext: options.sentContext,
    expectedRoot,
    validation,
    usage,
    file: first.file,
    realFile: first.realFile,
    originalBytes: first.originalBytes,
    original: first.original,
    proposed: first.proposed,
    relFile: first.relFile,
    confidence,
    instruction,
    createdAt: Date.now(),
    hadBom: first.hadBom,
    line,
    files: multi ? files : undefined,
  };
  if (nonEvictableBytesForProposal() + proposalBytes(entry) > __limits.storeMaxBytes) {
    return {
      ok: false, status: 413, file: first.file, relFile: first.relFile, confidence, line,
      ...(usage ? { usage } : {}),
      error: multi
        ? "生成された提案のサイズがストア上限を超えているため保存できませんでした。対象ファイルを減らすか変更範囲を絞ってください。"
        : "生成された提案のサイズがストア上限を超えているため保存できませんでした。対象ファイルを小さくするか変更範囲を絞ってください。",
    };
  }
  proposalStore.set(proposalId, entry);
  pruneProposals();
  enforceStoreByteLimit(proposalId, true);

  return {
    ok: true,
    proposalId,
    sentContext: options.sentContext,
    validation,
    usage,
    file: first.file,
    relFile: first.relFile,
    confidence,
    // 代表の diff は全ファイルの unified diff の連結(各 diff が自前の --- / +++ ヘッダを持つ)
    diff: fileDiffs.map((f) => f.diff).join(""),
    line,
    files: multi ? fileDiffs : undefined,
    summary: multi
      ? `${files.length} ファイルの提案を生成しました（${files.map(f => f.relFile).join(", ")}）。`
      : `${first.relFile} の提案を生成しました。`,
  };
}
