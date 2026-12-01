import { describe, it, expect, vi, beforeEach } from "vitest";
import { access, copyFile, chmod, cp, readFile } from "node:fs/promises";
import { exec, type ExecException } from "node:child_process";

// Mock node modules before importing the module under test
vi.mock("node:fs/promises", () => ({
  mkdir: vi.fn().mockResolvedValue(undefined), // used by deployTriggerScript internally
  access: vi.fn().mockResolvedValue(undefined),
  copyFile: vi.fn().mockResolvedValue(undefined),
  chmod: vi.fn().mockResolvedValue(undefined),
  cp: vi.fn().mockResolvedValue(undefined),
  rm: vi.fn().mockResolvedValue(undefined),
  readdir: vi.fn().mockResolvedValue([]),
  readFile: vi.fn().mockResolvedValue(""),
  writeFile: vi.fn().mockResolvedValue(undefined),
  stat: vi.fn().mockResolvedValue({ mtime: new Date() }),
  symlink: vi.fn().mockResolvedValue(undefined),
}));

vi.mock("node:child_process", () => ({
  exec: vi.fn(),
  execSync: vi.fn().mockReturnValue(Buffer.from("1000")),
}));

vi.mock("../bundle-utils.js", () => ({
  externalPackagesInBundle: vi.fn().mockReturnValue([]),
}));

vi.mock("node:util", () => ({
  promisify: vi.fn((fn) => {
    // Return a promisified version that calls the mock
    return (...args: unknown[]) =>
      new Promise((resolve, reject) => {
        fn(...args, (err: Error | null, result: unknown) => {
          if (err) reject(err);
          else resolve(result);
        });
      });
  }),
}));

describe("deployAgentSdk", () => {
  let deployAgentSdk: () => Promise<void>;
  let symlinkMock: ReturnType<typeof vi.fn>;

  beforeEach(async () => {
    vi.clearAllMocks();
    vi.resetModules();
    const mod = await import("../installer.js");
    deployAgentSdk = mod.deployAgentSdk;
    const fs = await import("node:fs/promises");
    symlinkMock = vi.mocked(fs.symlink);
  });

  it("symlinks @openai/codex-sdk and @anthropic-ai/claude-agent-sdk but not @ladybugdb/core", async () => {
    await deployAgentSdk();

    const targets = symlinkMock.mock.calls.map((args) => String(args[1]));
    expect(targets.some((t) => t.includes("codex-sdk"))).toBe(true);
    expect(targets.some((t) => t.includes("claude-agent-sdk"))).toBe(true);
    expect(targets.some((t) => t.includes("ladybugdb"))).toBe(false);
  });
});

describe("linkAgentSdkToAgentLocal", () => {
  let linkAgentSdkToAgentLocal: () => Promise<void>;
  let symlinkMock: ReturnType<typeof vi.fn>;
  let rmMock: ReturnType<typeof vi.fn>;

  beforeEach(async () => {
    vi.clearAllMocks();
    vi.resetModules();
    const mod = await import("../installer.js");
    linkAgentSdkToAgentLocal = mod.linkAgentSdkToAgentLocal;
    const fs = await import("node:fs/promises");
    symlinkMock = vi.mocked(fs.symlink);
    rmMock = vi.mocked(fs.rm);
  });

  it("symlinks agent-sdk into agent-local/node_modules/@dovepaw/agent-sdk", async () => {
    await linkAgentSdkToAgentLocal();
    const dests = symlinkMock.mock.calls.map((args) => String(args[1]));
    expect(dests.some((d) => d.includes("agent-local") && d.endsWith("agent-sdk"))).toBe(true);
  });

  it("removes existing link before symlinking", async () => {
    await linkAgentSdkToAgentLocal();
    const rmPaths = rmMock.mock.calls.map((args) => String(args[0]));
    expect(rmPaths.some((p) => p.includes("agent-local") && p.endsWith("agent-sdk"))).toBe(true);
  });
});

