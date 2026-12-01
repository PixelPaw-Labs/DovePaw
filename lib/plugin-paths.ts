import { dirname, join } from "node:path";
import { DOVEPAW_DIR } from "./data-dir";

function resolveAgentsRoot(): string {
  try {
    return join(dirname(new URL(import.meta.url).pathname), "..");
  } catch {
    return process.cwd();
  }
}

const _AGENTS_ROOT = resolveAgentsRoot();

/** ~/.dovepaw/plugins — installed plugin directories */
export const PLUGINS_DIR = join(DOVEPAW_DIR, "plugins");
/** ~/.dovepaw/plugins.json — installed plugin registry */
export const PLUGINS_REGISTRY_FILE = join(DOVEPAW_DIR, "plugins.json");
/** ~/.dovepaw/sdk — deployed @dovepaw/agent-sdk package (used by plugin agents) */
export const AGENT_SDK_DIR = join(DOVEPAW_DIR, "sdk");
/** DovePaw/packages/agent-sdk — SDK source in the monorepo */
export const AGENT_SDK_SRC = join(_AGENTS_ROOT, "packages/agent-sdk");
