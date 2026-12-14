import asyncio
import json
import os
import shlex
import tempfile
import time
from pathlib import Path

from benchmarks.frontierharness.agents.best_agent import BestAgent, PROVIDER_CONFIG_PATH

# One bundle serves every arm, so an arm selects its behavior through the environment its runner
# wrapper exports. arms.json is the single declaration: the cap an arm declares there is also what
# report.py expects to see in the ledger.
ARMS = json.loads(Path(__file__).with_name("arms.json").read_text())
DEFAULT_OUTPUT_CAP = ARMS["short"]["output_cap"]
NATIVE_TOOLS = ("subagent", "code-mode", "current_time", "todowrite")

#: The CLI keeps its own 60,000 ms stop/cleanup reserve inside the budget it is given and refuses
#: a smaller value, so the wrapper passes the flag only above that floor.
MIN_ATTEMPT_MS = 60_001


def trial_task_key(name: str) -> str:
    """The part of a trial directory name that identifies the task.

    Harbor builds that directory as ``{short name[:32]}__{7 random}``, so the name is matched the
    way it was written rather than by substring: a task name that happens to prefix a longer one
    must not borrow the longer task's budget.
    """
    return name.rsplit("/", 1)[-1][:32].rstrip("_-")


def arm_instruction(profile: str) -> str | None:
    """The extra rule this arm declares on top of the pinned behavior text, if any.

    The pinned text is compiled into the native binary, so it cannot be replaced here. An arm that
    declares one more rule delivers it as its own instruction part, which is what the CLI's
    ``--system-prompt`` admits.
    """
    name = (ARMS.get(profile) or {}).get("append_instruction")
    if not name:
        return None
    return (Path(__file__).with_name(name)).read_text().strip()


def trial_task_name(trial_dir: Path) -> str | None:
    """The task a trial directory belongs to, as harbor recorded it in the job lock.

    For a dataset task the 32-character part of the directory name is the task's registry digest,
    not its human name, so the directory alone cannot say which task it is. The lock harbor writes
    before any trial starts maps that digest to the task path, whose parent is the task name.
    """
    lock = trial_dir.parent / "lock.json"
    if not lock.is_file():
        return None
    prefix = trial_dir.name.split("__", 1)[0]
    try:
        trials = json.loads(lock.read_text()).get("trials") or []
    except (OSError, ValueError, AttributeError):
        return None
    for trial in trials:
        if not isinstance(trial, dict):
            continue
        task = trial.get("task") or {}
        name = task.get("name") or ""
        if name[:32].rstrip("_-") != prefix:
            continue
        path = task.get("path")
        if path:
            return Path(path).parent.name
        return name.rsplit("/", 1)[-1]
    return None


def arm_environment(profile):
    arm = ARMS[profile]
    env = dict(arm.get("env") or {})
    if arm["output_cap"] != DEFAULT_OUTPUT_CAP:
        env["BEST_AGENT_BENCHMARK_OUTPUT_CAP"] = str(arm["output_cap"])
    return "".join(f"{key}={value} " for key, value in sorted(env.items()))


def native() -> bool:
    return os.environ.get("FH_RUNTIME") == "native"


def attempt_budgets() -> dict[str, int]:
    """The frozen per-task agent timeout, in milliseconds, keyed by task name.

    ``prepare-tasks.py`` reads it from the task definition it already downloaded; the trial tag is
    the only task identity this process has. A missing or malformed file means the run keeps the
    CLI's own defaults, exactly as before this flag existed.
    """
    root = os.environ.get("FH_ROOT")
    if not root:
        return {}
    path = Path(root) / "raw" / "budgets.json"
    if not path.is_file():
        return {}
    try:
        return {
            name: int(milliseconds)
            for name, milliseconds in json.loads(path.read_text()).items()
            if milliseconds
        }
    except (OSError, ValueError, TypeError):
        return {}


