import { serve } from "@hono/node-server";
import { homedir } from "node:os";
import { env, dotenvPath, dotenvLoaded } from "./lib/env.ts";
import { stopProject } from "./lib/state.ts";
import { killAllChildrenSync } from "./lib/runner.ts";
import { cleanupAllBefore, sweepStaleBeforeDirs } from "./lib/worktree.ts";
import { reapOrphanedChildren } from "./lib/orphans.ts";
import { describeListenError, validateStartupConfig } from "./lib/startup-config.ts";
import { createApp, resolveSecurityPorts } from "./app.ts";
import { allowedApiOrigins } from "./middleware/security.ts";

// 設定を一括検証し、問題は 1 件 1 行で出して終了する(スタックトレースは出さない)。
const config = validateStartupConfig();
if (config.errors.length > 0) {
  for (const message of config.errors) console.error(message);
  process.exit(1);
}
for (const message of config.warnings) console.warn(message);

const app = createApp();

sweepStaleBeforeDirs();
reapOrphanedChildren();

const bindHost = config.host;
const server = serve(
  { fetch: app.fetch, hostname: bindHost, port: env.serverPort },
  (info) => {
    console.log(`[UImaneger] server listening on http://${bindHost}:${info.port}`);
    // ホーム配下は ~ に置き換えて出す(ユーザー名をログに残さない)
    const home = homedir();
    const shown = dotenvPath.startsWith(home) ? `~${dotenvPath.slice(home.length)}` : dotenvPath;
    console.log(
      dotenvLoaded
        ? `[UImaneger] .env を読み込みました: ${shown}`
        : `[UImaneger] .env は見つかりません(探した場所: ${shown})`
    );
    const origins = allowedApiOrigins(resolveSecurityPorts());
    console.log(`[UImaneger] 許可 Origin: ${origins.join(", ")}`);
    if (!env.anthropicKey) {
      console.log(
        "[UImaneger] 注意: ANTHROPIC_API_KEY 未設定。編集機能には .env への設定が必要です。"
      );
    }
  }
);

// listen 失敗(ポート使用中・ホスト名解決失敗など)は生スタックでなく一行の対処メッセージで終了。
// vite.config.ts は触らない(別プロセス)。サーバ起動時点で弾けば十分。
server.on("error", (e: NodeJS.ErrnoException) => {
  const message = describeListenError(e, bindHost, env.serverPort);
  if (message) {
    console.error(message);
    process.exit(1);
  }
  throw e;
});

// --- S4: クラッシュ安全シャットダウン ---
// 再入可能な gracefulExit。SIGINT/SIGTERM は code=0、uncaught/unhandled は code=1。
let shuttingDown = false;

function safeErrorLog(label: string, value?: unknown): void {
  try {
    if (value === undefined) console.error(label);
    else console.error(label, value);
  } catch {
    // ログ出力自体の失敗で crash handler を再帰させない。
  }
}

async function gracefulExit(code: number): Promise<void> {
  if (shuttingDown) return;
  shuttingDown = true;
  // ハードキル: どれだけ後始末が詰まっても 6s 後には確実に落とす(unref で保持しない)
  const hardKill = setTimeout(() => {
    try {
      killAllChildrenSync();
    } catch (err) {
      safeErrorLog(
        "[UImaneger] child cleanup during hard shutdown failed:",
        err
      );
    }
    try {
      cleanupAllBefore();
    } catch (err) {
      safeErrorLog(
        "[UImaneger] before cleanup during hard shutdown failed:",
        err
      );
    }
    process.exit(code);
  }, 6_000);
  hardKill.unref();
  try {
    console.log("\n[UImaneger] shutting down...");
    await stopProject().catch((err) => {
      safeErrorLog("[UImaneger] stopProject during shutdown failed:", err);
    });
    try {
      server.close();
    } catch (err) {
      safeErrorLog("[UImaneger] server close during shutdown failed:", err);
    }
  } catch (err) {
    safeErrorLog("[UImaneger] shutdown failed:", err);
  } finally {
    clearTimeout(hardKill);
    try {
      killAllChildrenSync();
    } catch (err) {
      safeErrorLog("[UImaneger] child cleanup during shutdown failed:", err);
    }
    try {
      cleanupAllBefore();
    } catch (err) {
      safeErrorLog("[UImaneger] before cleanup during shutdown failed:", err);
    }
    process.exit(code);
  }
}

process.on("SIGINT", () => {
  void gracefulExit(0);
});
process.on("SIGTERM", () => {
  void gracefulExit(0);
});
process.on("SIGHUP", () => {
  void gracefulExit(0);
});
process.on("uncaughtException", (err) => {
  // クラッシュを隠さず非ゼロで抜ける
  safeErrorLog("[UImaneger] uncaughtException:", err);
  void gracefulExit(1);
});
process.on("unhandledRejection", (reason) => {
  safeErrorLog("[UImaneger] unhandledRejection:", reason);
  void gracefulExit(1);
});