describe("linkPluginSkills", () => {
  let linkPluginSkills: (
    pluginDir: string,
    skillNames: string[],
    skillTargets?: readonly string[],
  ) => Promise<void>;
  let symlinkMock: ReturnType<typeof vi.fn>;
  let rmMock: ReturnType<typeof vi.fn>;

  beforeEach(async () => {
    vi.clearAllMocks();
    vi.resetModules();
    const mod = await import("../installer.js");
    linkPluginSkills = mod.linkPluginSkills;
    const fs = await import("node:fs/promises");
    symlinkMock = vi.mocked(fs.symlink);
    rmMock = vi.mocked(fs.rm);
  });

  it("does nothing when skillNames is empty", async () => {
    await linkPluginSkills("/plugin", []);
    expect(symlinkMock).not.toHaveBeenCalled();
  });

  it("symlinks each skill into ~/.claude/skills", async () => {
    await linkPluginSkills("/plugin", ["create-pr"]);
    const dests = symlinkMock.mock.calls.map((args) => String(args[1]));
    expect(dests.some((d) => d.includes(".claude/skills") && d.endsWith("create-pr"))).toBe(true);
  });

  it("symlinks each skill into ~/.codex/skills", async () => {
    await linkPluginSkills("/plugin", ["create-pr"]);
    const dests = symlinkMock.mock.calls.map((args) => String(args[1]));
    expect(dests.some((d) => d.includes(".codex/skills") && d.endsWith("create-pr"))).toBe(true);
  });

  it("symlinks each skill into ~/.gemini/config/skills", async () => {
    await linkPluginSkills("/plugin", ["create-pr"]);
    const dests = symlinkMock.mock.calls.map((args) => String(args[1]));
    expect(dests.some((d) => d.includes(".gemini/config/skills") && d.endsWith("create-pr"))).toBe(
      true,
    );
  });

  it("removes existing link before symlinking in all skill roots", async () => {
    await linkPluginSkills("/plugin", ["create-pr"]);
    const rmPaths = rmMock.mock.calls.map((args) => String(args[0]));
    expect(rmPaths.some((p) => p.includes(".claude/skills") && p.endsWith("create-pr"))).toBe(true);
    expect(rmPaths.some((p) => p.includes(".codex/skills") && p.endsWith("create-pr"))).toBe(true);
    expect(
      rmPaths.some((p) => p.includes(".gemini/config/skills") && p.endsWith("create-pr")),
    ).toBe(true);
  });

  it("symlinks only into custom skillTargets when provided", async () => {
    await linkPluginSkills("/plugin", ["create-pr"], ["~/.cursor/skills", "/opt/custom-skills"]);
    const dests = symlinkMock.mock.calls.map((args) => String(args[1]));
    expect(dests).toHaveLength(2);
    expect(dests.some((d) => d.includes(".cursor/skills") && d.endsWith("create-pr"))).toBe(true);
    expect(dests.includes("/opt/custom-skills/create-pr")).toBe(true);
    expect(dests.some((d) => d.includes(".claude/skills"))).toBe(false);
  });

  it("does nothing when skillTargets is an explicit empty array", async () => {
    await linkPluginSkills("/plugin", ["create-pr"], []);
    expect(symlinkMock).not.toHaveBeenCalled();
  });
});

describe("unlinkPluginSkills", () => {
  let unlinkPluginSkills: (skillNames: string[], skillTargets?: readonly string[]) => Promise<void>;
  let rmMock: ReturnType<typeof vi.fn>;

  beforeEach(async () => {
    vi.clearAllMocks();
    vi.resetModules();
    const mod = await import("../installer.js");
    unlinkPluginSkills = mod.unlinkPluginSkills;
    const fs = await import("node:fs/promises");
    rmMock = vi.mocked(fs.rm);
  });

  it("removes skill from ~/.claude/skills", async () => {
    await unlinkPluginSkills(["create-pr"]);
    const rmPaths = rmMock.mock.calls.map((args) => String(args[0]));
    expect(rmPaths.some((p) => p.includes(".claude/skills") && p.endsWith("create-pr"))).toBe(true);
  });

  it("removes skill from ~/.codex/skills", async () => {
    await unlinkPluginSkills(["create-pr"]);
    const rmPaths = rmMock.mock.calls.map((args) => String(args[0]));
    expect(rmPaths.some((p) => p.includes(".codex/skills") && p.endsWith("create-pr"))).toBe(true);
  });

  it("removes skill from ~/.gemini/config/skills", async () => {
    await unlinkPluginSkills(["create-pr"]);
    const rmPaths = rmMock.mock.calls.map((args) => String(args[0]));
    expect(
      rmPaths.some((p) => p.includes(".gemini/config/skills") && p.endsWith("create-pr")),
    ).toBe(true);
  });

  it("removes skill only from specified skillTargets", async () => {
    await unlinkPluginSkills(["create-pr"], ["~/.cursor/skills"]);
    const rmPaths = rmMock.mock.calls.map((args) => String(args[0]));
    expect(rmPaths).toHaveLength(1);
    expect(rmPaths[0]).toContain(".cursor/skills");
    expect(rmPaths[0]).toMatch(/create-pr$/);
  });

  it("does nothing when skillTargets is empty", async () => {
    await unlinkPluginSkills(["create-pr"], []);
    expect(rmMock).not.toHaveBeenCalled();
  });
});

