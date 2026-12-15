import { createHash } from "node:crypto";

export const digest = value => createHash("sha256").update(JSON.stringify(value)).digest("hex");

export function requestAudit(payload) {
  const messages = payload.messages ?? [];
  const system = messages.filter(m => m.role === "system" || m.role === "developer");
  const prompt = messages.filter(m => ["system", "developer", "user"].includes(m.role));
  return {
    system_count: system.length,
    prompt_digest: digest(prompt.map(m => [m.role, m.content])),
    forwarded_effort: payload.reasoning_effort,
    deadline: system.some(m => String(m.content).includes("Run deadline (UTC)")),
  };
}
