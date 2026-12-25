import fs from "node:fs";
import { dirname, isAbsolute, relative, resolve, sep } from "node:path";
import { realpathOrNearest } from "../path-policy.ts";

export function privateLocation(file: string, root: string | null) {
  const project = root === null ? null : realpathOrNearest(resolve(root));
  if (!isAbsolute(file) || (root !== null && !project)) return;
  const actual = realpathOrNearest(file);
  if (!actual) return;
  if (project) {
    const rel = relative(project, actual);
    if (!isAbsolute(rel) && rel !== ".." && !rel.startsWith(".." + sep)) return;
  }
  for (let dir = dirname(file); dir !== dirname(dir); dir = dirname(dir)) {
    const st = fs.lstatSync(dir, { throwIfNoEntry: false });
    if (st && !st.isDirectory()) return;
  }
  const st = fs.lstatSync(file, { throwIfNoEntry: false });
  if (st && !st.isFile()) return;
  return { file, project };
}

export function readRegularText(file: string, maxBytes: number): string | undefined {
  let fd: number;
  try {
    fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
  try {
    const st = fs.fstatSync(fd);
    if (!st.isFile() || st.size > maxBytes) throw new Error("Invalid file type or size");
    return fs.readFileSync(fd, "utf8");
  } finally {
    fs.closeSync(fd);
  }
}