describe("linkLocalAgentSkills", () => {
  let linkLocalAgentSkills: () => Promise<void>;
  let symlinkMock: ReturnType<typeof vi.fn>;
  let rmMock: ReturnType<typeof vi.fn>;
  let readdirMock: ReturnType<typeof vi.fn>;
  let accessMock: ReturnType<typeof vi.fn>;

  beforeEach(async () => {
    vi.clearAllMocks();
    vi.resetModules();
    const mod = await import("../installer.js");
    linkLocalAgentSkills = mod.linkLocalAgentSkills;
    const fs = await import("node:fs/promises");
    symlinkMock = vi.mocked(fs.symlink);
    rmMock = vi.mocked(fs.rm);
    readdirMock = vi.mocked(fs.readdir);
    accessMock = vi.mocked(fs.access);
  });

  it("no-ops silently when agent-local/ does not exist", async () => {
    readdirMock.mockRejectedValue(Object.assign(new Error("ENOENT"), { code: "ENOENT" }));
    await linkLocalAgentSkills();
    expect(symlinkMock).not.toHaveBeenCalled();
  });

  it("skips agent dirs that have no skill/ subdir", async () => {
    readdirMock.mockResolvedValue([{ name: "my-agent", isDirectory: () => true }]);
    accessMock.mockRejectedValue(new Error("ENOENT"));
    await linkLocalAgentSkills();
    expect(symlinkMock).not.toHaveBeenCalled();
  });

  it("symlinks skill/ into ~/.claude/skills/<name>", async () => {
    readdirMock.mockResolvedValue([{ name: "my-agent", isDirectory: () => true }]);
    accessMock.mockResolvedValue(undefined);
    await linkLocalAgentSkills();
    const dests = symlinkMock.mock.calls.map((args) => String(args[1]));
    expect(dests.some((d) => d.includes(".claude/skills") && d.endsWith("my-agent"))).toBe(true);
  });

  it("symlinks skill/ into ~/.codex/skills/<name>", async () => {
    readdirMock.mockResolvedValue([{ name: "my-agent", isDirectory: () => true }]);
    accessMock.mockResolvedValue(undefined);
    await linkLocalAgentSkills();
    const dests = symlinkMock.mock.calls.map((args) => String(args[1]));
    expect(dests.some((d) => d.includes(".codex/skills") && d.endsWith("my-agent"))).toBe(true);
  });

  it("symlinks skill/ into ~/.gemini/config/skills/<name>", async () => {
    readdirMock.mockResolvedValue([{ name: "my-agent", isDirectory: () => true }]);
    accessMock.mockResolvedValue(undefined);
    await linkLocalAgentSkills();
    const dests = symlinkMock.mock.calls.map((args) => String(args[1]));
    expect(dests.some((d) => d.includes(".gemini/config/skills") && d.endsWith("my-agent"))).toBe(
      true,
    );
  });

  it("removes existing link before symlinking", async () => {
    readdirMock.mockResolvedValue([{ name: "my-agent", isDirectory: () => true }]);
    accessMock.mockResolvedValue(undefined);
    await linkLocalAgentSkills();
    const rmPaths = rmMock.mock.calls.map((args) => String(args[0]));
    expect(rmPaths.some((p) => p.includes(".claude/skills") && p.endsWith("my-agent"))).toBe(true);
    expect(rmPaths.some((p) => p.includes(".codex/skills") && p.endsWith("my-agent"))).toBe(true);
    expect(rmPaths.some((p) => p.includes(".gemini/config/skills") && p.endsWith("my-agent"))).toBe(
      true,
    );
  });
});

