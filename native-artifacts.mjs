import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync, rmSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

const platforms = [
  "darwin-arm64",
  "darwin-x64",
  "linux-arm64-gnu",
  "linux-x64-gnu",
  "win32-arm64",
  "win32-x64",
];

export function selectArtifacts(run, jobs, artifacts, assets) {
  assert.equal(run.path, ".github/workflows/native-read-helper.yml");
  assert.equal(run.event, "workflow_dispatch");
  assert.equal(run.head_branch, "main");
  const requested = new Map();
  for (const asset of assets) {
    const npm = /^rust-npm-(win32-arm64|win32-x64|stage)\.(log|receipt)\.enc$/.exec(asset);
    const native = /^(?:rust-)?([a-z0-9-]+)\.(log|metadata|archive)\.enc$/.exec(asset);
    const target = npm?.[1] ?? native?.[1];
    assert(npm || platforms.includes(target), "Invalid diagnostic asset");
    const bundle = npm ? `rust-npm-verification-${target}` : `rust-verification-${target}`;
    const job = npm
      ? target === "stage"
        ? "stage-rust-npm"
        : `replay-rust-npm (${target}, `
      : `build (${target}, `;
    if (!requested.has(bundle)) requested.set(bundle, { job, files: new Set() });
    requested.get(bundle).files.add(asset);
  }
  assert(requested.size > 0);
  return Array.from(requested, ([name, { job, files }]) => {
    // GitHub retains successful jobs from earlier attempts on a failed-only rerun.
    // The current run_attempt and artifact ID order cannot identify those uploads.
    const matches = jobs.filter((j) => j.name.startsWith(job) && j.run_id === run.id);
    assert.equal(matches.length, 1, `Missing or ambiguous job for ${name}`);
    const [producer] = matches;
    if ([...files].some((file) => !file.endsWith(".log.enc"))) {
      assert.equal(run.status, "completed");
      assert.equal(run.conclusion, "success");
      assert.equal(producer.status, "completed");
      assert.equal(producer.conclusion, "success", `Unsuccessful job for ${name}`);
    }
    const candidates = artifacts.filter(
      (a) =>
        a.name === name &&
        a.workflow_run?.id === run.id &&
        a.workflow_run.head_sha === run.head_sha &&
        a.expired === false &&
        Date.parse(a.created_at) >= Date.parse(producer.started_at) &&
        (producer.completed_at == null ||
          Date.parse(a.created_at) <= Date.parse(producer.completed_at)),
    );
    assert.equal(candidates.length, 1, `Missing or ambiguous artifact for ${name}`);
    const [artifact] = candidates;
    assert(Number.isSafeInteger(artifact.id) && artifact.id > 0);
    console.log(`${name}: job ${producer.id}, artifact ${artifact.id}`);
    assert.match(artifact.digest, /^sha256:[a-f0-9]{64}$/);
    return { artifact, files };
  });
}

// The download action deduplicates by name even when given IDs. Fetch the
// immutable ZIP directly and extract only the requested encrypted members.
export function download({ artifact, files }, directory) {
  const zip = path.join(directory, artifact.id + ".zip");
  const bytes = execFileSync(
    "gh",
    [
      "api",
      "--allow-escape-sequences",
      `repos/Simon-He95/best-agent-releases/actions/artifacts/${artifact.id}/zip`,
    ],
    { maxBuffer: 512 * 1024 * 1024 },
  );
  assert.equal("sha256:" + createHash("sha256").update(bytes).digest("hex"), artifact.digest);
  writeFileSync(zip, bytes, { mode: 0o600, flag: "wx" });
  try {
    for (const file of files) {
      const data = execFileSync("unzip", ["-p", zip, file], { maxBuffer: 512 * 1024 * 1024 });
      writeFileSync(path.join(directory, file), data, { mode: 0o600, flag: "wx" });
    }
  } finally {
    rmSync(zip);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { RUN_ID, DIAGNOSTIC_ASSETS, RUNNER_TEMP } = process.env;
  assert.match(RUN_ID, /^[1-9][0-9]{0,19}$/);
  const endpoint = `repos/Simon-He95/best-agent-releases/actions/runs/${RUN_ID}`;
  const api = (...args) => JSON.parse(execFileSync("gh", ["api", ...args], { encoding: "utf8" }));
  const run = api(endpoint);
  assert.equal(String(run.id), RUN_ID);
  assert(Number.isSafeInteger(run.run_attempt) && run.run_attempt > 0);
  const { jobs } = api(endpoint + "/jobs?filter=latest&per_page=100");
  const pages = api(endpoint + "/artifacts?per_page=100", "--paginate", "--slurp");
  const assets =
    DIAGNOSTIC_ASSETS?.split(",") ??
    platforms.flatMap((p) => [`rust-${p}.archive.enc`, `rust-${p}.metadata.enc`]);
  const entries = selectArtifacts(
    run,
    jobs,
    pages.flatMap((page) => page.artifacts),
    assets,
  );
  const directory =
    DIAGNOSTIC_ASSETS === undefined
      ? path.join(RUNNER_TEMP, "native-producer", RUN_ID, String(run.run_attempt))
      : path.join(RUNNER_TEMP, "native-private-diagnostics");
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  for (const entry of entries) download(entry, directory);
  assert.equal(
    api(endpoint).run_attempt,
    run.run_attempt,
    "Run changed while downloading evidence",
  );
}
