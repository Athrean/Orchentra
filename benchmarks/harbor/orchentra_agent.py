"""Harbor adapter that installs and runs Orchentra in a task container.

PYTHONPATH=benchmarks/harbor harbor run -d terminal-bench@2.0 \
    --agent orchentra_agent:OrchentraAgent -m openai/gpt-5.5
"""

import atexit
import contextlib
import functools
import json
import logging
import re
import shlex
import shutil
import subprocess
import tarfile
import tempfile
import time
import traceback
from collections.abc import Iterator
from dataclasses import dataclass
from pathlib import Path, PurePosixPath
from typing import Annotated, Any, Literal, override
from urllib.parse import unquote, urlsplit

from harbor.agents.capabilities import AgentCapabilities
from harbor.agents.installed.base import BaseInstalledAgent, with_prompt_template
from harbor.agents.options import Cli, Env, InstalledAgentOptions
from harbor.environments.base import BaseEnvironment
from harbor.models.agent.context import AgentContext
from harbor.models.trajectories import (
    Agent,
    FinalMetrics,
    Metrics,
    Observation,
    ObservationResult,
    Step,
    ToolCall,
    Trajectory,
)
from harbor.utils.trajectory_utils import format_trajectory_json
from pydantic import Field, model_validator

PACKAGE = "@athreanlab/orchentra"
BUN_VERSION = "1.3.14"
INSTALL_DIR = PurePosixPath("/installed-agent")
RUNTIME_DIR = PurePosixPath("/tmp/orchentra-harbor")
CREDENTIALS_PATH = '"${XDG_CONFIG_HOME:-$HOME/.config}/orchentra/credentials.json"'
# Trace events whose text arrives in pieces, and the field that holds each piece.
DELTA_FIELDS = {"text": "delta", "reasoning": "delta", "tool_args_delta": "partialJson"}


@dataclass(frozen=True)
class Provider:
    # Orchentra picks the provider from the model id, so an id that does not match would go elsewhere.
    model_pattern: str
    key_envs: tuple[str, ...]
    base_url_env: str | None = None