describe("syncAgentLocalToSettings", () => {
  let syncAgentLocalToSettings: () => Promise<void>;
  let readdirMock: ReturnType<typeof vi.fn>;
  let accessMock: ReturnType<typeof vi.fn>;
  let mkdirMock: ReturnType<typeof vi.fn>;
  let symlinkMock: ReturnType<typeof vi.fn>;
  let rmMock: ReturnType<typeof vi.fn>;

  beforeEach(async () => {
    vi.clearAllMocks();
    vi.resetModules();
    const mod = await import("../installer.js");
    syncAgentLocalToSettings = mod.syncAgentLocalToSettings;
    const fs = await import("node:fs/promises");
    readdirMock = vi.mocked(fs.readdir);
    accessMock = vi.mocked(fs.access);
    mkdirMock = vi.mocked(fs.mkdir);
    symlinkMock = vi.mocked(fs.symlink);
    rmMock = vi.mocked(fs.rm);
  });

  it("no-ops silently when agent-local/ does not exist", async () => {
    readdirMock.mockRejectedValue(Object.assign(new Error("ENOENT"), { code: "ENOENT" }));
    await syncAgentLocalToSettings();
    expect(symlinkMock).not.toHaveBeenCalled();
  });

  it("skips agent dirs that have no agent.json", async () => {
    readdirMock.mockResolvedValue([{ name: "my-agent", isDirectory: () => true }]);
    accessMock.mockRejectedValue(new Error("ENOENT"));
    await syncAgentLocalToSettings();
    expect(symlinkMock).not.toHaveBeenCalled();
  });

  it("symlinks agent.json into settings.agents/<name>/agent.json", async () => {
    readdirMock.mockResolvedValue([{ name: "my-agent", isDirectory: () => true }]);
    accessMock.mockResolvedValue(undefined);
    await syncAgentLocalToSettings();
    const [src, dest] = symlinkMock.mock.calls[0] as [string, string];
    expect(src).toMatch(/agent-local[/\\]my-agent[/\\]agent\.json$/);
    expect(dest).toMatch(/settings\.agents[/\\]my-agent[/\\]agent\.json$/);
  });

  it("removes existing file before creating symlink", async () => {
    readdirMock.mockResolvedValue([{ name: "my-agent", isDirectory: () => true }]);
    accessMock.mockResolvedValue(undefined);
    await syncAgentLocalToSettings();
    const rmCall = rmMock.mock.calls.find(([p]) => String(p).includes("my-agent"));
    expect(rmCall).toBeDefined();
    expect(String(rmCall![0])).toMatch(/settings\.agents[/\\]my-agent[/\\]agent\.json$/);
    // rm must be called before symlink
    expect(rmMock.mock.invocationCallOrder[0]).toBeLessThan(
      symlinkMock.mock.invocationCallOrder[0],
    );
  });

  it("creates the destination directory before symlinking", async () => {
    readdirMock.mockResolvedValue([{ name: "my-agent", isDirectory: () => true }]);
    accessMock.mockResolvedValue(undefined);
    await syncAgentLocalToSettings();
    const mkdirPaths = mkdirMock.mock.calls.map((args) => String(args[0]));
    expect(mkdirPaths.some((p) => p.includes("settings.agents") && p.endsWith("my-agent"))).toBe(
      true,
    );
  });

  it("skips non-directory entries", async () => {
    readdirMock.mockResolvedValue([{ name: "README.md", isDirectory: () => false }]);
    await syncAgentLocalToSettings();
    expect(symlinkMock).not.toHaveBeenCalled();
  });
});

describe("syncClaudeRules", () => {
  let syncClaudeRules: () => Promise<void>;
  let readdirMock: ReturnType<typeof vi.fn>;
  let accessMock: ReturnType<typeof vi.fn>;
  let mkdirMock: ReturnType<typeof vi.fn>;
  let copyFileMock: ReturnType<typeof vi.fn>;

  beforeEach(async () => {
    vi.clearAllMocks();
    vi.resetModules();
    const mod = await import("../installer.js");
    syncClaudeRules = mod.syncClaudeRules;
    const fs = await import("node:fs/promises");
    readdirMock = vi.mocked(fs.readdir);
    accessMock = vi.mocked(fs.access);
    mkdirMock = vi.mocked(fs.mkdir);
    copyFileMock = vi.mocked(fs.copyFile);
  });

  it("no-ops silently when .claude/rules/ does not exist", async () => {
    readdirMock.mockRejectedValue(new Error("ENOENT"));
    await syncClaudeRules();
    expect(copyFileMock).not.toHaveBeenCalled();
  });

  it("creates CLAUDE_RULES_ROOT before copying", async () => {
    readdirMock.mockResolvedValue([{ name: "security.md", isFile: () => true }]);
    accessMock.mockRejectedValue(new Error("ENOENT"));
    await syncClaudeRules();
    const mkdirPaths = mkdirMock.mock.calls.map((args) => String(args[0]));
    expect(mkdirPaths.some((p) => p.endsWith(".claude/rules"))).toBe(true);
  });

  it("copies a rules file when it does not yet exist at the destination", async () => {
    readdirMock.mockResolvedValue([{ name: "security.md", isFile: () => true }]);
    accessMock.mockRejectedValue(new Error("ENOENT"));
    await syncClaudeRules();
    const [src, dest] = copyFileMock.mock.calls[0] as [string, string];
    expect(src).toMatch(/\.claude[/\\]rules[/\\]security\.md$/);
    expect(dest).toMatch(/\.claude[/\\]rules[/\\]security\.md$/);
  });

  it("skips a rules file that already exists at the destination", async () => {
    readdirMock.mockResolvedValue([{ name: "security.md", isFile: () => true }]);
    accessMock.mockResolvedValue(undefined); // file already present
    await syncClaudeRules();
    expect(copyFileMock).not.toHaveBeenCalled();
  });

  it("skips non-file entries", async () => {
    readdirMock.mockResolvedValue([{ name: "subdir", isFile: () => false }]);
    await syncClaudeRules();
    expect(copyFileMock).not.toHaveBeenCalled();
  });
});

