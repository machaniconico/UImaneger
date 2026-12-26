import type { LlmProviderId } from "../../src/lib/types.ts";
import { hasKey } from "../lib/claude.ts";
import { createUnifiedDiff } from "../lib/diff.ts";
import { applyQuickEdit, isQuickEditOperation } from "../lib/edit/quick-edit.ts";
import { GitRequestError } from "../lib/git-error.ts";
import { validateImageAttachments } from "../lib/image-attachments.ts";
import { LlmProviderError, type ImageAttachment } from "../lib/llm-provider.ts";
import { resolveActiveLlm } from "../lib/llm-settings.ts";
import { isAllowedEditModel } from "../lib/models.ts";
import { PROTECTED_PATH_ERROR, isProtectedPath, realpathOrNearest } from "../lib/path-policy.ts";
import { resolveSource, sourceFileCandidates } from "../lib/resolver.ts";
import { getBefore, getRoot } from "../lib/state.ts";
import type { DomDescriptor, ResolveResult } from "../lib/types.ts";
import {
  EditFileReadError,
  PROJECT_SWITCHED_ERROR,
  WriteTargetRejectedError,
  decodeEditableUtf8,
  editFailure,
  editFileReadErrorMessage,
  ensureStoresForCurrentRoot,
  inRoot,
  isCurrentProject,
  isWithinPath,
  llmFailure,
  pendingSwitches,
  projectEpoch,
  readEditJsonBody,
  readEditableFile,
  readJsonBody,
  serverError,
  serverErrorPayload,
  type ApiAppEnv,
  type Confidence,
} from "./api-shared.ts";
import {
  buildMultiFileProposal,
  buildProposalForFile,
  storeFileProposal,
  takeAttachedUsage,
  type EditFlowHooks,
  type ProposalResult,
} from "./edit-generation.ts";
import { promptReference } from "./edit-prompts.ts";
import { checkedFileTarget } from "./git-helpers.ts";
import { checkExpectedRoot, parseExpectedRoot, portableRelative } from "./project-paths.ts";
import type { Context, Hono } from "hono";
import { streamSSE } from "hono/streaming";
import { existsSync, statSync } from "node:fs";
import { isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

/** 直接ファイル指定編集で一度に指定できる最大ファイル数。 */
const TARGET_FILES_MAX = 5;
const INSTRUCTION_MAX_CHARS = 20_000;

function normalizeInstruction(
  value: unknown
): { ok: true; instruction: string } | { ok: false; error: string } {
  if (typeof value !== "string") {
    return { ok: false, error: "指示は文字列である必要があります" };
  }
  const instruction = value.trim();
  if (!instruction) return { ok: false, error: "指示が空です" };
  if (instruction.length > INSTRUCTION_MAX_CHARS) {
    return {
      ok: false,
      error: `指示は ${INSTRUCTION_MAX_CHARS} 文字以内にしてください`,
    };
  }
  if (instruction.includes("\0")) {
    return { ok: false, error: "指示にNUL文字は使えません" };
  }
  return { ok: true, instruction };
}

function remapBeforeSource(root: string, d: DomDescriptor): DomDescriptor {
  const source = d.source;
  const fileName = source?.fileName;
  if (!fileName) return d;
  let localFile = fileName;
  if (fileName.startsWith("file:")) {
    try {
      localFile = fileURLToPath(fileName);
    } catch {
      return d;
    }
  }
  if (!isAbsolute(localFile)) return d;
  const before = getBefore();
  if (!before?.dir || !isWithinPath(before.dir, localFile)) return d;
  return {
    ...d,
    source: {
      ...source,
      fileName: join(root, relative(resolve(before.dir), resolve(localFile))),
    },
  };
}

/**
 * descriptor の形を検証。必須フィールドを欠落や型違いで 400 にするためのエラー文を返す。
 * classes は任意扱い(未指定可)。
 */
function validateDescriptor(d: unknown): string | null {
  if (!d || typeof d !== "object") return "descriptor が必要です。";
  const o = d as Record<string, unknown>;
  if (typeof o.tag !== "string") return "descriptor.tag は文字列である必要があります。";
  if (o.id !== undefined && typeof o.id !== "string")
    return "descriptor.id は文字列である必要があります。";
  if (o.classes !== undefined && !Array.isArray(o.classes))
    return "descriptor.classes は配列である必要があります。";
  if (
    Array.isArray(o.classes) &&
    !o.classes.every((c) => typeof c === "string")
  )
    return "descriptor.classes は文字列配列である必要があります。";
  if (
    o.attrs !== undefined &&
    (typeof o.attrs !== "object" || o.attrs === null || Array.isArray(o.attrs))
  )
    return "descriptor.attrs はオブジェクトである必要があります。";
  if (
    o.attrs &&
    !Object.values(o.attrs as Record<string, unknown>).every(
      (value) => typeof value === "string"
    )
  )
    return "descriptor.attrs の値は文字列である必要があります。";
  if (o.textSnippet !== undefined && typeof o.textSnippet !== "string")
    return "descriptor.textSnippet は文字列である必要があります。";
  if (o.domPath !== undefined && typeof o.domPath !== "string")
    return "descriptor.domPath は文字列である必要があります。";
  const bounded = (value: unknown, max = 256) => typeof value === "string" && value.length <= max;
  if (o.styles !== undefined) {
    const fields = ["width", "height", "display", "fontSize", "fontWeight", "color",
      "backgroundColor", "padding", "margin", "borderRadius", "gap"];
    if (!o.styles || typeof o.styles !== "object" || Array.isArray(o.styles) ||
        !Object.entries(o.styles).every(([key, value]) => {
          if (key === "contrastRatio") return typeof value === "number" && value >= 1 && value <= 21;
          if (key === "contrastPassAA") return typeof value === "boolean";
          return fields.includes(key) && bounded(value);
        })) return "descriptor.styles の形式または値が不正です。";
  }
  if (o.ancestors !== undefined) {
    if (!Array.isArray(o.ancestors) || o.ancestors.length > 6 ||
        !o.ancestors.every(a => a && typeof a === "object" && !Array.isArray(a) &&
          Object.keys(a).every(k => ["tag", "id", "classes", "domPath", "componentName"].includes(k)) &&
          bounded(a.tag, 128) && bounded(a.domPath, 2048) &&
          (a.id === undefined || bounded(a.id)) &&
          (a.componentName === undefined || bounded(a.componentName)) &&
          Array.isArray(a.classes) && a.classes.length <= 5 && a.classes.every((v: unknown) => bounded(v))))
      return "descriptor.ancestors の形式または件数が不正です。";
  }
  if (o.source !== undefined) {
    if (
      typeof o.source !== "object" ||
      o.source === null ||
      Array.isArray(o.source)
    )
      return "descriptor.source はオブジェクトである必要があります。";
    const s = o.source as Record<string, unknown>;
    if (s.fileName !== undefined && typeof s.fileName !== "string")
      return "descriptor.source.fileName は文字列である必要があります。";
    if (s.lineNumber !== undefined && typeof s.lineNumber !== "number")
      return "descriptor.source.lineNumber は数値である必要があります。";
    if (s.columnNumber !== undefined && typeof s.columnNumber !== "number")
      return "descriptor.source.columnNumber は数値である必要があります。";
    if (s.approximate !== undefined && typeof s.approximate !== "boolean")
      return "descriptor.source.approximate は真偽値である必要があります。";
  }
  return null;
}

/** 検証済み descriptor の任意フィールド(classes/attrs/domPath)を安全な既定値で補充する。 */
function normalizeDescriptor(d: DomDescriptor): DomDescriptor {
  return {
    ...d,
    classes: Array.isArray(d.classes) ? d.classes : [],
    attrs:
      d.attrs && typeof d.attrs === "object" && !Array.isArray(d.attrs)
        ? d.attrs
        : {},
    domPath: typeof d.domPath === "string" ? d.domPath : "",
    tag: typeof d.tag === "string" ? d.tag : "",
  };
}

type EditRequestBody = {
  /** 要素選択モードの対象。targetFiles と併用可能。 */
  descriptor?: DomDescriptor;
  descriptors?: DomDescriptor[];
  instruction: string;
  previousProposalId?: string;
  model?: string;
  expectedRoot?: unknown;
  /** 参考画像・スクリーンショット(最大 3 枚。validateImageAttachments で検証)。 */
  images?: unknown;
  /** 直接ファイル指定モード: project root からの相対パス(1〜5 件)。 */
  targetFiles?: unknown;
  files?: unknown;
};

type EditExtras =
  | { ok: true; images: ImageAttachment[]; targetFiles?: string[] }
  | { ok: false; error: string };

/** 画像・選択情報の形を検証する(ファイルの実在・パスポリシーは resolveDirectTargets)。 */
function parseEditExtras(request: EditRequestBody): EditExtras {
  const imageResult = validateImageAttachments(request.images);
  if (!imageResult.ok) return imageResult;
  if (request.files !== undefined && request.targetFiles !== undefined)
    return { ok: false, error: "files と targetFiles は同時に指定できません" };
  const targetFiles = request.targetFiles === undefined ? request.files : request.targetFiles;
  if (request.descriptors !== undefined) {
    if (request.descriptor !== undefined || request.files !== undefined)
      return { ok: false, error: "descriptors と descriptor / files は同時に指定できません" };
    if (!Array.isArray(request.descriptors) || request.descriptors.length < 2 ||
        request.descriptors.length > TARGET_FILES_MAX)
      return { ok: false, error: "descriptors は 2〜5 件で指定してください" };
    for (const d of request.descriptors) {
      const error = validateDescriptor(d);
      if (error) return { ok: false, error };
    }
  } else if ((targetFiles !== undefined && request.descriptor != null) ||
             request.descriptor?.styles !== undefined || request.descriptor?.ancestors !== undefined) {
    const error = validateDescriptor(request.descriptor);
    if (error) return { ok: false, error };
  }
  if (targetFiles === undefined) {
    return { ok: true, images: imageResult.images };
  }
  if (!Array.isArray(targetFiles)) {
    return { ok: false, error: "targetFiles は文字列の配列である必要があります" };
  }
  if (targetFiles.length < 1 || targetFiles.length > TARGET_FILES_MAX) {
    return {
      ok: false,
      error: `targetFiles は 1〜${TARGET_FILES_MAX} 件で指定してください`,
    };
  }
  const paths: string[] = [];
  for (const item of targetFiles as unknown[]) {
    if (typeof item !== "string") {
      return { ok: false, error: "targetFiles は文字列の配列である必要があります" };
    }
    // 空・空白だけは拒否するが、パス自体は trim しない(POSIX では " a.ts" と "a.ts" は別ファイル)
    const path = item;
    if (!path.trim() || path.length > 1024 || path.includes("\0")) {
      return { ok: false, error: "targetFiles に不正なパスが含まれています" };
    }
    // 複数ファイル出力の区切り行(<<<UIM_FILE path="...">>>)は 1 行なので改行を含むパスは扱えない
    if (/[\r\n]/.test(path)) {
      return { ok: false, error: "targetFiles に改行を含むパスは指定できません" };
    }
    paths.push(path);
  }
  if (request.files !== undefined && request.descriptor != null) {
    return {
      ok: false,
      error: "descriptor と files は同時に指定できません",
    };
  }
  return { ok: true, images: imageResult.images, targetFiles: paths };
}

type DirectTargets =
  | { ok: true; targets: Array<{ abs: string; rel: string }> }
  | { ok: false; status: 400 | 403 | 404; error: string };

/**
 * 直接指定ファイルの検証: root 内・保護パス外・実在する通常ファイル・重複なし。
 * UTF-8 の検証は内容を読む buildProposalForFile / buildMultiFileProposal 側で行う。
 */
function resolveDirectTargets(root: string, paths: string[]): DirectTargets {
  const targets: Array<{ abs: string; rel: string }> = [];
  const seen = new Set<string>();
  for (const path of paths) {
    if (isAbsolute(path)) {
      return {
        ok: false,
        status: 400,
        error: `プロジェクトルートからの相対パスで指定してください: ${path}`,
      };
    }
    const abs = resolve(root, path);
    if (!inRoot(root, abs)) {
      return { ok: false, status: 403, error: "範囲外のパス" };
    }
    if (isProtectedPath(root, abs)) {
      return { ok: false, status: 403, error: PROTECTED_PATH_ERROR };
    }
    let isFile: boolean;
    try {
      isFile = statSync(abs).isFile();
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") {
        return { ok: false, status: 404, error: `ファイルが存在しません: ${path}` };
      }
      throw e;
    }
    if (!isFile) {
      return { ok: false, status: 400, error: `通常ファイルではありません: ${path}` };
    }
    const key = realpathOrNearest(abs) ?? abs;
    if (seen.has(key)) {
      return { ok: false, status: 400, error: `同じファイルが重複しています: ${path}` };
    }
    seen.add(key);
    targets.push({ abs, rel: portableRelative(root, abs) });
  }
  return { ok: true, targets };
}

