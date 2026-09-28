// Scan built-in tools and tools registered by installed pi packages, without calling a model.
import { mkdtempSync, readFileSync, existsSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { loadSdk } from "./pi-sdk.mjs";
import { GLOBAL_AGENT_DIR } from "./providers.mjs";

/** Resolve a settings.json package source to its on-disk directory. */
export function resolvePackageSource(source) {
  if (path.isAbsolute(source)) return source;
  if (source.startsWith("npm:")) {
    const name = source.slice(4).replace(/@[^@/]+$/, (v) => (source.slice(4).startsWith("@") && !source.slice(5).includes("@") ? v : ""));
    return path.join(GLOBAL_AGENT_DIR, "npm/node_modules", name);
  }
  const url = source.replace(/^git:/, "").replace(/^https?:\/\//, "").replace(/^ssh:\/\/git@/, "").replace(/@[^@/]+$/, "");
  return path.join(GLOBAL_AGENT_DIR, "git", url.replace(/^git@([^:]+):/, "$1/"));
}

export function installedPackages() {
  const settings = JSON.parse(readFileSync(path.join(GLOBAL_AGENT_DIR, "settings.json"), "utf8"));
  return (settings.packages ?? []).map((p) => {
    const source = typeof p === "string" ? p : p.source;
    return { source, dir: resolvePackageSource(source) };
  });
}

const BUILTINS = new Set(["read", "bash", "powershell", "edit", "write", "grep", "find", "ls"]);

async function toolsFor(sdk, extensionPaths) {
  const cwd = mkdtempSync(path.join(os.tmpdir(), "pl-scan-"));
  const agentDir = mkdtempSync(path.join(os.tmpdir(), "pl-agent-"));
  const settingsManager = sdk.SettingsManager.inMemory({});
  const resourceLoader = new sdk.DefaultResourceLoader({
    cwd, agentDir, settingsManager,
    additionalExtensionPaths: extensionPaths,
    noSkills: true, noPromptTemplates: true, noThemes: true, noContextFiles: true,
  });
  await resourceLoader.reload();
  const { session, extensionsResult } = await sdk.createAgentSession({
    cwd, agentDir, resourceLoader, settingsManager,
    sessionManager: sdk.SessionManager.inMemory(cwd),
  });
  const tools = session.getAllTools().map((t) => ({
    name: t.name,
    description: (t.description ?? "").split("\n")[0].slice(0, 200),
    params: Object.keys(t.parameters?.properties ?? {}),
    source: t.sourceInfo?.source,
    // Exact extension entry file that registered the tool; loading it (not the package dir)
    // avoids pulling in the package's bundled skills and prompts.
    extPath: t.sourceInfo?.path,
    overridesBuiltin: t.sourceInfo?.source !== "builtin" && BUILTINS.has(t.name),
  }));
  session.dispose();
  return { tools, errors: extensionsResult.errors };
}

export async function scanCatalog({ extraDirs = [] } = {}) {
  const sdk = await loadSdk();
  const base = await toolsFor(sdk, []);
  const catalog = { generatedAt: new Date().toISOString(), builtin: base.tools, packages: [] };
  const targets = [
    ...installedPackages(),
    ...extraDirs.map((dir) => ({ source: dir, dir })),
  ];
  for (const { source, dir } of targets) {
    if (!existsSync(dir)) {
      catalog.packages.push({ source, dir, error: "not installed on disk" });
      continue;
    }
    try {
      const r = await toolsFor(sdk, [dir]);
      catalog.packages.push({
        source, dir,
        tools: r.tools.filter((t) => t.source !== "builtin"),
        errors: r.errors.map((e) => e.error.split("\n")[0]),
      });
    } catch (e) {
      catalog.packages.push({ source, dir, error: String(e.message).split("\n")[0] });
    }
  }
  return catalog;
}