describe("deployTriggerScript", () => {
  let deployTriggerScript: () => Promise<void>;

  beforeEach(async () => {
    vi.clearAllMocks();
    // Reset module cache so the _deployTriggerScriptOnce singleton is cleared
    vi.resetModules();
    vi.mocked(readFile).mockResolvedValue("{}");
    const { externalPackagesInBundle } = await import("../bundle-utils.js");
    vi.mocked(externalPackagesInBundle).mockReturnValue(["@a2a-js/sdk"]);
    const mod = await import("../installer.js");
    deployTriggerScript = mod.deployTriggerScript;
  });

  it("copies the trigger script directly when dist file exists", async () => {
    vi.mocked(access).mockResolvedValue(undefined);

    await deployTriggerScript();

    expect(exec).not.toHaveBeenCalled();
    expect(copyFile).toHaveBeenCalledOnce();
    expect(chmod).toHaveBeenCalledOnce();
  });

  it("runs npm run build before copying when dist file is missing", async () => {
    vi.mocked(access).mockRejectedValue(new Error("ENOENT"));
    vi.mocked(exec).mockImplementation((_cmd, _opts, cb) => {
      (cb as unknown as (err: ExecException | null, stdout: string, stderr: string) => void)(
        null,
        "",
        "",
      );
      return {} as ReturnType<typeof exec>;
    });

    await deployTriggerScript();

    expect(exec).toHaveBeenCalledWith(
      "npm run build",
      expect.objectContaining({ cwd: expect.stringContaining("DovePaw") }),
      expect.any(Function),
    );
    expect(copyFile).toHaveBeenCalledOnce();
    expect(chmod).toHaveBeenCalledOnce();
  });

  it("concurrent calls run the underlying deploy only once", async () => {
    vi.mocked(access).mockResolvedValue(undefined);

    await Promise.all([deployTriggerScript(), deployTriggerScript(), deployTriggerScript()]);

    expect(copyFile).toHaveBeenCalledOnce();
    expect(chmod).toHaveBeenCalledOnce();
  });

  it("copies the packages the trigger bundle imports, as listed in the build metafile", async () => {
    vi.mocked(access).mockResolvedValue(undefined);
    const { externalPackagesInBundle } = await import("../bundle-utils.js");
    vi.mocked(externalPackagesInBundle).mockReturnValue(["consola", "zod", "@a2a-js/sdk"]);

    await deployTriggerScript();

    expect(externalPackagesInBundle).toHaveBeenCalledWith("a2a-trigger");
    const copied = vi
      .mocked(cp)
      .mock.calls.map((args) => String(args[1]).split("/cron/node_modules/")[1])
      .toSorted();
    expect(copied).toEqual(["@a2a-js/sdk", "consola", "zod"]);
  });

  it("fails loudly when the build metafile lists no packages for the trigger", async () => {
    vi.mocked(access).mockResolvedValue(undefined);
    const { externalPackagesInBundle } = await import("../bundle-utils.js");
    vi.mocked(externalPackagesInBundle).mockReturnValue([]);

    await expect(deployTriggerScript()).rejects.toThrow(/metafile/);
  });
});

