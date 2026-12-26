import { hasKey } from "../lib/claude.ts";
import { env } from "../lib/env.ts";
import { verifyConnection } from "../lib/llm-provider.ts";
import {
  SettingsError,
  getLlmSettings,
  labels,
  parseVerify,
  resolveActiveLlm,
  saveLlmSettings,
} from "../lib/llm-settings.ts";
import { EDIT_MODELS } from "../lib/models.ts";
import { getInfo, getLogs } from "../lib/state.ts";
import {
  ensureStoresForCurrentRoot,
  historyLog,
  readJsonBody,
  redoStack,
  serverError,
  type ApiAppEnv,
  undoStack,
} from "./api-shared.ts";
import type { Context, Hono } from "hono";

let verifying = false;
async function settingsRequest(c: Context, verify: boolean) {
  const input = await readJsonBody(c, 16 * 1024);
  if (input instanceof Response) return input;
  try {
    if (!verify) return c.json(saveLlmSettings(input));
    const candidate = parseVerify(input);
    if (verifying) return c.json({ error: "接続を検証中です。", code: "VERIFY_BUSY" }, 429);
    verifying = true;
    try {
      return c.json(await verifyConnection({ ...candidate, signal: c.req.raw.signal }));
    } finally {
      verifying = false;
    }
  } catch (e) {
    if (e instanceof SettingsError) return c.json({ error: e.message, code: e.code }, e.status);
    return serverError(c, e);
  }
}

export function registerSettingsRoutes(api: Hono<ApiAppEnv>): void {
  api.get("/settings/llm", (c) => c.json(getLlmSettings()));
  api.put("/settings/llm", (c) => settingsRequest(c, false));
  api.post("/settings/llm/verify", (c) => settingsRequest(c, true));
  api.get("/health", (c) => c.json({ ok: true, hasKey: hasKey(), provider: resolveActiveLlm().provider }));

  api.get("/status", (c) => {
    const { provider, model } = resolveActiveLlm();
    ensureStoresForCurrentRoot();
    return c.json({
      info: getInfo(),
      provider, model, hasKey: hasKey(),
      logs: getLogs().slice(-50),
      undoDepth: undoStack.length,
      redoDepth: redoStack.length,
      historyCount: historyLog.length,
    });
  });

  api.get("/models", (c) => {
    const { provider, model } = resolveActiveLlm();
    const current = { id: model, label: model, note: labels[provider] };
    if (provider !== "anthropic") return c.json({ models: [current], default: model });
    const models: Array<{ id: string; label: string; note: string }> = [
      ...EDIT_MODELS,
    ];
    if (!EDIT_MODELS.some((model) => model.id === env.editModel)) {
      models.push({
        id: env.editModel,
        label: env.editModel,
        note: "UIM_EDIT_MODEL",
      });
    }
    if (!models.some(m => m.id === model)) models.push(current);
    return c.json({ models, default: model });
  });
}