// 編集生成(Anthropic への課金・長時間ストリーム)の同時実行数の上限。
const MAX_CONCURRENT_GENERATIONS = 2;
const GENERATION_BUSY_MESSAGE =
  "編集の生成が混み合っています。進行中の生成が終わってからやり直してください";
let activeGenerations = 0;
function acquireGenerationSlot(): (() => void) | null {
  if (activeGenerations >= MAX_CONCURRENT_GENERATIONS) return null;
  activeGenerations++;
  let released = false;
  return () => {
    if (released) return;
    released = true;
    activeGenerations--;
  };
}

type EditFlowResponse = {
  status: 200 | 400 | 403 | 404 | 409 | 413;
  body: Record<string, unknown>;
};

/** 直接ファイル指定モードで buildProposalForFile に渡す空の descriptor。 */
const DIRECT_DESCRIPTOR: DomDescriptor = {
  tag: "",
  classes: [],
  attrs: {},
  domPath: "",
};

async function runEditFlow(
  request: EditRequestBody,
  hooks: EditFlowHooks = {}
): Promise<EditFlowResponse> {
  const parsedExpectedRoot = parseExpectedRoot(request.expectedRoot);
  if (!parsedExpectedRoot.ok) {
    return { status: 400, body: { error: parsedExpectedRoot.error } };
  }
  ensureStoresForCurrentRoot();
  const root = getRoot();
  const mismatch = checkExpectedRoot(root, parsedExpectedRoot.expectedRoot);
  if (mismatch) {
    return { status: 409, body: editFailure("PROJECT_CHANGED", mismatch.error) };
  }
  if (!root)
    return { status: 400, body: { error: "プロジェクト未オープン" } };
  const epoch = projectEpoch;
  const { provider, model } = resolveActiveLlm();
  if (!hasKey())
    return {
      status: 400,
      body: llmFailure(new LlmProviderError(provider, "NO_KEY")),
    };

  if (request.model !== undefined && !isAllowedEditModel(request.model, provider, model)) {
    return { status: 400, body: { error: "許可されていないモデルです" } };
  }
  const chosenModel = request.model || model;

  const { descriptor: rawDescriptor, previousProposalId } = request;
  const normalizedInstruction = normalizeInstruction(request.instruction);
  if (!normalizedInstruction.ok)
    return { status: 400, body: { error: normalizedInstruction.error } };
  const instruction = normalizedInstruction.instruction;
  const extras = parseEditExtras(request);
  if (!extras.ok) return { status: 400, body: { error: extras.error } };
  const images = extras.images;
  if (extras.targetFiles && !request.descriptors && !rawDescriptor) {
    return runTargetFileFlow(
      root,
      epoch,
      extras.targetFiles,
      instruction,
      images,
      provider,
      chosenModel,
      previousProposalId,
      hooks
    );
  }
  if (request.descriptors || (extras.targetFiles && rawDescriptor)) {
    const pinned = resolveDirectTargets(root, extras.targetFiles ?? []);
    if (!pinned.ok) return { status: pinned.status, body: { error: pinned.error } };
    hooks.onResolving?.();
    const descriptors = (request.descriptors ?? [rawDescriptor!]).map(d => remapBeforeSource(root, normalizeDescriptor(d)));
    const resolutions: ResolveResult[] = [];
    const paths = new Map<string, string>();
    for (const descriptor of descriptors) {
      // /src/... はルート相対のヒントとしても解釈する。拒否対象を層 B で置き換えない。
      if (extras.targetFiles && descriptor.source?.fileName) {
        const hints = sourceFileCandidates(root, descriptor.source.fileName);
        if (hints.some(f => existsSync(f) || isProtectedPath(root, f) ||
              (!isWithinPath(root, f) && hints.length === 1)) &&
            !hints.some(f => existsSync(f) && inRoot(root, f) && !isProtectedPath(root, f)))
          return { status: 403, body: { error: PROTECTED_PATH_ERROR } };
      }
      const result = await resolveSource(root, descriptor, {
        llm: { provider, model }, signal: hooks.signal,
      });
      if (!isCurrentProject(root, epoch))
        return { status: 409, body: editFailure("PROJECT_CHANGED", PROJECT_SWITCHED_ERROR) };
      resolutions.push(result);
      if (!result.file) continue;
      if (!inRoot(root, result.file) || isProtectedPath(root, result.file))
        return { status: 403, body: { error: PROTECTED_PATH_ERROR } };
      const rel = portableRelative(root, result.file);
      if (/[\r\n]/.test(rel) || rel.length > 1024)
        return { status: 400, body: { error: "解決先のパスが不正です" } };
      const key = realpathOrNearest(result.file) ?? result.file;
      if (!paths.has(key)) paths.set(key, rel);
    }
    for (const { abs, rel } of pinned.targets) {
      const key = realpathOrNearest(abs) ?? abs;
      if (!paths.has(key)) paths.set(key, rel);
    }
    if (paths.size > TARGET_FILES_MAX)
      return { status: 400, body: { error: "編集対象は合計 5 ファイルまでです" } };
    const uncertain = resolutions.filter(r => !r.file || r.confidence === "low");
    if (uncertain.length) return {
      status: 200,
      body: {
        ...editFailure("AMBIGUOUS_SOURCE", "対象箇所を特定できない要素があります。候補を確認してください。"),
        confidence: "low", resolutions,
        candidates: uncertain.flatMap(r => r.candidates ?? []),
        evidence: uncertain.flatMap(r => r.evidence ?? []),
      },
    };
    const context = descriptors.map((d, i) => ({
      file: portableRelative(root, resolutions[i].file), line: resolutions[i].line,
      tag: d.tag, id: d.id, classes: d.classes.slice(0, 5), text: d.textSnippet,
      domPath: d.domPath, styles: d.styles,
    }));
    const response = await runTargetFileFlow(
      root, epoch, [...paths.values()], instruction, images, provider, chosenModel,
      previousProposalId, hooks, {
        confidence: resolutions.some(r => r.confidence === "medium") ? "medium" : "high",
        context: promptReference(descriptors.length > 1 ? "選択された複数の要素" : "選択された要素", context),
      }
    );
    return { ...response, body: { ...response.body, resolutions } };
  }
  const descErr = validateDescriptor(rawDescriptor);
  if (descErr) return { status: 400, body: { error: descErr } };
  const descriptor = remapBeforeSource(
    root,
    normalizeDescriptor(rawDescriptor as DomDescriptor)
  );

  hooks.onResolving?.();
  const resolved = await resolveSource(root, descriptor, {
    llm: { provider, model },
    signal: hooks.signal,
  });
  if (!resolved.file) {
    return {
      status: 200,
      body: {
        ok: false,
        error:
          "対象のソース箇所を特定できませんでした。要素のテキストやclass/idが手がかりに乏しい可能性があります。",
        code: "AMBIGUOUS_SOURCE",
        evidence: resolved.evidence,
        confidence: "low",
        candidates: resolved.candidates,
      },
    };
  }
  if (!inRoot(root, resolved.file))
    return { status: 403, body: { error: "解決先がプロジェクト範囲外" } };
  if (isProtectedPath(root, resolved.file))
    return { status: 403, body: { error: PROTECTED_PATH_ERROR } };

  if (resolved.confidence === "low") {
    return {
      status: 200,
      body: {
        ok: false,
        error: "対象箇所を一意に特定できませんでした。候補を確認して選択してください。",
        code: "AMBIGUOUS_SOURCE",
        evidence: resolved.evidence,
        confidence: "low",
        candidates: resolved.candidates,
      },
    };
  }

  const relFile = portableRelative(root, resolved.file);
  hooks.onGenerating?.(relFile);
  const result = await buildProposalForFile(
    root,
    resolved.file,
    resolved.line,
    descriptor,
    instruction,
    resolved.confidence,
    {
      onProgress: hooks.onProgress,
      previousProposalId,
      provider,
      model: chosenModel,
      projectEpoch: epoch,
      signal: hooks.signal,
      ...(images.length ? { images } : {}),
    }
  );

  const finalized = finalizeProposalResult(root, epoch, result);
  if (finalized.status !== 200) return finalized;

  // 複数候補時は candidates を同梱 (low は生成前に選択必須として返却済み)
  const includeCandidates =
    Array.isArray(resolved.candidates) && resolved.candidates.length > 1;
  return {
    status: 200,
    body: {
      ...result,
      evidence: resolved.evidence,
      ...(includeCandidates || resolved.evidence?.some(e => e.kind === "source-mismatch")
        ? { candidates: resolved.candidates } : {}),
    },
  };
}