PROVIDERS = {
    "anthropic": Provider(r"claude", ("ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "CLAUDE_CODE_OAUTH_TOKEN")),
    "openai": Provider(r"gpt", ("OPENAI_API_KEY",), "OPENAI_BASE_URL"),
    "gemini": Provider(r"gemini", ("GEMINI_API_KEY", "GOOGLE_API_KEY", "GEMINI_OAUTH_TOKEN"), "GEMINI_BASE_URL"),
    "xai": Provider(r"grok", ("XAI_API_KEY",), "XAI_BASE_URL"),
    "dashscope": Provider(r"qwen", ("DASHSCOPE_API_KEY",), "DASHSCOPE_BASE_URL"),
}


def resolve_model(name: str | None) -> tuple[str, str]:
    """Split a Harbor `provider/model` name into Orchentra's provider and bare model id.

    Orchentra reads a prefix such as `openai/` as an OpenRouter id, so the prefix must not reach it.
    """
    prefix, _, model = (name or "").rpartition("/")
    prefix = "gemini" if prefix == "google" else prefix
    for provider, spec in PROVIDERS.items():
        if prefix in ("", provider) and re.match(spec.model_pattern, model, re.IGNORECASE):
            return provider, model
    raise ValueError(f"Orchentra cannot run model {name!r}. Use <provider>/<model> with one of: {', '.join(PROVIDERS)}")


def is_orchentra_manifest(data: bytes) -> bool:
    try:
        manifest = json.loads(data)
    except ValueError:
        return False
    return isinstance(manifest, dict) and manifest.get("name") == PACKAGE


def check_tarball(path: Path) -> None:
    """The file is copied into the task container, so it must not be anything but an Orchentra package."""
    if path.name.endswith((".tgz", ".tar.gz")):
        errors = (OSError, EOFError, tarfile.TarError, KeyError)
        with contextlib.suppress(*errors), tarfile.open(path, "r:gz") as archive:
            manifest = archive.extractfile("package/package.json")
            if manifest and is_orchentra_manifest(manifest.read()):
                return
    raise ValueError(f"{path} is not an Orchentra checkout or a .tgz package")


@functools.lru_cache
def pack_checkout(checkout: Path) -> tuple[Path, str]:
    """Build an npm tarball from a checkout. Returns it with the commit it came from.

    Cached so that every trial in a job runs the same build. Blocking is deliberate: concurrent
    trials would otherwise build into the same dist directory.
    """
    package = checkout / "apps" / "cli"
    manifest = package / "package.json"
    if not manifest.is_file() or not is_orchentra_manifest(manifest.read_bytes()):
        raise ValueError(f"{checkout} is not an Orchentra checkout or a .tgz package")
    output = Path(tempfile.mkdtemp(prefix="orchentra-harbor-"))
    atexit.register(shutil.rmtree, output, ignore_errors=True)
    build = subprocess.run(
        ["bun", "pm", "pack", "--destination", str(output)], cwd=package, capture_output=True, text=True
    )
    if build.returncode != 0:
        raise RuntimeError(f"Packing {checkout} failed. Run `bun install` there first.\n{build.stderr[-2000:]}")
    commit = subprocess.run(
        ["git", "describe", "--always", "--dirty", "--exclude", "*"], cwd=checkout, capture_output=True, text=True
    )
    return next(output.glob("*.tgz")), commit.stdout.strip()


class OrchentraOptions(InstalledAgentOptions):
    execution_profile: Annotated[Literal["direct", "rlm", "minimal"] | None, Cli("--execution-profile")] = Field(
        default="minimal", description="Orchentra execution profile. Null omits the flag."
    )
    permission_mode: Annotated[Literal["read-only", "workspace-write", "full-access"], Cli("--permission-mode")] = (
        Field(default="full-access", description="Nobody can approve a command during a trial.")
    )
    local_dir: Annotated[str | None, Env("ORCHENTRA_LOCAL_DIR", fallback="ORCHENTRA_LOCAL_DIR")] = Field(
        default=None, description="Orchentra checkout or .tgz package to install instead of the npm release."
    )
    credentials_file: Annotated[
        str | None, Env("ORCHENTRA_CREDENTIALS_FILE", fallback="ORCHENTRA_CREDENTIALS_FILE")
    ] = Field(default=None, description="Saved Orchentra logins to use instead of an API key.")

    @model_validator(mode="after")
    def check_source(self) -> "OrchentraOptions":
        if self.version and self.local_dir:
            raise ValueError("version selects an npm release and cannot be combined with local_dir")
        return self


class OrchentraAgent(BaseInstalledAgent):
    capabilities = AgentCapabilities(atif=True)
    options_model = OrchentraOptions
    options: OrchentraOptions

    def __init__(self, *args: Any, **kwargs: Any) -> None:
        super().__init__(*args, **kwargs)
        self._commit = ""
        self._secrets: set[str] = set()
        # Harbor logs each command's env, and only shortens variables whose names look secret.
        self.logger.addFilter(self._redact_record)

    @staticmethod
    @override
    def name() -> str:
        return "orchentra"

    def _redact(self, text: str) -> str:
        # Longest first, so that a secret containing another is not left half masked.
        for secret in sorted(self._secrets, key=len, reverse=True):
            text = text.replace(secret, "[REDACTED]")
        # The CLI masks a key it recognises inside one streamed piece, which strands the rest.
        if "<REDACTED>" in text:
            rests = {secret[cut:] for secret in self._secrets for cut in range(1, len(secret))}
            # Longest first across all secrets, so that a short match cannot split a longer one.
            for rest in sorted(rests, key=len, reverse=True):
                text = text.replace(f"<REDACTED>{rest}", "[REDACTED]")
        return text

    def _scrub(self, value: Any, seen: set[int] | None = None) -> Any:
        """Mask secrets in a value, including everything an exception carries or chains to."""
        seen = set() if seen is None else seen
        if isinstance(value, str):
            return self._redact(value)
        if isinstance(value, bytes):
            return self._redact(value.decode(errors="surrogateescape")).encode(errors="surrogateescape")
        if isinstance(value, dict):
            return {self._scrub(key, seen): self._scrub(item, seen) for key, item in value.items()}
        if isinstance(value, list | tuple):
            items = [self._scrub(item, seen) for item in value]
            return items if isinstance(value, list) else tuple(items)
        if isinstance(value, BaseException) and id(value) not in seen:
            seen.add(id(value))
            value.args = self._scrub(value.args, seen)
            attributes = dict(vars(value))
            if isinstance(value, OSError):
                # Its message is built from these rather than from args.
                attributes.update(strerror=value.strerror, filename=value.filename, filename2=value.filename2)
            for name, item in attributes.items():
                if item is not None:
                    with contextlib.suppress(AttributeError):
                        setattr(value, name, self._scrub(item, seen))
            for linked in (value.__cause__, value.__context__, *getattr(value, "exceptions", ())):
                self._scrub(linked, seen)
        return value

    def _redact_record(self, record: logging.LogRecord) -> bool:
        for name, value in list(vars(record).items()):
            setattr(record, name, self._scrub(value))
        return True

    # Harbor puts the command and its output into exceptions and debug logs through these two.
    @override
    def _redact_command(self, command: str) -> str:
        return self._redact(super()._redact_command(command))

    @override
    def _truncate_output(self, text: str | None, max_len: int = 1000) -> str:
        # Redact first: truncation could otherwise keep part of a secret that no longer matches.
        return super()._truncate_output(self._redact(text or ""), max_len)

    @staticmethod
    def _cli() -> str:
        main = INSTALL_DIR / "node_modules" / PACKAGE / "dist/main.js"
        # Bun would otherwise load dotenv files that belong to the task.
        return f"{INSTALL_DIR}/bun/bin/bun --no-env-file {main}"

    @override
    def get_version_command(self) -> str | None:
        return f"{self._cli()} --version"

    @override
    def parse_version(self, stdout: str) -> str:
        version = stdout.split()[-1]
        return f"{version}+{self._commit}" if self._commit else version

    @override
    async def install(self, environment: BaseEnvironment) -> None:
        package = f"{PACKAGE}@{self._version or 'latest'}"
        if self.options.local_dir:
            source = Path(self.options.local_dir).expanduser().resolve()
            if source.is_file():
                check_tarball(source)
            else:
                source, self._commit = pack_checkout(source)
            package = f"{INSTALL_DIR}/orchentra.tgz"
            await environment.upload_file(source, package)

        # Orchentra looks for a repository at startup and cannot start without git.
        await self.ensure_system_dependencies(environment, ("curl", "git", "unzip"))
        check = ""
        if self.options.execution_profile:
            error = "This Orchentra release has no --execution-profile flag. Use a newer version or set local_dir."
            check = (
                f"; {self._cli()} --help | grep -e --execution-profile >/dev/null"
                f" || {{ echo {shlex.quote(error)} >&2; exit 1; }}"
            )
        await self.exec_as_root(
            environment,
            # SHELL stops the Bun installer from editing the task's shell profile.
            command=(
                "set -e; if command -v apk >/dev/null; then apk add --no-cache libstdc++; fi; "
                f"export BUN_INSTALL={INSTALL_DIR}/bun; "
                f"curl -fsSL --retry 3 https://bun.sh/install | SHELL=/bin/sh bash -s bun-v{BUN_VERSION}; "
                f'"$BUN_INSTALL/bin/bun" add --cwd {INSTALL_DIR} --ignore-scripts {shlex.quote(package)}; '
                f"chmod -R a+rX {INSTALL_DIR}{check}"
            ),
        )

    def _provider_env(self, provider: str) -> dict[str, str]:
        spec = PROVIDERS[provider]
        for name in spec.key_envs:
            if value := self._get_env(name):
                self._secrets.add(value)
                env = {name: value}
                if spec.base_url_env and (base_url := self._get_env(spec.base_url_env)):
                    env[spec.base_url_env] = base_url
                    # Without the slashes, a URL with no scheme would not show its password.
                    url = urlsplit(base_url if "//" in base_url else f"//{base_url}")
                    if secret := url.password or url.username:
                        self._secrets.update((secret, unquote(secret)))
                return env
        raise ValueError(f"No {provider} credentials. Set {' or '.join(spec.key_envs)}, or ORCHENTRA_CREDENTIALS_FILE.")

    def _saved_login(self, path: str, provider: str) -> str:
        login = json.loads(Path(path).expanduser().read_text()).get("providers", {}).get(provider)
        if not login:
            raise ValueError(f"{path} has no saved {provider} login")
        if not login.get("apiKey") and login.get("expiresAt", float("inf")) / 1000 < time.time():
            raise ValueError(f"The saved {provider} login has expired. Use it once in Orchentra to renew it.")
        # Refreshing a login replaces its refresh token, so a container that did so would sign the host out.
        login = {key: value for key, value in login.items() if key != "refreshToken"}
        self._secrets.update(filter(None, (login.get("apiKey"), login.get("accessToken"))))
        return json.dumps({"version": 1, "providers": {provider: login}})

    @override
    @with_prompt_template
    async def run(self, instruction: str, environment: BaseEnvironment, context: AgentContext) -> None:
        try:
            await self._run(instruction, environment)
            return
        except BaseException as error:
            # Harbor prints the whole chain, so every exception in it is scrubbed.
            self._scrub(error)
            printed = "".join(traceback.format_exception(error, limit=0))
            if self._redact(printed) == printed:
                raise
            # Something could not be rewritten, so the original is not passed on.
            failure = RuntimeError(self._redact(printed))
        raise failure

    async def _run(self, instruction: str, environment: BaseEnvironment) -> None:
        provider, model = resolve_model(self.model_name)
        credentials_file = self.options.credentials_file
        login = self._saved_login(credentials_file, provider) if credentials_file else None
        env = {} if login else self._provider_env(provider)

        state = shlex.quote(str(self.environment_logs_dir / "orchentra"))
        log = shlex.quote(str(self.environment_logs_dir / "orchentra.txt"))
        pid = f"{RUNTIME_DIR}/pid"
        upload = f"{RUNTIME_DIR}/credentials.json"
        # Traces the project already had, so that only this trial's are exported.
        earlier = f"{RUNTIME_DIR}/earlier-traces"
        try:
            await self.exec_as_agent(environment, command=f"mkdir -p -m 700 {RUNTIME_DIR}")
            if login:
                await self._upload_config_text(
                    environment, content=login, remote_path=upload, filename="credentials.json"
                )
                await self.exec_as_agent(
                    environment,
                    command=(
                        f'mkdir -p "$(dirname {CREDENTIALS_PATH})" && chmod 600 {upload} '
                        f"&& mv {upload} {CREDENTIALS_PATH}"
                    ),
                )
            await self.exec_as_agent(
                environment,
                # State is linked into the log directory so that the trace survives a timeout. Only the
                # CLI's own error lines are returned: Harbor classifies failures by searching the output,
                # and tool output would mislead it.
                command=(
                    f"rm -rf {state} {earlier} && mkdir -p {state} && "
                    f"{{ [ -d .orchentra ] || ln -s {state} .orchentra; }} && "
                    # The run must not start unless the earlier traces are known for certain.
                    f"[ -r .orchentra ] && [ -x .orchentra ] && "
                    f"{{ if [ -e .orchentra/traces ] || [ -L .orchentra/traces ]; then ls -A .orchentra/traces/; fi; }} "
                    f">{earlier}.partial && mv {earlier}.partial {earlier} && "
                    f"{{ {self._cli()} {self.build_cli_flags()} --model {shlex.quote(model)} "
                    f"-p {shlex.quote(instruction)} </dev/null >{log} 2>&1 & "
                    f"echo $! > {pid}; wait $! && rm -f {pid} || {{ code=$?; rm -f {pid}; "
                    f"grep -aE '(^|\\[33m)([Ee]rror: |orchentra needs )' {log} | tail -n 5 >&2; exit $code; }}; }}"
                ),
                env=env,
            )
        finally:
            # Cancelling the exec on a timeout does not stop the process inside the container.
            await environment.exec(
                command=(
                    f"[ ! -f {pid} ] || kill $(cat {pid}); "
                    f'if [ "$(readlink .orchentra)" = {state} ]; then rm .orchentra; '
                    f"elif [ -f {earlier} ]; then mkdir -p {state}/traces; for trace in .orchentra/traces/*; do "
                    # Only a definite "not listed" (status 1) exports a trace; a grep error does not.
                    f'[ ! -e "$trace" ] || {{ grep -qxF -- "${{trace##*/}}" {earlier}; '
                    f'[ $? -ne 1 ] || cp -R "$trace" {state}/traces/; }}; '
                    "done; fi; "
                    f"rm -rf {RUNTIME_DIR}; {f'rm -f {CREDENTIALS_PATH}' if login else ':'}"
                )
            )
            # Mask now where the host can already see the logs; the post-run hook covers downloaded ones.
            with contextlib.suppress(OSError):
                self._mask_secrets()

    @override
    def populate_context_post_run(self, context: AgentContext) -> None:
        try:
            self._mask_secrets()
            trajectory = self._load_trajectory()
            if trajectory is None:
                self.logger.warning("Orchentra left no trace in %s", self.logs_dir)
                return
            serialized = self._redact(format_trajectory_json(trajectory.to_json_dict()))
            (self.logs_dir / "trajectory.json").write_text(serialized)
        except Exception:
            # A traceback can quote the trace, so it is masked too.
            self.logger.error("Failed to convert the Orchentra trace\n%s", self._redact(traceback.format_exc()))
            return
        metrics = trajectory.final_metrics
        context.n_input_tokens = metrics.total_prompt_tokens
        context.n_cache_tokens = metrics.total_cached_tokens
        context.n_output_tokens = metrics.total_completion_tokens
        context.cost_usd = metrics.total_cost_usd
        context.metadata = trajectory.extra

    def _log_files(self) -> Iterator[Path]:
        """The container writes this directory, so its symlinks must not be followed on the host."""
        paths = [self.logs_dir / "orchentra.txt", *(self.logs_dir / "orchentra").rglob("*")]
        return (path for path in paths if path.is_file() and not path.is_symlink())

    def _mask_secrets(self) -> None:
        for path in self._log_files():
            original = path.read_bytes().decode(errors="surrogateescape")
            content = self._redact(original)
            if path.name == "events.jsonl":
                content = self._redact_deltas(content)
            if content != original:
                path.write_bytes(content.encode(errors="surrogateescape"))

    def _redact_deltas(self, content: str) -> str:
        """Mask secrets cut into several streamed events. The pieces of one model call are rejoined."""
        lines = content.split("\n")
        groups: dict[tuple[Any, ...], list[tuple[int, dict[str, Any]]]] = {}
        model_call = 0
        for number, line in enumerate(lines):
            try:
                event = json.loads(line)
                kind = event.get("kind")
                if kind == "span_start" and event.get("name") == "model_call":
                    model_call += 1
                elif kind in DELTA_FIELDS and isinstance(event.get(DELTA_FIELDS[kind]), str):
                    key = (model_call, kind, str(event.get("toolUseId")))
                    groups.setdefault(key, []).append((number, event))
            except (json.JSONDecodeError, AttributeError, TypeError):
                continue
        for (_, kind, _), pieces in groups.items():
            field = DELTA_FIELDS[kind]
            joined = "".join(event[field] for _, event in pieces)
            if (masked := self._redact(joined)) == joined:
                continue
            for number, event in pieces:
                event[field], masked = masked, ""
                lines[number] = json.dumps(event)
        return "\n".join(lines)

    def _load_trajectory(self) -> Trajectory | None:
        traces = [
            (path, events)
            for path in self._log_files()
            if path.name == "events.jsonl" and (events := read_events(path))
        ]
        if not traces:
            return None
        # Sub-agents write their own traces, and always start after the run that spawned them.
        path, events = min(traces, key=lambda trace: trace[1][0].get("startedAt", ""))
        manifest_path = path.with_name("manifest.json")
        has_manifest = manifest_path.is_file() and not manifest_path.is_symlink()
        manifest = json.loads(manifest_path.read_text()) if has_manifest else {}
        return build_trajectory(events, manifest, self.version())


def read_events(path: Path) -> list[dict[str, Any]]:
    events = []
    with path.open(encoding="utf-8", errors="replace") as lines:
        for line in lines:
            try:
                events.append(json.loads(line))
            except json.JSONDecodeError:
                continue  # A killed run can leave a partial last line.
    return events


def token_counts(usage: dict[str, int]) -> tuple[int, int, int]:
    """Prompt tokens including cached ones, cached tokens, and completion tokens."""
    prompt = usage["inputTokens"] + usage["cacheReadTokens"] + usage["cacheCreationTokens"]
    return prompt, usage["cacheReadTokens"], usage["outputTokens"]


def build_trajectory(
    events: list[dict[str, Any]], manifest: dict[str, Any], version: str | None = None
) -> Trajectory | None:
    """Convert one native trace to ATIF. The manifest is empty when the run was killed."""
    steps: list[Step] = []
    calls: dict[str, Step] = {}
    current: Step | None = None
    timestamp: str | None = None
    identity: dict[str, Any] = {}
    usage: dict[str, int] | None = manifest.get("usage")
    model_calls = 0

    def add_step(source: Literal["system", "user", "agent"], message: str = "") -> Step:
        steps.append(Step(step_id=len(steps) + 1, timestamp=timestamp, source=source, message=message))
        return steps[-1]

    for event in events:
        kind = event.get("kind")
        if kind == "run_identity":
            identity = event
            timestamp = event["startedAt"]
        elif kind == "span_start" and event["name"] == "model_call":
            timestamp = event["startedAt"]
            current = None
        elif kind == "user_message":
            add_step("user", event["content"])
        elif kind == "compacted":
            add_step("system", f"Context compacted: {event['summary']}")
        elif kind in ("text", "reasoning", "tool_use", "usage"):
            current = current or add_step("agent")
            if kind == "text":
                current.message += event["delta"]
            elif kind == "reasoning":
                current.reasoning_content = (current.reasoning_content or "") + event["delta"]
            elif kind == "tool_use":
                call = event["call"]
                arguments = call["input"] if isinstance(call.get("input"), dict) else {"value": call.get("input")}
                current.tool_calls = [
                    *(current.tool_calls or []),
                    ToolCall(tool_call_id=call["id"], function_name=call["name"], arguments=arguments),
                ]
                calls[call["id"]] = current
            else:
                model_calls += 1
                prompt, cached, completion = token_counts(event["turn"])
                current.metrics = Metrics(prompt_tokens=prompt, cached_tokens=cached, completion_tokens=completion)
                usage = manifest.get("usage") or event["cumulative"]
        elif kind == "tool_result" and event["result"]["id"] in calls:
            result = event["result"]
            step = calls[result["id"]]
            step.observation = step.observation or Observation(results=[])
            step.observation.results.append(
                ObservationResult(
                    source_call_id=result["id"], content=result["content"], extra={"is_error": result["isError"]}
                )
            )
    if not steps:
        return None

    prompt, cached, completion = token_counts(usage) if usage else (None, None, None)
    return Trajectory(
        session_id=manifest.get("sessionId") or identity.get("traceId"),
        trajectory_id=identity.get("traceId"),
        agent=Agent(
            name=OrchentraAgent.name(),
            version=version or manifest.get("harnessVersion") or "unknown",
            model_name=manifest.get("model") or identity.get("model"),
        ),
        steps=steps,
        final_metrics=FinalMetrics(
            total_prompt_tokens=prompt,
            total_cached_tokens=cached,
            total_completion_tokens=completion,
            total_cost_usd=manifest.get("estimatedCostUsd"),
            total_steps=len(steps),
        ),
        extra={
            "done_reason": manifest.get("doneReason"),
            "execution_profile": manifest.get("executionProfile"),
            "steps": manifest.get("steps", model_calls),
            "errors": [event["message"] for event in events if event.get("kind") == "error"],
        },
    )
