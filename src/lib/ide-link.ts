type IdeScheme = "vscode" | "cursor" | "windsurf";
const preference = "uim:ide-scheme";

function validScheme(value: unknown): value is IdeScheme {
  return value === "vscode" || value === "cursor" || value === "windsurf";
}

export function getPreferredIdeScheme(): IdeScheme {
  try {
    const value = localStorage.getItem(preference);
    if (validScheme(value)) return value;
  } catch { /* Storage may be disabled. */ }
  return "vscode";
}

export function setPreferredIdeScheme(scheme: IdeScheme) {
  try {
    if (validScheme(scheme)) localStorage.setItem(preference, scheme);
  } catch { /* Preferences are optional. */ }
}

export function buildIdeUrl(root: string, relFile: string, line?: number,
  scheme: IdeScheme = getPreferredIdeScheme()): string | null {
  const base = root.replaceAll("\\", "/");
  const file = relFile.replaceAll("\\", "/");
  if (base.startsWith("//") || !validScheme(scheme) || !file.trim() || /^(\/|[a-z]:)/i.test(file) ||
      !/^(\/|[a-z]:\/)/i.test(base) || base.includes("\0") || file.includes("\0")) return null;
  const parts = (path: string) => path.split("/").filter(p => p && p !== ".");
  const relative = parts(file);
  const drive = base.match(/^[a-z]:/i)?.[0] ?? "";
  const segments = [...parts(base.slice(drive.length)), ...relative];
  if (!relative.length || segments.includes("..")) return null;
  try {
    const path = segments.map(encodeURIComponent).join("/");
    const suffix = line && Number.isSafeInteger(line) && line > 0 ? `:${line}` : "";
    return `${scheme}://file/${drive ? drive + "/" : ""}${path}${suffix}`;
  } catch {
    return null; // Invalid UTF-16 in a path
  }
}
