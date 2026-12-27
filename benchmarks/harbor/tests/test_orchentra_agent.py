import asyncio
import io
import json
import os
import shlex
import shutil
import subprocess
import sys
import tarfile
import tempfile
import time
import traceback
import unittest
from pathlib import Path, PurePosixPath
from types import SimpleNamespace
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

import orchentra_agent
from harbor.agents.factory import AgentFactory
from harbor.agents.installed.base import BaseInstalledAgent, NonZeroAgentExitCodeError
from harbor.models.agent.context import AgentContext
from harbor.models.trajectories import Trajectory
from harbor.models.trial.config import AgentConfig
from orchentra_agent import OrchentraAgent, resolve_model

IMPORT_PATH = "orchentra_agent:OrchentraAgent"
KEY = "test-key-0123456789"

USAGE = {"inputTokens": 60, "outputTokens": 20, "cacheReadTokens": 40, "cacheCreationTokens": 5}
TOTAL = {"inputTokens": 120, "outputTokens": 40, "cacheReadTokens": 80, "cacheCreationTokens": 10}


def model_call(second):
    return {"kind": "span_start", "name": "model_call", "startedAt": f"2026-01-01T00:00:0{second}.000Z"}


def usage_event(step, cumulative):
    return {"kind": "usage", "step": step, "turn": USAGE, "cumulative": cumulative}


EVENTS = [
    {"kind": "run_identity", "traceId": "root", "model": "gpt-5.5", "startedAt": "2026-01-01T00:00:00.000Z"},
    {"kind": "user_message", "content": "Create hello.txt"},
    model_call(1),
    {"kind": "reasoning", "delta": "Think."},
    {"kind": "text", "delta": "Creating "},
    {"kind": "text", "delta": "it.\u2028"},
    {"kind": "tool_use", "call": {"id": "call_1", "name": "bash", "input": {"command": "touch hello.txt"}}},
    {"kind": "tool_use", "call": {"id": "call_2", "name": "read_file", "input": "raw"}},
    usage_event(1, USAGE),
    {"kind": "tool_result", "result": {"id": "call_1", "content": "ok", "isError": False}},
    {"kind": "tool_result", "result": {"id": "call_2", "content": "missing", "isError": True}},
    model_call(2),
    {"kind": "text", "delta": "Done."},
    usage_event(2, TOTAL),
    {"kind": "done", "reason": "stop", "steps": 2, "usage": TOTAL},
]
MANIFEST = {
    "traceId": "root",
    "sessionId": "session-1",
    "model": "gpt-5.5",
    "harnessVersion": "0.9.0",
    "executionProfile": "minimal",
    "doneReason": "stop",
    "steps": 2,
    "usage": TOTAL,
    "estimatedCostUsd": 0.25,
    "subAgentTraceIds": [],
}


def make_tarball(path, name="@athreanlab/orchentra", member="package/package.json"):
    data = json.dumps({"name": name}).encode()
    with tarfile.open(path, "w:gz") as archive:
        info = tarfile.TarInfo(member)
        info.size = len(data)
        archive.addfile(info, io.BytesIO(data))
    return path


class RecordingEnvironment:
    """Records what the adapter sends to the container; every command succeeds."""

    def __init__(self):
        self.default_user = None
        self.commands = []
        self.uploads = {}

    async def exec(self, command, cwd=None, env=None, timeout_sec=None, user=None):
        self.commands.append(SimpleNamespace(command=command, env=env or {}, user=user))
        return SimpleNamespace(return_code=0, stdout="", stderr="")

    async def upload_file(self, source_path, target_path):
        self.uploads[str(target_path)] = Path(source_path).read_bytes()


class LocalEnvironment(RecordingEnvironment):
    """Runs the adapter's commands in a local workspace."""

    def __init__(self, workspace, home):
        super().__init__()
        self.workspace = workspace
        self.home = home

    async def exec(self, command, cwd=None, env=None, timeout_sec=None, user=None):
        await super().exec(command, cwd, env, timeout_sec, user)
        process = await asyncio.create_subprocess_exec(
            "bash",
            "-c",
            command,
            cwd=self.workspace,
            env={"PATH": os.environ["PATH"], "HOME": str(self.home), **(env or {})},
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
        )
        stdout, stderr = await process.communicate()
        return SimpleNamespace(return_code=process.returncode, stdout=stdout.decode(), stderr=stderr.decode())

    async def upload_file(self, source_path, target_path):
        await super().upload_file(source_path, target_path)
        Path(target_path).write_bytes(Path(source_path).read_bytes())


