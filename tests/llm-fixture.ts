import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";

process.env.UIM_LLM_SETTINGS_PATH ??= join(tmpdir(), `uim-test-${process.pid}-${randomUUID()}.json`);
