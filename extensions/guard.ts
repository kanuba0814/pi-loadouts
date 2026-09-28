// Harness-enforced guard, always loaded by `pl run`. Not a sandbox: it closes the gap left by
// running pi without the user's global permission packages.
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { appendFileSync } from "node:fs";
import path from "node:path";

const maxToolCalls = Number(process.env.PL_MAX_TOOL_CALLS ?? "0");
const writeScope = process.env.PL_WRITE_SCOPE ?? "cwd-only"; // cwd-only | none | any
const guardLog = process.env.PL_GUARD_LOG;
// Out-of-band record of every block so `pl` never infers blocks from model-visible text.
function blocked(kind: string, tool: string, reason: string, terminate = false) {
  if (guardLog) appendFileSync(guardLog, JSON.stringify({ kind, tool, reason, at: Date.now() }) + "\n");
  return terminate ? { block: true, reason, terminate: true } : { block: true, reason };
}
const DANGEROUS_BASH = [
  /\bgit\s+push\b/, /\bgit\s+reset\s+--hard\b/, /\bgit\s+clean\s+-[a-z]*f/, /\brm\s+-[a-z]*r[a-z]*f?\s+(\/|~|\$HOME)(\s|$)/,
  /\bsudo\b/, /\bsystemctl\s+(start|stop|restart|enable|disable)\b/,
];

export default function (pi: ExtensionAPI) {
  let calls = 0;
  pi.on("tool_call", async (event, ctx) => {
    calls++;
    if (maxToolCalls > 0 && calls > maxToolCalls) {
      return blocked("budget", event.toolName, `pl budget: tool call limit ${maxToolCalls} reached; stop and report`, true);
    }
    const input = event.input as Record<string, unknown>;
    if (event.toolName === "write" || event.toolName === "edit") {
      if (writeScope === "none") return blocked("write", event.toolName, "pl guard: this loadout is read-only");
      if (writeScope === "cwd-only") {
        const target = path.resolve(ctx.cwd, String(input.path ?? ""));
        const rel = path.relative(ctx.cwd, target);
        if (rel.startsWith("..") || path.isAbsolute(rel)) {
          return blocked("write", event.toolName, `pl guard: write outside cwd blocked (${target})`);
        }
      }
    }
    if (event.toolName === "bash" && typeof input.command === "string") {
      const hit = DANGEROUS_BASH.find((re) => re.test(input.command as string));
      if (hit) return blocked("bash", event.toolName, `pl guard: command blocked by ${hit}`);
    }
  });
}
