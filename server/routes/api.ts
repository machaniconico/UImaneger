import { Hono } from "hono";
import type { ApiAppEnv } from "./api-shared.ts";
import { registerSettingsRoutes } from "./settings-routes.ts";
import { registerProjectRoutes } from "./project-routes.ts";
import { registerEditRoutes } from "./edit-routes.ts";
import { registerProposalRoutes } from "./proposal-routes.ts";
import { registerCheckpointRoutes } from "./checkpoint-routes.ts";
import { registerGitRoutes } from "./git-routes.ts";
import { registerPreviewStreamRoutes } from "./preview-stream-routes.ts";

export { __limits, MAX_EDIT_FILE_BYTES } from "./api-limits.ts";
export {
  type ApiAppEnv,
  __stores,
  atomicWrite,
  clientErrorMessage,
  EDIT_JSON_BODY_MAX_BYTES,
  EditFileReadError,
  JSON_BODY_MAX_BYTES,
  redactLocalPaths,
  resetEditState,
  StaleWriteError,
  withFileLock,
  WriteTargetRejectedError,
} from "./api-shared.ts";
export { cleanupActiveCloneDirsSync, isSafeGitRepoUrl, sweepStaleCloneDirs } from "./clone-cleanup.ts";
export { parseMultiFileOutput } from "./edit-prompts.ts";
export { decodeGitStatusLine } from "./git-helpers.ts";
export { isTrustedRunCommandHost } from "./project-routes.ts";
export { isLoopbackBindHost } from "../lib/bind-host.ts";

export const api = new Hono<ApiAppEnv>();

registerSettingsRoutes(api);
registerProjectRoutes(api);
registerEditRoutes(api);
registerProposalRoutes(api);
registerCheckpointRoutes(api);
registerGitRoutes(api);
registerPreviewStreamRoutes(api);
