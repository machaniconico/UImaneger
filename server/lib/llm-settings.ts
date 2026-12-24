import fs, { constants as flags } from "node:fs";
import { randomUUID } from "node:crypto";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, sep } from "node:path";
import type {
  LlmProviderId,
  LlmSettingsView,
  VerifyInput,
} from "../../src/lib/types.ts";
import { env, normalizeApiKey } from "./env.ts";
import { DEFAULT_PROVIDER_MODELS } from "./models.ts";

const ids = ["anthropic", "openai", "gemini"] as const;
export const labels = {
  anthropic: "Anthropic",
  openai: "OpenAI",
  gemini: "Gemini",
} as const;
const variables = {
  anthropic: "ANTHROPIC_API_KEY",
  openai: "OPENAI_API_KEY",
  gemini: "GEMINI_API_KEY",
} as const;
type StorageStatus = LlmSettingsView["storage"]["status"];
type FileData = {
  version: 1;
  activeProvider: LlmProviderId;
  providers: Record<LlmProviderId, { apiKey?: string; model?: string }>;
};
function empty(): FileData {
  return {
    version: 1,
    activeProvider: "anthropic",
    providers: { anthropic: {}, openai: {}, gemini: {} },
  };
}

export class SettingsError extends Error {
  readonly code: string;
  readonly status: 400 | 409 | 500;
  constructor(code: string, status: 400 | 409 | 500 = 400) {
    super(
      status === 409
        ? "新しいバージョンの設定は上書きできません。"
        : status === 500
          ? "設定を保存できません。保存先と権限を確認してください。"
          : code === "INVALID_API_KEY"
            ? "API キーの形式が正しくありません。"
            : code === "INVALID_MODEL"
              ? "モデル ID の形式が正しくありません。"
              : "設定の形式が正しくありません。",
    );
    this.code = code;
    this.status = status;
  }
}
function fields(
  value: unknown,
  allowed: readonly string[],
): asserts value is Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new SettingsError("INVALID_BODY");
  if (Object.keys(value).some((k) => !allowed.includes(k)))
    throw new SettingsError("UNKNOWN_FIELD");
}
function providerId(value: unknown): LlmProviderId {
  const id = ids.find((id) => id === value);
  if (!id) throw new SettingsError("INVALID_PROVIDER");
  return id;
}
export function validModel(value: unknown): value is string {
  return (
    typeof value === "string" &&
    /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(value)
  );
}
function update(
  target: { model?: string; apiKey?: string },
  input: Record<string, unknown>,
  patch: boolean,
) {
  if ("model" in input) {
    if (patch && input.model === null) delete target.model;
    else if (validModel(input.model)) target.model = input.model;
    else throw new SettingsError("INVALID_MODEL");
  }
  if ("apiKey" in input) {
    if (patch && input.apiKey === null) delete target.apiKey;
    else {
      const key =
        typeof input.apiKey === "string" ? normalizeApiKey(input.apiKey) : "";
      if (!/^[\x21-\x7e]{8,512}$/.test(key))
        throw new SettingsError("INVALID_API_KEY");
      target.apiKey = key;
    }
  }
}
export function parseVerify(input: unknown) {
  fields(input, ["provider", "model", "apiKey"]);
  const result: VerifyInput = {};
  if ("provider" in input) result.provider = providerId(input.provider);
  update(result, input, false);
  return result;
}
function merge(data: FileData, input: unknown, patch: boolean) {
  fields(
    input,
    patch
      ? ["activeProvider", "providers"]
      : ["version", "activeProvider", "providers"],
  );
  if ("activeProvider" in input)
    data.activeProvider = providerId(input.activeProvider);
  if (!patch || "providers" in input) {
    fields(input.providers, ids);
    for (const [id, value] of Object.entries(input.providers)) {
      fields(value, ["model", "apiKey"]);
      update(data.providers[providerId(id)], value, patch);
    }
  }
  return data;
}
function settingsPath() {
  const override = process.env.UIM_LLM_SETTINGS_PATH;
  if (override !== undefined) return isAbsolute(override) ? override : "";
  return configPath("llm-settings.json");
}
export function configPath(name: string) {
  const home = homedir();
  const dir =
    process.platform === "darwin"
      ? join(home, "Library/Application Support/UImaneger")
      : process.platform === "win32"
        ? join(
            process.env.APPDATA || join(home, "AppData/Roaming"),
            "UImaneger",
          )
        : join(
            process.env.XDG_CONFIG_HOME || join(home, ".config"),
            "uimaneger",
          );
  return isAbsolute(dir) ? join(dir, name) : "";
}
const posix = process.platform !== "win32";
function read(path = settingsPath()): {
  data: FileData;
  status: StorageStatus;
} {
  const fallback = (status: StorageStatus) => ({ data: empty(), status });
  if (!path) return fallback("invalid-path");
  try {
    if (
      fs.lstatSync(dirname(path)).isSymbolicLink() ||
      fs.lstatSync(path).isSymbolicLink()
    )
      return fallback("symlink");
    const fd = fs.openSync(
      path,
      flags.O_RDONLY | flags.O_NOFOLLOW | flags.O_NONBLOCK,
    );
    try {
      const st = fs.fstatSync(fd);
      if (!st.isFile() || st.size > 65536) return fallback("invalid");
      if (posix && (st.uid !== process.getuid!() || (st.mode & 0o077) !== 0))
        return fallback("insecure");
      const input = JSON.parse(fs.readFileSync(fd, "utf8"));
      if (typeof input?.version === "number" && input.version > 1)
        return fallback("unsupported-version");
      if (input?.version !== 1) return fallback("invalid");
      return { status: "ok", data: merge(empty(), input, false) };
    } finally {
      fs.closeSync(fd);
    }
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    return fallback(
      code === "ENOENT" ? "missing" : code === "ELOOP" ? "symlink" : "invalid",
    );
  }
}
function envKey(id: LlmProviderId) {
  return normalizeApiKey(env[`${id}Key`]);
}
function effective(data: FileData, provider = data.activeProvider) {
  const saved = data.providers[provider];
  const defaultModel =
    provider === "anthropic"
      ? env.editModel
      : DEFAULT_PROVIDER_MODELS[provider];
  return {
    provider,
    defaultModel,
    model: saved.model ?? defaultModel,
    apiKey: saved.apiKey ?? envKey(provider),
  };
}
export function resolveActiveLlm(provider?: LlmProviderId) {
  return effective(read().data, provider);
}
export function getLlmSettings(): LlmSettingsView {
  const path = settingsPath();
  const { data, status } = read(path);
  const home = homedir();
  const providers: LlmSettingsView["providers"] =
    {} as LlmSettingsView["providers"];
  for (const id of ids) {
    const { model, defaultModel, apiKey } = effective(data, id);
    const saved = data.providers[id];
    providers[id] = {
      label: labels[id],
      envVar: variables[id],
      model,
      defaultModel,
      modelSource: saved.model ? "file" : "default",
      hasKey: !!apiKey,
      keySource: saved.apiKey ? "file" : apiKey ? "env" : "none",
    };
  }
  return {
    activeProvider: data.activeProvider,
    providers,
    storage: {
      status,
      displayPath: path.startsWith(home + sep)
        ? "~" + path.slice(home.length)
        : path,
    },
  };
}
export function redactSecrets(value: unknown) {
  const { data } = read();
  let text = String(value ?? "");
  const keys = ids
    .flatMap((id) => [
      data.providers[id].apiKey,
      envKey(id),
      process.env[variables[id]],
    ])
    .filter((s): s is string => !!s);
  for (const key of keys.sort((a, b) => b.length - a.length))
    text = text.split(key).join("[REDACTED]");
  return text.replace(
    /sk-ant-[\w-]+|sk-[\w-]{16,}|AIza[\w-]{30,}/g,
    "[REDACTED]",
  );
}