/** 生成後の共通判定: プロジェクト切替は 409、ストア上限超過は 413、それ以外は 200 で本文をそのまま返す。 */
function finalizeProposalResult(
  root: string,
  epoch: number,
  result: ProposalResult
): EditFlowResponse {
  if (!isCurrentProject(root, epoch)) {
    return {
      status: 409,
      body: {
        ...editFailure("PROJECT_CHANGED", PROJECT_SWITCHED_ERROR),
        ...(result.usage ? { usage: result.usage } : {}),
      },
    };
  }
  if (!result.ok && result.status === 413) {
    const { status: _status, ...rest } = result;
    return { status: 413, body: rest };
  }
  return { status: 200, body: result };
}

/** 直接指定または複数要素から解決したファイルの編集(1 件は従来の単一提案、2〜5 件は複数ファイル提案)。 */
async function runTargetFileFlow(
  root: string,
  epoch: number,
  paths: string[],
  instruction: string,
  images: ImageAttachment[],
  provider: LlmProviderId,
  model: string,
  previousProposalId: string | undefined,
  hooks: EditFlowHooks,
  selection?: { confidence: Confidence; context: string }
): Promise<EditFlowResponse> {
  const resolved = resolveDirectTargets(root, paths);
  if (!resolved.ok) {
    return { status: resolved.status, body: { error: resolved.error } };
  }
  const { targets } = resolved;
  const confidence = selection?.confidence ?? "high";
  hooks.onGenerating?.(targets.map((t) => t.rel).join(", "));
  const options = {
    previousProposalId,
    selectionContext: selection?.context,
    onProgress: hooks.onProgress,
    provider,
    model,
    projectEpoch: epoch,
    signal: hooks.signal,
    ...(images.length ? { images } : {}),
  };
  const result =
    targets.length === 1
      ? await buildProposalForFile(
          root,
          targets[0].abs,
          undefined,
          DIRECT_DESCRIPTOR,
          instruction,
          confidence,
          { ...options, direct: true }
        )
      : await buildMultiFileProposal(root, targets, instruction, confidence, options);
  return finalizeProposalResult(root, epoch, result);
}

