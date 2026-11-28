import { isIP } from "node:net";
import { parsePort } from "./dotenv.ts";
import { isLoopbackBindHost } from "./bind-host.ts";

export interface StartupConfigReport {
  /** 起動を止めるべき問題。1 件 1 行。 */
  errors: string[];
  /** 起動は続けるが目立たせる警告。1 件 1 行。 */
  warnings: string[];
  /** bind するホスト(未指定なら 127.0.0.1)。 */
  host: string;
}

/** 起動時の設定を一括検証する。副作用なし。 */
export function validateStartupConfig(
  source: NodeJS.ProcessEnv = process.env
): StartupConfigReport {
  const errors: string[] = [];
  const warnings: string[] = [];

  const ports: Record<string, number | null> = {};
  for (const [name, fallback] of [
    ["UIM_SERVER_PORT", 5174],
    ["UIM_CLIENT_PORT", 5173],
  ] as const) {
    try {
      ports[name] = parsePort(source[name], fallback, name);
    } catch (e) {
      ports[name] = null;
      errors.push(`[UImaneger] ${(e as Error).message}`);
    }
  }
  const sp = ports.UIM_SERVER_PORT;
  if (sp !== null && sp === ports.UIM_CLIENT_PORT) {
    errors.push(
      `[UImaneger] UIM_SERVER_PORT と UIM_CLIENT_PORT が同じ値(${sp})です。別のポートを指定してください。`
    );
  }

  const host = source.UIM_HOST?.trim() || "127.0.0.1";
  let hostValid = true;
  if (/^[\d.]+$/.test(host) && isIP(host) !== 4) {
    hostValid = false;
    errors.push(`[UImaneger] UIM_HOST が不正な IPv4 アドレスです: ${host}`);
  } else if (
    isIP(host) === 0 &&
    !/^[A-Za-z0-9]([A-Za-z0-9.-]*[A-Za-z0-9])?$/.test(host)
  ) {
    hostValid = false;
    errors.push(`[UImaneger] UIM_HOST に使えない文字が含まれています: ${host}`);
  }

  if (hostValid && !isLoopbackBindHost(host)) {
    if (source.UIM_ALLOW_REMOTE?.trim() === "1") {
      warnings.push(
        `[UImaneger] 警告: UIM_HOST=${host} はループバック以外です。認証なしの API がネットワークに公開されます。信頼できるネットワーク以外では使わないでください。`
      );
    } else {
      errors.push(
        `[UImaneger] UIM_HOST=${host} はループバック以外のため起動を拒否しました。認証なしの API が公開されます。承知のうえで公開する場合のみ UIM_ALLOW_REMOTE=1 を設定してください。`
      );
    }
  }

  return { errors, warnings, host };
}

/** listen の失敗を 1 行の日本語メッセージにする。扱わないエラーは null。 */
export function describeListenError(
  e: NodeJS.ErrnoException,
  host: string,
  port: number
): string | null {
  switch (e.code) {
    case "EADDRINUSE":
      return `[UImaneger] ポート ${port} は使用中です。別のプロセスが起動していないか確認し、必要なら UIM_SERVER_PORT を変更してください。`;
    case "ENOTFOUND":
    case "EAI_AGAIN":
      return `[UImaneger] UIM_HOST のホスト名を解決できません: ${host}`;
    case "EADDRNOTAVAIL":
      return `[UImaneger] UIM_HOST=${host} はこのマシンで使えるアドレスではありません。`;
    case "EACCES":
      return `[UImaneger] ポート ${port} を使う権限がありません。別のポートを UIM_SERVER_PORT に指定してください。`;
    default:
      return null;
  }
}
