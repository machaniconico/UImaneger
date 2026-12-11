/**
 * 最近開いたプロジェクトの履歴(localStorage)。
 * 保存領域が使えない・壊れている場合も例外を投げず、履歴なしとして扱う。
 */

import { isRepoUrl } from "./repo-url.ts";

export interface RecentProject {
  /** ローカルの絶対パス(clone したものも clone 先のパス) */
  path: string;
  framework: string;
  /** ユーザが指定した起動コマンド。自動検出で開いた場合は空文字 */
  runCommand: string;
  /** ISO 8601 */
  lastOpenedAt: string;
}

export const RECENT_PROJECTS_KEY = "uim:recent-projects";
export const RECENT_PROJECTS_MAX = 10;

/** 履歴はローカルで再開するためのもの。URL を残すと選択時に clone が走る */
const isLocalPath = (path: string) => {
  const p = path.trim();
  if (p === "" || isRepoUrl(p)) return false;
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(p)) return false;
  // C:\ や C:/ (1 文字のドライブ + 区切り) 以外の「スキーム:」形式(mailto: javascript: 等)
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(p) && !/^[a-zA-Z]:[\\/]/.test(p)) return false;
  // 相対パス(".", "./app", "a/b")と "//host/..." (protocol-relative)は履歴にしない
  return (
    (p.startsWith("/") && !p.startsWith("//")) ||
    /^[A-Za-z]:[\\/]/.test(p) ||
    /^\\\\[^\\]+\\[^\\]+/.test(p)
  );
};

function isRecentProject(v: unknown): v is RecentProject {
  if (!v || typeof v !== "object") return false;
  const p = v as Record<string, unknown>;
  return (
    typeof p.path === "string" &&
    isLocalPath(p.path) &&
    typeof p.framework === "string" &&
    typeof p.runCommand === "string" &&
    typeof p.lastOpenedAt === "string"
  );
}

export function loadRecentProjects(): RecentProject[] {
  try {
    const parsed: unknown = JSON.parse(
      localStorage.getItem(RECENT_PROJECTS_KEY) ?? "[]"
    );
    if (!Array.isArray(parsed)) return [];
    const seen = new Set<string>();
    return parsed
      .filter(isRecentProject)
      .filter((p) => !seen.has(p.path) && Boolean(seen.add(p.path)))
      .slice(0, RECENT_PROJECTS_MAX)
      .map(({ path, framework, runCommand, lastOpenedAt }) => ({
        path,
        framework,
        runCommand,
        lastOpenedAt,
      }));
  } catch {
    return [];
  }
}

function store(list: RecentProject[]): RecentProject[] {
  try {
    localStorage.setItem(RECENT_PROJECTS_KEY, JSON.stringify(list));
  } catch {
    // 容量超過・無効化されている場合は、この画面内の一覧だけ更新する
  }
  return list;
}

/** 追加する。同じパスがあれば更新して先頭へ移す */
export function saveRecentProject(
  project: Omit<RecentProject, "lastOpenedAt">,
  openedAt: Date = new Date()
): RecentProject[] {
  if (!isLocalPath(project.path)) return loadRecentProjects();
  const entry: RecentProject = {
    path: project.path,
    framework: project.framework,
    runCommand: project.runCommand,
    lastOpenedAt: openedAt.toISOString(),
  };
  return store(
    [entry, ...loadRecentProjects().filter((p) => p.path !== entry.path)].slice(
      0,
      RECENT_PROJECTS_MAX
    )
  );
}

export function removeRecentProject(path: string): RecentProject[] {
  return store(loadRecentProjects().filter((p) => p.path !== path));
}