describe("copyNativePackages", () => {
  let copyNativePackages: typeof import("../installer.js").copyNativePackages;

  beforeEach(async () => {
    vi.clearAllMocks();
    vi.resetModules();
    ({ copyNativePackages } = await import("../installer.js"));
  });

  it("also copies the hoisted runtime dependencies of each package", async () => {
    const manifests: Record<string, object> = {
      "@a2a-js/sdk": { dependencies: { jose: "^6.2.3", nested: "^1.0.0" } },
      jose: { dependencies: { "jose-dep": "^1.0.0" } },
      "jose-dep": {},
    };
    vi.mocked(readFile).mockImplementation(async (path) => {
      const pkg = Object.keys(manifests).find((name) =>
        (path as string).endsWith(`/node_modules/${name}/package.json`),
      );
      if (!pkg) throw new Error("ENOENT");
      return JSON.stringify(manifests[pkg]);
    });
    vi.mocked(access).mockImplementation(async (path) => {
      if ((path as string).endsWith("/@a2a-js/sdk/node_modules/jose")) throw new Error("ENOENT");
      if ((path as string).endsWith("/jose/node_modules/jose-dep")) throw new Error("ENOENT");
    });

    await copyNativePackages(["@a2a-js/sdk"]);

    const copied = vi
      .mocked(cp)
      .mock.calls.map((args) => String(args[1]).split("/cron/node_modules/")[1])
      .toSorted();
    expect(copied).toEqual(["@a2a-js/sdk", "jose", "jose-dep"]);
  });
});

describe("deployAgentScript", () => {
  let deployAgentScript: typeof import("../installer.js").deployAgentScript;

  beforeEach(async () => {
    vi.clearAllMocks();
    vi.resetModules();
    const mod = await import("../installer.js");
    deployAgentScript = mod.deployAgentScript;
  });

  it("skips non-TypeScript agents without building or copying", async () => {
    vi.mocked(access).mockRejectedValue(new Error("ENOENT"));

    await deployAgentScript({ name: "shell-agent", entryPath: "agents/shell-agent/main.sh" });

    expect(exec).not.toHaveBeenCalled();
    expect(copyFile).not.toHaveBeenCalled();
  });

  it("copies the compiled script directly when dist file exists", async () => {
    vi.mocked(access).mockResolvedValue(undefined);

    await deployAgentScript({ name: "ts-agent", entryPath: "agents/ts-agent/main.ts" });

    expect(exec).not.toHaveBeenCalled();
    expect(copyFile).toHaveBeenCalledOnce();
    expect(chmod).toHaveBeenCalledOnce();
  });

  it("runs npm run build before copying when a TypeScript agent's dist file is missing", async () => {
    vi.mocked(access).mockRejectedValue(new Error("ENOENT"));
    vi.mocked(exec).mockImplementation((_cmd, _opts, cb) => {
      (cb as unknown as (err: ExecException | null, stdout: string, stderr: string) => void)(
        null,
        "",
        "",
      );
      return {} as ReturnType<typeof exec>;
    });

    await deployAgentScript({ name: "ts-agent", entryPath: "agents/ts-agent/main.ts" });

    expect(exec).toHaveBeenCalledWith("npm run build", expect.anything(), expect.any(Function));
    expect(copyFile).toHaveBeenCalledOnce();
  });
});

describe("linkPluginSharedPackages", () => {
  let linkPluginSharedPackages: typeof import("../installer.js").linkPluginSharedPackages;

  beforeEach(async () => {
    vi.clearAllMocks();
    vi.resetModules();
    ({ linkPluginSharedPackages } = await import("../installer.js"));
  });

  it("links only zod into ~/.dovepaw/plugins/node_modules so every plugin resolves it", async () => {
    const { symlink } = await import("node:fs/promises");
    const { AGENTS_ROOT, PLUGINS_DIR } = await import("../paths.js");

    await linkPluginSharedPackages();

    expect(vi.mocked(symlink).mock.calls).toEqual([
      [`${AGENTS_ROOT}/node_modules/zod`, `${PLUGINS_DIR}/node_modules/zod`],
    ]);
  });

  it("removes an existing link before symlinking", async () => {
    const { rm, symlink } = await import("node:fs/promises");
    const { PLUGINS_DIR } = await import("../paths.js");

    await linkPluginSharedPackages();

    expect(rm).toHaveBeenCalledWith(`${PLUGINS_DIR}/node_modules/zod`, {
      recursive: true,
      force: true,
    });
    expect(vi.mocked(rm).mock.invocationCallOrder[0]).toBeLessThan(
      vi.mocked(symlink).mock.invocationCallOrder[0],
    );
  });
});
