import { promisify } from "node:util";
import { execFile, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFileSync, mkdirSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

const repository = "Simon-He95/best-agent-releases";
const repositoryUrl = `git+https://github.com/${repository}.git`;
const registry = "https://registry.npmjs.org";
const targets = [
  "darwin-arm64",
  "darwin-x64",
  "linux-arm64-gnu",
  "linux-x64-gnu",
  "win32-arm64",
  "win32-x64",
];
export const windowsTargets = targets.filter((target) => target.startsWith("win32"));
export const rustReceipts = {
  "acceptance.json": "sourceAcceptanceSha256",
  "native-npm-acceptance.json": "npmAcceptanceSha256",
  "native-npm-replay.json": "npmReplaySha256",
};

function run(command, args) {
  const result = spawnSync(command, args, {
    encoding: "utf8",
    shell: process.platform === "win32" && command === "npm",
  });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`${command} failed: ${result.stderr || result.stdout}`);
  return result.stdout;
}

function api(endpoint) {
  return JSON.parse(run("gh", ["api", `repos/${repository}/${endpoint}`]));
}

function hash(file, algorithm = "sha256", encoding = "hex") {
  return createHash(algorithm).update(readFileSync(file)).digest(encoding);
}

export function isPublished(entry, version, npmTag) {
  const result = spawnSync(
    "npm",
    [
      "view",
      `${entry.name}@${version}`,
      "dist.integrity",
      "--json",
      "--prefer-online",
      `--registry=${registry}`,
    ],
    { encoding: "utf8", shell: process.platform === "win32" },
  );
  if (result.error) throw result.error;
  const response = JSON.parse(result.stdout || "{}");
  if (result.status !== 0) {
    if (response.error?.code === "E404") return false;
    throw new Error(`Registry preflight failed: ${entry.name}: ${result.stderr || result.stdout}`);
  }
  if (response !== `sha512-${hash(entry.file, "sha512", "base64")}`)
    throw new Error(`Registry already contains different bytes: ${entry.name}@${version}`);
  const currentTag = JSON.parse(
    run("npm", [
      "view",
      entry.name,
      `dist-tags.${npmTag}`,
      "--json",
      "--prefer-online",
      `--registry=${registry}`,
    ]) || "null",
  );
  if (currentTag !== version)
    throw new Error(
      `Existing ${entry.name}@${version} is not tagged ${npmTag}; update its dist-tag explicitly.`,
    );
  return true;
}

async function waitForRegistry(entries, version, npmTag, deadline) {
  let pending = entries.filter((entry) => !entry.exists);
  while (pending.length) {
    pending = pending.filter((entry) => !isPublished(entry, version, npmTag));
    if (!pending.length) return;
    if (Date.now() >= deadline)
      throw new Error(
        `npm publish-time scanning did not finish: ${pending.map(({ name }) => name).join(", ")}. Wait for registry visibility before retrying; do not change the tarballs.`,
      );
    console.log(
      `Waiting for npm publish-time scanning: ${pending.map(({ name }) => name).join(", ")}`,
    );
    await new Promise((resolve) => setTimeout(resolve, 15_000));
  }
}

function seaBuild(commit) {
  const runs = api(
    `actions/workflows/build.yml/runs?head_sha=${commit}&status=success&per_page=100`,
  ).workflow_runs;
  const build = runs.find(
    (run) =>
      run.head_sha === commit &&
      run.head_branch === "main" &&
      ["push", "workflow_dispatch"].includes(run.event) &&
      run.conclusion === "success",
  );
  if (!build) throw new Error("No successful trusted six-platform build for this release.");
  const jobs = api(`actions/runs/${build.id}/jobs?per_page=100`).jobs;
  if (
    !["prepare", "distribute"].every((name) =>
      jobs.some((job) => job.name === name && job.conclusion === "success"),
    ) ||
    !targets.every((target) =>
      jobs.some((job) => job.name.startsWith(`build (${target}, `) && job.conclusion === "success"),
    )
  )
    throw new Error("All six native build jobs and distribution must succeed.");
  return build;
}

