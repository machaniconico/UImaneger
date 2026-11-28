import { existsSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parsePort, readDotEnvFile } from "./dotenv.ts";

export { parsePort };

// リポジトリ直下。cwd ではなくこのファイルの位置(server/lib/)から決める。
// リポジトリ外から `tsx /path/to/server/index.ts` と起動しても .env を取りこぼさないため。
export const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
export const dotenvPath = resolve(repoRoot, ".env");

/**
 * ANTHROPIC_API_KEY の正規化。空白のみ・.env.example 由来のプレースホルダ(sk-ant-xxxx...)は
 * 未設定(空文字)として扱う。有効なキー扱いになると UI が「API key OK」を出し最初の編集で 401 になる。
 */
export function normalizeApiKey(raw: string | undefined): string {
  const value = (raw ?? "").trim();
  if (/^sk-ant-x+$/i.test(value)) return "";
  return value;
}

// .env から process.env へ注入したキー。子プロセスへは渡さない(child-env.ts)。
export const dotenvInjectedKeys: string[] = [];
/** 実際に .env を読み込めたか(起動ログ用)。 */
export let dotenvLoaded = false;

function loadDotEnv() {
  const values = readDotEnvFile(dotenvPath);
  dotenvLoaded = existsSync(dotenvPath);
  for (const [key, val] of Object.entries(values)) {
    if (process.env[key] === undefined) {
      process.env[key] = val;
      dotenvInjectedKeys.push(key);
    }
  }
}

loadDotEnv();

/**
 * 本番配信モードか。`--production` 引数は OS を問わず npm script から指定できるようにするため
 * (NODE_ENV=... の前置は Windows の cmd で使えない)。app.ts とプロキシで同じ判定を使う。
 */
export function isProduction(
  options: { production?: boolean } = {},
  argv: readonly string[] = process.argv,
  nodeEnv: string | undefined = process.env.NODE_ENV
): boolean {
  return options.production ?? (nodeEnv === "production" || argv.includes("--production"));
}

// 不正なポートはここで throw せず既定値に落とす。検証と 1 行エラー表示は
// server/lib/startup-config.ts の validateStartupConfig が起動時に一括で行う。
function portOrDefault(raw: string | undefined, fallback: number, name: string): number {
  try {
    return parsePort(raw, fallback, name);
  } catch {
    return fallback;
  }
}

export const env = {
  anthropicKey: normalizeApiKey(process.env.ANTHROPIC_API_KEY),
  editModel: process.env.UIM_EDIT_MODEL || "claude-opus-4-8",
  serverPort: portOrDefault(process.env.UIM_SERVER_PORT, 5174, "UIM_SERVER_PORT"),
  clientPort: portOrDefault(process.env.UIM_CLIENT_PORT, 5173, "UIM_CLIENT_PORT"),
  workspacesDir: process.env.UIM_WORKSPACES_DIR || resolve(repoRoot, "workspaces"),
};
