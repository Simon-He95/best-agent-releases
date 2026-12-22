import assert from "node:assert/strict";
import test from "node:test";
import { selectArtifacts } from "./native-artifacts.mjs";

const run = {
  id: 32,
  path: ".github/workflows/native-read-helper.yml",
  head_branch: "main",
  event: "workflow_dispatch",
  head_sha: "a".repeat(40),
  status: "completed",
  conclusion: "success",
};
const job = {
  id: 100,
  name: "build (linux-arm64-gnu, ubuntu-24.04-arm)",
  run_id: run.id,
  started_at: "2026-12-22T09:42:27Z",
  completed_at: "2026-12-22T09:56:45Z",
  status: "completed",
  conclusion: "success",
};
const artifact = {
  id: 101,
  name: "rust-verification-linux-arm64-gnu",
  workflow_run: run,
  created_at: "2026-12-22T09:56:41Z",
  digest: "sha256:" + "1".repeat(64),
  expired: false,
};
const files = ["rust-linux-arm64-gnu.metadata.enc", "rust-linux-arm64-gnu.archive.enc"];
const select = (artifacts, jobs = [job], producer = run) =>
  selectArtifacts(producer, jobs, artifacts, files);

test("a newer artifact ID from a failed attempt cannot shadow the successful upload", () => {
  const stale = { ...artifact, id: 105, created_at: "2026-12-22T09:36:17Z" };
  const [picked] = select([stale, artifact]);
  assert.equal(picked.artifact.id, 101);
  assert.deepEqual([...picked.files], files);
  assert.throws(() => select([stale]));
});

test("partial reruns can reuse a different target's successful job", () => {
  const old = {
    ...job,
    id: 12,
    name: "build (darwin-arm64, macos-15)",
    started_at: "2026-12-22T07:55:00Z",
    completed_at: "2026-12-22T08:18:00Z",
  };
  const mac = {
    ...artifact,
    id: 13,
    name: "rust-verification-darwin-arm64",
    created_at: "2026-12-22T08:17:00Z",
  };
  assert.deepEqual(
    selectArtifacts(
      run,
      [old, job],
      [mac, artifact],
      [...files, "rust-darwin-arm64.archive.enc"],
    ).map((x) => x.artifact.id),
    [101, 13],
  );
});

test("reject missing, ambiguous, expired and cross-run evidence", () => {
  for (const bad of [
    [],
    [artifact, artifact],
    [{ ...artifact, expired: true }],
    [{ ...artifact, digest: null }],
    [{ ...artifact, workflow_run: { ...run, id: 33 } }],
    [{ ...artifact, workflow_run: { ...run, head_sha: "other" } }],
  ])
    assert.throws(() => select(bad));
  for (const bad of [
    { conclusion: "failure" },
    { event: "push" },
    { head_branch: "test" },
    { path: "other" },
  ])
    assert.throws(() => select([artifact], [job], { ...run, ...bad }));
  assert.throws(() => select([artifact], [{ ...job, conclusion: "failure" }]));
});

test("failed jobs allow logs but never npm receipts or mixed evidence", () => {
  const win = {
    ...job,
    name: "replay-rust-npm (win32-arm64, windows-11-arm)",
    conclusion: "failure",
  };
  const bundle = { ...artifact, name: "rust-npm-verification-win32-arm64" };
  const read = (assets) =>
    selectArtifacts({ ...run, conclusion: "failure" }, [win], [bundle], assets);
  const log = "rust-npm-win32-arm64.log.enc";
  assert.equal(read([log])[0].artifact.id, 101);
  assert.throws(() => read(["rust-npm-win32-arm64.receipt.enc", log]));
});