export function rustBuild(request, readApi = api) {
  const { producerRunId, npmReplayRunId } = request;
  if (
    ![producerRunId, npmReplayRunId].every(
      (id) => typeof id === "string" && /^[1-9][0-9]{0,19}$/.test(id),
    ) ||
    producerRunId === npmReplayRunId ||
    !Object.values(rustReceipts).every((field) => /^[a-f0-9]{64}$/.test(request[field]))
  )
    throw new Error("Rust request must pin its producer, npm replay, and all acceptance digests.");
  for (const [id, requiredJobs] of [
    [producerRunId, ["prepare", ...targets.map((target) => `build (${target}, `)]],
    [
      npmReplayRunId,
      [
        "prepare",
        "stage-rust-npm",
        ...windowsTargets.map((target) => `replay-rust-npm (${target}, `),
      ],
    ],
  ]) {
    const run = readApi(`actions/runs/${id}`);
    if (
      String(run.id) !== id ||
      run.path !== ".github/workflows/native-read-helper.yml" ||
      run.head_branch !== "main" ||
      run.event !== "workflow_dispatch" ||
      run.status !== "completed" ||
      run.conclusion !== "success"
    )
      throw new Error(`Rust verification run ${id} is not a successful manual main run.`);
    const { jobs } = readApi(`actions/runs/${id}/jobs?per_page=100`);
    if (
      !requiredJobs.every((required) =>
        jobs.some(
          ({ name, conclusion }) =>
            conclusion === "success" &&
            (required.endsWith(", ") ? name.startsWith(required) : name === required),
        ),
      )
    )
      throw new Error(`Rust verification run ${id} lacks required platform acceptance.`);
  }
  return { id: producerRunId };
}

function checkSeaAcceptance(request, acceptance, files, archives) {
  const checks = [
    "nodeAbsent",
    "unusableNode",
    "nativeDependencySmoke",
    "interactiveTui",
    "cpuSupervisor",
  ];
  if (
    acceptance.version !== request.version ||
    acceptance.sourceSha !== request.sourceSha ||
    acceptance.npmPublished !== false ||
    !Array.isArray(acceptance.targets) ||
    JSON.stringify(acceptance.targets.map(({ target }) => target).sort()) !==
      JSON.stringify([...targets].sort()) ||
    !acceptance.targets.every(
      (entry) =>
        checks.every((check) => entry[check] === true) &&
        entry.standaloneSha256 === files.get(archives[targets.indexOf(entry.target)]),
    )
  )
    throw new Error("Release acceptance does not prove all six platforms passed for these bytes.");
}

export function checkRustAcceptance(request, acceptance, files, archives, packages, directory) {
  if (Object.entries(rustReceipts).some(([name, field]) => files.get(name) !== request[field]))
    throw new Error("Rust acceptance bytes differ from the release request.");
  if (
    acceptance.sourceSha !== request.sourceSha ||
    acceptance.version !== request.version ||
    acceptance.runId !== request.producerRunId ||
    !Array.isArray(acceptance.targets) ||
    acceptance.targets.length !== targets.length
  )
    throw new Error("Rust archive acceptance does not match the producer.");
  const legacy = acceptance.targets.every((row) => !Object.hasOwn(row, "installedVersion"));
  for (const [index, target] of targets.entries()) {
    const row = acceptance.targets.find((entry) => entry.target === target);
    const archive = archives[index];
    const terminal = target.startsWith("win32") ? "conpty" : "pty";
    const installed = legacy
      ? row?.terminalReplay === `${terminal}-markdown-reference` &&
        row?.shellReplay === `${terminal}-local-and-conversation-shell`
      : row?.installedVersion === request.version;
    if (
      row?.archive !== archive ||
      row.sha256 !== files.get(archive) ||
      row.installedWithoutNodeOnPath !== true ||
      !installed
    )
      throw new Error(`Rust archive acceptance is incomplete for ${target}.`);
  }
  const npm = JSON.parse(readFileSync(path.join(directory, "native-npm-acceptance.json"), "utf8"));
  if (
    npm.sourceSha !== request.sourceSha ||
    npm.version !== request.version ||
    npm.runId !== request.producerRunId ||
    npm.sourceAcceptanceSha256 !== request.sourceAcceptanceSha256 ||
    !Array.isArray(npm.packages) ||
    npm.packages.length !== packages.length
  )
    throw new Error("Rust npm acceptance does not match the accepted archives.");
  for (const entry of packages) {
    const row = npm.packages.find(({ name }) => name === entry.name);
    if (row?.file !== entry.file || row.sha256 !== files.get(entry.file))
      throw new Error(`Rust npm acceptance does not match ${entry.name}.`);
  }
  for (const archive of archives)
    if (
      readFileSync(path.join(directory, `${archive}.sha256`), "utf8") !==
      `${files.get(archive)}  ${archive}\n`
    )
      throw new Error(`Rust archive checksum sidecar does not match ${archive}.`);

  const replay = JSON.parse(readFileSync(path.join(directory, "native-npm-replay.json"), "utf8"));
  if (
    replay.version !== request.version ||
    replay.sourceSha !== request.sourceSha ||
    replay.producerRunId !== request.producerRunId ||
    replay.npmReplayRunId !== request.npmReplayRunId ||
    replay.npmAcceptanceSha256 !== request.npmAcceptanceSha256 ||
    !Array.isArray(replay.targets) ||
    replay.targets.length !== windowsTargets.length
  )
    throw new Error("Rust npm replay does not match the staged packages.");

  const launcher = npm.packages.find(({ name }) => name === "@best-agent/cli");
  const aliasChecks = [
    "best-agent:cmd.exe",
    "best-agent:powershell.exe",
    "b8:cmd.exe",
    "b8:powershell.exe",
  ].sort();
  for (const target of windowsTargets) {
    const packageRow = npm.packages.find(({ name }) => name === `@best-agent/cli-${target}`);
    const row = replay.targets.find((entry) => entry.target === target);
    if (
      !row ||
      packageRow.target !== target ||
      !/^[a-f0-9]{64}$/.test(packageRow.binarySha256) ||
      row.binarySha256 !== packageRow.binarySha256 ||
      row.platformPackageSha256 !== packageRow.sha256 ||
      row.launcherPackageSha256 !== launcher.sha256 ||
      !Array.isArray(row.aliases) ||
      JSON.stringify([...row.aliases].sort()) !== JSON.stringify(aliasChecks)
    )
      throw new Error(`Rust npm replay is incomplete for ${target}.`);
    if (legacy && (
      row.terminal !== "ConPTY" || row.exitCode !== 0 || row.consoleClosedAfterNativeExit !== true ||
      row.referenceDefinitionStayedHidden !== true || row.pastePreviewVerified !== true ||
      row.localShellVerified !== true || row.conversationShellDeliveredOnce !== true
    )) throw new Error(`Legacy Rust npm replay is incomplete for ${target}.`);
  }
}

