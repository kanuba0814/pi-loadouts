// Provider policy + isolated credential materialization.
import { readFileSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

const HERE = path.dirname(new URL(import.meta.url).pathname);
export const GLOBAL_AGENT_DIR = process.env.PL_GLOBAL_AGENT_DIR ?? path.join(os.homedir(), ".pi/agent");

export function loadPolicy() {
  return JSON.parse(readFileSync(path.join(HERE, "../config/providers.json"), "utf8"));
}

export function splitModel(spec) {
  // "provider/id[:thinking]" — ids may contain "/", thinking suffix is optional
  const m = /^([^/]+)\/(.+?)(?::(off|minimal|low|medium|high|xhigh|max))?$/.exec(spec ?? "");
  if (!m) throw new Error(`model must be provider/id[:thinking], got "${spec}"`);
  return { provider: m[1], id: m[2], thinking: m[3] };
}

/** Throws unless every requested provider may be used. explicit providers pass only when named. */
export function checkProviders(providers, policy = loadPolicy()) {
  for (const p of providers) {
    const rule = policy.providers[p]?.policy ?? "explicit";
    if (rule === "deny") throw new Error(`provider "${p}" is denied by config/providers.json`);
  }
}

/** Throws when the provider has restrictModels and the id is not one of its listed models. */
export function checkModel(provider, id, policy = loadPolicy()) {
  const p = policy.providers[provider];
  if (p?.restrictModels && !p.models?.[id]) {
    throw new Error(`model "${provider}/${id}" is not allowed; ${provider} permits only: ${Object.keys(p.models ?? {}).join(", ")}`);
  }
}

/** Write auth.json + models.json into agentDir containing only the given providers (and allowed models). */
export function materializeCredentials(agentDir, providers, policy = loadPolicy()) {
  const auth = JSON.parse(readFileSync(path.join(GLOBAL_AGENT_DIR, "auth.json"), "utf8"));
  const models = JSON.parse(readFileSync(path.join(GLOBAL_AGENT_DIR, "models.json"), "utf8"));
  const outAuth = {};
  const outProviders = {};
  for (const p of providers) {
    if (auth[p]) {
      if (auth[p].type === "oauth") throw new Error(`provider "${p}" uses OAuth; loadouts only copy API-key credentials`);
      outAuth[p] = auth[p];
    }
    const def = models.providers?.[p];
    if (!def) continue;
    const rule = policy.providers[p];
    // Restricted providers expose only allowed ids, so pi cannot fall back to a disallowed model.
    outProviders[p] = rule?.restrictModels
      ? { ...def, models: (def.models ?? []).filter((m) => rule.models?.[m.id]) }
      : def;
  }
  writeFileSync(path.join(agentDir, "auth.json"), JSON.stringify(outAuth, null, 2), { mode: 0o600 });
  writeFileSync(path.join(agentDir, "models.json"), JSON.stringify({ providers: outProviders }, null, 2), { mode: 0o600 });
}

export async function healthCheck(provider, policy = loadPolicy()) {
  const url = policy.providers[provider]?.healthCheck;
  if (!url) return { ok: true };
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(5000) });
    return { ok: res.ok, detail: `HTTP ${res.status}` };
  } catch (e) {
    return { ok: false, detail: String(e.cause?.code ?? e.message) };
  }
}
