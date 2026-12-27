export type { StreamAdapterKind, StreamCapabilities } from "./preview-adapter.ts";
import type { ComputedStyleSnapshot, ElementAncestor } from "../../src/lib/types.ts";

export type TargetPlatform = "web" | "desktop" | "mobile";
export type PreviewMode = "iframe" | "stream";
export type DescriptorAdapter = "dom" | "cdp" | "flutter" | "android" | "ios" | "a11y";

/** iframe 内 inspector が収集する要素の記述子 (言語非依存) */
export interface DomDescriptor {
  styles?: ComputedStyleSnapshot;
  ancestors?: ElementAncestor[];
  tag: string;
  id?: string;
  classes: string[];
  attrs: Record<string, string>;
  textSnippet?: string;
  domPath: string; // nth-child ベースの CSS パス
  rect?: { x: number; y: number; width: number; height: number };
  /** 層A: フレームワークが source 位置を出せた場合のみ */
  source?: { fileName: string; lineNumber: number; columnNumber?: number; approximate?: boolean };
  /** Vue の公開されていない実行時メタデータから得た補助情報。 */
  vue?: {
    framework: string;
    name: string;
    props?: Record<string, string | number | boolean | null>;
  };
  /** Svelte の実行時メタデータから得た補助情報。 */
  svelte?: {
    framework: string;
    source?: {
      fileName?: string;
      lineNumber?: number;
      columnNumber?: number;
    };
  };
  /** data-testid など、ソース検索に使える安定属性。 */
  hints?: Record<string, string>;
  /** 要素取得元。未指定時は "dom" 扱い (後方互換) */
  adapter?: DescriptorAdapter;
  /** ネイティブ/クロスプラットフォームのウィジェット型名 (例: "ElevatedButton") */
  widgetType?: string;
  /** アクセシビリティ識別子 (resource-id / accessibilityIdentifier / Semantics) */
  accessibilityId?: string;
}

/** マルチプラットフォーム対応の UI 記述子 (DomDescriptor の上位互換エイリアス) */
export type UiDescriptor = DomDescriptor;

export type {
  ComputedStyleSnapshot, ElementAncestor, InspectorRuntimeError,
  ResolutionEvidence, OutputValidationIssue, OutputValidationResult,
  GenerationUsage, EditErrorCode, ResolveResult, EditProposal,
} from "../../src/lib/types.ts";

/**
 * クライアント側 src/lib/types.ts の ProjectInfo と共有される sharedContract。
 * 二重配信(before/after)のためのフィールドを追加しつつ、
 * 既存シングルターゲットAPIの互換性は targetPort/proxyPort で維持(after 側に合わせる)。
 */
export type GitMode = "worktree" | "snapshot" | "none";

export interface ProjectInfo {
  root: string;
  name: string;
  framework: string; // 検出したフレームワーク名 (表示用)
  runCommand: string; // 起動に使う serve コマンド
  // --- legacy single-target (下位互換; 値は after 側に合わせる) ---
  targetPort: number | null; // 対象 dev server の実ポート (after)
  proxyPort: number | null; // iframe が指すプロキシポート (after)
  running: boolean;
  // --- sharedContract: before/after 二重配信 ---
  beforeProxyPort: number | null; // before(編集前) 配信プロキシポート
  afterProxyPort: number | null; // after(変更後) 配信プロキシポート
  targetPortBefore: number | null; // before dev server 実ポート
  targetPortAfter: number | null; // after dev server 実ポート
  gitMode: GitMode | null; // before の配信モード
  /** before プレビュー起動失敗時のメッセージ(成功時は null)。未使用時は undefined。 */
  beforeError?: string | null;
  /** 対象アプリのプラットフォーム種別 (未指定時は "web" 扱い) */
  platform?: TargetPlatform;
  /** プレビュー配信方式 (未指定時は "iframe" 扱い) */
  previewMode?: PreviewMode;
  /** プレビュー制約・ヒント (例: Flutter Web CanvasKit 時の DOM 選択制約) */
  previewNote?: string | null;
}
