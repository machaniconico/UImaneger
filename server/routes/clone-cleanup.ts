import { createHash } from "node:crypto";
import { existsSync, lstatSync, readdirSync, readFileSync, rmSync, type Dirent } from "node:fs";
import { basename, join } from "node:path";
import { env } from "../lib/env.ts";

// 実行中の clone の dest(同じ dest への並行 clone を 409 で拒否する)。
export const cloneLocks = new Set<string>();
export const activeCloneTempDirs = new Set<string>();
const CLONE_TEMP_DIR_PATTERN =
  /^\.clone-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const CLONE_OWNER_MARKER_PATTERN =
  /^\.clone-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.owner\.json$/i;
export const CLONE_OWNER_APP = "UImaneger";

export function cloneOwnerMarkerPath(tmpDest: string): string {
  return `${tmpDest}.owner.json`;
}

/** 記録された PID のプロセスが確実に終了している場合のみ true を返す。 */
function isPidDead(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return false;
  } catch (err: unknown) {
    // ESRCH のみ「プロセスが存在しない（終了済み）」と確定。EPERM 等は生存・不明扱い。
    return (err as NodeJS.ErrnoException)?.code === "ESRCH";
  }
}

/** UImaneger が作成した所有者マーカーが存在し、かつ所有 PID が終了済みの場合のみ true。 */
function hasDeadCloneOwnerMarker(markerPath: string): boolean {
  try {
    if (!lstatSync(markerPath).isFile()) return false;
    const raw = readFileSync(markerPath, "utf8");
    const parsed = JSON.parse(raw) as { app?: unknown; pid?: unknown };
    if (parsed?.app !== CLONE_OWNER_APP) return false;
    if (typeof parsed.pid !== "number") return false;
    return isPidDead(parsed.pid);
  } catch {
    return false;
  }
}

/** シャットダウン時に進行中 clone の一時ディレクトリを同期削除する。 */
export function cleanupActiveCloneDirsSync(): void {
  for (const dir of [...activeCloneTempDirs]) {
    let dirRemoved = false;
    try {
      rmSync(dir, { recursive: true, force: true });
      dirRemoved = true;
    } catch {
      // シャットダウン中の best-effort（削除失敗時は次回 sweep のためマーカーを残す）
    }
    if (dirRemoved) {
      try {
        rmSync(cloneOwnerMarkerPath(dir), { force: true });
      } catch {
        // シャットダウン中の best-effort
      }
    }
    activeCloneTempDirs.delete(dir);
  }
}

/**
 * 起動時に workspacesDir 内に残った `.clone-<uuid>` ディレクトリを掃除する。
 * UImaneger 作成の所有者マーカーが存在し、かつ記録された PID が終了済みの場合のみ削除する。
 */
export function sweepStaleCloneDirs(wsDir = env.workspacesDir): void {
  if (!existsSync(wsDir)) return;
  let entries: Dirent[];
  try {
    entries = readdirSync(wsDir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    if (CLONE_TEMP_DIR_PATTERN.test(entry.name) && entry.isDirectory()) {
      const full = join(wsDir, entry.name);
      const markerPath = cloneOwnerMarkerPath(full);
      if (!hasDeadCloneOwnerMarker(markerPath)) continue;
      let dirRemoved = false;
      try {
        rmSync(full, { recursive: true, force: true });
        dirRemoved = true;
      } catch {
        // best-effort（ディレクトリ削除に失敗した場合は次回 sweep のためマーカーを残す）
      }
      if (dirRemoved) {
        try {
          rmSync(markerPath, { force: true });
        } catch {
          // best-effort
        }
      }
      continue;
    }
    // 対応する .clone-<uuid> ディレクトリが無い単独の終了済み所有者マーカーも掃除する
    if (CLONE_OWNER_MARKER_PATTERN.test(entry.name) && entry.isFile()) {
      const markerPath = join(wsDir, entry.name);
      const correspondingDir = markerPath.slice(0, -".owner.json".length);
      if (existsSync(correspondingDir)) continue;
      if (!hasDeadCloneOwnerMarker(markerPath)) continue;
      try {
        rmSync(markerPath, { force: true });
      } catch {
        // best-effort
      }
    }
  }
}

export function isSafeGitRepoUrl(repo: unknown): repo is string {
  if (typeof repo !== "string") return false;
  const value = repo.trim();
  if (!value || value !== repo) return false;
  if (value.startsWith("-")) return false;
  if (/\s/.test(value)) return false;
  if (value.includes("::")) return false;
  if (value.startsWith("file:")) return false;

  const scpLike = value.match(/^git@([^:\s]+):([^\s]+)$/);
  if (scpLike) return !scpLike[1].startsWith("-");

  try {
    const url = new URL(value);
    return (
      Boolean(url.hostname) &&
      !url.hostname.startsWith("-") &&
      (url.protocol === "https:" || url.protocol === "ssh:")
    );
  } catch {
    return false;
  }
}

export function cloneDirectoryName(repo: string): string {
  let pathname = repo;
  const scpLike = repo.match(/^git@[^:]+:(.+)$/);
  if (scpLike) pathname = scpLike[1];
  else {
    try {
      pathname = new URL(repo).pathname;
    } catch {
      // isSafeGitRepoUrl 済みのため通常は到達しない。
    }
  }
  const slug = basename(pathname)
    .replace(/\.git$/i, "")
    .replace(/[^A-Za-z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 80) || "repo";
  const fingerprint = createHash("sha256").update(repo).digest("hex").slice(0, 10);
  return `${slug}-${fingerprint}`;
}
