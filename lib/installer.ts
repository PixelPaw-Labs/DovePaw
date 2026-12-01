/**
 * Shared agent installation primitives used by both build.ts (CLI) and
 * agent-scheduler.ts (chatbot).
 *
 * Cross-platform functions live here. Platform-specific functions
 * live in lib/macos/installer.ts and lib/linux/installer.ts.
 */

import { exec } from "node:child_process";
import {
  access,
  chmod,
  copyFile,
  mkdir,
  readdir,
  readFile,
  rm,
  cp,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { z } from "zod";
import type { AgentDef } from "./agents";
import { externalPackagesInBundle } from "./bundle-utils";
import { isCompiledAgentScript } from "./agents-config-schemas";
import { agentPersistentLogDir } from "./paths";
import {
  A2A_TRIGGER_SCRIPT,
  AGENT_LOCAL_DIR,
  AGENT_SDK_DIR,
  AGENT_SDK_SRC,
  AGENT_SETTINGS_DIR,
  AGENTS_DIST,
  AGENTS_ROOT,
  ANTIGRAVITY_SKILLS_ROOT,
  CLAUDE_OUTPUT_STYLES_ROOT,
  CLAUDE_RULES_ROOT,
  CODEX_SKILLS_ROOT,
  DOVEPAW_TMP_DIR,
  PLUGINS_DIR,
  SCHEDULER_ROOT,
  SKILLS_ROOT,
  agentDistScript,
  agentNodeModule,
  expandHomePath,
  schedulerNodeModule,
  schedulerScript,
} from "./paths";

const SKILL_ROOTS = [SKILLS_ROOT, CODEX_SKILLS_ROOT, ANTIGRAVITY_SKILLS_ROOT];

function resolveSkillRoots(skillTargets?: readonly string[]): string[] {
  if (!skillTargets) return SKILL_ROOTS;
  return skillTargets.map(expandHomePath);
}

const execAsync = promisify(exec);

/** Deduplicates concurrent deployTriggerScript calls; reset after each run so the next install re-deploys. */
let deployTriggerScriptOnce: Promise<void> | null = null;

/** Deduplicates concurrent copyNativePackages calls per-package; reset after each run. */
const copyNativeOnceMap = new Map<string, Promise<void>>();

/** Copy compiled .mjs to ~/.dovepaw/cron and make it executable.
 *  Triggers a full build first if the compiled output is missing.
 *  No-op for non-TS agents (e.g. .sh) that produce no compiled output. */
export async function deployAgentScript(
  agent: Pick<AgentDef, "name" | "entryPath">,
): Promise<void> {
  if (!isCompiledAgentScript(agent.entryPath)) return;
  await mkdir(SCHEDULER_ROOT, { recursive: true });
  const src = agentDistScript(agent.name);
  try {
    await access(src);
  } catch {
    await execAsync("npm run build", { cwd: AGENTS_ROOT });
  }
  await copyFile(src, schedulerScript(agent.name));
  await chmod(schedulerScript(agent.name), 0o755);
}

/** Copy compiled a2a-trigger.mjs to ~/.dovepaw/cron and make it executable.
 *  Concurrent calls share one run; the promise is cleared after each run. */
export async function deployTriggerScript(): Promise<void> {
  deployTriggerScriptOnce ??= doDeployTriggerScript().finally(() => {
    deployTriggerScriptOnce = null;
  });
  return deployTriggerScriptOnce;
}

async function doDeployTriggerScript(): Promise<void> {
  await mkdir(SCHEDULER_ROOT, { recursive: true });
  const src = join(AGENTS_DIST, "a2a-trigger.mjs");
  try {
    await access(src);
  } catch {
    await execAsync("npm run build", { cwd: AGENTS_ROOT });
  }
  await copyFile(src, A2A_TRIGGER_SCRIPT);
  await chmod(A2A_TRIGGER_SCRIPT, 0o755);
  const packages = externalPackagesInBundle("a2a-trigger");
  if (packages.length === 0) {
    throw new Error(
      `No packages listed for a2a-trigger in ${AGENTS_DIST}/metafile-esm.json — rebuild with "npm run build"`,
    );
  }
  await copyNativePackages(packages);
}

/**
 * Copy native addon packages from DovePaw/node_modules into ~/.dovepaw/cron/node_modules.
 * Concurrent calls for the same package share one run; the promise is cleared after each run.
 */
export async function copyNativePackages(packages: string[]): Promise<void> {
  const withDependencies = await withHoistedDependencies(packages);
  await Promise.all(
    withDependencies.map((pkg) => {
      if (!copyNativeOnceMap.has(pkg)) {
        copyNativeOnceMap.set(
          pkg,
          doCopyNativePackage(pkg).finally(() => copyNativeOnceMap.delete(pkg)),
        );
      }
      return copyNativeOnceMap.get(pkg)!;
    }),
  );
}

/** Adds every runtime dependency hoisted to DovePaw/node_modules; dependencies nested under a package are copied with it. */
async function withHoistedDependencies(
  packages: string[],
  found = new Set<string>(),
): Promise<string[]> {
  const fresh = [...new Set(packages)].filter((pkg) => !found.has(pkg));
  if (fresh.length === 0) return [...found];
  for (const pkg of fresh) found.add(pkg);
  const deps = (await Promise.all(fresh.map(hoistedDependencies))).flat();
  return withHoistedDependencies(deps, found);
}

const packageManifestSchema = z.object({
  dependencies: z.record(z.string(), z.string()).optional(),
});

async function hoistedDependencies(pkg: string): Promise<string[]> {
  let manifest: string;
  try {
    manifest = await readFile(join(agentNodeModule(pkg), "package.json"), "utf-8");
  } catch {
    return [];
  }
  const deps = Object.keys(packageManifestSchema.parse(JSON.parse(manifest)).dependencies ?? {});
  const nested = await Promise.all(
    deps.map((dep) =>
      access(join(agentNodeModule(pkg), "node_modules", dep)).then(
        () => true,
        () => false,
      ),
    ),
  );
  return deps.filter((_, i) => !nested[i]);
}

async function doCopyNativePackage(pkg: string): Promise<void> {
  const src = `${AGENTS_ROOT}/node_modules/${pkg}`;
  try {
    await access(src);
  } catch {
    return;
  }
  await mkdir(schedulerNodeModule(""), { recursive: true });
  await rm(schedulerNodeModule(pkg), { recursive: true, force: true });
  await cp(src, schedulerNodeModule(pkg), { recursive: true });
}

/**
 * Copy packages/agent-sdk/ to ~/.dovepaw/sdk/ so plugin repos can reference it
 * as a file: dependency and tsup can bundle it.
 */
export async function deployAgentSdk(): Promise<void> {
  await rm(AGENT_SDK_DIR, { recursive: true, force: true });
  await cp(AGENT_SDK_SRC, AGENT_SDK_DIR, { recursive: true });
  // Symlink SDK peer deps into ~/.dovepaw/sdk/node_modules/ so Node.js resolves
  // them from the real file path (not the symlinked plugin path).
  const openaiNmScope = join(AGENT_SDK_DIR, "node_modules", "@openai");
  await mkdir(openaiNmScope, { recursive: true });
  const codexSdkLink = join(openaiNmScope, "codex-sdk");
  await rm(codexSdkLink, { recursive: true, force: true });
  await symlink(agentNodeModule("@openai/codex-sdk"), codexSdkLink);
  const anthropicNmScope = join(AGENT_SDK_DIR, "node_modules", "@anthropic-ai");
  await mkdir(anthropicNmScope, { recursive: true });
  const claudeSdkLink = join(anthropicNmScope, "claude-agent-sdk");
  await rm(claudeSdkLink, { recursive: true, force: true });
  await symlink(agentNodeModule("@anthropic-ai/claude-agent-sdk"), claudeSdkLink);
  const pervigilLink = join(AGENT_SDK_DIR, "node_modules", "pervigil");
  await rm(pervigilLink, { recursive: true, force: true });
  await symlink(agentNodeModule("pervigil"), pervigilLink);
  // Ensure ~/.dovepaw/tmp/ is treated as ESM so tsx loads tmp agent scripts
  // in ESM mode. Without this, Node.js defaults to CJS and require()ing the
  // ESM-only @openai/codex-sdk (transitively via the SDK index) fails with
  // ERR_PACKAGE_PATH_NOT_EXPORTED.
  await mkdir(DOVEPAW_TMP_DIR, { recursive: true });
  await writeFile(join(DOVEPAW_TMP_DIR, "package.json"), '{"type":"module"}\n', "utf-8");
}

/**
 * Create <pluginDir>/node_modules/@dovepaw/agent-sdk → ~/.dovepaw/sdk symlink
 * so plugin agents resolve @dovepaw/agent-sdk at both tsx runtime and tsup bundle time.
 */
export async function linkAgentSdkToPlugin(pluginDir: string): Promise<void> {
  const nmScope = join(pluginDir, "node_modules", "@dovepaw");
  await mkdir(nmScope, { recursive: true });
  const link = join(nmScope, "agent-sdk");
  await rm(link, { recursive: true, force: true });
  await symlink(AGENT_SDK_DIR, link);
}

/** Symlink AGENT_SDK_DIR into agent-local/node_modules/@dovepaw/agent-sdk. */
export async function linkAgentSdkToAgentLocal(): Promise<void> {
  const nmScope = join(AGENT_LOCAL_DIR, "node_modules", "@dovepaw");
  await mkdir(nmScope, { recursive: true });
  const link = join(nmScope, "agent-sdk");
  await rm(link, { recursive: true, force: true });
  await symlink(AGENT_SDK_DIR, link);
}

/** Ensure DovePaw/agents -> ~/.dovepaw/plugins symlink exists. */
export async function linkAgents(): Promise<void> {
  await mkdir(PLUGINS_DIR, { recursive: true });
  const link = join(AGENTS_ROOT, "agents");
  try {
    await symlink(PLUGINS_DIR, link);
  } catch (e: unknown) {
    if (e instanceof Error && (e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
  }
}

/** Symlink DovePaw's zod into ~/.dovepaw/plugins/node_modules/ so every plugin agent resolves it from the parent folder. */
export async function linkPluginSharedPackages(): Promise<void> {
  const nm = join(PLUGINS_DIR, "node_modules");
  await mkdir(nm, { recursive: true });
  const zodLink = join(nm, "zod");
  await rm(zodLink, { recursive: true, force: true });
  await symlink(agentNodeModule("zod"), zodLink);
}

/** Symlink a plugin's skills into the configured skill target directories (defaults to Claude, Codex, Antigravity). */
export async function linkPluginSkills(
  pluginDir: string,
  skillNames: string[],
  skillTargets?: readonly string[],
): Promise<void> {
  if (skillNames.length === 0) return;
  const roots = resolveSkillRoots(skillTargets);
  if (roots.length === 0) return;
  await Promise.all(
    roots.flatMap((root) =>
      skillNames.map(async (skill) => {
        await mkdir(root, { recursive: true });
        const link = join(root, skill);
        await rm(link, { recursive: true, force: true });
        await symlink(join(pluginDir, "skills", skill), link);
      }),
    ),
  );
}

/** Return the last N lines from the most recent log file for an agent. */
export async function getAgentLogs(agent: AgentDef, lines = 100): Promise<string> {
  const logDir = agentPersistentLogDir(agent.name);
  let files: string[];
  try {
    files = await readdir(logDir);
  } catch {
    return `No log directory found at ${logDir}`;
  }
  const logFiles = await Promise.all(
    files
      .filter((f) => f.endsWith(".log"))
      .map(async (f) => ({ name: f, mtime: (await stat(join(logDir, f))).mtime })),
  );
  logFiles.sort((a, b) => b.mtime.getTime() - a.mtime.getTime());
  if (logFiles.length === 0) return "No log files found.";
  const content = await readFile(join(logDir, logFiles[0].name), "utf-8");
  const all = content.split("\n");
  return `${logFiles[0].name} (last ${lines} lines):\n\n${all.slice(-lines).join("\n")}`;
}

/** Remove symlinks for a plugin's skills from the configured skill target directories (defaults to Claude, Codex, Antigravity). */
export async function unlinkPluginSkills(
  skillNames: string[],
  skillTargets?: readonly string[],
): Promise<void> {
  if (skillNames.length === 0) return;
  const roots = resolveSkillRoots(skillTargets);
  if (roots.length === 0) return;
  await Promise.all(
    roots.flatMap((root) =>
      skillNames.map((skill) => rm(join(root, skill), { recursive: true, force: true })),
    ),
  );
}

/**
 * Copy agent.json from agent-local/<name>/agent.json into
 * ~/.dovepaw/settings.agents/<name>/agent.json so DovePaw registers
 * them and the S3 sync can pick them up.
 */
export async function syncAgentLocalToSettings(): Promise<void> {
  let entries;
  try {
    entries = await readdir(AGENT_LOCAL_DIR, { withFileTypes: true });
  } catch {
    return;
  }
  await Promise.all(
    entries
      .filter((d) => d.isDirectory())
      .map(async (d) => {
        const src = join(AGENT_LOCAL_DIR, d.name, "agent.json");
        try {
          await access(src);
        } catch {
          return;
        }
        const destDir = join(AGENT_SETTINGS_DIR, d.name);
        await mkdir(destDir, { recursive: true });
        const dest = join(destDir, "agent.json");
        await rm(dest, { force: true });
        await symlink(src, dest);
      }),
  );
}

/** Copy .claude/rules/ files to ~/.claude/rules/, skipping any that already exist. */
export async function syncClaudeRules(): Promise<void> {
  const srcDir = join(AGENTS_ROOT, ".claude", "rules");
  let entries;
  try {
    entries = await readdir(srcDir, { withFileTypes: true });
  } catch {
    return; // no .claude/rules/ in repo
  }
  await mkdir(CLAUDE_RULES_ROOT, { recursive: true });
  await Promise.all(
    entries
      .filter((e) => e.isFile())
      .map(async (e) => {
        const dest = join(CLAUDE_RULES_ROOT, e.name);
        try {
          await access(dest);
          return; // already exists — skip
        } catch {
          await copyFile(join(srcDir, e.name), dest);
        }
      }),
  );
}

/** Symlink output styles from .claude/output-styles/ into ~/.claude/output-styles/. */
export async function syncOutputStyles(): Promise<void> {
  const srcDir = join(AGENTS_ROOT, ".claude", "output-styles");
  let entries;
  try {
    entries = await readdir(srcDir, { withFileTypes: true });
  } catch {
    return;
  }
  await mkdir(CLAUDE_OUTPUT_STYLES_ROOT, { recursive: true });
  await Promise.all(
    entries
      .filter((e) => e.isFile())
      .map(async (e) => {
        const dest = join(CLAUDE_OUTPUT_STYLES_ROOT, e.name);
        await rm(dest, { force: true });
        await symlink(join(srcDir, e.name), dest);
      }),
  );
}

/** Symlink skills from agent-local/<name>/skill/ into ~/.claude/skills/, ~/.codex/skills/, and ~/.gemini/config/skills/. */
export async function linkLocalAgentSkills(): Promise<void> {
  let entries;
  try {
    entries = await readdir(AGENT_LOCAL_DIR, { withFileTypes: true });
  } catch {
    return; // agent-local/ doesn't exist yet
  }
  await Promise.all(
    entries
      .filter((d) => d.isDirectory())
      .map(async (d) => {
        const skillDir = join(AGENT_LOCAL_DIR, d.name, "skill");
        try {
          await access(skillDir);
        } catch {
          return;
        }
        await Promise.all(
          SKILL_ROOTS.map(async (root) => {
            await mkdir(root, { recursive: true });
            const link = join(root, d.name);
            await rm(link, { recursive: true, force: true });
            await symlink(skillDir, link);
          }),
        );
      }),
  );
}
