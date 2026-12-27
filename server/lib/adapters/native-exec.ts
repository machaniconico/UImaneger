import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { buildChildEnv } from "../child-env.ts";

const pExecFile = promisify(execFile);

export interface NativeExecResult {
  stdout: Buffer;
}

export type NativeExecutor = (
  binary: string,
  args: string[]
) => Promise<NativeExecResult>;

export async function defaultNativeExec(
  binary: string,
  args: string[]
): Promise<NativeExecResult> {
  const { stdout } = await pExecFile(binary, args, {
    encoding: "buffer",
    maxBuffer: 25 * 1024 * 1024,
    timeout: 10_000,
    env: buildChildEnv(),
    windowsHide: true,
  });
  return { stdout: Buffer.isBuffer(stdout) ? stdout : Buffer.from(stdout) };
}
