export type { StreamAdapterKind, StreamCapabilities } from "../../server/lib/preview-adapter.ts";
export type { QuickEditOperation } from "../../server/lib/edit/quick-edit.ts";

export type TargetPlatform = "web" | "desktop" | "mobile";
export type PreviewMode = "iframe" | "stream";
export type DescriptorAdapter = "dom" | "cdp" | "flutter" | "android" | "ios" | "a11y";

export interface ComputedStyleSnapshot {
  width?: string;
  height?: string;
  display?: string;
  fontSize?: string;
  fontWeight?: string;
  color?: string;
  backgroundColor?: string;
  padding?: string;
  margin?: string;
  borderRadius?: string;
  gap?: string;
  contrastRatio?: number;
  contrastPassAA?: boolean;
}

export interface ElementAncestor {
  tag: string;
  id?: string;
  classes: string[];
  domPath: string;
  componentName?: string;
}

export interface InspectorRuntimeError {
  kind: "error" | "unhandledrejection" | "hmr";
  message: string;
  source?: string;
  line?: number;
  timestamp: number;
}

export interface DomDescriptor {
  styles?: ComputedStyleSnapshot;
  ancestors?: ElementAncestor[];
  tag: string;
  id?: string;
  classes: string[];
  attrs: Record<string, string>;
  textSnippet?: string;
  domPath: string;
  rect?: { x: number; y: number; width: number; height: number };
  source?: { fileName: string; lineNumber: number; columnNumber?: number; approximate?: boolean };
  vue?: {
    framework: string;
    name: string;
    props?: Record<string, string | number | boolean | null>;
  };
  svelte?: {
    framework: string;
    source?: {
      fileName?: string;
      lineNumber?: number;
      columnNumber?: number;
    };
  };
  hints?: Record<string, string>;
  adapter?: DescriptorAdapter;
  widgetType?: string;
  accessibilityId?: string;
}

export type UiDescriptor = DomDescriptor;

export type GitMode = "worktree" | "snapshot" | "none";

export interface ProjectInfo {
  root: string;
  name: string;
  framework: string;
  runCommand: string;
  running: boolean;
  /** 編集前(HEAD)を配信するプロキシポート */
  beforeProxyPort: number | null;
  /** 変更後(作業ツリー)を配信するプロキシポート */
  afterProxyPort: number | null;
  targetPortBefore: number | null;
  targetPortAfter: number | null;
  gitMode: GitMode | null;
  beforeError?: string | null;
  platform?: TargetPlatform;
  previewMode?: PreviewMode;
  previewNote?: string | null;
}

/** monorepo 内の起動可能なサブアプリ候補 */
export interface SubApp {
  name: string;
  relPath: string;
  path: string;
  framework: string;
}

export interface Candidate {
  file: string;
  line: number;
  preview: string;
}

/** Vision 入力として送る画像(base64 本文のみ。`data:` 接頭辞なし)。 */
export interface ImageAttachment {
  mediaType: "image/png" | "image/jpeg" | "image/webp" | "image/gif";
  data: string;
}

/** 複数ファイル提案の 1 ファイル分(file は project root 相対パス)。 */
export interface EditProposalFile {
  file: string;
  diff: string;
}

export interface ResolutionEvidence {
  kind: "framework-source" | "tag-match" | "text-match" | "attribute-match"
    | "component-match" | "llm-selection" | "source-mismatch";
  detail: string;
}

export interface OutputValidationIssue {
  severity: "error" | "warning";
  code: "SYNTAX_ERROR" | "OMISSION_COMMENT" | "MASS_DELETION" | "IMPORT_REMOVED";
  message: string;
  file?: string;
  line?: number;
}

export interface OutputValidationResult {
  ok: boolean;
  blocking: boolean;
  issues: OutputValidationIssue[];
}

export interface GenerationUsage {
  provider?: LlmProviderId;
  model?: string;
  inputTokens?: number;
  outputTokens?: number;
  durationMs: number;
  finishReason?: string;
}