export function writePrivateJson(path: string, data: unknown) {
  const dir = dirname(path);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const temp = join(dir, `.private.${process.pid}.${randomUUID()}.tmp`);
  const fd = fs.openSync(
    temp,
    flags.O_WRONLY | flags.O_CREAT | flags.O_EXCL | flags.O_NOFOLLOW,
    0o600,
  );
  try {
    try {
      fs.writeFileSync(fd, JSON.stringify(data, null, 2) + "\n");
      fs.fchmodSync(fd, 0o600);
      fs.fsyncSync(fd);
      if (posix && fs.fstatSync(fd).mode & 0o077)
        throw new SettingsError("SETTINGS_PERMISSION_UNENFORCEABLE", 500);
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(temp, path);
  } catch (e) {
    fs.rmSync(temp, { force: true });
    throw e;
  }
  try {
    const parent = fs.openSync(dir, flags.O_RDONLY);
    try {
      fs.fsyncSync(parent);
    } finally {
      fs.closeSync(parent);
    }
  } catch {
    /* Directory fsync is not supported everywhere. */
  }
}

// Synchronous read/merge/rename runs as one event-loop turn, without yielding to other PUTs.
export function saveLlmSettings(input: unknown) {
  try {
    const path = settingsPath();
    if (!path) throw new SettingsError("SETTINGS_PATH_INVALID", 500);
    const { status, data } = read(path);
    if (status === "symlink")
      throw new SettingsError("SETTINGS_PATH_SYMLINK", 500);
    if (status === "unsupported-version")
      throw new SettingsError("SETTINGS_UNSUPPORTED_VERSION", 409);
    const target = fs.lstatSync(path, { throwIfNoEntry: false });
    if (target && !target.isFile())
      throw new SettingsError("SETTINGS_NOT_REGULAR_FILE", 500);
    writePrivateJson(path, merge(data, input, true));
    return getLlmSettings();
  } catch (e) {
    if (e instanceof SettingsError) throw e;
    throw new SettingsError("SETTINGS_WRITE_FAILED", 500);
  }
}