function editServerError(c: Context, e: unknown) {
  const usage = takeAttachedUsage(e);
  if (!usage) return serverError(c, e);
  if (e instanceof LlmProviderError) {
    const status = ["NO_KEY", "INVALID_MODEL", "IMAGE_UNSUPPORTED"].includes(e.code) ? 400 : 502;
    return c.json({ ...llmFailure(e), usage }, status);
  }
  if (e instanceof WriteTargetRejectedError) return c.json({ error: e.message, usage }, 403);
  return c.json({ ...serverErrorPayload(c, e), usage }, 500);
}

export function registerEditRoutes(api: Hono<ApiAppEnv>): void {
  api.post("/edit", async (c) => {
    const entryRoot = getRoot();
    let release: (() => void) | null = null;
    try {
      const request = await readEditJsonBody<EditRequestBody>(c);
      if (request instanceof Response) return request;
      const parsedExpectedRoot = parseExpectedRoot(request.expectedRoot);
      if (!parsedExpectedRoot.ok) {
        return c.json({ error: parsedExpectedRoot.error }, 400);
      }
      ensureStoresForCurrentRoot();
      const mismatch = checkExpectedRoot(
        getRoot(),
        parsedExpectedRoot.expectedRoot,
        entryRoot
      );
      if (mismatch) return c.json(editFailure("PROJECT_CHANGED", mismatch.error), 409);
      release = acquireGenerationSlot();
      if (!release) return c.json(editFailure("RATE_LIMITED", GENERATION_BUSY_MESSAGE), 429);
      const result = await runEditFlow(request, { signal: c.req.raw.signal });
      return c.json(result.body, result.status);
    } catch (e) {
      return editServerError(c, e);
    } finally {
      release?.();
    }
  });

  api.post("/edit/stream", async (c) => {
    const entryRoot = getRoot();
    // body の不正・過大や expectedRoot 不一致はストリーム開始前に通常の JSON エラー (400/409/413) で返す
    const request = await readEditJsonBody<EditRequestBody>(c);
    if (request instanceof Response) return request;
    const parsedExpectedRoot = parseExpectedRoot(request.expectedRoot);
    if (!parsedExpectedRoot.ok) {
      return c.json({ error: parsedExpectedRoot.error }, 400);
    }
    // images / targetFiles の形の不正もストリーム開始前に通常の 400 で返す
    const extras = parseEditExtras(request);
    if (!extras.ok) return c.json({ error: extras.error }, 400);
    ensureStoresForCurrentRoot();
    const mismatch = checkExpectedRoot(
      getRoot(),
      parsedExpectedRoot.expectedRoot,
      entryRoot
    );
    if (mismatch) return c.json(editFailure("PROJECT_CHANGED", mismatch.error), 409);
    const release = acquireGenerationSlot();
    if (!release) return c.json(editFailure("RATE_LIMITED", GENERATION_BUSY_MESSAGE), 429);
    return streamSSE(c, async (stream) => {
      let writes = Promise.resolve();
      const send = (event: Record<string, unknown>): void => {
        writes = writes
          .then(() => stream.writeSSE({ data: JSON.stringify(event) }))
          .catch(() => {});
      };
      // クライアント切断で生成(Anthropic ストリーム)を止める。
      const abort = new AbortController();
      const rawSignal = c.req.raw.signal;
      if (rawSignal.aborted) abort.abort();
      else rawSignal.addEventListener("abort", () => abort.abort(), { once: true });
      stream.onAbort(() => abort.abort());

      try {
        const result = await runEditFlow(request, {
          signal: abort.signal,
          onResolving: () => send({ type: "stage", stage: "resolving" }),
          onGenerating: (file) =>
            send({ type: "stage", stage: "generating", file }),
          onProgress: ({ chars, tail }) =>
            send({ type: "progress", chars, tail }),
        });
        send({
          type: "result",
          ...(result.status === 200 ? result.body : { ok: false, ...result.body }),
        });
      } catch (e) {
        const usage = takeAttachedUsage(e);
        send({
          type: "result",
          ok: false,
          ...(e instanceof LlmProviderError ? llmFailure(e) : serverErrorPayload(c, e)),
          ...(usage ? { usage } : {}),
        });
      } finally {
        release();
      }
      await writes;
    });
  });

  api.post("/edit/quick", async c => {
    ensureStoresForCurrentRoot();
    const entryRoot = getRoot();
    const epoch = projectEpoch;
    const body = await readJsonBody(c);
    if (body instanceof Response) return body;
    const parsed = parseExpectedRoot(body.expectedRoot);
    if (!parsed.ok) return c.json({ error: parsed.error }, 400);
    const root = getRoot();
    if (checkExpectedRoot(root, parsed.expectedRoot, entryRoot) || pendingSwitches)
      return c.json(editFailure("PROJECT_CHANGED", PROJECT_SWITCHED_ERROR), 409);
    if (!root) return c.json({ error: "プロジェクト未オープン" }, 400);
    const error = validateDescriptor(body.descriptor);
    if (error) return c.json({ error }, 400);
    const { source, tag } = remapBeforeSource(root, body.descriptor as DomDescriptor);
    if (source?.approximate)
      return c.json({ error: "即時編集には正確なソース行が必要です。通常の編集指示をお試しください。" }, 400);
    if (!source?.fileName?.trim() || source.fileName.includes("\0") ||
        !Number.isSafeInteger(source.lineNumber) || source.lineNumber < 1)
      return c.json({ error: "descriptor.source にファイル名と正の行番号が必要です。" }, 400);
    const { operation } = body;
    if (!isQuickEditOperation(operation)) return c.json({ error: "operation が不正です。" }, 400);

    const paths = sourceFileCandidates(root, source.fileName);
    const file = paths.find(path => inRoot(root, path) && existsSync(path)) ?? paths[0];
    if (!file) return c.json({ error: "ファイル名が不正です。" }, 400);
    const relFile = portableRelative(root, file);
    try {
      const { real: realFile, stat } = checkedFileTarget(root, file);
      if (!stat) return c.json({ error: "ファイルが存在しません。" }, 404);
      if (!stat.isFile()) return c.json({ error: "通常ファイルではありません。" }, 400);
      const originalBytes = await readEditableFile(file, root);
      if (!isCurrentProject(root, epoch) || pendingSwitches)
        return c.json(editFailure("PROJECT_CHANGED", PROJECT_SWITCHED_ERROR), 409);
      const decoded = decodeEditableUtf8(originalBytes);
      if (!decoded.ok) return c.json({ error: decoded.error }, 400);
      const { text: original, hadBom } = decoded;
      const line = source.lineNumber;
      const result = applyQuickEdit(original, line, operation, {
        targetTag: tag, filePath: file, columnNumber: source.columnNumber,
      });
      if (!result.ok) return c.json({ ok: false, code: result.code, error: result.reason });
      const proposed = result.content;
      const diff = createUnifiedDiff(original, proposed, relFile);
      if (!diff) return c.json({ ok: false, code: "NO_CHANGE", error: "変更はありません。" });
      const target = { file, realFile, relFile, originalBytes, original, proposed, hadBom };
      const proposal = storeFileProposal(root, [target], new Map([[relFile, diff]]), {
        instruction: operation.kind === "text" ? "文言置換" : "クラス追加/削除",
        confidence: "high", line, multi: false,
      });
      const response = finalizeProposalResult(root, epoch, proposal);
      return c.json(response.body, response.status);
    } catch (e) {
      if (e instanceof GitRequestError) return c.json({ code: e.code, error: e.message }, e.status);
      if (e instanceof EditFileReadError)
        return c.json({ error: editFileReadErrorMessage(relFile, e) },
          e.kind === "too-large" ? 413 : e.kind === "outside" ? 403 : 400);
      throw e;
    }
  });

  /** 候補選択時: 指定ファイルで提案を作る。 */
  api.post("/edit/candidate", async (c) => {
    const entryRoot = getRoot();
    const body = await readEditJsonBody<{
      file: string;
      line?: number;
      descriptor?: DomDescriptor;
      instruction: string;
      model?: string;
      expectedRoot?: unknown;
      images?: unknown;
    }>(c);
    if (body instanceof Response) return body;
    const parsedExpectedRoot = parseExpectedRoot(body.expectedRoot);
    if (!parsedExpectedRoot.ok) {
      return c.json({ error: parsedExpectedRoot.error }, 400);
    }
    ensureStoresForCurrentRoot();
    const root = getRoot();
    const mismatch = checkExpectedRoot(
      root,
      parsedExpectedRoot.expectedRoot,
      entryRoot
    );
    if (mismatch) return c.json(editFailure("PROJECT_CHANGED", mismatch.error), 409);
    if (!root) return c.json({ error: "プロジェクト未オープン" }, 400);
    const { provider, model: effectiveModel } = resolveActiveLlm();
    const { file, line, descriptor: rawDescriptor, model } = body;
    if (typeof file !== "string" || !file)
      return c.json({ error: "file が必要です" }, 400);
    if (
      model !== undefined &&
      (typeof model !== "string" || !isAllowedEditModel(model, provider, effectiveModel))
    )
      return c.json({ error: "許可されていないモデルです" }, 400);
    const normalizedInstruction = normalizeInstruction(body.instruction);
    if (!normalizedInstruction.ok)
      return c.json({ error: normalizedInstruction.error }, 400);
    const instruction = normalizedInstruction.instruction;
    const imageResult = validateImageAttachments(body.images);
    if (!imageResult.ok) return c.json({ error: imageResult.error }, 400);
    const images = imageResult.images;
    if (line !== undefined && (!Number.isInteger(line) || line < 1)) {
      return c.json({ error: "line は1以上の整数である必要があります" }, 400);
    }
    if (rawDescriptor !== undefined) {
      const descErr = validateDescriptor(rawDescriptor);
      if (descErr) return c.json({ error: descErr }, 400);
    }
    if (!inRoot(root, file))
      return c.json({ error: "範囲外のパス" }, 403);
    if (isProtectedPath(root, file))
      return c.json({ error: PROTECTED_PATH_ERROR }, 403);

    const abs = resolve(file);
    if (!existsSync(abs))
      return c.json({ error: `ファイルが存在しません: ${file}` }, 404);

    if (!hasKey())
      return c.json(
        llmFailure(new LlmProviderError(provider, "NO_KEY")),
        400
      );

    const desc: DomDescriptor = rawDescriptor
      ? normalizeDescriptor(rawDescriptor)
      : { tag: "", classes: [], attrs: {}, domPath: "" };

    const epoch = projectEpoch;
    const release = acquireGenerationSlot();
    if (!release) return c.json(editFailure("RATE_LIMITED", GENERATION_BUSY_MESSAGE), 429);
    try {
      const result = await buildProposalForFile(
        root,
        abs,
        line,
        desc,
        instruction,
        "medium",
        {
          projectEpoch: epoch,
          provider,
          model: model || effectiveModel,
          signal: c.req.raw.signal,
          ...(images.length ? { images } : {}),
        }
      );
      if (!result.ok && result.status === 413) {
        const { status: _status, ...rest } = result;
        return c.json(rest, 413);
      }
      return c.json(result);
    } catch (e) {
      return editServerError(c, e);
    } finally {
      release();
    }
  });
}
