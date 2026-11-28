/** UIM_HOST がループバック(または未指定)か。api.ts と起動検証で共有する。 */
export function isLoopbackBindHost(
  rawHost: string | undefined = process.env.UIM_HOST
): boolean {
  const host = rawHost?.trim().toLowerCase() || "127.0.0.1";
  return host === "localhost" || host === "127.0.0.1" || host === "::1";
}
