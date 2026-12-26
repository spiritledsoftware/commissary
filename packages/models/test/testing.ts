// `@commissary/models/testing`: what the Worker's tests need of Models (docs/DEVELOPMENT.md, "Tests"). Test files only.
// The Worker's tests go through its router or `fetch` (the Access gate, the role table, org addressing, the composed
// management routes); they seed and inspect Models through these helpers and constants instead of its modules.

// --- harnesses and fakes ---------------------------------------------------------------------------------------------

export {
  claudeFile,
  controlPlane,
  jsonInit,
  resetControlPlane,
  resetOrgControlPlane,
} from "./support/control-plane.ts";

export { authIndexOf } from "./support/auth-index.ts";

export { documentText } from "./support/models-dev.ts";

export { type MockHandler, mockHttp } from "./support/refresh.ts";

// The SessionState stores of the Gemini API and Vertex reasoning-replay ledgers (the org suites write and wipe them).
export {
  GEMINI_REPLAY_STORE,
  VERTEX_REPLAY_STORE,
} from "../src/executor/helps/reasoning-replay-ledger.ts";

// The SessionState store of Claude advisor block owners.
export { ADVISOR_OWNER_STORE } from "../src/executor/claude/advisor-owners.ts";

// The SessionState store and isolate cache helpers of Claude session date pins.
export {
  CLAUDE_DATE_PIN_STORE,
  makeSessionStateDatePinStore,
  peekDatePinCache,
  resetDatePinCache,
} from "../src/executor/claude/date-pin.ts";

export { resetUsageDb, sampleRecord, statementsOf } from "./support/usage.ts";

export { makeServiceAccount, type TestServiceAccount } from "./support/vertex.ts";

export { zstdRleBomb } from "./support/zstd.ts";

// --- Models' services with a replaced outbound HTTP client -----------------------------------------------------------

export { managementServicesWith } from "./support/management-services.ts";

// --- what the Worker's tests seed, read or call of Models ------------------------------------------------------------

export { ConfigStoreError } from "../src/config/errors.ts";

export { ConfigReader, ConfigSource } from "../src/config/reader.ts";

export { FULL_ACCESS } from "../src/credentials/ownership.ts";

export { unknownModelBody } from "../src/credentials/selection/failures.ts";

export { makeControlPlanePicker } from "../src/executor/control-plane-picker.ts";

export { loadVideoBinding, saveVideoBinding } from "../src/handlers/openai/video-binding.ts";

export { orgAuthIndexer } from "../src/management/auth-index.ts";

export { CATALOG_KEYS } from "../src/registry/catalog-store.ts";

export { ModelRegistryLive } from "../src/registry/live.ts";

export { ModelRegistry } from "../src/registry/service.ts";

export { GROUP_BY, insertUsageRecord, listUsageRecords, summarizeUsage } from "../src/usage/d1.ts";

export {
  TOS_PAUSE_KV_KEY,
  antigravityStateFor,
  makeMemoryAntigravityState,
} from "../src/executor/antigravity/state.ts";

export {
  antigravityModelsName,
  invalidateAntigravityHints,
  loadAntigravityHints,
} from "../src/executor/antigravity/models.ts";

export { makeKvSignatureStore, orgSignatureCache } from "../src/signature/store.ts";