export function releaseAssets(version, rust) {
  const archives = targets.map(
    (target) =>
      `best-agent-${rust ? "native-" : ""}${version}-${target}.${target.startsWith("win32") ? "zip" : "tar.gz"}`,
  );
  const packages = [...targets.map((target) => `cli-${target}`), "cli"].map((name) => ({
    name: `@best-agent/${name}`,
    file: `best-agent-${name}-${version}.tgz`,
  }));
  const checkedFiles = [
    ...archives,
    ...packages.map(({ file }) => file),
    ...(rust ? Object.keys(rustReceipts) : ["acceptance.json"]),
  ];
  const expectedAssets = [
    ...checkedFiles,
    ...archives.map((file) => `${file}.sha256`),
    "SHA256SUMS",
  ].sort();
  return { archives, packages, checkedFiles, expectedAssets };
}

export function readReleaseAssets(directory, request, rust, remoteAssets) {
  const { archives, packages, checkedFiles, expectedAssets } = releaseAssets(request.version, rust);
  if (JSON.stringify(readdirSync(directory).sort()) !== JSON.stringify(expectedAssets))
    throw new Error("Release asset set does not match a complete six-platform distribution.");
  const files = new Map(expectedAssets.map((name) => [name, hash(path.join(directory, name))]));
  if (remoteAssets) {
    for (const { name, digest } of remoteAssets)
      if (digest !== `sha256:${files.get(name)}`)
        throw new Error(`GitHub asset digest mismatch: ${name}`);
  }
  const expectedSums = checkedFiles.map((file) => `${files.get(file)}  ${file}`);
  const actualSums = readFileSync(path.join(directory, "SHA256SUMS"), "utf8").trim().split("\n");
  if (JSON.stringify(actualSums.sort()) !== JSON.stringify(expectedSums.sort()))
    throw new Error("Release checksum manifest does not match downloaded files.");
  const acceptance = JSON.parse(readFileSync(path.join(directory, "acceptance.json"), "utf8"));
  if (rust) checkRustAcceptance(request, acceptance, files, archives, packages, directory);
  else checkSeaAcceptance(request, acceptance, files, archives);

  // Validate every package before the first registry write, including the launcher published last.
  for (const entry of packages) {
    entry.file = path.join(directory, entry.file);
    const manifest = JSON.parse(run("tar", ["-xOf", entry.file, "package/package.json"]));
    if (
      manifest.name !== entry.name ||
      manifest.version !== request.version ||
      manifest.private === true ||
      manifest.repository?.type !== "git" ||
      manifest.repository?.url !== repositoryUrl
    )
      throw new Error(`Package identity or OIDC repository mismatch: ${entry.name}`);
    if (
      entry.name === "@best-agent/cli" &&
      JSON.stringify(Object.entries(manifest.optionalDependencies || {}).sort()) !==
        JSON.stringify(
          targets.map((target) => [`@best-agent/cli-${target}`, request.version]).sort(),
        )
    )
      throw new Error("Launcher must depend on all six exact platform versions.");
  }
  return { files, packages };
}

