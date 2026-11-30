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

/** IPv6 アドレス文字列を 16 バイト配列にパースする。不正なら null。 */
function parseIPv6Bytes(address: string): Uint8Array | null {
  if (isIP(address) !== 6) return null;
  const zoneIdx = address.indexOf("%");
  let text = zoneIdx >= 0 ? address.slice(0, zoneIdx) : address;

  // IPv4 埋め込み表記 (例: ::ffff:127.0.0.1) を末尾 2 グループ (16進) へ展開する。
  if (text.includes(".")) {
    const lastColon = text.lastIndexOf(":");
    if (lastColon < 0) return null;
    const v4 = text.slice(lastColon + 1);
    if (isIP(v4) !== 4) return null;
    const octets = v4.split(".").map(Number);
    const hi = ((octets[0] << 8) | octets[1]).toString(16);
    const lo = ((octets[2] << 8) | octets[3]).toString(16);
    text = `${text.slice(0, lastColon + 1)}${hi}:${lo}`;
  }

  const halves = text.split("::");
  if (halves.length > 2) return null;
  const left = halves[0] ? halves[0].split(":") : [];
  const right = halves.length === 2 && halves[1] ? halves[1].split(":") : [];
  const missing = 8 - (left.length + right.length);
  if (halves.length === 1 && missing !== 0) return null;
  if (missing < 0) return null;

  const groups = [...left, ...new Array<string>(missing).fill("0"), ...right];
  if (groups.length !== 8) return null;

  const bytes = new Uint8Array(16);
  for (let i = 0; i < 8; i++) {
    const val = Number.parseInt(groups[i], 16);
    if (!Number.isInteger(val) || val < 0 || val > 0xffff) return null;
    bytes[i * 2] = (val >> 8) & 0xff;
    bytes[i * 2 + 1] = val & 0xff;
  }
  return bytes;
}

/** 数値 IP アドレスがループバックかどうか。等価な IPv6 表記もバイト単位で判定する。 */
export function isLoopbackAddress(address: string): boolean {
  const v = isIP(address);
  if (v === 4) {
    return address.startsWith("127.");
  }
  if (v === 6) {
    const bytes = parseIPv6Bytes(address);
    if (!bytes) return false;
    // ::1 (先頭 15 バイト 0, 最後 1)
    let isV6Loopback = bytes[15] === 1;
    for (let i = 0; i < 15 && isV6Loopback; i++) {
      if (bytes[i] !== 0) isV6Loopback = false;
    }
    if (isV6Loopback) return true;

    // IPv4-mapped ::ffff:127.0.0.0/104 (先頭 10 バイト 0, 11-12 バイト 0xff, 13 バイト 127)
    let isMappedV4Loopback = bytes[10] === 0xff && bytes[11] === 0xff && bytes[12] === 127;
    for (let i = 0; i < 10 && isMappedV4Loopback; i++) {
      if (bytes[i] !== 0) isMappedV4Loopback = false;
    }
    if (isMappedV4Loopback) return true;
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
