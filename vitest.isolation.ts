import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/**
 * Environment every test run gets, so no test can touch the user's real DovePaw
 * data: a throwaway data dir instead of ~/.dovepaw (the SQLite DB, settings,
 * workspaces) and a dead port instead of the live chatbot, which would otherwise
 * receive relayed session events and write them to the real DB.
 */
export function isolatedTestEnv(): Record<string, string> {
  return {
    DOVEPAW_DATA_DIR: mkdtempSync(join(tmpdir(), "dovepaw-test-")),
    DOVEPAW_PORT: "1",
  };
}