async function main() {
  if (
    process.env.GITHUB_REPOSITORY !== repository ||
    process.env.GITHUB_REF !== "refs/heads/main" ||
    process.env.GITHUB_EVENT_NAME !== "workflow_dispatch"
  )
    throw new Error("npm publication requires a manual run on the distribution repository's main.");
  const tag = process.env.RELEASE_TAG;
  if (!/^cli-v\d+\.\d+\.\d+(?:-[a-zA-Z0-9.-]+)?-[a-f0-9]{12}$/.test(tag || ""))
    throw new Error("Invalid release tag.");
  const npmTag = process.env.NPM_TAG;
  if (!["beta", "latest"].includes(npmTag)) throw new Error("Invalid npm tag.");
  if (!["true", "false"].includes(process.env.PUBLISH_DRY_RUN))
    throw new Error("PUBLISH_DRY_RUN must explicitly be true or false.");
  const dryRun = process.env.PUBLISH_DRY_RUN === "true";
  const runtime = process.env.RELEASE_RUNTIME ?? "rust";
  if (!["sea", "rust"].includes(runtime)) throw new Error("Invalid release runtime.");
  const rust = runtime === "rust";
  const release = api(`releases/tags/${tag}`);
  if (release.draft || release.tag_name !== tag) throw new Error("Release is not published.");
  const commit = api(`commits/${tag}`).sha;
  const requestFile = api(
    `contents/${rust ? "rust-release-request.json" : "build-request.json"}?ref=${commit}`,
  );
  const request = JSON.parse(Buffer.from(requestFile.content, "base64").toString("utf8"));
  if (
    request.sourceRepository !== "Simon-He95/best-agent" ||
    !/^[a-f0-9]{40}$/.test(request.sourceSha || "") ||
    tag !== `cli-v${request.version}-${request.sourceSha.slice(0, 12)}`
  )
    throw new Error("Release does not match its source build request.");
  if (npmTag === "latest" && request.version.includes("-"))
    throw new Error("A prerelease version cannot be published as latest.");

  const build = rust ? rustBuild(request) : seaBuild(commit);
  const { expectedAssets } = releaseAssets(request.version, rust);
  if (
    JSON.stringify(release.assets.map(({ name }) => name).sort()) !== JSON.stringify(expectedAssets)
  )
    throw new Error("Release asset set does not match a complete six-platform distribution.");

  const directory = path.resolve("npm-release", tag);
  mkdirSync(directory, { recursive: true });
  run("gh", ["release", "download", tag, "--repo", repository, "--dir", directory]);
  const { packages } = readReleaseAssets(directory, request, rust, release.assets);

  // A failed multi-package publish may be resumed only with byte-identical registry versions.
  for (const entry of packages) entry.exists = isPublished(entry, request.version, npmTag);
  const deadline = Date.now() + 45 * 60_000;
  const npm = promisify(execFile);
  async function publish(entry) {
    if (entry.exists) {
      console.log(`Already published with matching integrity: ${entry.name}@${request.version}`);
      return;
    }
    console.log(`${dryRun ? "Preview" : "Publish"}: ${entry.name}@${request.version}`);
    const args = [
      "publish",
      entry.file,
      `--registry=${registry}`,
      "--access=public",
      `--tag=${npmTag}`,
      "--ignore-scripts",
    ];
    if (dryRun) args.push("--dry-run");
    try {
      const { stdout } = await npm("npm", args, { encoding: "utf8" });
      console.log(stdout);
    } catch (result) {
      if (
        !dryRun &&
        result.stderr.includes("npm error code E409") &&
        result.stderr.includes(`Cannot publish over previously staged version "${request.version}"`)
      )
        console.log(
          `npm already accepted ${entry.name}@${request.version}; awaiting scanning and integrity verification.`,
        );
      else throw result;
    }
  }
  const platforms = packages.slice(0, targets.length);
  await Promise.all(platforms.map(publish));
  if (!dryRun) await waitForRegistry(platforms, request.version, npmTag, deadline);
  await publish(packages.at(-1));
  if (!dryRun) await waitForRegistry(packages.slice(-1), request.version, npmTag, deadline);
  const summary = `${dryRun ? "Previewed" : "Published"} seven npm packages for ${tag} (${npmTag}). Build: https://github.com/${repository}/actions/runs/${build.id}\n`;
  console.log(summary);
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, summary);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