class Candidate(BestAgent):
    async def install(self, environment):
        if native():
            archive = Path(os.environ["FH_NATIVE_ARCHIVE"])
            proxy = Path(os.environ["FH_NATIVE_PROXY"])
            if not archive.is_file() or not proxy.is_file():
                raise RuntimeError("The native benchmark archive or loopback proxy is missing")
            await environment.upload_file(str(archive), "/tmp/best-agent-native.tar.gz")
            await environment.upload_file(str(proxy), "/tmp/best-agent-loopback-proxy")
            await self.exec_as_root(environment, r"""set -eu
rm -rf /opt/best-agent
mkdir -p /opt/best-agent/native
tar -xzf /tmp/best-agent-native.tar.gz -C /opt/best-agent/native
binary=$(find /opt/best-agent/native -type f -path '*/bin/best-agent' -print -quit)
test -n "$binary"
ln -sfn "$binary" /usr/local/bin/best-agent
mkdir -p /opt/best-agent/bin
install -m 0755 /tmp/best-agent-loopback-proxy /opt/best-agent/bin/loopback-proxy
best-agent --version
""")
            return
        arm_env = arm_environment(os.environ["FH_PROFILE"])
        if arm_env:
            arm_env = "env " + arm_env
        await self.exec_as_root(environment, r"""set -eu
cat > /usr/local/bin/best-agent <<'SH'
#!/bin/sh
PATH="/opt/best-agent/bin:$PATH"
export PATH
if [ "$1" = run ]; then
  shift
  exec """ + arm_env + r"""/opt/best-agent/bin/best-agent run --process-close-policy release "$@"
fi
exec /opt/best-agent/bin/best-agent "$@"
SH
chmod 0755 /usr/local/bin/best-agent
best-agent --version
""")

    async def _native_route(self, environment):
        route = await self.exec_as_agent(environment, r"""bash -c '
h=$(awk '"'"'$2 == "00000000" { print $3; exit }'"'"' /proc/net/route)
test ${#h} -eq 8
printf "%d.%d.%d.%d\n" 0x${h:6:2} 0x${h:4:2} 0x${h:2:2} 0x${h:0:2}
'""")
        return route.stdout.strip()

    async def _upload_provider_config(self, environment, provider, model_id):
        if native():
            tag = self.logs_dir.parent.name
            self._native_gateway = await self._native_route(environment)
            self._base_url_override = f"http://127.0.0.1:18080/{tag}/v1"
            config = {
                "kind": "openai",
                "model": model_id,
                "baseURL": self._base_url_override,
                "apiKey": self._resolve_api_key(provider),
                "compatibilityMode": "compatible",
                "reasoningEffort": self._effort,
                "maxOutputTokens": ARMS[os.environ["FH_PROFILE"]]["output_cap"],
            }
            handle = tempfile.NamedTemporaryFile(
                "w", suffix=".json", prefix="best-agent-provider-", delete=False
            )
            try:
                json.dump(config, handle)
                handle.close()
                await environment.upload_file(handle.name, PROVIDER_CONFIG_PATH)
            finally:
                Path(handle.name).unlink(missing_ok=True)
            await self.exec_as_root(
                environment,
                command=(
                    f'chown "$(stat -c %u:%g "$(pwd)")" {PROVIDER_CONFIG_PATH}; '
                    f"chmod 600 {PROVIDER_CONFIG_PATH}"
                ),
            )
            return
        route = await self.exec_as_agent(environment, r"""/opt/best-agent/bin/node -e '
const fs=require("node:fs");
const row=fs.readFileSync("/proc/net/route","utf8").split("\n")
  .map(line=>line.trim().split(/\s+/)).find(fields=>fields[1]==="00000000");
if(!row) process.exit(2);
console.log(Array.from(Buffer.from(row[2],"hex")).reverse().join("."));
'""")
        tag = self.logs_dir.parent.name
        self._base_url_override = f"http://{route.stdout.strip()}:{os.environ['FH_PORT']}/{tag}/v1"
        return await super()._upload_provider_config(environment, provider, model_id)

    async def run(self, instruction, environment, context):
        # The attempt budget is projected from `agent.run` entry, so setup this adapter performs
        # before it launches the CLI is charged to the attempt rather than hidden from it.
        self._agent_started = time.monotonic()
        # The base run() renders the prompt template through its own decorator, so only the native
        # path renders here. Rendering twice would substitute an already-substituted prompt.
        try:
            if native():
                await self._run_native(self.render_instruction(instruction), environment, context)
            else:
                await super().run(instruction, environment, context)
        except asyncio.CancelledError:
            tag = self.logs_dir.parent.name
            (Path(os.environ["FH_AB_DIR"]) / "cutoff" / tag).touch()
            raise

    def _attempt_remaining_ms(self) -> int | None:
        """What is left of this task's agent budget, or None when the selection supplies none."""
        budgets = attempt_budgets()
        if not budgets:
            return None
        names = {
            trial_task_key(name): milliseconds for name, milliseconds in budgets.items()
        }
        trial_dir = self.logs_dir.parent
        identity = trial_task_name(trial_dir)
        if identity is not None:
            # The task is known exactly, so a selection without its budget means this trial was
            # not part of that selection and must not borrow another task's time.
            budget = names.get(trial_task_key(identity))
        else:
            tag = trial_dir.name
            budget = next(
                (
                    names[name]
                    for name in sorted(names, key=len, reverse=True)
                    if name and (tag == name or tag.startswith(name + "__"))
                ),
                None,
            )
            if budget is None and len(names) == 1:
                budget = next(iter(names.values()))
        if budget is None:
            return None
        remaining = budget - int((time.monotonic() - self._agent_started) * 1000)
        return remaining if remaining > MIN_ATTEMPT_MS else None

    async def _run_native(self, instruction, environment, context) -> None:
        provider, model_id = self._split_model_name()
        await self._upload_provider_config(environment, provider, model_id)
        workspace = (await self.exec_as_agent(environment, command="pwd")).stdout.strip()
        flags = [
            "--workspace", workspace,
            "--workspace-backend", "plain",
            "--workspace-authorization", "unrestricted",
            "--command-policy", "path",
            "--process-isolation", "host",
            "--workspace-grant", "read",
            "--workspace-grant", "write",
            "--workspace-grant", "exec",
            "--exec-shell", "/bin/sh",
            "--process-close-policy", "release",
            "--attempt-evidence", "/logs/agent/best-agent-evidence.jsonl",
            "--new", "/logs/agent/best-agent-runtime",
        ]
        remaining = self._attempt_remaining_ms()
        if remaining is not None:
            flags.extend(("--attempt-remaining-ms", str(remaining)))
        rule = arm_instruction(os.environ["FH_PROFILE"])
        if rule is not None:
            # The rule follows the pinned behavior text rather than replacing it, so the first
            # instruction the ledger records is unchanged and report.py keeps its assertion.
            flags.extend(("--system-prompt", rule))
        for tool in ARMS[os.environ["FH_PROFILE"]].get("native_tools", NATIVE_TOOLS):
            flags.extend(("--tool", tool))
        if not self._base_instructions:
            flags.append("--no-base-instructions")
        flags.append(instruction)
        command = "\n".join(
            [
                "set -e",
                "mkdir -p /logs/agent/best-agent-runtime",
                "cd " + shlex.quote(workspace),
                f"/opt/best-agent/bin/loopback-proxy 127.0.0.1:18080 {self._native_gateway}:{os.environ['FH_PORT']} > /logs/agent/loopback-proxy.log 2>&1 &",
                "proxy=$!",
                "trap 'kill $proxy 2>/dev/null || true' EXIT",
                'export BEST_AGENT_PROVIDER_CONFIG="' + PROVIDER_CONFIG_PATH + '"',
                'export BEST_AGENT_STORAGE_ROOT="/logs/agent/best-agent-runtime"',
                'export NO_COLOR="1"',
                'export CI="1"',
                "set +e",
                "/usr/local/bin/best-agent run "
                + " ".join(shlex.quote(flag) for flag in flags)
                + " > /logs/agent/best-agent-stdout.txt 2> /logs/agent/best-agent-stderr.txt",
                "status=$?",
                "kill $proxy 2>/dev/null || true",
                "set -e",
                'printf \'{"exitCode":%s}\\n\' "$status" > /logs/agent/best-agent-process-receipt.json',
                'exit "$status"',
            ]
        )
        await self.exec_as_agent(environment, command=command)

    def populate_context_post_run(self, context):
        if not native():
            return super().populate_context_post_run(context)
        ledger = Path(os.environ["FH_AB_DIR"]) / "transport.jsonl"
        tag = self.logs_dir.parent.name
        usage = []
        if ledger.is_file():
            with ledger.open() as f:
                for line in f:
                    try:
                        row = json.loads(line)
                    except json.JSONDecodeError:
                        continue
                    if row.get("tag") == tag and row.get("phase") == "finish" and row.get("usage"):
                        usage.append(row["usage"])
        if usage:
            context.n_input_tokens = sum(x.get("prompt_tokens", 0) for x in usage)
            context.n_cache_tokens = sum(
                (x.get("prompt_tokens_details") or {}).get(
                    "cached_tokens", x.get("prompt_cache_hit_tokens", 0)
                )
                for x in usage
            )
            context.n_output_tokens = sum(x.get("completion_tokens", 0) for x in usage)