class AdapterTestCase(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.tmp = Path(directory.name).resolve()
        self.logs = self.tmp / "logs"
        self.logs.mkdir()
        environ = mock.patch.dict(os.environ, {"PATH": os.environ["PATH"], "HOME": str(self.tmp)}, clear=True)
        environ.start()
        self.addCleanup(environ.stop)

    def agent(self, model="openai/gpt-5.5", **kwargs):
        return OrchentraAgent(logs_dir=self.logs, model_name=model, **kwargs)

    async def run_command(self, agent, instruction="do it"):
        environment = RecordingEnvironment()
        await agent.run(instruction, environment, AgentContext())
        call = next(c for c in environment.commands if " --model " in c.command)
        return call, environment

    def write_credentials(self, providers):
        path = self.tmp / "login.json"
        path.write_text(json.dumps({"version": 1, "providers": providers}))
        return path


class ImportTests(AdapterTestCase):
    def test_harbor_factory_loads_the_agent_by_import_path(self):
        config = AgentConfig(import_path=IMPORT_PATH, model_name="openai/gpt-5.5")
        AgentFactory.run_preflight(config)
        agent = AgentFactory.create_agent_from_config(config, logs_dir=self.logs)
        self.assertIsInstance(agent, BaseInstalledAgent)
        self.assertEqual(agent.name(), "orchentra")
        self.assertTrue(agent.capabilities.atif)

    def test_unknown_and_invalid_options_are_rejected(self):
        for kwargs in ({"nope": 1}, {"execution_profile": "fast"}, {"permission_mode": "prompt"}):
            with self.subTest(kwargs), self.assertRaises(ValueError):
                self.agent(**kwargs)

    def test_version_and_local_build_are_mutually_exclusive(self):
        with self.assertRaisesRegex(ValueError, "local_dir"):
            self.agent(version="0.9.0", local_dir="/repo")


class ModelTests(unittest.TestCase):
    def test_harbor_names_map_to_orchentra_ids(self):
        cases = {
            "openai/gpt-5.5": ("openai", "gpt-5.5"),
            "anthropic/claude-opus-5": ("anthropic", "claude-opus-5"),
            "google/gemini-3.1-pro-preview": ("gemini", "gemini-3.1-pro-preview"),
            "gemini/gemini-3.1-pro-preview": ("gemini", "gemini-3.1-pro-preview"),
            "xai/grok-4.3": ("xai", "grok-4.3"),
            "dashscope/qwen3-max": ("dashscope", "qwen3-max"),
            "gpt-5.5": ("openai", "gpt-5.5"),
        }
        for name, expected in cases.items():
            with self.subTest(name):
                self.assertEqual(resolve_model(name), expected)

    def test_unroutable_models_fail_before_the_run(self):
        for name in (None, "", "openrouter/z-ai/glm-5.2", "openai/o3", "mystery"):
            with self.subTest(name), self.assertRaises(ValueError):
                resolve_model(name)


class CommandTests(AdapterTestCase):
    def setUp(self):
        super().setUp()
        os.environ["OPENAI_API_KEY"] = KEY

    async def test_defaults(self):
        call, _ = await self.run_command(self.agent())
        self.assertIn("--execution-profile minimal --permission-mode full-access --model gpt-5.5 -p ", call.command)
        self.assertIn("--no-env-file", call.command)

    async def test_options_change_the_flags(self):
        agent = self.agent(execution_profile="direct", permission_mode="workspace-write")
        call, _ = await self.run_command(agent)
        self.assertIn("--execution-profile direct --permission-mode workspace-write", call.command)

    async def test_execution_profile_can_be_omitted(self):
        call, _ = await self.run_command(self.agent(execution_profile=None))
        self.assertNotIn("--execution-profile", call.command)

    async def test_instruction_is_quoted(self):
        instruction = "it's $(touch x) `x`\n--flag"
        call, _ = await self.run_command(self.agent(), instruction)
        self.assertIn(f"-p {shlex.quote(instruction)} ", call.command)


class CredentialTests(AdapterTestCase):
    async def test_only_the_selected_provider_is_forwarded(self):
        os.environ.update(
            OPENAI_API_KEY=KEY, OPENAI_BASE_URL="http://proxy", ANTHROPIC_API_KEY="other", GITHUB_TOKEN="unrelated"
        )
        call, _ = await self.run_command(self.agent())
        self.assertEqual(call.env, {"OPENAI_API_KEY": KEY, "OPENAI_BASE_URL": "http://proxy"})
        self.assertNotIn(KEY, call.command)

    async def test_each_provider_forwards_its_key(self):
        cases = {
            "anthropic/claude-opus-5": "ANTHROPIC_API_KEY",
            "gemini/gemini-3.1-pro-preview": "GEMINI_API_KEY",
            "xai/grok-4.3": "XAI_API_KEY",
            "dashscope/qwen3-max": "DASHSCOPE_API_KEY",
        }
        for model, name in cases.items():
            with self.subTest(name), mock.patch.dict(os.environ, {name: KEY}):
                call, _ = await self.run_command(self.agent(model))
                self.assertEqual(call.env, {name: KEY})

    async def test_empty_key_falls_through_and_extra_env_wins(self):
        os.environ.update(ANTHROPIC_API_KEY="", ANTHROPIC_AUTH_TOKEN=KEY)
        call, _ = await self.run_command(self.agent("anthropic/claude-opus-5"))
        self.assertEqual(call.env, {"ANTHROPIC_AUTH_TOKEN": KEY})
        os.environ["OPENAI_API_KEY"] = "host"
        call, _ = await self.run_command(self.agent(extra_env={"OPENAI_API_KEY": KEY}))
        self.assertEqual(call.env, {"OPENAI_API_KEY": KEY})

    async def test_missing_key_is_an_error(self):
        with self.assertRaisesRegex(ValueError, "OPENAI_API_KEY"):
            await self.run_command(self.agent())

    async def test_saved_login_is_opt_in_minimal_and_removed(self):
        login = {"accessToken": KEY, "refreshToken": "refresh", "expiresAt": (time.time() + 3600) * 1000}
        os.environ["OPENAI_API_KEY"] = "billed-key"
        os.environ["ORCHENTRA_CREDENTIALS_FILE"] = str(
            self.write_credentials({"openai": login, "anthropic": {"apiKey": "other"}})
        )
        call, environment = await self.run_command(self.agent())
        self.assertEqual(call.env, {})
        (uploaded,) = environment.uploads.values()
        stored = json.loads(uploaded)["providers"]
        self.assertEqual(list(stored), ["openai"])
        self.assertEqual(stored["openai"]["accessToken"], KEY)
        self.assertNotIn("refreshToken", stored["openai"])
        self.assertIn("credentials.json", environment.commands[-1].command)
        self.assertIn("rm -f", environment.commands[-1].command)
        self.assertFalse(any(KEY in c.command for c in environment.commands))

    async def test_missing_or_expired_login_is_an_error(self):
        for providers, message in (
            ({"anthropic": {"apiKey": "x"}}, "no saved openai login"),
            ({"openai": {"accessToken": KEY, "expiresAt": 1000}}, "expired"),
        ):
            with self.subTest(message), self.assertRaisesRegex(ValueError, message):
                await self.run_command(self.agent(credentials_file=str(self.write_credentials(providers))))


class InstallTests(AdapterTestCase):
    async def install(self, agent):
        environment = RecordingEnvironment()
        await agent.install(environment)
        return environment, next(c for c in environment.commands if "bun.sh/install" in c.command)

    async def test_npm_install(self):
        for version, spec in ((None, "@athreanlab/orchentra@latest"), ("0.9.0", "@athreanlab/orchentra@0.9.0")):
            with self.subTest(spec):
                environment, call = await self.install(self.agent(version=version))
                self.assertIn(spec, call.command)
                self.assertEqual(call.user, "root")
                self.assertEqual(environment.uploads, {})

    async def test_local_tarball_needs_no_publish(self):
        os.environ["OPENAI_API_KEY"] = KEY
        for name, options in (("orchentra.tgz", True), ("orchentra.tar.gz", False)):
            tarball = make_tarball(self.tmp / name)
            os.environ["ORCHENTRA_LOCAL_DIR"] = str(tarball)
            with self.subTest(name):
                environment, call = await self.install(self.agent(**({"local_dir": str(tarball)} if options else {})))
                self.assertEqual(environment.uploads, {"/installed-agent/orchentra.tgz": tarball.read_bytes()})
                self.assertIn("/installed-agent/orchentra.tgz", call.command)
                self.assertNotIn("@athreanlab/orchentra@", call.command)
                self.assertFalse(any(KEY in c.command or KEY in str(c.env) for c in environment.commands))

    async def test_local_checkout_is_packed_once(self):
        checkout = self.tmp / "checkout"
        (checkout / "apps/cli").mkdir(parents=True)
        (checkout / "apps/cli/package.json").write_text('{"name": "@athreanlab/orchentra"}')
        packs = []

        def fake_run(command, **kwargs):
            if command[0] == "git":
                return SimpleNamespace(returncode=0, stdout="abc1234-dirty\n", stderr="")
            packs.append(kwargs["cwd"])
            Path(command[command.index("--destination") + 1], "orchentra-0.9.0.tgz").write_bytes(b"packed")
            return SimpleNamespace(returncode=0, stdout="", stderr="")

        with mock.patch.object(orchentra_agent.subprocess, "run", fake_run):
            for _ in range(2):
                agent = self.agent(local_dir=str(checkout))
                environment, _call = await self.install(agent)
                self.assertEqual(list(environment.uploads.values()), [b"packed"])
        self.assertEqual(packs, [checkout / "apps/cli"])
        self.assertEqual(agent.parse_version("orchentra 0.9.0\n"), "0.9.0+abc1234-dirty")

    async def test_runtime_dependencies_are_ensured(self):
        environment, _ = await self.install(self.agent())
        checked = "\n".join(c.command for c in environment.commands)
        for command in ("curl", "git", "unzip"):
            self.assertIn(f"command -v {command} ", checked)

    async def test_bad_local_source_is_an_error(self):
        secrets = self.tmp / "credentials.json"
        secrets.write_text('{"apiKey": "x"}')
        disguised = self.tmp / "disguised.tgz"
        disguised.write_text(secrets.read_text())
        other = self.tmp / "other"
        (other / "apps/cli").mkdir(parents=True)
        (other / "apps/cli/package.json").write_text('{"name": "someone-else"}')
        sources = {
            "empty directory": self.tmp,
            "missing path": self.tmp / "nope",
            "unrelated file": secrets,
            "not an archive": disguised,
            "wrong suffix": make_tarball(self.tmp / "package.zip"),
            "no manifest": make_tarball(self.tmp / "bare.tgz", member="credentials.json"),
            "another package": make_tarball(self.tmp / "other.tgz", name="someone-else"),
            "another checkout": other,
        }
        for label, source in sources.items():
            environment = RecordingEnvironment()
            with self.subTest(label), mock.patch.object(orchentra_agent.subprocess, "run") as run:
                with self.assertRaisesRegex(ValueError, "not an Orchentra checkout"):
                    await self.agent(local_dir=str(source)).install(environment)
                run.assert_not_called()
                self.assertEqual(environment.uploads, {})


class TrajectoryTests(AdapterTestCase):
    def write_trace(self, trace_id="root", events=EVENTS, manifest=MANIFEST, tail=""):
        directory = self.logs / "orchentra/traces" / trace_id
        directory.mkdir(parents=True)
        lines = "".join(json.dumps(event, ensure_ascii=False) + "\n" for event in events)
        (directory / "events.jsonl").write_text(lines + tail)
        if manifest:
            (directory / "manifest.json").write_text(json.dumps(manifest))
        return directory

    def populate(self, agent=None):
        context = AgentContext()
        (agent or self.agent()).populate_context_post_run(context)
        path = self.logs / "trajectory.json"
        return context, Trajectory.model_validate_json(path.read_text()) if path.exists() else None

    def test_complete_trace(self):
        self.write_trace()
        context, trajectory = self.populate()
        self.assertEqual([s.source for s in trajectory.steps], ["user", "agent", "agent"])
        first = trajectory.steps[1]
        self.assertEqual((first.message, first.reasoning_content), ("Creating it.\u2028", "Think."))
        self.assertEqual(first.timestamp, "2026-01-01T00:00:01.000Z")
        self.assertEqual([c.function_name for c in first.tool_calls], ["bash", "read_file"])
        self.assertEqual(first.tool_calls[1].arguments, {"value": "raw"})
        self.assertEqual([r.extra["is_error"] for r in first.observation.results], [False, True])
        self.assertEqual((first.metrics.prompt_tokens, first.metrics.cached_tokens), (105, 40))
        self.assertEqual(trajectory.steps[2].message, "Done.")
        self.assertEqual(trajectory.agent.version, "0.9.0")
        self.assertEqual(trajectory.final_metrics.total_prompt_tokens, 210)
        self.assertEqual(trajectory.final_metrics.total_cost_usd, 0.25)
        self.assertEqual(
            (context.n_input_tokens, context.n_cache_tokens, context.n_output_tokens, context.cost_usd),
            (210, 80, 40, 0.25),
        )
        self.assertEqual(context.metadata["done_reason"], "stop")
        self.assertEqual(context.metadata["steps"], 2)

    def test_killed_run_keeps_partial_usage(self):
        self.write_trace(events=EVENTS[:9], manifest=None, tail='{"kind":"text","del')
        context, trajectory = self.populate()
        self.assertEqual(len(trajectory.steps), 2)
        self.assertEqual((context.n_input_tokens, context.n_output_tokens), (105, 20))
        self.assertIsNone(context.cost_usd)
        self.assertIsNone(context.metadata["done_reason"])

    def test_root_trace_is_chosen_over_sub_agents(self):
        child = [{**EVENTS[0], "traceId": "a", "startedAt": "2026-01-01T00:00:05.000Z"}, *EVENTS[1:3]]
        self.write_trace("a", child, None)
        self.write_trace()
        _, trajectory = self.populate()
        self.assertEqual(trajectory.trajectory_id, "root")

    def test_missing_trace_leaves_the_context_empty(self):
        context, trajectory = self.populate()
        self.assertTrue(context.is_empty())
        self.assertIsNone(trajectory)

    async def test_forwarded_secrets_are_masked_in_saved_logs(self):
        os.environ["OPENAI_API_KEY"] = KEY
        agent = self.agent()
        await self.run_command(agent)
        leak = {"kind": "text", "delta": f"key is {KEY}"}
        directory = self.write_trace(events=[*EVENTS[:3], leak])
        outside = self.tmp / "outside.txt"
        outside.write_text(KEY)
        (self.logs / "orchentra/link.txt").symlink_to(outside)
        _, trajectory = self.populate(agent)
        self.assertEqual(trajectory.steps[1].message, "key is [REDACTED]")
        self.assertNotIn(KEY, (directory / "events.jsonl").read_text())
        self.assertEqual(outside.read_text(), KEY)

    async def test_secrets_split_across_streaming_events_are_masked(self):
        os.environ["OPENAI_API_KEY"] = KEY
        agent = self.agent()
        await self.run_command(agent)
        head, tail = KEY[:9], KEY[9:]
        args = {"kind": "tool_args_delta", "toolUseId": "call_1", "toolName": "bash"}
        events = [
            *EVENTS[:3],
            {"kind": "reasoning", "delta": f"think {head}"},
            {"kind": "text", "delta": "key is "},
            {**args, "partialJson": head},
            {"kind": "reasoning", "delta": tail},
            {"kind": "text", "delta": head},
            {**args, "partialJson": tail},
            {"kind": "text", "delta": f"{tail}."},
            model_call(2),
            {"kind": "text", "delta": "Done."},
        ]
        directory = self.write_trace(events=events)
        _, trajectory = self.populate(agent)
        self.assertEqual(trajectory.steps[1].message, "key is [REDACTED].")
        self.assertEqual(trajectory.steps[1].reasoning_content, "think [REDACTED]")
        self.assertEqual(trajectory.steps[2].message, "Done.")
        self.assertNotIn(KEY, (self.logs / "trajectory.json").read_text())
        saved = [json.loads(line) for line in (directory / "events.jsonl").read_text().split("\n") if line]
        for kind, field in (("text", "delta"), ("reasoning", "delta"), ("tool_args_delta", "partialJson")):
            with self.subTest(kind):
                self.assertNotIn(KEY, "".join(e[field] for e in saved if e["kind"] == kind))

    async def test_rest_of_a_key_the_cli_half_masked_is_removed(self):
        os.environ["OPENAI_API_KEY"] = KEY
        agent = self.agent()
        await self.run_command(agent)
        deltas = [{"kind": "text", "delta": "<REDACTED>"}, {"kind": "text", "delta": KEY[5:]}]
        self.write_trace(events=[*EVENTS[:3], *deltas])
        _, trajectory = self.populate(agent)
        self.assertEqual(trajectory.steps[1].message, "[REDACTED]")

    async def test_short_rest_of_a_half_masked_key_is_removed(self):
        os.environ["OPENAI_API_KEY"] = KEY
        agent = self.agent()
        await self.run_command(agent)
        for length in (1, 4, 7):
            with self.subTest(length):
                rest = KEY[-length:]
                events = [
                    *EVENTS[:3],
                    {"kind": "text", "delta": "<REDACTED>"},
                    {"kind": "text", "delta": rest},
                    {"kind": "tool_use", "call": {"id": "c", "name": "bash", "input": {"command": "env"}}},
                    {"kind": "tool_result", "result": {"id": "c", "content": f"<REDACTED>{rest}", "isError": False}},
                ]
                directory = self.write_trace(f"rest-{length}", events)
                _, trajectory = self.populate(agent)
                step = trajectory.steps[1]
                self.assertEqual((step.message, step.observation.results[0].content), ("[REDACTED]", "[REDACTED]"))
                saved = [json.loads(line) for line in (directory / "events.jsonl").read_text().splitlines()]
                self.assertEqual("".join(e["delta"] for e in saved if e["kind"] == "text"), "[REDACTED]")
                self.assertEqual(saved[-1]["result"]["content"], "[REDACTED]")
                shutil.rmtree(directory)

    async def test_conversion_errors_are_logged_without_secrets(self):
        os.environ["OPENAI_API_KEY"] = KEY
        agent = self.agent()
        await self.run_command(agent)
        self.write_trace()
        failure = mock.patch.object(orchentra_agent, "build_trajectory", side_effect=ValueError(f"bad {KEY}"))
        with failure, self.assertLogs(agent.logger, "DEBUG") as logs:
            self.populate(agent)
        output = "\n".join(logs.output)
        self.assertIn("bad [REDACTED]", output)
        self.assertNotIn(KEY, output)


class FailureRedactionTests(AdapterTestCase):
    def setUp(self):
        super().setUp()
        os.environ["OPENAI_API_KEY"] = KEY

    async def fail_run(self, agent, outcome):
        class Environment(RecordingEnvironment):
            async def exec(self, command, **kwargs):
                if " --model " not in command:
                    return await super().exec(command, **kwargs)
                return outcome()

        with self.assertLogs(agent.logger, "DEBUG") as logs, self.assertRaises(Exception) as raised:
            await agent.run(f"do it {KEY}", Environment(), AgentContext())
        extras = [str(vars(record)) for record in logs.records]
        self.raised = raised.exception
        return str(raised.exception), "\n".join(logs.output + extras)

    async def test_failed_command_is_reported_without_secrets(self):
        # The second key straddles the point where Harbor truncates long output.
        stdout = "a" * 240 + KEY + "b" * 2000
        result = SimpleNamespace(return_code=1, stdout=stdout, stderr=f"Error: rejected {KEY}")
        message, logged = await self.fail_run(self.agent(), lambda: result)
        self.assertIn("rejected [REDACTED]", message)
        for text in (message, logged):
            self.assertNotIn(KEY[:9], text)

    async def test_environment_errors_are_raised_without_secrets(self):
        def outcome():
            raise RuntimeError(f"docker exec -e OPENAI_API_KEY={KEY} failed")

        message, _ = await self.fail_run(self.agent(), outcome)
        self.assertIn("docker exec", message)
        self.assertNotIn(KEY, message)

    async def test_base_url_password_is_a_secret(self):
        os.environ["OPENAI_BASE_URL"] = "http://user:proxy-password-123@proxy/v1"
        result = SimpleNamespace(return_code=1, stdout="", stderr="Error: proxy-password-123 refused")
        message, _ = await self.fail_run(self.agent(), lambda: result)
        self.assertNotIn("proxy-password-123", message)


    async def test_base_url_password_stays_out_of_debug_logs(self):
        urls = {
            "http://user:proxy-password-123@proxy/v1": "proxy-password-123",
            "http://user:proxy%40password@proxy/v1": "proxy%40password",
            "user:schemeless-password@proxy/v1": "schemeless-password",
            "http://token-as-username@proxy/v1": "token-as-username",
        }
        for url, password in urls.items():
            with self.subTest(url):
                os.environ["OPENAI_BASE_URL"] = url
                agent = self.agent()
                with self.assertLogs(agent.logger, "DEBUG") as logs:
                    call, _ = await self.run_command(agent)
                self.assertEqual(call.env["OPENAI_BASE_URL"], url)
                logged = "\n".join(logs.output + [str(vars(record)) for record in logs.records])
                self.assertIn("OPENAI_BASE_URL", logged)
                self.assertNotIn(password, logged)

    async def test_chained_exceptions_are_raised_without_secrets(self):
        def outcome():
            cause = subprocess.CalledProcessError(1, ["docker", f"OPENAI_API_KEY={KEY}"], output=KEY.encode())
            cause.add_note(f"note {KEY}")
            context = OSError(2, f"context {KEY}", f"/tmp/{KEY}")
            cause.__context__ = ExceptionGroup("group", [ValueError({KEY: [KEY, (KEY,)]})])
            error = RuntimeError("outer", ValueError(f"argument {KEY}"))
            error.__cause__, error.__context__ = cause, context
            context.__context__ = error  # A cycle must not recurse forever.
            raise error

        message, _ = await self.fail_run(self.agent(), outcome)
        self.assertIn("outer", message)
        error = self.raised
        seen = [error, error.args[1], error.__cause__, error.__context__, *error.__cause__.__context__.exceptions]
        for item in seen:
            with self.subTest(type(item).__name__):
                state = f"{item} {item.args} {vars(item)}"
                self.assertNotIn(KEY, state)
        self.assertNotIn(KEY, "".join(traceback.format_exception(error)))

    async def test_exception_that_cannot_be_scrubbed_is_replaced(self):
        class Stubborn(Exception):
            __slots__ = ("secret",)

            def __str__(self):
                return f"rejected {self.secret}"

        def outcome():
            error = Stubborn()
            error.secret = KEY
            raise ValueError("outer") from error

        message, _ = await self.fail_run(self.agent(), outcome)
        self.assertIn("rejected [REDACTED]", message)
        self.assertIsNone(self.raised.__cause__)
        self.assertIsNone(self.raised.__context__)
        self.assertNotIn(KEY, "".join(traceback.format_exception(self.raised)))

class ShellTests(AdapterTestCase):
    """Run the generated commands for real, with a stand-in for the CLI."""

    def setUp(self):
        super().setUp()
        self.workspace = self.tmp / "app"
        self.workspace.mkdir()
        install = self.tmp / "installed-agent"
        (install / "bun/bin").mkdir(parents=True)
        self.cli = install / "bun/bin/bun"
        for name, value in (
            ("INSTALL_DIR", PurePosixPath(install)),
            ("RUNTIME_DIR", PurePosixPath(self.tmp / "runtime")),
        ):
            patch = mock.patch.object(orchentra_agent, name, value)
            patch.start()
            self.addCleanup(patch.stop)
        os.environ["ORCHENTRA_CREDENTIALS_FILE"] = str(self.write_credentials({"openai": {"apiKey": KEY}}))
        self.environment = LocalEnvironment(self.workspace, self.tmp)
        self.credentials = self.tmp / ".config/orchentra/credentials.json"

    def write_cli(self, body):
        self.cli.write_text("#!/usr/bin/env bash\n" + body)
        self.cli.chmod(0o755)

    async def execute(self, timeout=20):
        agent = self.agent(environment_logs_dir=PurePosixPath(self.logs))
        await asyncio.wait_for(agent.run("do it", self.environment, AgentContext()), timeout)
        return agent

    def write_project_trace(self, trace_id, started_at):
        directory = self.workspace / ".orchentra/traces" / trace_id
        directory.mkdir(parents=True)
        events = [{**EVENTS[0], "traceId": trace_id, "startedAt": started_at}, *EVENTS[1:]]
        (directory / "events.jsonl").write_text("".join(json.dumps(e) + "\n" for e in events))
        total = {**TOTAL, "inputTokens": 999999}
        (directory / "manifest.json").write_text(json.dumps({**MANIFEST, "traceId": trace_id, "usage": total}))

    async def test_earlier_project_traces_are_not_this_trial(self):
        self.write_project_trace("old", "2020-01-01T00:00:00.000Z")
        new = self.tmp / "new.jsonl"
        new.write_text("".join(json.dumps(e) + "\n" for e in [{**EVENTS[0], "traceId": "new"}, *EVENTS[1:]]))
        self.write_cli(f"mkdir -p .orchentra/traces/new && cp {new} .orchentra/traces/new/events.jsonl\n")
        agent = await self.execute()
        context = AgentContext()
        agent.populate_context_post_run(context)
        trajectory = json.loads((self.logs / "trajectory.json").read_text())
        self.assertEqual(trajectory["trajectory_id"], "new")
        self.assertEqual(context.n_input_tokens, 210)
        self.assertEqual(os.listdir(self.logs / "orchentra/traces"), ["new"])
        self.assertEqual(sorted(os.listdir(self.workspace / ".orchentra/traces")), ["new", "old"])

    async def test_nothing_is_exported_when_the_agent_never_started(self):
        self.write_project_trace("old", "2020-01-01T00:00:00.000Z")

        class Environment(LocalEnvironment):
            async def exec(self, command, **kwargs):
                if " --model " in command:
                    raise RuntimeError("lost the container")
                return await super().exec(command, **kwargs)

        self.environment = Environment(self.workspace, self.tmp)
        with self.assertRaisesRegex(RuntimeError, "lost the container"):
            await self.execute()
        self.assertEqual(list(self.logs.rglob("events.jsonl")), [])

    def break_command(self, name, status):
        """Puts a failing stand-in for a system command first on PATH."""
        shim = self.tmp / "shim" / name
        shim.parent.mkdir()
        shim.write_text(f"#!/bin/sh\nexit {status}\n")
        shim.chmod(0o755)
        os.environ["PATH"] = f"{shim.parent}:{os.environ['PATH']}"

    async def test_failed_trace_snapshot_stops_the_run(self):
        self.write_project_trace("old", "2020-01-01T00:00:00.000Z")
        self.write_cli('touch "$HOME/started"\n')
        self.break_command("ls", 1)
        with self.assertRaises(NonZeroAgentExitCodeError):
            await self.execute()
        self.assertFalse((self.tmp / "started").exists())
        self.assertEqual(list(self.logs.rglob("events.jsonl")), [])

    async def test_unreadable_trace_snapshot_exports_nothing(self):
        self.write_project_trace("old", "2020-01-01T00:00:00.000Z")
        self.write_cli("mkdir -p .orchentra/traces/new && echo '{}' > .orchentra/traces/new/events.jsonl\n")
        self.break_command("grep", 2)
        await self.execute()
        self.assertEqual(list(self.logs.rglob("events.jsonl")), [])

    async def test_project_symlink_is_kept(self):
        target = self.tmp / "shared"
        target.mkdir()
        (self.workspace / ".orchentra").symlink_to(target)
        self.write_cli("mkdir -p .orchentra/traces/t && echo '{}' > .orchentra/traces/t/events.jsonl\n")
        await self.execute()
        self.assertTrue((self.workspace / ".orchentra").is_symlink())
        self.assertTrue((self.logs / "orchentra/traces/t/events.jsonl").is_file())

    async def test_failed_run_saves_no_secrets(self):
        self.write_cli(f"echo 'Error: rejected {KEY}'\nexit 3\n")
        with self.assertRaises(NonZeroAgentExitCodeError) as raised:
            await self.execute()
        self.assertNotIn(KEY, str(raised.exception))
        self.assertEqual((self.logs / "orchentra.txt").read_text(), "Error: rejected [REDACTED]\n")

    def assert_clean(self):
        self.assertFalse(self.credentials.exists())
        self.assertFalse(os.path.lexists(self.workspace / ".orchentra"))

    async def test_success_exports_the_trace_and_leaves_no_state(self):
        self.write_cli(
            'grep -q test-key "$HOME/.config/orchentra/credentials.json" || exit 9\n'
            'stat -c %a "$HOME/.config/orchentra/credentials.json" 2>/dev/null'
            ' || stat -f %Lp "$HOME/.config/orchentra/credentials.json"\n'
            "mkdir -p .orchentra/traces/t && echo '{}' > .orchentra/traces/t/events.jsonl\n"
        )
        await self.execute()
        self.assertTrue((self.logs / "orchentra/traces/t/events.jsonl").is_file())
        self.assertEqual((self.logs / "orchentra.txt").read_text().split()[0], "600")
        self.assert_clean()

    async def test_existing_project_directory_is_kept(self):
        project = self.workspace / ".orchentra"
        project.mkdir()
        (project / "settings.json").write_text("{}")
        self.write_cli("mkdir -p .orchentra/traces/t && echo '{}' > .orchentra/traces/t/events.jsonl\n")
        await self.execute()
        self.assertTrue((self.logs / "orchentra/traces/t/events.jsonl").is_file())
        self.assertTrue((project / "settings.json").is_file())

    async def test_failure_reports_only_the_cli_error(self):
        self.write_cli(
            "printf 'curl: (7) Connection refused\\n'\nprintf 'text\\033[33mError: model overloaded\\033[0m\\n'\nexit 3\n"
        )
        with self.assertRaises(NonZeroAgentExitCodeError) as raised:
            await self.execute()
        self.assertIs(type(raised.exception), NonZeroAgentExitCodeError)
        self.assertIn("exit 3", str(raised.exception))
        self.assertIn("model overloaded", str(raised.exception))
        self.assert_clean()

    async def test_timeout_stops_the_agent(self):
        self.write_cli('echo $$ > "$HOME/pid"\nexec sleep 30\n')
        started = time.monotonic()
        with self.assertRaises(TimeoutError):
            await self.execute(timeout=1)
        self.assertLess(time.monotonic() - started, 10)
        pid = int((self.tmp / "pid").read_text())
        for _ in range(50):
            try:
                os.kill(pid, 0)
            except ProcessLookupError:
                break
            await asyncio.sleep(0.1)
        else:
            self.fail("the agent is still running")
        self.assert_clean()


if __name__ == "__main__":
    unittest.main()
