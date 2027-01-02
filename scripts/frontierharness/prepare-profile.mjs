import { copyFileSync, readFileSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const folder = dirname(fileURLToPath(import.meta.url));
const profile = process.env.FH_PROFILE;
// arms.json declares what every arm changes; this script only realizes the instruction part of it.
const arms = JSON.parse(readFileSync(join(folder, "arms.json"), "utf8"));
const arm = arms[profile];
if (!arm) throw new Error("Unknown profile");
const instructionFile = arm.instruction;

// short.txt is the instruction compiled into the bundle. A different arm rewrites that one string,
// so the delivered system message is the arm's instruction and nothing else changes.
const pinned = readFileSync(join(folder, "short.txt"), "utf8").trim();
const instruction = readFileSync(join(folder, instructionFile), "utf8").trim();
// An arm may add one rule on top of the pinned behavior text instead of replacing it. The native
// binary delivers that as its own instruction part, so the pinned text stays the first instruction
// and the rule follows it.
const appended = arm.append_instruction
  ? readFileSync(join(folder, arm.append_instruction), "utf8").trim()
  : null;

if (process.env.FH_RUNTIME === "native") {
  // The native binary compiles the pinned short instruction into its headless entry. The arm
  // changes only metadata here; the candidate archive is the immutable runtime being measured.
  writeFileSync(join(process.env.FH_ROOT, "report/profile.json"), JSON.stringify({
    profile,
    source_sha: process.env.SOURCE_SHA,
    output_cap: arm.output_cap,
    prompt_sha256: arm.prompt_sha256 ?? createHash("sha256").update(JSON.stringify(instruction)).digest("hex"),
    ...(appended
      ? { append_instruction_sha256: createHash("sha256").update(JSON.stringify(appended)).digest("hex") }
      : {}),
    runtime: "native",
    tool_count: arm.tool_count ?? 25,
    binary_sha256: process.env.FH_NATIVE_SHA256 || "",
  }));
  process.exit(0);
}
const path = join(process.env.FH_ROOT, "runtime/lib/node_modules/@best-agent/cli/dist/index.js");
if (appended) {
  // The bundle path rewrites the one pinned string; it has nowhere to put a second instruction, so
  // an arm that declares one is refused rather than measured with the rule silently missing.
  throw new Error("append_instruction is only realized by the native runtime");
}
// Both arms restore the same runner-side copy before substituting their instruction. The copy
// stays outside the runtime directory mounted in the task.
copyFileSync(join(process.env.FH_ROOT, "pristine-index.js"), path);
const original = readFileSync(path, "utf8");
const pinnedJson = JSON.stringify(pinned);
if (original.split(pinnedJson).length !== 2) throw new Error("Expected one pinned behavior instruction");
const bundle = instruction === pinned ? original : original.replace(pinnedJson, JSON.stringify(instruction));
if (bundle.split(JSON.stringify(instruction)).length !== 2) throw new Error("Expected one delivered instruction");
if (bundle !== original) writeFileSync(path, bundle);
writeFileSync(join(process.env.FH_ROOT, "raw/runtime-index.js"), bundle);
writeFileSync(join(process.env.FH_ROOT, "report/profile.json"), JSON.stringify({
  profile,
  source_sha: process.env.SOURCE_SHA,
  output_cap: arm.output_cap,
  prompt_sha256: arm.prompt_sha256 ?? createHash("sha256").update(JSON.stringify(instruction)).digest("hex"),
  bundle_sha256: createHash("sha256").update(bundle).digest("hex"),
}));
