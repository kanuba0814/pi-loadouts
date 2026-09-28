// Loaded only by `pl doctor`, as the last extension. Dumps what pi actually assembled for this
// invocation, then exits before any provider request is made.
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { writeFileSync } from "node:fs";

export default function (pi: ExtensionAPI) {
  pi.on("before_agent_start", async (event, ctx) => {
    const out = process.env.PL_DOCTOR_OUT;
    if (!out) return;
    const o = event.systemPromptOptions;
    writeFileSync(out, JSON.stringify({
      activeTools: pi.getActiveTools(),
      allTools: pi.getAllTools().map((t) => ({ name: t.name, source: t.sourceInfo?.source, path: t.sourceInfo?.path })),
      selectedTools: o.selectedTools,
      contextFiles: (o.contextFiles ?? []).map((f) => ({ path: f.path, chars: f.content.length })),
      skills: (o.skills ?? []).map((s) => ({ name: s.name, filePath: s.filePath })),
      commands: pi.getCommands().map((c) => ({ name: c.name, source: c.source })),
      model: ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : null,
      thinking: pi.getThinkingLevel(),
      systemPromptChars: event.systemPrompt.length,
      toolSchemaChars: pi.getAllTools().filter((t) => pi.getActiveTools().includes(t.name))
        .reduce((n, t) => n + JSON.stringify({ name: t.name, description: t.description, parameters: t.parameters }).length, 0),
      systemPrompt: event.systemPrompt,
    }, null, 2));
    process.exit(0);
  });
}
