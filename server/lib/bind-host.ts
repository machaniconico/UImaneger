import { isIP } from "node:net";

/**
 * UIM_HOST を正規化する。未指定/空白のみは "127.0.0.1"。
 * 角括弧付き IPv6 リテラル (例: "[::1]") は角括弧を外して "::1" にする。
 */
export function normalizeBindHost(rawHost: string | undefined): string {
  const trimmed = rawHost?.trim() || "127.0.0.1";
  if (trimmed.startsWith("[") && trimmed.endsWith("]")) {
    const inner = trimmed.slice(1, -1);
    if (isIP(inner) === 6) return inner;
  }
  return trimmed;
}

/** 数値 IP アドレスがループバックかどうか。 */
export function isLoopbackAddress(address: string): boolean {
  const v = isIP(address);
  if (v === 4) {
    return address.startsWith("127.");
  }
  if (v === 6) {
    const lower = address.toLowerCase();
    if (lower === "::1") return true;
    if (/^::ffff:127\./.test(lower)) return true;
    if (/^(?:0+:){7}0*1$/.test(lower)) return true;
  }
  return false;
}

/** UIM_HOST がループバック(または未指定)か。api.ts と起動検証で共有する。 */
export function isLoopbackBindHost(
  rawHost: string | undefined = process.env.UIM_HOST
): boolean {
  const host = normalizeBindHost(rawHost).toLowerCase();
  return host === "localhost" || isLoopbackAddress(host);
}
