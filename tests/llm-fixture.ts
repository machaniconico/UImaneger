import { afterAll } from "vitest";
import { rmSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";

process.env.UIM_LLM_SETTINGS_PATH ??= join(tmpdir(), `uim-test-${process.pid}-${randomUUID()}.json`);
const historyPath = join(tmpdir(), `uim-history-test-${process.pid}-${randomUUID()}.json`);
process.env.UIM_HISTORY_PATH = historyPath;
afterAll(() => rmSync(historyPath, { force: true }));
