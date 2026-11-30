import { lookup as dnsLookup } from "node:dns/promises";
import { isIP } from "node:net";
import { formatDiagnosticValue, parsePort } from "./dotenv.ts";
import { isProduction } from "./env.ts";
import {
  isLoopbackAddress,
  normalizeBindHost,
} from "./bind-host.ts";

export interface StartupConfigReport {
  /** 起動を止めるべき問題。1 件 1 行。 */
  errors: string[];
  /** 起動は続けるが目立たせる警告。1 件 1 行。 */
  warnings: string[];
  /** bind するホスト(未指定なら 127.0.0.1、[::1] は ::1 に正規化)。 */
  host: string;
  /** UIM_ALLOW_REMOTE が厳密に "1" かどうか。 */
  allowRemote: boolean;
}

export type LookupAllFn = (
  hostname: string,
  options: { all: true }
) => Promise<Array<{ address: string; family: number }>>;

export type ResolveBindHostResult =
  | { ok: true; address: string; isLoopback: boolean; warning?: string }
  | { ok: false; error: string };

/** URL 表示用に IPv6 アドレスを角括弧で囲む。 */
export function formatHostForUrl(host: string): string {
  return isIP(host) === 6 || host.includes(":") ? `[${host}]` : host;
}

/** 起動時の設定を一括検証する。副作用なし。 */
export function validateStartupConfig(
  source: NodeJS.ProcessEnv = process.env,
  argv: readonly string[] = process.argv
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
  // 本番モード(--production / NODE_ENV=production)は単一リスナで UIM_CLIENT_PORT を使わないため衝突検査は開発時のみ。
  if (
    !isProduction({}, argv, source.NODE_ENV) &&
    sp !== null &&
    sp === ports.UIM_CLIENT_PORT
  ) {
    errors.push(
      `[UImaneger] UIM_SERVER_PORT と UIM_CLIENT_PORT が同じ値(${sp})です。別のポートを指定してください。`
    );
  }

  const host = normalizeBindHost(source.UIM_HOST);
  const safeHost = formatDiagnosticValue(host);
  let hostValid = true;
  if (/^[\d.]+$/.test(host) && isIP(host) !== 4) {
    hostValid = false;
    errors.push(`[UImaneger] UIM_HOST が不正な IPv4 アドレスです: ${safeHost}`);
  } else if (isIP(host) === 0) {
    // 末尾ドット 1 つ付きの FQDN (例: dev.example.com.) を許可する(連続ドット・単体ドットは不可)。
    const base = host.endsWith(".") ? host.slice(0, -1) : host;
    if (
      !/^[A-Za-z0-9]([A-Za-z0-9.-]*[A-Za-z0-9])?$/.test(base) ||
      base.includes("..")
    ) {
      hostValid = false;
      errors.push(`[UImaneger] UIM_HOST に使えない文字が含まれています: ${safeHost}`);
    }
  }

  const allowRemote = source.UIM_ALLOW_REMOTE === "1";

  // 数値 IP リテラルはここで早期判定する。ホスト名(ip6-localhost 等)は resolveBindHost() の DNS 解決後に判定する。
  if (hostValid && isIP(host) !== 0 && !isLoopbackAddress(host)) {
    if (allowRemote) {
      warnings.push(
        `[UImaneger] 警告: UIM_HOST=${safeHost} はループバック以外です。認証なしの API がネットワークに公開されます。信頼できるネットワーク以外では使わないでください。`
      );
    } else {
      errors.push(
        `[UImaneger] UIM_HOST=${safeHost} はループバック以外のため起動を拒否しました。認証なしの API が公開されます。承知のうえで公開する場合のみ UIM_ALLOW_REMOTE=1 を設定してください。`
      );
    }
  }

  return { errors, warnings, host, allowRemote };
}

/**
 * bind 先ホストを数値アドレスへ解決し、全アドレスがループバックかを検証する。
 * localhost 等が LAN アドレスに解決される環境での意図しない外部公開を防ぐ。
 */
export async function resolveBindHost(
  host: string,
  allowRemote: boolean,
  lookupFn: LookupAllFn = dnsLookup as LookupAllFn
): Promise<ResolveBindHostResult> {
  const safeHost = formatDiagnosticValue(host);
  let addresses: Array<{ address: string; family: number }>;
  const ipVer = isIP(host);
  if (ipVer !== 0) {
    addresses = [{ address: host, family: ipVer }];
  } else {
    try {
      addresses = await lookupFn(host, { all: true });
    } catch (e) {
      return { ok: false, error: describeListenError(e as NodeJS.ErrnoException, host, 0) };
    }
  }
  if (!addresses || addresses.length === 0) {
    return {
      ok: false,
      error: `[UImaneger] UIM_HOST のホスト名を解決できません: ${safeHost}`,
    };
  }

  const allLoopback = addresses.every((a) => isLoopbackAddress(a.address));
  const chosen = addresses[0].address;
  if (allLoopback) {
    return { ok: true, address: chosen, isLoopback: true };
  }
  if (!allowRemote) {
    return {
      ok: false,
      error: `[UImaneger] UIM_HOST=${safeHost} (${chosen}) はループバック以外のため起動を拒否しました。認証なしの API が公開されます。承知のうえで公開する場合のみ UIM_ALLOW_REMOTE=1 を設定してください。`,
    };
  }
  return {
    ok: true,
    address: chosen,
    isLoopback: false,
    warning: `[UImaneger] 警告: UIM_HOST=${safeHost} (${chosen}) はループバック以外です。認証なしの API がネットワークに公開されます。信頼できるネットワーク以外では使わないでください。`,
  };
}

/** listen の失敗を常に 1 行の日本語メッセージにする。未知のエラーコードも 1 行で返す。 */
export function describeListenError(
  e: NodeJS.ErrnoException,
  host: string,
  port: number
): string {
  const safeHost = formatDiagnosticValue(host);
  switch (e.code) {
    case "EADDRINUSE":
      return `[UImaneger] ポート ${port} は使用中です。別のプロセスが起動していないか確認し、必要なら UIM_SERVER_PORT を変更してください。`;
    case "ENOTFOUND":
    case "EAI_AGAIN":
      return `[UImaneger] UIM_HOST のホスト名を解決できません: ${safeHost}`;
    case "EADDRNOTAVAIL":
      return `[UImaneger] UIM_HOST=${safeHost} はこのマシンで使えるアドレスではありません。`;
    case "EACCES":
      return `[UImaneger] ポート ${port} を使う権限がありません。別のポートを UIM_SERVER_PORT に指定してください。`;
    default: {
      const code = e.code ? `(${formatDiagnosticValue(e.code)}) ` : "";
      const detail = formatDiagnosticValue(e.message || "不明なエラー");
      return `[UImaneger] サーバの待受に失敗しました ${code}${safeHost}:${port}: ${detail}`;
    }
  }
}