export type EditErrorCode =
  | "NEEDS_LLM" | "NO_CHANGE"
  | "STALE_CHECKPOINT" | "STALE_PROPOSAL" | "PROPOSAL_EXPIRED" | "PROJECT_CHANGED" | "AMBIGUOUS_SOURCE"
  | "OUTPUT_TRUNCATED" | "RATE_LIMITED" | "INVALID_OUTPUT" | "ROLLBACK_INCOMPLETE";

export interface ResolveResult {
  file: string;
  line?: number;
  col?: number;
  confidence: "high" | "medium" | "low";
  candidates?: Candidate[];
  evidence?: ResolutionEvidence[];
}

/** /api/edit が返す提案 (適用はまだ) */
export interface EditContextPreview {
  conventions: string[];
  attachedTokens: string[];
}

export interface SentContext extends EditContextPreview {
  targetFiles: string[];
  imageCount: number;
  patchMode?: boolean;
}

export interface EditProposal {
  sentContext?: SentContext;
  partial?: boolean;
  resolutions?: ResolveResult[];
  evidence?: ResolutionEvidence[];
  validation?: OutputValidationResult;
  usage?: GenerationUsage;
  code?: EditErrorCode;
  editCode?: EditErrorCode;
  ok: boolean;
  error?: string;
  proposalId?: string;
  file?: string;
  relFile?: string;
  line?: number;
  confidence?: "high" | "medium" | "low";
  /** 複数ファイル提案では全ファイルの diff を連結したもの(代表互換フィールド) */
  diff?: string;
  summary?: string;
  candidates?: Candidate[];
  /** 複数ファイル(targetFiles 2〜5 件)の提案のときだけ付く */
  files?: EditProposalFile[];
}

export interface EditRecipe {
  id: string;
  title: string;
  instruction: string;
  source: "builtin" | "project" | "user";
}

export interface EditCheckpoint {
  id: string;
  label: string;
  createdAt: string;
  undoDepth: number;
  anchorId: string | null;
}

export interface HistoryEntry {
  diff?: string;
  persisted?: boolean;
  id: string;
  relFile: string;
  summary?: string;
  instruction?: string;
  /** 複数ファイル適用のときの全ファイル(relFile は「先頭 ほかN件」) */
  relFiles?: string[];
  appliedAt: string;
  kind: "apply" | "undo" | "redo";
}

/** 後方互換: 旧 EditResult を EditProposal の別名に */
export type EditResult = EditProposal;

export interface GitEntry {
  code: string;
  path: string;
  origPath?: string;
  protected: boolean;
}

export interface GitDiff {
  ok: true;
  file: string;
  kind: "modified" | "added" | "deleted" | "untracked" | "unchanged";
  binary: boolean;
  tooLarge: boolean;
  truncated: boolean;
  diff: string;
}

export type GitResyncResult = { ok: true; info: ProjectInfo } & (
  | { mode: "worktree"; resynced: true; changed: boolean; head: string; previousHead: string }
  | { mode: "snapshot" | "none"; resynced: false; reason: "unsupported-mode" }
);

export type LlmProviderId = "anthropic" | "openai" | "gemini";
export interface LlmSettingsView {
  activeProvider: LlmProviderId;
  providers: Record<LlmProviderId, {
    label: "Anthropic" | "OpenAI" | "Gemini";
    model: string;
    defaultModel: string;
    modelSource: "file" | "default";
    hasKey: boolean;
    keySource: "file" | "env" | "none";
    envVar: "ANTHROPIC_API_KEY" | "OPENAI_API_KEY" | "GEMINI_API_KEY";
  }>;
  storage: {
    status: "ok" | "missing" | "invalid" | "insecure" | "symlink" | "unsupported-version" | "invalid-path";
    displayPath: string;
  };
}
export interface LlmSettingsPatch {
  activeProvider?: LlmProviderId;
  providers?: Partial<Record<LlmProviderId, { model?: string | null; apiKey?: string | null }>>;
}
export interface VerifyInput {
  provider?: LlmProviderId;
  model?: string;
  apiKey?: string;
}
export type VerifyResult = { provider: LlmProviderId; model: string } &
  ({ ok: true } | { ok: false; code: string; error: string });
