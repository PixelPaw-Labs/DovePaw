import { join } from "node:path";

/** ~/.dovepaw/ — user-scoped DovePaw data directory (outside the repo). Override with DOVEPAW_DATA_DIR for server deployments. */
export const DOVEPAW_DIR = process.env.DOVEPAW_DATA_DIR ?? join(process.env.HOME!, ".dovepaw");
