/**
 * 起動方法の検出で使うファイル参照。
 * 通常ファイル・ディレクトリ以外(FIFO・socket・device)は読まず、存在もしない扱いにする。
 * FIFO を同期読込すると書き手が現れるまでイベントループごと止まるため。
 */
import { closeSync, constants, fstatSync, openSync, readSync, readdirSync, readlinkSync, realpathSync, statSync, type Stats } from "node:fs";
import { isInsideRoot } from "./path-policy.ts";

/** 指定中は、実体がこのディレクトリの外にあるもの(外向きの symlink)も存在しない扱いにする */
let boundary: string | null = null;

/** fn の実行中だけ参照先を root 配下に限る。fn は同期関数であること。 */
export function withProbeBoundary<T>(root: string, fn: () => T): T {
  const previous = boundary;
  boundary = root;
  try {
    return fn();
  } finally {
    boundary = previous;
  }
}

function probeStat(path: string): Stats | null {
  try {
    if (boundary !== null && !isInsideRoot(boundary, path)) return null;
    return statSync(path);
  } catch {
    return null;
  }
}

/** 通常ファイルかディレクトリとして存在するか */
export function probeExists(path: string): boolean {
  const stat = probeStat(path);
  return stat !== null && (stat.isFile() || stat.isDirectory());
}

/** probeReadText が読むファイルの上限(これを超える物は読まず null) */
export const MAX_PROBE_BYTES = 1024 * 1024;

/**
 * Linux のみ: 開いた fd の実体(/proc/self/fd)が root 配下か。
 * パス検査から open までの間に symlink が差し替えられても、実際に開いた物で再確認する。
 * 取得できない時は false(安全側)。他 OS では検証手段が無いので true。
 */
export function isFdInsideRoot(root: string, fd: number): boolean {
  if (process.platform !== "linux") return true;
  try {
    return isInsideRoot(root, readlinkSync(`/proc/self/fd/${fd}`));
  } catch {
    return false;
  }
}

/**
 * 通常ファイルの内容。読めない・通常ファイルでない・上限超過の場合は null。
 * stat から読込までの間に FIFO へ差し替えられても止まらないよう、
 * 非ブロッキングで開いた fd を fstat で確かめてから読む。
 * 境界指定中は realpath 済みの実体を O_NOFOLLOW で開き、開いた fd の実体も再確認する。
 * 境界未指定時は O_NOFOLLOW を付けず symlink を辿る。
 */
export function probeReadText(path: string): string | null {
  if (!probeStat(path)?.isFile()) return null;
  let fd: number | null = null;
  try {
    const flags = constants.O_RDONLY | (constants.O_NONBLOCK ?? 0);
    if (boundary !== null) {
      const target = realpathSync.native(path);
      if (!isInsideRoot(boundary, target)) return null;
      fd = openSync(target, flags | (constants.O_NOFOLLOW ?? 0));
      if (!isFdInsideRoot(boundary, fd)) return null;
    } else {
      // 境界未指定(通常の起動経路)は検出時と同じく symlink を辿る
      fd = openSync(path, flags);
    }
    const st = fstatSync(fd);
    if (!st.isFile() || st.size > MAX_PROBE_BYTES) return null;
    const buf = Buffer.alloc(MAX_PROBE_BYTES + 1);
    let total = 0;
    while (total < buf.length) {
      const n = readSync(fd, buf, total, buf.length - total, null);
      if (n === 0) break;
      total += n;
    }
    if (total > MAX_PROBE_BYTES) return null;
    return buf.toString("utf8", 0, total);
  } catch {
    return null;
  } finally {
    if (fd !== null) {
      try {
        closeSync(fd);
      } catch {
        // 閉じられなくても結果には影響しない
      }
    }
  }
}

/** ディレクトリ直下の名前。読めない場合は空 */
export function probeReaddir(path: string): string[] {
  if (!probeStat(path)?.isDirectory()) return [];
  try {
    return readdirSync(path);
  } catch {
    return [];
  }
}
