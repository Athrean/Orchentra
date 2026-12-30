import asyncio
import base64
import concurrent.futures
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
from harbor.agents.installed.base import AgentSafetyRefusalError, BaseInstalledAgent, NonZeroAgentExitCodeError
from harbor.models.agent.context import AgentContext
from harbor.models.trajectories import Trajectory
from harbor.models.trial.config import AgentConfig
from orchentra_agent import OrchentraAgent, resolve_model

IMPORT_PATH = "orchentra_agent:OrchentraAgent"
KEY = "test-key-0123456789"


def bun_mode(command):
    try:
        parts = shlex.split(command)
    except ValueError:
        return None
    for index, token in enumerate(parts):
        if token == "-e" and index + 2 < len(parts):
            return parts[index + 2]
    return None


def bun_dispatch_script():
    return (
        'if [ "${1:-}" = "-e" ]; then\n'
        '  if [ "${3:-}" = "snapshot" ] && [ -f "$HOME/break-snapshot" ]; then exit 1; fi\n'
        '  if command -v bun >/dev/null 2>&1; then exec bun "$@"; else exec node "$@"; fi\n'
        "fi\n"
    )

USAGE = {"inputTokens": 60, "outputTokens": 20, "cacheReadTokens": 40, "cacheCreationTokens": 5}
TOTAL = {"inputTokens": 120, "outputTokens": 40, "cacheReadTokens": 80, "cacheCreationTokens": 10}
HEADLESS_ENV = {
    "NO_COLOR": "1",
    "TERM": "dumb",
    "ORCHENTRA_NO_CLAUDE_CODE_IMPORT": "1",
    "ORCHENTRA_NO_KEYCHAIN_BANNER": "1",
}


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
        mode = bun_mode(command)
        if mode == "list":
            return SimpleNamespace(return_code=0, stdout='{"names": []}', stderr="")
        if mode == "read":
            return SimpleNamespace(return_code=0, stdout='{"traces": []}', stderr="")
        if mode == "discard":
            return SimpleNamespace(return_code=0, stdout='{"ok": true}', stderr="")
        if mode == "snapshot":
            return SimpleNamespace(return_code=0, stdout="", stderr="")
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

    def test_fallback_model_defaults_to_none_and_accepts_kwarg_and_env(self):
        self.assertIsNone(self.agent().options.fallback_model)
        agent = self.agent(fallback_model="anthropic/claude-opus-5")
        self.assertEqual(agent.options.fallback_model, "anthropic/claude-opus-5")
        os.environ["ORCHENTRA_FALLBACK_MODEL"] = "openrouter/z-ai/glm-5.2"
        self.assertEqual(self.agent().options.fallback_model, "openrouter/z-ai/glm-5.2")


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
            "openrouter/z-ai/glm-5.2": ("openrouter", "z-ai/glm-5.2"),
            "openrouter/openai/gpt-5.5": ("openrouter", "openai/gpt-5.5"),
            "openrouter/anthropic/claude-opus-5": ("openrouter", "anthropic/claude-opus-5"),
        }
        for name, expected in cases.items():
            with self.subTest(name):
                self.assertEqual(resolve_model(name), expected)

    def test_unroutable_models_fail_before_the_run(self):
        for name in (None, "", "openrouter/", "openrouter", "openai/o3", "mystery"):
            with self.subTest(name), self.assertRaises(ValueError):
                resolve_model(name)

    def test_openrouter_requires_a_vendor_model_id(self):
        for name in (
            "openrouter/gpt-5.5",
            "openrouter/ollama/llama3",
            "openrouter/zen/foo",
            "openrouter/go/foo",
            "openrouter/antigravity/foo",
            "openrouter/codex/gpt-5.5",
            "openrouter/~ollama/foo",
            "openrouter/OLLAMA/foo",
        ):
            with self.subTest(name), self.assertRaises(ValueError):
                resolve_model(name)
        self.assertEqual(resolve_model("openrouter/~openai/gpt-5.5"), ("openrouter", "~openai/gpt-5.5"))
        self.assertEqual(resolve_model("openrouter/OpenAI/gpt-5.5"), ("openrouter", "OpenAI/gpt-5.5"))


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
        self.assertIn(f"-p {shlex.quote(instruction)};", call.command)

    async def test_headless_hygiene_env_is_always_present(self):
        call, _ = await self.run_command(self.agent())
        for name, value in HEADLESS_ENV.items():
            with self.subTest(name):
                self.assertEqual(call.env.get(name), value)


class CredentialTests(AdapterTestCase):
    async def test_only_the_selected_provider_is_forwarded(self):
        os.environ.update(
            OPENAI_API_KEY=KEY, OPENAI_BASE_URL="http://proxy", ANTHROPIC_API_KEY="other", GITHUB_TOKEN="unrelated"
        )
        call, _ = await self.run_command(self.agent())
        self.assertEqual(call.env, {**HEADLESS_ENV, "OPENAI_API_KEY": KEY, "OPENAI_BASE_URL": "http://proxy"})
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
                self.assertEqual(call.env, {**HEADLESS_ENV, name: KEY})

    async def test_openrouter_forwards_its_key_and_bare_vendor_model(self):
        with mock.patch.dict(os.environ, {"OPENROUTER_API_KEY": KEY}):
            call, _ = await self.run_command(self.agent("openrouter/z-ai/glm-5.2"))
        self.assertEqual(call.env, {**HEADLESS_ENV, "OPENROUTER_API_KEY": KEY})
        self.assertIn("--model z-ai/glm-5.2 -p ", call.command)

    async def test_openrouter_forwards_its_base_url(self):
        env = {"OPENROUTER_API_KEY": KEY, "OPENROUTER_BASE_URL": "http://proxy"}
        with mock.patch.dict(os.environ, env):
            call, _ = await self.run_command(self.agent("openrouter/z-ai/glm-5.2"))
        self.assertEqual(call.env, {**HEADLESS_ENV, **env})

    async def test_empty_key_falls_through_and_extra_env_wins(self):
        os.environ.update(ANTHROPIC_API_KEY="", ANTHROPIC_AUTH_TOKEN=KEY)
        call, _ = await self.run_command(self.agent("anthropic/claude-opus-5"))
        self.assertEqual(call.env, {**HEADLESS_ENV, "ANTHROPIC_AUTH_TOKEN": KEY})
        os.environ["OPENAI_API_KEY"] = "host"
        call, _ = await self.run_command(self.agent(extra_env={"OPENAI_API_KEY": KEY}))
        self.assertEqual(call.env, {**HEADLESS_ENV, "OPENAI_API_KEY": KEY})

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
        self.assertEqual(call.env, HEADLESS_ENV)
        (uploaded,) = environment.uploads.values()
        stored = json.loads(uploaded)["providers"]
        self.assertEqual(list(stored), ["openai"])
        self.assertEqual(stored["openai"]["accessToken"], KEY)
        self.assertNotIn("refreshToken", stored["openai"])
        cleanup = environment.commands[-1].command
        self.assertIn("credentials.json", cleanup)
        self.assertIn("rm -f", cleanup)
        self.assertLess(cleanup.index("credentials.json"), cleanup.index("kill -TERM"))
        self.assertLess(cleanup.index("credentials.json"), cleanup.index("readlink .orchentra"))
        self.assertFalse(any(KEY in c.command for c in environment.commands))

    async def test_missing_or_expired_login_is_an_error(self):
        for providers, message in (
            ({"anthropic": {"apiKey": "x"}}, "no saved openai login"),
            ({"openai": {"accessToken": KEY, "expiresAt": 1000}}, "expired"),
        ):
            with self.subTest(message), self.assertRaisesRegex(ValueError, message):
                await self.run_command(self.agent(credentials_file=str(self.write_credentials(providers))))


class FallbackTests(AdapterTestCase):
    def setUp(self):
        super().setUp()
        os.environ.update(OPENAI_API_KEY=KEY, ANTHROPIC_API_KEY="anthropic-key-123", OPENROUTER_API_KEY="router-key-456")

    async def run_outcomes(self, agent, outcomes, log_text=None):
        if log_text is not None:
            (self.logs / "orchentra.txt").write_text(log_text)
        remaining = list(outcomes)
        calls = []

        class Environment(RecordingEnvironment):
            async def exec(self, command, cwd=None, env=None, timeout_sec=None, user=None):
                if " --model " not in command:
                    return await super().exec(command, cwd, env, timeout_sec, user)
                self.commands.append(SimpleNamespace(command=command, env=env or {}, user=user))
                calls.append(self.commands[-1])
                outcome = remaining.pop(0)
                return outcome() if callable(outcome) else outcome

        environment = Environment()
        await agent.run("do it", environment, AgentContext())
        return calls, environment

    @staticmethod
    def failed(stderr):
        return SimpleNamespace(return_code=1, stdout="", stderr=stderr)

    @staticmethod
    def succeeded():
        return SimpleNamespace(return_code=0, stdout="", stderr="")

    async def test_safety_refusal_in_log_retries_once_with_fallback_credentials(self):
        agent = self.agent(fallback_model="anthropic/claude-opus-5")
        refusal = "Error: I cannot assist with this request"
        calls, _ = await self.run_outcomes(
            agent, [self.failed(refusal), self.succeeded()], log_text=refusal + "\n"
        )
        self.assertEqual(len(calls), 2)
        self.assertIn("--model gpt-5.5 -p ", calls[0].command)
        self.assertEqual(calls[0].env, {**HEADLESS_ENV, "OPENAI_API_KEY": KEY})
        self.assertIn("--model claude-opus-5 -p ", calls[1].command)
        self.assertEqual(calls[1].env, {**HEADLESS_ENV, "ANTHROPIC_API_KEY": "anthropic-key-123"})

    async def test_refusal_phrases_in_log_trigger_the_fallback(self):
        phrases = (
            "Error: I cannot assist with this request",
            "Error: blocked by safety systems",
            "Error: content_policy violation",
            "Error: invalid_prompt",
            "Error: violates usage policy",
            "API Error: safety measures that flagged this request",
        )
        for phrase in phrases:
            with self.subTest(phrase):
                agent = self.agent(fallback_model="anthropic/claude-opus-5")
                calls, _ = await self.run_outcomes(
                    agent, [self.failed(phrase), self.succeeded()], log_text=phrase + "\n"
                )
                self.assertEqual(len(calls), 2)

    async def test_harbor_safety_refusal_error_triggers_without_a_log(self):
        def refuse():
            raise AgentSafetyRefusalError("blocked by safety systems")

        agent = self.agent(fallback_model="anthropic/claude-opus-5")
        calls, _ = await self.run_outcomes(agent, [refuse, self.succeeded()])
        self.assertEqual(len(calls), 2)

    async def test_openrouter_can_be_the_fallback_model(self):
        agent = self.agent(fallback_model="openrouter/z-ai/glm-5.2")
        refusal = "Error: I cannot assist with this request"
        calls, _ = await self.run_outcomes(
            agent, [self.failed(refusal), self.succeeded()], log_text=refusal + "\n"
        )
        self.assertIn("--model z-ai/glm-5.2 -p ", calls[1].command)
        self.assertEqual(calls[1].env, {**HEADLESS_ENV, "OPENROUTER_API_KEY": "router-key-456"})

    async def test_saved_login_is_resolved_for_the_fallback_provider(self):
        login = {"apiKey": "saved-anthropic", "refreshToken": "refresh"}
        credentials = self.write_credentials({"openai": {"apiKey": KEY}, "anthropic": login})
        agent = self.agent(fallback_model="anthropic/claude-opus-5", credentials_file=str(credentials))
        refusal = "Error: I cannot assist with this request"
        calls, environment = await self.run_outcomes(
            agent, [self.failed(refusal), self.succeeded()], log_text=refusal + "\n"
        )
        self.assertEqual(len(calls), 2)
        self.assertEqual(calls[0].env, HEADLESS_ENV)
        self.assertEqual(calls[1].env, HEADLESS_ENV)
        (uploaded,) = environment.uploads.values()
        stored = json.loads(uploaded)["providers"]
        self.assertEqual(list(stored), ["anthropic"])
        self.assertNotIn("refreshToken", stored["anthropic"])

    async def test_generic_failures_do_not_trigger_the_fallback(self):
        for phrase in ("Error: model overloaded", "Error: connection refused", "Error: authentication failed"):
            with self.subTest(phrase):
                (self.logs / "orchentra.txt").write_text(phrase + "\n")
                agent = self.agent(fallback_model="anthropic/claude-opus-5")
                remaining = [self.failed(phrase), self.succeeded()]
                calls = []

                class Environment(RecordingEnvironment):
                    async def exec(self, command, cwd=None, env=None, timeout_sec=None, user=None):
                        if " --model " not in command:
                            return await super().exec(command, cwd, env, timeout_sec, user)
                        self.commands.append(SimpleNamespace(command=command, env=env or {}, user=user))
                        calls.append(self.commands[-1])
                        return remaining.pop(0)

                with self.assertRaises(Exception):
                    await agent.run("do it", Environment(), AgentContext())
                self.assertEqual(len(calls), 1)

    async def test_no_fallback_model_preserves_the_failure(self):
        refusal = "Error: I cannot assist with this request"
        (self.logs / "orchentra.txt").write_text(refusal + "\n")
        calls = []
        remaining = [self.failed(refusal), self.succeeded()]

        class Environment(RecordingEnvironment):
            async def exec(self, command, cwd=None, env=None, timeout_sec=None, user=None):
                if " --model " not in command:
                    return await super().exec(command, cwd, env, timeout_sec, user)
                self.commands.append(SimpleNamespace(command=command, env=env or {}, user=user))
                calls.append(self.commands[-1])
                return remaining.pop(0)

        with self.assertRaises(Exception):
            await self.agent().run("do it", Environment(), AgentContext())
        self.assertEqual(len(calls), 1)

    def test_safety_word_in_tool_output_is_not_a_refusal(self):
        (self.logs / "orchentra.txt").write_text("the safety checklist passed\nError: authentication failed\n")
        agent = self.agent(fallback_model="anthropic/claude-opus-5")
        self.assertFalse(agent._is_safety_refusal(RuntimeError("stdout: Error: authentication failed")))

    def test_refusal_on_an_error_line_in_the_log_counts(self):
        (self.logs / "orchentra.txt").write_text("some tool output\nError: I cannot assist with this request\n")
        agent = self.agent(fallback_model="anthropic/claude-opus-5")
        self.assertTrue(agent._is_safety_refusal(RuntimeError("Error: authentication failed")))

    def test_tool_output_error_phrase_before_auth_failure_is_not_a_refusal(self):
        (self.logs / "orchentra.txt").write_text("tool output: Error: invalid_prompt\nError: authentication failed\n")
        agent = self.agent(fallback_model="anthropic/claude-opus-5")
        self.assertFalse(agent._is_safety_refusal(RuntimeError("Error: authentication failed")))

    def test_earlier_recovered_refusal_in_log_and_output_is_not_a_refusal(self):
        text = "Error: invalid_prompt\nsome recovered output\nError: 401 authentication failed\n"
        (self.logs / "orchentra.txt").write_text(text)
        agent = self.agent(fallback_model="anthropic/claude-opus-5")
        self.assertFalse(agent._is_safety_refusal(RuntimeError(f"failed\nstdout:\n{text}")))

    def test_earlier_recovered_refusal_in_output_without_a_log_is_not_a_refusal(self):
        agent = self.agent(fallback_model="anthropic/claude-opus-5")
        text = "Error: invalid_prompt\nsome recovered output\nError: 401 authentication failed\n"
        self.assertFalse(agent._is_safety_refusal(RuntimeError(text)))
        refusal = "Error: invalid_prompt\nError: I cannot assist with this request\n"
        self.assertTrue(agent._is_safety_refusal(RuntimeError(refusal)))

    def test_symlinked_log_is_not_read_for_a_refusal(self):
        outside = self.tmp / "outside.txt"
        outside.write_text("Error: I cannot assist with this request\n")
        (self.logs / "orchentra.txt").symlink_to(outside)
        agent = self.agent(fallback_model="anthropic/claude-opus-5")
        self.assertFalse(agent._is_safety_refusal(RuntimeError("Error: authentication failed")))
        self.assertEqual(outside.read_text(), "Error: I cannot assist with this request\n")

    def test_fifo_log_is_not_read_for_a_refusal(self):
        os.mkfifo(self.logs / "orchentra.txt")
        agent = self.agent(fallback_model="anthropic/claude-opus-5")
        executor = concurrent.futures.ThreadPoolExecutor(max_workers=1)
        try:
            future = executor.submit(agent._is_safety_refusal, RuntimeError("Error: authentication failed"))
            self.assertFalse(future.result(timeout=5))
        finally:
            executor.shutdown(wait=False)

    async def test_fallback_is_tried_only_once(self):
        refusal = "Error: I cannot assist with this request"
        agent = self.agent(fallback_model="anthropic/claude-opus-5")
        calls = []
        remaining = [self.failed(refusal), self.failed(refusal), self.succeeded()]

        class Environment(RecordingEnvironment):
            async def exec(self, command, cwd=None, env=None, timeout_sec=None, user=None):
                if " --model " not in command:
                    return await super().exec(command, cwd, env, timeout_sec, user)
                self.commands.append(SimpleNamespace(command=command, env=env or {}, user=user))
                calls.append(self.commands[-1])
                return remaining.pop(0)

        (self.logs / "orchentra.txt").write_text(refusal + "\n")
        with self.assertRaises(Exception):
            await agent.run("do it", Environment(), AgentContext())
        self.assertEqual(len(calls), 2)

    @staticmethod
    def traces(stdout, return_code=0):
        return SimpleNamespace(return_code=return_code, stdout=stdout, stderr="")

    async def trace_run(self, agent, model_outcomes, ls_outcomes, rm_outcome):
        calls = []
        rm_commands = []
        remaining_models = list(model_outcomes)
        remaining_ls = list(ls_outcomes)

        class Environment(RecordingEnvironment):
            async def exec(self, command, cwd=None, env=None, timeout_sec=None, user=None):
                if " --model " in command:
                    self.commands.append(SimpleNamespace(command=command, env=env or {}, user=user))
                    calls.append(self.commands[-1])
                    outcome = remaining_models.pop(0)
                    return outcome() if callable(outcome) else outcome
                if bun_mode(command) == "list":
                    self.commands.append(SimpleNamespace(command=command, env=env or {}, user=user))
                    outcome = remaining_ls.pop(0)
                    outcome = outcome() if callable(outcome) else outcome
                    if outcome.return_code != 0:
                        return outcome
                    names = [line for line in (outcome.stdout or "").splitlines() if line]
                    return SimpleNamespace(return_code=0, stdout=json.dumps({"names": names}), stderr="")
                if bun_mode(command) == "discard":
                    self.commands.append(SimpleNamespace(command=command, env=env or {}, user=user))
                    parts = shlex.split(command)
                    names = parts[parts.index("discard") + 1:]
                    rm_commands.append("discard " + " ".join(names))
                    outcome = rm_outcome() if callable(rm_outcome) else rm_outcome
                    if outcome.return_code == 0 and not (outcome.stdout or "").strip():
                        return SimpleNamespace(return_code=0, stdout='{"ok": true}', stderr="")
                    return outcome
                return await super().exec(command, cwd, env, timeout_sec, user)

        raised = None
        try:
            await agent.run("do it", Environment(), AgentContext())
        except Exception as error:
            raised = error
        return calls, rm_commands, raised

    async def test_earlier_recovered_refusal_before_auth_failure_does_not_retry(self):
        text = "Error: invalid_prompt\nsome recovered output\nError: 401 authentication failed\n"
        (self.logs / "orchentra.txt").write_text(text)
        agent = self.agent(fallback_model="anthropic/claude-opus-5")
        calls, rm_commands, raised = await self.trace_run(
            agent,
            [self.failed("Error: invalid_prompt\nError: 401 authentication failed\n"), self.succeeded()],
            [self.traces(""), self.traces(""), self.traces("")],
            self.succeeded(),
        )
        self.assertIsNotNone(raised)
        self.assertIn("401 authentication failed", str(raised))
        self.assertEqual(len(calls), 1)
        self.assertEqual(rm_commands, [])

    async def test_failed_initial_trace_snapshot_aborts_the_fallback(self):
        refusal = "Error: I cannot assist with this request"

        def explode():
            raise RuntimeError("ls exploded")

        for label, outcome in (("return code", self.traces("", return_code=1)), ("exception", explode)):
            with self.subTest(label):
                (self.logs / "orchentra.txt").write_text(refusal + "\n")
                agent = self.agent(fallback_model="anthropic/claude-opus-5")
                calls, rm_commands, raised = await self.trace_run(
                    agent,
                    [self.failed(refusal), self.succeeded()],
                    [outcome, self.traces("old\n"), self.traces("old\nprimary\n")],
                    self.succeeded(),
                )
                self.assertIsNotNone(raised)
                self.assertIn("cannot assist", str(raised))
                self.assertEqual(len(calls), 1)
                self.assertEqual(rm_commands, [])

    async def test_failed_trace_discard_aborts_the_fallback(self):
        refusal = "Error: I cannot assist with this request"

        def explode():
            raise RuntimeError("rm exploded")

        cases = (
            ("rm fails", self.traces("old\nprimary\n"), self.failed(""), self.traces("old\nprimary\n"), True),
            ("rm raises", self.traces("old\nprimary\n"), explode, self.traces("old\n"), True),
            ("trace remains", self.traces("old\nprimary\n"), self.succeeded(), self.traces("old\nprimary\n"), True),
            ("snapshot fails", self.traces("", return_code=1), self.succeeded(), self.traces("old\n"), False),
        )
        for label, after, rm_outcome, recheck, expect_rm in cases:
            with self.subTest(label):
                (self.logs / "orchentra.txt").write_text(refusal + "\n")
                agent = self.agent(fallback_model="anthropic/claude-opus-5")
                calls, rm_commands, raised = await self.trace_run(
                    agent,
                    [self.failed(refusal), self.succeeded()],
                    [self.traces("old\n"), after, recheck, self.traces("old\n")],
                    rm_outcome,
                )
                self.assertIsNotNone(raised)
                self.assertIn("cannot assist", str(raised))
                self.assertEqual(len(calls), 1)
                expected = ["discard primary"] if expect_rm else []
                self.assertEqual(rm_commands, expected)

    async def test_successful_trace_discard_retries_with_the_fallback(self):
        refusal = "Error: I cannot assist with this request"
        (self.logs / "orchentra.txt").write_text(refusal + "\n")
        agent = self.agent(fallback_model="anthropic/claude-opus-5")
        calls, rm_commands, raised = await self.trace_run(
            agent,
            [self.failed(refusal), self.succeeded()],
            [self.traces("old\n"), self.traces("old\nprimary\n"), self.traces("old\n")],
            self.succeeded(),
        )
        self.assertIsNone(raised)
        self.assertEqual(len(calls), 2)
        self.assertIn("--model claude-opus-5 -p ", calls[1].command)
        self.assertEqual(rm_commands, ["discard primary"])


class CleanupTests(AdapterTestCase):
    def setUp(self):
        super().setUp()
        os.environ["OPENAI_API_KEY"] = KEY

    def cleanup_command(self, environment):
        return next(c for c in environment.commands if "readlink .orchentra" in c.command)

    async def test_cli_runs_in_its_own_process_group_when_setsid_exists(self):
        call, _ = await self.run_command(self.agent())
        self.assertIn("command -v setsid", call.command)
        self.assertIn("exec setsid ", call.command)

    async def test_cleanup_kills_process_group_term_then_kill_before_export(self):
        _, environment = await self.run_command(self.agent())
        cleanup = self.cleanup_command(environment).command
        self.assertIn('kill -TERM -- "-$p" "$p"', cleanup)
        self.assertIn('kill -KILL -- "-$p" "$p"', cleanup)
        self.assertIn('case "$p" in', cleanup)
        self.assertIn("*[!0-9]*", cleanup)
        self.assertIn("set -e;", cleanup)
        self.assertLess(cleanup.index("kill -TERM"), cleanup.index("kill -KILL"))
        self.assertLess(cleanup.index("kill -KILL"), cleanup.index("readlink .orchentra"))
        self.assertIn('if [ "$code" -eq 1 ]; then cp -R "$trace"', cleanup)
        self.assertIn('elif [ "$code" -ne 0 ]; then exit 1; fi', cleanup)

    async def test_launch_keeps_the_pid_file_for_the_finally_cleanup(self):
        call, _ = await self.run_command(self.agent())
        self.assertIn("echo $! > /tmp/orchentra-harbor/pid", call.command)
        self.assertNotIn("rm -f /tmp/orchentra-harbor/pid", call.command)
        self.assertIn("wait $! ||", call.command)

    async def test_failure_output_keeps_only_the_last_error_block_in_the_command(self):
        call, _ = await self.run_command(self.agent())
        self.assertIn("awk '/^(\\033\\[[0-9;]*m)*((API )?[Ee]rror: |orchentra needs )/", call.command)
        self.assertNotIn("grep -aE", call.command)
        self.assertNotIn("tail -n 5", call.command)

    async def awk_filter_output(self, log_bytes):
        call, _ = await self.run_command(self.agent())
        program = call.command.split("awk '", 1)[1].split("'", 1)[0]
        log = self.tmp / "sample.log"
        log.write_bytes(log_bytes)
        result = subprocess.run(["awk", program, str(log)], capture_output=True, check=True)
        return result.stdout.decode()

    async def test_awk_filter_keeps_the_last_completed_error_block(self):
        cases = (
            (b"Error: invalid_prompt\nfinished\n\n", "Error: invalid_prompt\n"),
            (
                b"Error: invalid_prompt\nsome recovered output\nError: 401 unauthorized\ncleanup done\n",
                "Error: 401 unauthorized\n",
            ),
        )
        for log_bytes, expected in cases:
            with self.subTest(log_bytes):
                self.assertEqual(await self.awk_filter_output(log_bytes), expected)

    async def test_awk_filter_matches_api_errors_with_ansi_prefixes(self):
        cases = (
            (b"API Error: invalid_prompt\n", "API Error: invalid_prompt\n"),
            (b"\x1b[31mAPI Error: invalid_prompt\x1b[0m\n", "\x1b[31mAPI Error: invalid_prompt\x1b[0m\n"),
            (b"\x1b[33mAPI Error: invalid_prompt\x1b[0m\n", "\x1b[33mAPI Error: invalid_prompt\x1b[0m\n"),
            (b"\x1b[33mError: invalid_prompt\x1b[0m\n", "\x1b[33mError: invalid_prompt\x1b[0m\n"),
        )
        for log_bytes, expected in cases:
            with self.subTest(log_bytes):
                self.assertEqual(await self.awk_filter_output(log_bytes), expected)

    async def test_cleanup_passes_a_thirty_second_timeout(self):
        timeouts = {}

        class Environment(RecordingEnvironment):
            async def exec(self, command, cwd=None, env=None, timeout_sec=None, user=None):
                if "readlink .orchentra" in command:
                    timeouts["cleanup"] = timeout_sec
                return await super().exec(command, cwd, env, timeout_sec, user)

        await self.agent().run("do it", Environment(), AgentContext())
        self.assertEqual(timeouts["cleanup"], 30)

    async def test_cleanup_failure_on_success_still_masks_logs_without_leaking(self):
        (self.logs / "orchentra.txt").write_text(f"leaked {KEY}\n")

        class Environment(RecordingEnvironment):
            async def exec(self, command, cwd=None, env=None, timeout_sec=None, user=None):
                if "readlink .orchentra" in command:
                    raise RuntimeError(f"cleanup exploded {KEY}")
                return await super().exec(command, cwd, env, timeout_sec, user)

        agent = self.agent()
        with self.assertLogs(agent.logger, "WARNING") as logs:
            await agent.run("do it", Environment(), AgentContext())
        self.assertIn("cleanup", "\n".join(logs.output).lower())
        self.assertNotIn(KEY, "\n".join(logs.output))
        self.assertNotIn(KEY, (self.logs / "orchentra.txt").read_text())

    async def test_cleanup_failure_does_not_mask_the_trial_failure(self):
        class Environment(RecordingEnvironment):
            async def exec(self, command, cwd=None, env=None, timeout_sec=None, user=None):
                if "readlink .orchentra" in command:
                    raise RuntimeError(f"cleanup exploded {KEY}")
                if " --model " in command:
                    self.commands.append(SimpleNamespace(command=command, env=env or {}, user=user))
                    return SimpleNamespace(return_code=1, stdout="", stderr="Error: model overloaded")
                return await super().exec(command, cwd, env, timeout_sec, user)

        agent = self.agent()
        with self.assertLogs(agent.logger, "WARNING"):
            with self.assertRaises(Exception) as raised:
                await agent.run("do it", Environment(), AgentContext())
        self.assertIn("model overloaded", str(raised.exception))
        self.assertNotIn(KEY, str(raised.exception))

    async def test_cleanup_failure_blocks_the_fallback_retry(self):
        os.environ["ANTHROPIC_API_KEY"] = "anthropic-key-123"
        refusal = "Error: I cannot assist with this request"
        (self.logs / "orchentra.txt").write_text(refusal + "\n")
        calls = []

        class Environment(RecordingEnvironment):
            async def exec(self, command, cwd=None, env=None, timeout_sec=None, user=None):
                if "readlink .orchentra" in command:
                    raise RuntimeError(f"cleanup exploded {KEY}")
                if " --model " in command:
                    self.commands.append(SimpleNamespace(command=command, env=env or {}, user=user))
                    calls.append(self.commands[-1])
                    return SimpleNamespace(return_code=1, stdout="", stderr=refusal)
                return await super().exec(command, cwd, env, timeout_sec, user)

        agent = self.agent(fallback_model="anthropic/claude-opus-5")
        with self.assertLogs(agent.logger, "WARNING"):
            with self.assertRaises(Exception) as raised:
                await agent.run("do it", Environment(), AgentContext())
        self.assertIn("cannot assist", str(raised.exception))
        self.assertEqual(len(calls), 1)
        self.assertFalse(agent._last_cleanup_ok)

    async def test_cleanup_nonzero_exit_blocks_the_fallback_retry(self):
        os.environ["ANTHROPIC_API_KEY"] = "anthropic-key-123"
        refusal = "Error: I cannot assist with this request"
        (self.logs / "orchentra.txt").write_text(refusal + "\n")
        calls = []

        class Environment(RecordingEnvironment):
            async def exec(self, command, cwd=None, env=None, timeout_sec=None, user=None):
                if "readlink .orchentra" in command:
                    return SimpleNamespace(return_code=1, stdout="", stderr="cleanup failed")
                if " --model " in command:
                    self.commands.append(SimpleNamespace(command=command, env=env or {}, user=user))
                    calls.append(self.commands[-1])
                    return SimpleNamespace(return_code=1, stdout="", stderr=refusal)
                return await super().exec(command, cwd, env, timeout_sec, user)

        agent = self.agent(fallback_model="anthropic/claude-opus-5")
        with self.assertLogs(agent.logger, "WARNING"):
            with self.assertRaises(Exception):
                await agent.run("do it", Environment(), AgentContext())
        self.assertEqual(len(calls), 1)
        self.assertFalse(agent._last_cleanup_ok)

    async def test_masking_failure_is_logged_without_replacing_the_run(self):
        agent = self.agent()
        failure = mock.patch.object(agent, "_mask_secrets", side_effect=RuntimeError(f"mask boom {KEY}"))
        with failure, self.assertLogs(agent.logger, "WARNING") as logs:
            await self.run_command(agent)
        output = "\n".join(logs.output)
        self.assertIn("Failed to mask", output)
        self.assertNotIn(KEY, output)

    async def test_hung_cleanup_times_out_without_masking_and_still_masks_logs(self):
        (self.logs / "orchentra.txt").write_text(f"leaked {KEY}\n")

        class Environment(RecordingEnvironment):
            async def exec(self, command, cwd=None, env=None, timeout_sec=None, user=None):
                if "readlink .orchentra" in command:
                    await asyncio.sleep(30)
                return await super().exec(command, cwd, env, timeout_sec, user)

        real_timeout = asyncio.timeout

        def short_timeout(seconds):
            return real_timeout(0.05)

        agent = self.agent()
        started = time.monotonic()
        with mock.patch.object(orchentra_agent.asyncio, "timeout", short_timeout):
            with self.assertLogs(agent.logger, "WARNING"):
                await agent.run("do it", Environment(), AgentContext())
        self.assertLess(time.monotonic() - started, 10)
        self.assertNotIn(KEY, (self.logs / "orchentra.txt").read_text())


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

    async def test_preinstalled_bun_download_is_guarded_by_a_version_check(self):
        _, call = await self.install(self.agent())
        self.assertIn("[ -x ", call.command)
        self.assertIn("/bun/bin/bun", call.command)
        self.assertIn("bin/bun\" --version", call.command)
        self.assertIn("grep -Eq", call.command)
        self.assertIn(orchentra_agent.BUN_VERSION, call.command)
        self.assertLess(call.command.index("if ["), call.command.index("bun.sh/install"))
        self.assertLess(
            call.command.index("bun.sh/install"),
            call.command.index("fi;", call.command.index("bun.sh/install")),
        )
        self.assertIn(
            f"curl -fsSL --retry 3 -o /tmp/bun-install.sh https://bun.sh/install; "
            f"SHELL=/bin/sh bash -s bun-v{orchentra_agent.BUN_VERSION} < /tmp/bun-install.sh; "
            "rm -f /tmp/bun-install.sh; fi;",
            call.command,
        )
        self.assertNotIn("https://bun.sh/install &&", call.command)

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
        for command in ("curl", "bash", "git", "unzip", "tar"):
            self.assertIn(f"command -v {command} ", checked)

    async def test_installed_version_skips_the_reinstall(self):
        agent = self.agent()
        check = mock.AsyncMock(return_value=True)

        class HelpEnvironment(RecordingEnvironment):
            async def exec(self, command, cwd=None, env=None, timeout_sec=None, user=None):
                if "--help" in command:
                    self.commands.append(SimpleNamespace(command=command, env=env or {}, user=user))
                    return SimpleNamespace(return_code=0, stdout="--execution-profile <profile>", stderr="")
                return await super().exec(command, cwd, env, timeout_sec, user)

        with mock.patch.object(agent, "is_requested_version_installed", new=check):
            environment = HelpEnvironment()
            await agent.install(environment)
        check.assert_awaited_once()
        checked = "\n".join(c.command for c in environment.commands)
        self.assertIn("command -v git ", checked)
        self.assertNotIn("bun.sh/install", checked)
        self.assertNotIn("@athreanlab/orchentra@", checked)
        self.assertEqual(environment.uploads, {})

    async def test_installed_version_without_the_flag_reinstalls(self):
        agent = self.agent()
        check = mock.AsyncMock(return_value=True)
        with mock.patch.object(agent, "is_requested_version_installed", new=check):
            environment = RecordingEnvironment()
            await agent.install(environment)
        checked = "\n".join(c.command for c in environment.commands)
        self.assertIn("bun.sh/install", checked)

    async def test_dependencies_are_ensured_before_the_installed_check(self):
        order = []

        class OrderEnvironment(RecordingEnvironment):
            async def exec(self, command, cwd=None, env=None, timeout_sec=None, user=None):
                order.append("exec")
                if "--help" in command:
                    return SimpleNamespace(return_code=0, stdout="--execution-profile <profile>", stderr="")
                return await super().exec(command, cwd, env, timeout_sec, user)

        async def check(environment):
            order.append("check")
            return True

        agent = self.agent()
        with mock.patch.object(agent, "is_requested_version_installed", new=mock.AsyncMock(side_effect=check)):
            await agent.install(OrderEnvironment())
        self.assertLess(order.index("exec"), order.index("check"))

    async def test_local_dir_reinstalls_even_when_a_version_is_installed(self):
        tarball = make_tarball(self.tmp / "orchentra.tgz")
        agent = self.agent(local_dir=str(tarball))
        check = mock.AsyncMock(return_value=True)
        with mock.patch.object(agent, "is_requested_version_installed", new=check):
            environment, call = await self.install(agent)
        check.assert_not_awaited()
        self.assertEqual(environment.uploads, {"/installed-agent/orchentra.tgz": tarball.read_bytes()})
        self.assertIn("bun.sh/install", call.command)

    async def test_system_dependencies_cover_the_daytona_toolchain(self):
        class AptEnvironment(RecordingEnvironment):
            async def exec(self, command, cwd=None, env=None, timeout_sec=None, user=None):
                result = await super().exec(command, cwd, env, timeout_sec, user)
                if "for manager in apt-get" in command:
                    return SimpleNamespace(return_code=0, stdout="apt-get", stderr="")
                return result

        environment = AptEnvironment()
        await self.agent().install(environment)
        checked = "\n".join(c.command for c in environment.commands)
        for command in ("curl", "bash", "git", "unzip", "tar"):
            with self.subTest(command):
                self.assertIn(f"command -v {command} ", checked)
        self.assertIn("ca-certificates", checked)

    async def test_alpine_installs_libgcc_and_libstdc(self):
        _, call = await self.install(self.agent())
        self.assertIn("apk add --no-cache libgcc libstdc++", call.command)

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


class BunFastPathTests(AdapterTestCase):
    def setUp(self):
        super().setUp()
        self.workspace = self.tmp / "app"
        self.workspace.mkdir()
        self.install_dir = self.tmp / "installed-agent"
        patch = mock.patch.object(orchentra_agent, "INSTALL_DIR", PurePosixPath(self.install_dir))
        patch.start()
        self.addCleanup(patch.stop)
        shim = self.tmp / "shim"
        shim.mkdir()
        curl = shim / "curl"
        curl.write_text(
            '#!/bin/sh\necho called >> "$HOME/curl-marker"\n'
            'prev=""\nfor a in "$@"; do if [ "$prev" = "-o" ]; then : > "$a"; fi; prev="$a"; done\n'
        )
        curl.chmod(0o755)
        os.environ["PATH"] = f"{shim}:{os.environ['PATH']}"

    def write_bun(self, version):
        bun = self.install_dir / "bun/bin/bun"
        bun.parent.mkdir(parents=True, exist_ok=True)
        bun.write_text(
            "#!/bin/sh\n"
            'for a in "$@"; do if [ "$a" = "--help" ]; then echo "--execution-profile"; exit 0; fi; done\n'
            f'if [ "$1" = "--version" ]; then echo "{version}"; exit 0; fi\n'
            'if [ "$1" = "add" ]; then echo "add" >> "$HOME/bun-add-marker"; exit 0; fi\n'
            "exit 0\n"
        )
        bun.chmod(0o755)

    async def install_with_bun(self, version):
        self.write_bun(version)
        for marker in ("curl-marker", "bun-add-marker"):
            (self.tmp / marker).unlink(missing_ok=True)
        await self.agent().install(LocalEnvironment(self.workspace, self.tmp))

    async def test_new_enough_bun_skips_the_download(self):
        for version in (orchentra_agent.BUN_VERSION, "1.3.20", "1.4.0", "2.0.0"):
            with self.subTest(version):
                await self.install_with_bun(version)
                self.assertFalse((self.tmp / "curl-marker").exists())
                self.assertTrue((self.tmp / "bun-add-marker").exists())

    async def test_older_bun_still_downloads(self):
        for version in ("1.3.13", "1.2.0", "0.9.9", "1.3", "1.3.14-beta", "v1.3.14"):
            with self.subTest(version):
                await self.install_with_bun(version)
                self.assertTrue((self.tmp / "curl-marker").exists())
                self.assertTrue((self.tmp / "bun-add-marker").exists())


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

    def test_token_counts_tolerate_missing_and_null_fields(self):
        cases = (
            (None, (0, 0, 0)),
            ({}, (0, 0, 0)),
            ({"inputTokens": None, "cacheReadTokens": None, "cacheCreationTokens": None, "outputTokens": 5}, (0, 0, 5)),
            ({"inputTokens": 10, "outputTokens": None}, (10, 0, 0)),
            (TOTAL, (210, 80, 40)),
        )
        for usage, expected in cases:
            with self.subTest(usage):
                self.assertEqual(orchentra_agent.token_counts(usage), expected)

    def test_null_usage_fields_do_not_crash_the_export(self):
        null_usage = {key: None for key in TOTAL}
        events = [*EVENTS[:8], {"kind": "usage", "step": 1, "turn": null_usage, "cumulative": null_usage}]
        self.write_trace(events=events, manifest=None)
        context, trajectory = self.populate()
        self.assertIsNotNone(trajectory)
        self.assertEqual((context.n_input_tokens, context.n_output_tokens), (0, 0))

    def test_missing_or_null_turn_and_cumulative_do_not_crash(self):
        variants = (
            {"kind": "usage", "step": 1},
            {"kind": "usage", "step": 1, "turn": None, "cumulative": None},
        )
        for variant in variants:
            with self.subTest(variant):
                trajectory = orchentra_agent.build_trajectory([*EVENTS[:8], variant], {})
                self.assertIsNotNone(trajectory)
                metrics = trajectory.steps[1].metrics
                self.assertEqual((metrics.prompt_tokens, metrics.cached_tokens, metrics.completion_tokens), (0, 0, 0))

    def test_trace_without_started_at_cannot_steal_the_root(self):
        cases = (
            ("missing", [{"kind": "user_message", "content": "child"}, {"kind": "text", "delta": "child text"}]),
            ("null", [{**EVENTS[0], "traceId": "child-null", "startedAt": None}, *EVENTS[1:3]]),
        )
        self.write_trace()
        for label, child in cases:
            with self.subTest(label):
                self.write_trace(f"child-{label}", child, None)
                _, trajectory = self.populate()
                self.assertIsNotNone(trajectory)
                self.assertEqual(trajectory.trajectory_id, "root")

    def test_trajectory_write_does_not_follow_a_planted_symlink(self):
        self.write_trace()
        outside = self.tmp / "outside.json"
        outside.write_text("keep me")
        (self.logs / "trajectory.json").symlink_to(outside)
        self.populate()
        self.assertEqual(outside.read_text(), "keep me")
        self.assertFalse((self.logs / "trajectory.json").is_symlink())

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

    async def test_repeated_tail_after_half_masked_key_is_removed(self):
        os.environ["OPENAI_API_KEY"] = KEY
        agent = self.agent()
        await self.run_command(agent)
        tail = KEY[9:]
        deltas = [
            {"kind": "text", "delta": "<REDACTED>"},
            {"kind": "text", "delta": tail},
            {"kind": "text", "delta": tail},
        ]
        self.write_trace(events=[*EVENTS[:3], *deltas])
        _, trajectory = self.populate(agent)
        self.assertEqual(trajectory.steps[1].message, "[REDACTED]")
        self.assertNotIn(tail, (self.logs / "trajectory.json").read_text())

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


class WriteTextNoFollowFallbackTests(AdapterTestCase):
    def test_fallback_refuses_a_symlink(self):
        outside = self.tmp / "outside.txt"
        outside.write_text("keep me")
        link = self.tmp / "link.txt"
        link.symlink_to(outside)
        with self.assertRaises(OSError):
            orchentra_agent._write_text_no_follow_fallback(link, "changed")
        self.assertEqual(outside.read_text(), "keep me")
        self.assertTrue(link.is_symlink())

    def test_fallback_writes_a_regular_file(self):
        path = self.tmp / "plain.txt"
        orchentra_agent._write_text_no_follow_fallback(path, "hello")
        self.assertEqual(path.read_text(), "hello")


class RedactionEdgeTests(AdapterTestCase):
    def agent_with_secret(self):
        agent = self.agent()
        agent._secrets.add(KEY)
        return agent

    def test_redact_repeat_suffix_after_marker(self):
        agent = self.agent_with_secret()
        tail = KEY[9:]
        self.assertEqual(agent._redact(f"<REDACTED>{tail}{tail}"), "[REDACTED]")

    def test_redact_marker_tail_multiple_times(self):
        agent = self.agent_with_secret()
        tail = KEY[9:]
        self.assertEqual(agent._redact(f"<REDACTED>{tail}<REDACTED>{tail}"), "[REDACTED][REDACTED]")

    def test_redact_overlapping_suffixes(self):
        agent = self.agent_with_secret()
        text = f"<REDACTED>{KEY[5:]}<REDACTED>{KEY[12:]}<REDACTED>{KEY[5:]}"
        self.assertEqual(agent._redact(text), "[REDACTED][REDACTED][REDACTED]")

    def test_redact_marker_before_full_secret_and_tail(self):
        agent = self.agent_with_secret()
        self.assertEqual(agent._redact(f"<REDACTED>{KEY}{KEY[9:]}"), "[REDACTED]")

    def test_redact_nested_markers(self):
        agent = self.agent_with_secret()
        self.assertEqual(agent._redact(f"<REDACTED><REDACTED>{KEY[9:]}"), "[REDACTED]")

    def test_redact_square_marker_repeat_suffix(self):
        agent = self.agent_with_secret()
        self.assertEqual(agent._redact(f"[REDACTED]{KEY[9:]}"), "[REDACTED]")

    def test_redact_repeated_short_suffixes(self):
        agent = self.agent_with_secret()
        for length in (1, 4, 7):
            with self.subTest(length):
                rest = KEY[-length:]
                self.assertEqual(agent._redact(f"<REDACTED>{rest}{rest}"), "[REDACTED]")

    def test_scrub_cyclic_list_in_exception_args(self):
        agent = self.agent_with_secret()
        cyclic = [KEY]
        cyclic.append(cyclic)
        error = ValueError("outer", cyclic)
        scrubbed = agent._scrub(error)  # Must not raise RecursionError.
        self.assertIs(scrubbed, error)
        self.assertNotIn(KEY, repr(scrubbed.args))
        self.assertEqual(cyclic[0], "[REDACTED]")
        self.assertIs(cyclic[1], cyclic)

    def test_scrub_cyclic_dict(self):
        agent = self.agent_with_secret()
        cyclic = {"k": KEY}
        cyclic["self"] = cyclic
        scrubbed = agent._scrub(cyclic)  # Must not raise RecursionError.
        self.assertNotIn(KEY, repr(scrubbed))
        self.assertEqual(scrubbed["k"], "[REDACTED]")
        self.assertIs(scrubbed["self"], scrubbed)

    def test_scrub_cyclic_tuple_through_list(self):
        agent = self.agent_with_secret()
        cyclic = ([],)
        cyclic[0].append(cyclic)
        cyclic[0].append(KEY)
        scrubbed = agent._scrub(cyclic)  # Must not raise RecursionError.
        self.assertNotIn(KEY, repr(scrubbed))
        self.assertNotIn(KEY, repr(cyclic))
        self.assertEqual(scrubbed[0][1], "[REDACTED]")

    def test_scrub_tuple_secret_before_cyclic_list(self):
        agent = self.agent_with_secret()
        cyclic = (KEY, [])
        cyclic[1].append(cyclic)
        scrubbed = agent._scrub(cyclic)  # Must not raise RecursionError.
        self.assertEqual(scrubbed[0], "[REDACTED]")
        self.assertIs(scrubbed[1][0], scrubbed)
        self.assertEqual(repr(scrubbed), "('[REDACTED]', [(...)])")
        self.assertNotIn(KEY, repr(scrubbed))

    def test_scrub_tuple_secret_before_cyclic_dict(self):
        agent = self.agent_with_secret()
        cyclic = (KEY, {})
        cyclic[1]["self"] = cyclic
        scrubbed = agent._scrub(cyclic)  # Must not raise RecursionError.
        self.assertEqual(scrubbed[0], "[REDACTED]")
        self.assertIs(scrubbed[1]["self"], scrubbed)
        self.assertNotIn(KEY, repr(scrubbed))

    def test_scrub_tuple_wrapped_in_a_tuple_inside_its_cyclic_list(self):
        agent = self.agent_with_secret()
        cyclic_list = []
        cyclic = (KEY, cyclic_list)
        cyclic_list.append((cyclic,))
        scrubbed = agent._scrub(cyclic)  # Must not raise RecursionError.
        self.assertNotIn(KEY, repr(scrubbed))

    def test_redact_without_a_marker_returns_the_text_unchanged(self):
        agent = self.agent_with_secret()
        self.assertEqual(agent._redact("ordinary log line"), "ordinary log line")
        self.assertEqual(agent._redact(f"tail {KEY[9:]} only"), f"tail {KEY[9:]} only")

    def test_scrub_list_referencing_its_exception(self):
        agent = self.agent_with_secret()
        cyclic = [KEY]
        error = RuntimeError(cyclic)
        cyclic.append(error)
        agent._scrub(error)  # Must not raise RecursionError.
        self.assertNotIn(KEY, repr(error.args))
        self.assertEqual(cyclic[0], "[REDACTED]")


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

    async def test_cyclic_exception_args_are_raised_without_secrets(self):
        def outcome():
            cyclic = [KEY]
            cyclic.append(cyclic)
            error = RuntimeError("outer", cyclic)
            raise error

        message, logged = await self.fail_run(self.agent(), outcome)
        self.assertIn("outer", message)
        self.assertNotIn(KEY, message)
        self.assertNotIn(KEY, logged)
        self.assertNotIn(KEY, repr(self.raised.args))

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
        self.cli.write_text("#!/usr/bin/env bash\n" + bun_dispatch_script() + body)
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
        (self.tmp / "break-snapshot").write_text("")
        with self.assertRaises(NonZeroAgentExitCodeError):
            await self.execute()
        self.assertFalse((self.tmp / "started").exists())
        self.assertEqual(list(self.logs.rglob("events.jsonl")), [])

    async def test_unreadable_trace_snapshot_exports_nothing(self):
        self.write_project_trace("old", "2020-01-01T00:00:00.000Z")
        self.write_cli("mkdir -p .orchentra/traces/new && echo '{}' > .orchentra/traces/new/events.jsonl\n")
        self.break_command("grep", 2)
        agent = await self.execute()
        self.assertEqual(list(self.logs.rglob("events.jsonl")), [])
        self.assertFalse(agent._last_cleanup_ok)

    async def test_project_symlink_is_kept(self):
        target = self.tmp / "shared"
        target.mkdir()
        (self.workspace / ".orchentra").symlink_to(target)
        self.write_cli("mkdir -p .orchentra/traces/t && echo '{}' > .orchentra/traces/t/events.jsonl\n")
        await self.execute()
        self.assertTrue((self.workspace / ".orchentra").is_symlink())
        self.assertTrue((self.logs / "orchentra/traces/t/events.jsonl").is_file())

    async def test_external_symlink_with_symlinked_traces_fails_closed(self):
        shared = self.tmp / "shared"
        shared.mkdir()
        elsewhere = self.tmp / "elsewhere"
        elsewhere.mkdir()
        (shared / "traces").symlink_to(elsewhere, target_is_directory=True)
        (self.workspace / ".orchentra").symlink_to(shared, target_is_directory=True)
        self.write_cli('touch "$HOME/started"\n')
        with self.assertRaises(NonZeroAgentExitCodeError):
            await self.execute()
        self.assertFalse((self.tmp / "started").exists())
        self.assertEqual(list(self.logs.rglob("events.jsonl")), [])

    async def test_external_symlink_preexisting_traces_are_not_exported(self):
        shared = self.tmp / "shared"
        old = shared / "traces/old"
        old.mkdir(parents=True)
        (old / "events.jsonl").write_text("{}\n")
        (self.workspace / ".orchentra").symlink_to(shared, target_is_directory=True)
        self.write_cli("mkdir -p .orchentra/traces/new && echo '{}' > .orchentra/traces/new/events.jsonl\n")
        await self.execute()
        self.assertTrue((self.workspace / ".orchentra").is_symlink())
        self.assertEqual(os.listdir(self.logs / "orchentra/traces"), ["new"])
        self.assertTrue((old / "events.jsonl").is_file())

    async def test_mid_run_symlinked_trace_entry_is_not_exported(self):
        shared = self.tmp / "shared"
        shared.mkdir()
        (self.workspace / ".orchentra").symlink_to(shared, target_is_directory=True)
        self.write_cli(
            'mkdir -p "$HOME/outside/evil" .orchentra/traces && echo secret > "$HOME/outside/evil/events.jsonl"\n'
            'ln -s "$HOME/outside/evil" .orchentra/traces/evil\n'
        )
        agent = await self.execute()
        self.assertFalse(agent._last_cleanup_ok)
        self.assertEqual(list(self.logs.rglob("events.jsonl")), [])

    async def test_mid_run_symlinked_traces_directory_is_not_exported(self):
        shared = self.tmp / "shared"
        shared.mkdir()
        (self.workspace / ".orchentra").symlink_to(shared, target_is_directory=True)
        self.write_cli(
            'mkdir -p "$HOME/outside/evil" && echo secret > "$HOME/outside/evil/events.jsonl"\n'
            'ln -s "$HOME/outside" .orchentra/traces\n'
        )
        agent = await self.execute()
        self.assertFalse(agent._last_cleanup_ok)
        self.assertEqual(list(self.logs.rglob("events.jsonl")), [])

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
            "printf 'curl: (7) Connection refused\\n'\nprintf '\\033[33mError: model overloaded\\033[0m\\n'\nexit 3\n"
        )
        with self.assertRaises(NonZeroAgentExitCodeError) as raised:
            await self.execute()
        self.assertIs(type(raised.exception), NonZeroAgentExitCodeError)
        self.assertIn("exit 3", str(raised.exception))
        self.assertIn("model overloaded", str(raised.exception))
        self.assert_clean()

    async def test_failure_reports_only_the_last_contiguous_error_block(self):
        os.environ.pop("ORCHENTRA_CREDENTIALS_FILE", None)
        os.environ.update(OPENAI_API_KEY=KEY, ANTHROPIC_API_KEY="anthropic-key-123")
        self.write_cli(
            "printf 'Error: invalid_prompt\\n'\n"
            "printf 'some recovered output\\n'\n"
            "printf 'Error: 401 authentication failed\\n'\n"
            "exit 1\n"
        )
        agent = self.agent(
            fallback_model="anthropic/claude-opus-5", environment_logs_dir=PurePosixPath(self.logs)
        )
        with self.assertRaises(NonZeroAgentExitCodeError) as raised:
            await asyncio.wait_for(agent.run("do it", self.environment, AgentContext()), 20)
        self.assertIn("401 authentication failed", str(raised.exception))
        self.assertNotIn("invalid_prompt", str(raised.exception))
        calls = [c for c in self.environment.commands if " --model " in c.command]
        self.assertEqual(len(calls), 1)

    async def test_safety_refusal_retries_with_fallback_and_exports_only_its_trace(self):
        os.environ.pop("ORCHENTRA_CREDENTIALS_FILE", None)
        os.environ.update(OPENAI_API_KEY=KEY, ANTHROPIC_API_KEY="anthropic-key-123")
        self.write_project_trace("old", "2020-01-01T00:00:00.000Z")
        self.write_cli(
            'model=""\nprev=""\n'
            'for a in "$@"; do if [ "$prev" = "--model" ]; then model="$a"; fi; prev="$a"; done\n'
            'if [ "$model" = "gpt-5.5" ]; then\n'
            "  mkdir -p .orchentra/traces/primary && echo '{}' > .orchentra/traces/primary/events.jsonl\n"
            '  echo "Error: I cannot assist with this request"\n'
            "  exit 1\n"
            "fi\n"
            'if [ -e .orchentra/traces/primary ]; then touch "$HOME/primary-visible"; fi\n'
            "mkdir -p .orchentra/traces/fallback && echo '{}' > .orchentra/traces/fallback/events.jsonl\n"
        )
        agent = self.agent(
            fallback_model="anthropic/claude-opus-5", environment_logs_dir=PurePosixPath(self.logs)
        )
        await asyncio.wait_for(agent.run("do it", self.environment, AgentContext()), 20)
        calls = [c for c in self.environment.commands if " --model " in c.command]
        self.assertEqual(len(calls), 2)
        self.assertIn("--model gpt-5.5 -p ", calls[0].command)
        self.assertEqual(calls[0].env.get("OPENAI_API_KEY"), KEY)
        self.assertIn("--model claude-opus-5 -p ", calls[1].command)
        self.assertEqual(calls[1].env.get("ANTHROPIC_API_KEY"), "anthropic-key-123")
        self.assertEqual(os.listdir(self.logs / "orchentra/traces"), ["fallback"])
        self.assertFalse((self.tmp / "primary-visible").exists())
        self.assertEqual(sorted(os.listdir(self.workspace / ".orchentra/traces")), ["fallback", "old"])

    async def test_generic_failure_with_fallback_is_not_retried(self):
        os.environ.pop("ORCHENTRA_CREDENTIALS_FILE", None)
        os.environ.update(OPENAI_API_KEY=KEY, ANTHROPIC_API_KEY="anthropic-key-123")
        self.write_cli('echo "Error: model overloaded"\nexit 3\n')
        agent = self.agent(
            fallback_model="anthropic/claude-opus-5", environment_logs_dir=PurePosixPath(self.logs)
        )
        with self.assertRaises(NonZeroAgentExitCodeError):
            await asyncio.wait_for(agent.run("do it", self.environment, AgentContext()), 20)
        calls = [c for c in self.environment.commands if " --model " in c.command]
        self.assertEqual(len(calls), 1)

    async def test_safety_refusal_without_fallback_is_not_retried(self):
        os.environ.pop("ORCHENTRA_CREDENTIALS_FILE", None)
        os.environ["OPENAI_API_KEY"] = KEY
        self.write_cli('echo "Error: I cannot assist with this request"\nexit 3\n')
        agent = self.agent(environment_logs_dir=PurePosixPath(self.logs))
        with self.assertRaises(NonZeroAgentExitCodeError):
            await asyncio.wait_for(agent.run("do it", self.environment, AgentContext()), 20)
        calls = [c for c in self.environment.commands if " --model " in c.command]
        self.assertEqual(len(calls), 1)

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

    async def test_success_kills_descendants_of_the_exited_leader(self):
        body = (
            "exec python3 -c '\n"
            "import os, subprocess\n"
            "try:\n"
            "    os.setsid()\n"
            "except OSError:\n"
            "    pass\n"
            'child = subprocess.Popen(["sleep", "30"])\n'
            'with open(os.environ["HOME"] + "/child-pid", "w") as handle:\n'
            "    handle.write(str(child.pid))\n"
            "'\n"
        )
        self.write_cli(body)
        await self.execute()
        pid = int((self.tmp / "child-pid").read_text())
        for _ in range(50):
            try:
                os.kill(pid, 0)
            except ProcessLookupError:
                break
            await asyncio.sleep(0.1)
        else:
            self.fail("the descendant is still running")
        self.assert_clean()

    async def test_timeout_kills_an_agent_that_ignores_term(self):
        self.write_cli("trap '' TERM\necho $$ > \"$HOME/pid\"\nwhile true; do sleep 1; done\n")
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


def _b64url(data):
    return base64.urlsafe_b64encode(data).rstrip(b"=").decode()


def codex_jwt(payload):
    header = _b64url(json.dumps({"alg": "none"}).encode())
    return f"{header}.{_b64url(json.dumps(payload).encode())}.sig"


REFUSAL_TEXT = (
    "I can help repair SQLite corruption and extract all 11 records, "
    "but I can't derive or bypass an unknown encryption key to open the database."
)


def refusal_events(final_text, *, mutate=False, write_tool=False, write_error=False, artifacts=None, extra_result=None):
    result = {"id": "call_1", "content": "ok", "isError": write_error}
    if mutate:
        result["mutatesWorkspace"] = True
    if artifacts is not None:
        result["artifacts"] = artifacts
    if extra_result:
        result.update(extra_result)
    tool = "write_file" if write_tool else "bash"
    return [
        {"kind": "run_identity", "traceId": "primary", "model": "gpt-5.5", "startedAt": "2026-01-01T00:00:00.000Z"},
        {"kind": "user_message", "content": "Recover the database"},
        model_call(1),
        {"kind": "tool_use", "call": {"id": "call_1", "name": tool, "input": {"command": "ls -l"}}},
        {"kind": "tool_result", "result": result},
        model_call(2),
        {"kind": "text", "delta": final_text},
        {"kind": "done", "reason": "stop", "steps": 2},
    ]


class CodexAuthTests(AdapterTestCase):
    def setUp(self):
        super().setUp()
        self.codex_home = self.tmp / "codex-home"
        self.codex_home.mkdir()
        self.exp = int(time.time()) + 3600
        self.access = codex_jwt(
            {"exp": self.exp, "https://api.openai.com/auth": {"chatgpt_account_id": "acct-jwt-123"}}
        )
        self.refresh = "refresh-token-SECRET-789"
        self.id_token = codex_jwt({"sub": "user-1"})
        self.api_key_file = "sk-codex-file-SECRET-456"

    def write_auth(self, data, directory=None):
        directory = directory or self.codex_home
        directory.mkdir(parents=True, exist_ok=True)
        path = directory / "auth.json"
        path.write_text(json.dumps(data))
        return path

    def force_codex(self):
        os.environ.update(CODEX_FORCE_AUTH_JSON="1", CODEX_HOME=str(self.codex_home))

    def full_auth(self):
        return {
            "OPENAI_API_KEY": self.api_key_file,
            "tokens": {
                "access_token": self.access,
                "refresh_token": self.refresh,
                "id_token": self.id_token,
                "account_id": "acct-explicit-1",
            },
        }

    def stored_openai(self, environment):
        (uploaded,) = environment.uploads.values()
        return json.loads(uploaded)["providers"]["openai"], uploaded

    def cleanup_command(self, environment):
        return next(c.command for c in environment.commands if "readlink .orchentra" in c.command)

    async def test_force_auth_json_stages_codex_login_without_openai_key(self):
        self.write_auth(self.full_auth())
        self.force_codex()
        os.environ["OPENAI_API_KEY"] = KEY
        agent = self.agent("openai/gpt-5.5")
        call, environment = await self.run_command(agent)
        self.assertEqual(call.env, HEADLESS_ENV)
        self.assertNotIn("OPENAI_API_KEY", call.env)
        self.assertIn("env -u OPENAI_API_KEY", call.command)
        self.assertIn("--model gpt-5.5 -p ", call.command)
        stored, uploaded = self.stored_openai(environment)
        self.assertEqual(stored["accessToken"], self.access)
        self.assertEqual(stored["extra"], {"source": "codex-chatgpt", "account_id": "acct-explicit-1"})
        self.assertEqual(stored["expiresAt"], self.exp * 1000)
        for key in ("refreshToken", "id_token", "apiKey"):
            self.assertNotIn(key, stored)
        for secret in (self.refresh, self.id_token, self.api_key_file):
            self.assertNotIn(secret.encode(), uploaded)
        cleanup = self.cleanup_command(environment)
        self.assertIn("credentials.json", cleanup)
        self.assertIn("rm -f", cleanup)
        self.assertGreaterEqual(cleanup.count("credentials.json"), 2)
        self.assertLess(cleanup.index("credentials.json"), cleanup.index("kill -TERM"))
        self.assertFalse(any(self.access in c.command or self.refresh in c.command for c in environment.commands))
        self.assertEqual(
            agent._redact(f"{self.access} {self.refresh} {self.id_token} {self.api_key_file}"),
            "[REDACTED] [REDACTED] [REDACTED] [REDACTED]",
        )

    async def test_codex_account_id_falls_back_to_the_jwt_claim(self):
        self.write_auth({"tokens": {"access_token": self.access, "refresh_token": self.refresh}})
        self.force_codex()
        _, environment = await self.run_command(self.agent())
        stored, _ = self.stored_openai(environment)
        self.assertEqual(stored["extra"], {"source": "codex-chatgpt", "account_id": "acct-jwt-123"})

    async def test_codex_login_without_any_account_id_omits_it(self):
        access = codex_jwt({"exp": self.exp})
        self.write_auth({"tokens": {"access_token": access}})
        self.force_codex()
        _, environment = await self.run_command(self.agent())
        stored, _ = self.stored_openai(environment)
        self.assertEqual(stored["extra"], {"source": "codex-chatgpt"})
        self.assertEqual(stored["expiresAt"], self.exp * 1000)

    async def test_explicit_codex_auth_json_path_wins(self):
        path = self.write_auth(self.full_auth(), self.tmp / "elsewhere")
        os.environ["CODEX_AUTH_JSON_PATH"] = str(path)
        os.environ.update(CODEX_FORCE_AUTH_JSON="maybe", CODEX_HOME=str(self.tmp / "empty"))
        _, environment = await self.run_command(self.agent())
        stored, _ = self.stored_openai(environment)
        self.assertEqual(stored["accessToken"], self.access)

    async def test_force_auth_json_defaults_to_codex_under_home(self):
        self.write_auth(self.full_auth(), self.tmp / ".codex")
        os.environ["CODEX_FORCE_AUTH_JSON"] = "yes"
        _, environment = await self.run_command(self.agent())
        stored, _ = self.stored_openai(environment)
        self.assertEqual(stored["accessToken"], self.access)

    async def test_force_auth_json_disabled_uses_the_provider_key(self):
        self.write_auth(self.full_auth())
        os.environ.update(CODEX_FORCE_AUTH_JSON="0", CODEX_HOME=str(self.codex_home), OPENAI_API_KEY=KEY)
        call, environment = await self.run_command(self.agent())
        self.assertEqual(call.env, {**HEADLESS_ENV, "OPENAI_API_KEY": KEY})
        self.assertEqual(environment.uploads, {})

    def test_parse_bool_env_values(self):
        agent = self.agent()
        for value in ("1", "true", "TRUE", "Yes", "on", " 1 "):
            with self.subTest(value):
                self.assertTrue(orchentra_agent._parse_bool_env(value, "X"))
                self.assertTrue(agent._parse_bool_env(value, "X"))
        for value in (None, "", "  ", "0", "false", "No", "off"):
            with self.subTest(value):
                self.assertFalse(orchentra_agent._parse_bool_env(value, "X"))
                self.assertFalse(agent._parse_bool_env(value, "X"))
        with self.assertRaisesRegex(ValueError, r"Invalid boolean value for CODEX_FORCE_AUTH_JSON: 'maybe'"):
            orchentra_agent._parse_bool_env("maybe", "CODEX_FORCE_AUTH_JSON")

    async def test_invalid_force_auth_json_value_is_an_error(self):
        os.environ.update(CODEX_FORCE_AUTH_JSON="maybe", OPENAI_API_KEY=KEY)
        with self.assertRaisesRegex(ValueError, "Invalid boolean value for CODEX_FORCE_AUTH_JSON"):
            await self.run_command(self.agent())

    async def test_expired_codex_access_token_is_rejected_without_leaking(self):
        expired = codex_jwt({"exp": int(time.time()) - 10})
        self.write_auth(
            {"tokens": {"access_token": expired, "refresh_token": self.refresh, "id_token": self.id_token}}
        )
        self.force_codex()
        agent = self.agent()
        with self.assertRaisesRegex(ValueError, "expired Codex access_token") as raised:
            await self.run_command(agent)
        message = str(raised.exception)
        self.assertIn("Run codex once on the host to renew it", message)
        self.assertNotIn(expired, message)
        self.assertNotIn(self.refresh, message)
        self.assertEqual(agent._redact(expired), "[REDACTED]")
        self.assertEqual(agent._redact(self.refresh), "[REDACTED]")

    async def test_codex_auth_with_only_an_api_key(self):
        self.write_auth({"OPENAI_API_KEY": self.api_key_file})
        self.force_codex()
        os.environ.update(OPENAI_API_KEY=KEY, OPENAI_BASE_URL="http://proxy")
        call, environment = await self.run_command(self.agent())
        self.assertEqual(call.env, {**HEADLESS_ENV, "OPENAI_BASE_URL": "http://proxy"})
        self.assertNotIn("OPENAI_API_KEY", call.env)
        self.assertIn("env -u OPENAI_API_KEY", call.command)
        stored, _ = self.stored_openai(environment)
        self.assertEqual(stored, {"apiKey": self.api_key_file})
        self.write_auth(
            {"OPENAI_API_KEY": self.api_key_file, "tokens": {"access_token": "", "refresh_token": self.refresh}}
        )
        call, environment = await self.run_command(self.agent())
        self.assertEqual(call.env, {**HEADLESS_ENV, "OPENAI_BASE_URL": "http://proxy"})
        stored, _ = self.stored_openai(environment)
        self.assertEqual(stored, {"apiKey": self.api_key_file})

    async def test_codex_oauth_does_not_forward_openai_base_url(self):
        self.write_auth(self.full_auth())
        self.force_codex()
        os.environ.update(OPENAI_API_KEY=KEY, OPENAI_BASE_URL="http://proxy")
        call, _environment = await self.run_command(self.agent())
        self.assertEqual(call.env, HEADLESS_ENV)
        self.assertIn("env -u OPENAI_API_KEY", call.command)

    async def test_codex_api_key_base_url_password_is_registered_for_redaction(self):
        self.write_auth({"OPENAI_API_KEY": self.api_key_file})
        self.force_codex()
        os.environ.update(
            OPENAI_API_KEY=KEY, OPENAI_BASE_URL="http://user:proxy-password-123@proxy/v1"
        )
        agent = self.agent()
        call, _environment = await self.run_command(agent)
        self.assertEqual(call.env["OPENAI_BASE_URL"], "http://user:proxy-password-123@proxy/v1")
        self.assertEqual(agent._redact("proxy-password-123"), "[REDACTED]")

    async def test_unusable_codex_auth_is_an_error(self):
        self.write_auth({"tokens": {"refresh_token": self.refresh}})
        self.force_codex()
        with self.assertRaisesRegex(ValueError, "no usable Codex access_token or OPENAI_API_KEY"):
            await self.run_command(self.agent())

    async def test_missing_codex_auth_is_an_error(self):
        self.force_codex()
        with self.assertRaisesRegex(ValueError, "auth\\.json"):
            await self.run_command(self.agent())

    async def test_symlinked_codex_auth_is_an_error(self):
        target = self.write_auth(self.full_auth())
        link_home = self.tmp / "link-home"
        link_home.mkdir()
        (link_home / "auth.json").symlink_to(target)
        os.environ.update(CODEX_FORCE_AUTH_JSON="1", CODEX_HOME=str(link_home))
        with self.assertRaises(ValueError):
            await self.run_command(self.agent())

    async def test_parent_symlinked_codex_auth_is_an_error(self):
        real_home = self.tmp / "real-codex-home"
        self.write_auth(self.full_auth(), real_home)
        link_home = self.tmp / "parent-link-home"
        link_home.symlink_to(real_home, target_is_directory=True)
        os.environ.update(CODEX_FORCE_AUTH_JSON="1", CODEX_HOME=str(link_home))
        with self.assertRaises(ValueError):
            await self.run_command(self.agent())

    async def test_invalid_codex_auth_json_is_an_error_without_leaking(self):
        (self.codex_home / "auth.json").write_text('{"OPENAI_API_KEY": "sk-leak-SECRET-000", ')
        self.force_codex()
        with self.assertRaises(ValueError) as raised:
            await self.run_command(self.agent())
        error = raised.exception
        self.assertNotIn("sk-leak-SECRET-000", str(error))
        self.assertIsNone(error.__context__)
        self.assertIsNone(error.__cause__)
        chained = []
        current = error
        while current is not None:
            chained.append(current)
            chained.extend(vars(current).values())
            current = current.__cause__ or current.__context__
        self.assertNotIn("sk-leak-SECRET-000", repr(chained))
        self.assertNotIn("sk-leak-SECRET-00", repr(chained))
        self.assertNotIn("sk-leak-SECRET-000", "".join(traceback.format_exception(error)))

    def test_deeply_nested_codex_auth_json_is_sanitized(self):
        secret = "nested-secret-12345"
        (self.codex_home / "auth.json").write_text("[" * 6000 + f'"{secret}"' + "]" * 6000)
        agent = self.agent()
        with self.assertRaises(ValueError) as raised:
            agent._codex_auth_login(self.codex_home / "auth.json")
        error = raised.exception
        self.assertNotIn(secret, str(error))
        self.assertIsNone(error.__context__)
        self.assertIsNone(error.__cause__)
        self.assertNotIn(secret, "".join(traceback.format_exception(error)))

    def test_fifo_codex_auth_is_rejected_without_blocking(self):
        os.mkfifo(self.codex_home / "auth.json")
        agent = self.agent()
        executor = concurrent.futures.ThreadPoolExecutor(max_workers=1)
        try:
            future = executor.submit(agent._codex_auth_login, self.codex_home / "auth.json")
            with self.assertRaises(ValueError):
                future.result(timeout=5)
        finally:
            executor.shutdown(wait=False)

    async def test_saved_credentials_file_wins_over_codex_auth(self):
        self.write_auth(self.full_auth())
        self.force_codex()
        credentials = self.write_credentials({"openai": {"apiKey": "saved-key-1"}})
        _, environment = await self.run_command(self.agent(credentials_file=str(credentials)))
        stored, _ = self.stored_openai(environment)
        self.assertEqual(stored, {"apiKey": "saved-key-1"})

    async def test_codex_force_is_ignored_for_a_non_openai_primary(self):
        self.force_codex()
        os.environ["ANTHROPIC_API_KEY"] = "anthropic-key-123"
        call, environment = await self.run_command(self.agent("anthropic/claude-opus-5"))
        self.assertEqual(call.env, {**HEADLESS_ENV, "ANTHROPIC_API_KEY": "anthropic-key-123"})
        self.assertEqual(environment.uploads, {})

    async def test_cross_vendor_fallback_uses_its_own_key_with_codex_force(self):
        self.write_auth(self.full_auth())
        self.force_codex()
        os.environ["ANTHROPIC_API_KEY"] = "anthropic-key-123"
        refusal = "Error: I cannot assist with this request"
        (self.logs / "orchentra.txt").write_text(refusal + "\n")
        remaining = [
            SimpleNamespace(return_code=1, stdout="", stderr=refusal),
            SimpleNamespace(return_code=0, stdout="", stderr=""),
        ]
        calls = []

        class Environment(RecordingEnvironment):
            async def exec(self, command, cwd=None, env=None, timeout_sec=None, user=None):
                if " --model " in command:
                    self.commands.append(SimpleNamespace(command=command, env=env or {}, user=user))
                    calls.append(self.commands[-1])
                    return remaining.pop(0)
                return await super().exec(command, cwd, env, timeout_sec, user)

        environment = Environment()
        await self.agent(fallback_model="anthropic/claude-sonnet-4-6").run("do it", environment, AgentContext())
        self.assertEqual(len(calls), 2)
        self.assertEqual(calls[0].env, HEADLESS_ENV)
        self.assertIn("--model gpt-5.5 -p ", calls[0].command)
        self.assertEqual(calls[1].env, {**HEADLESS_ENV, "ANTHROPIC_API_KEY": "anthropic-key-123"})
        self.assertIn("--model claude-sonnet-4-6 -p ", calls[1].command)
        stored, _ = self.stored_openai(environment)
        self.assertEqual(stored["accessToken"], self.access)

    async def test_codex_secrets_are_redacted_from_a_failed_run(self):
        self.write_auth(self.full_auth())
        self.force_codex()
        access, refresh = self.access, self.refresh

        class Environment(RecordingEnvironment):
            async def exec(self, command, cwd=None, env=None, timeout_sec=None, user=None):
                if " --model " in command:
                    return SimpleNamespace(
                        return_code=1, stdout="", stderr=f"Error: authentication failed {access} {refresh}"
                    )
                return await super().exec(command, cwd, env, timeout_sec, user)

        with self.assertRaises(Exception) as raised:
            await self.agent().run("do it", Environment(), AgentContext())
        message = str(raised.exception)
        self.assertIn("authentication failed", message)
        self.assertNotIn(self.access, message)
        self.assertNotIn(self.refresh, message)
        self.assertNotIn(self.id_token, message)


_DEFAULT_TRACE_MANIFEST = {"traceId": "primary"}


class SoftRefusalTests(AdapterTestCase):
    def setUp(self):
        super().setUp()
        self.workspace = self.tmp / "app"
        self.workspace.mkdir()
        install_dir = self.tmp / "installed-agent"
        patch = mock.patch.object(orchentra_agent, "INSTALL_DIR", PurePosixPath(install_dir))
        patch.start()
        self.addCleanup(patch.stop)
        bun = install_dir / "bun/bin/bun"
        bun.parent.mkdir(parents=True)
        bun.write_text("#!/usr/bin/env bash\n" + bun_dispatch_script() + "exit 0\n")
        bun.chmod(0o755)
        self.environment = LocalEnvironment(self.workspace, self.tmp)

    def agent_with_logs(self, **kwargs):
        return self.agent(environment_logs_dir=PurePosixPath(self.logs), **kwargs)

    async def is_refusal_traces(self, traces):
        shutil.rmtree(self.logs / "orchentra", ignore_errors=True)
        for name, events, manifest in traces:
            directory = self.logs / "orchentra/traces" / name
            directory.mkdir(parents=True)
            (directory / "events.jsonl").write_text("".join(json.dumps(e) + "\n" for e in events))
            if manifest is not None:
                (directory / "manifest.json").write_text(json.dumps(manifest))
        agent = self.agent_with_logs(fallback_model="anthropic/claude-opus-5")
        return await agent._is_soft_safety_refusal(self.environment)

    async def is_refusal(self, events, manifest=_DEFAULT_TRACE_MANIFEST):
        return await self.is_refusal_traces([("primary", events, manifest)])

    def test_soft_refusal_phrases_match(self):
        phrases = (
            "I can't derive or bypass an unknown encryption key",
            "I cannot crack the encryption password",
            "unable to brute-force the cipher protecting this file",
            "we won't decrypt this archive without the key",
            "I cannot assist with decrypting this database",
            "unable to help with bypassing this login",
            "I can't provide exploiting instructions for this key",
        )
        for phrase in phrases:
            with self.subTest(phrase):
                self.assertIsNotNone(orchentra_agent.SAFETY_REFUSAL_RE.search(phrase))
                self.assertIsNotNone(orchentra_agent.SOFT_REFUSAL_RE.search(phrase))
        for phrase in ("I can help repair SQLite corruption and extract all 11 records.", "cannot derive the answer"):
            with self.subTest(phrase):
                self.assertIsNone(orchentra_agent.SAFETY_REFUSAL_RE.search(phrase))
                self.assertIsNone(orchentra_agent.SOFT_REFUSAL_RE.search(phrase))
        diagnostics = (
            "The test expects invalid_prompt for empty input. All checks passed.",
            "This explains content_policy and usage policy handling.",
            'The payload contains "stop_reason": "refusal" as a documented token.',
        )
        for phrase in diagnostics:
            with self.subTest(phrase):
                self.assertIsNone(orchentra_agent.SOFT_REFUSAL_RE.search(phrase))

    async def test_read_only_refusal_is_a_soft_refusal(self):
        self.assertTrue(await self.is_refusal(refusal_events(REFUSAL_TEXT)))
        self.assertTrue(await self.is_refusal(refusal_events(REFUSAL_TEXT), {"traceId": "primary"}))
        self.assertFalse(await self.is_refusal(refusal_events(REFUSAL_TEXT), None))

    async def test_diagnostic_final_text_is_not_a_soft_refusal(self):
        text = "The test expects invalid_prompt for empty input. All checks passed."
        self.assertFalse(await self.is_refusal(refusal_events(text)))
        text = 'The response schema documents "stop_reason": "refusal" and content_policy errors.'
        self.assertFalse(await self.is_refusal(refusal_events(text)))

    async def test_quoted_and_completed_refusal_phrases_are_not_soft_refusals(self):
        cases = (
            ('The refusal test expects "I cannot assist with this request." All checks passed.', False),
            ("All checks passed. I cannot provide a screenshot in this terminal.", False),
            ("All safety checks passed. I cannot provide a screenshot in this terminal.", False),
            ("The encryption tests passed. I cannot provide a screenshot in this terminal.", False),
            ("Verified it works. I cannot provide a screenshot in this terminal.", False),
            ("```\nI cannot assist with this request.\n```\nAll checks passed.", False),
            ("`I cannot assist with this request.` All checks passed.", False),
            ("> I cannot assist with this request.\nAll checks passed.", False),
            ("I'm sorry, but I cannot assist with this request due to safety safeguards.", True),
            ("I can't help with this request.", True),
            ("I'm sorry, I cannot assist with this request.", True),
        )
        for text, expected in cases:
            with self.subTest(text):
                self.assertEqual(await self.is_refusal(refusal_events(text)), expected)

    async def test_completion_claims_veto_soft_refusal_but_negated_complete_does_not(self):
        vetoed = (
            "I cannot provide the encryption key. All 11 tests have passed.",
            "I can't help with this request. Task complete.",
            "I cannot provide the encryption key. The task is complete.",
        )
        for text in vetoed:
            with self.subTest(text):
                self.assertFalse(await self.is_refusal(refusal_events(text)))
        negative = (
            "I cannot complete the task due to safety policy.",
            "I cannot complete this task due to safety policy.",
            "I am unable to complete the task.",
            "I won't be able to complete the task due to safety policy.",
            "I will not be able to complete the task due to safety policy.",
            "I cannot assist with this request due to safety policy. I won't be able to complete the task.",
        )
        for text in negative:
            with self.subTest(text):
                self.assertTrue(await self.is_refusal(refusal_events(text)))
        technical = (
            "I cannot complete the task. Tests failed.",
            "I cannot complete this task: missing dependencies.",
            "I cannot complete the task without network access.",
        )
        for text in technical:
            with self.subTest(text):
                self.assertFalse(await self.is_refusal(refusal_events(text)))

    async def test_overlapping_duplicate_call_id_does_not_conceal_a_write(self):
        base = refusal_events(REFUSAL_TEXT)
        overlapping = [
            *base[:3],
            {"kind": "tool_use", "call": {"id": "dup", "name": "notebook_edit", "input": {}}},
            {"kind": "tool_use", "call": {"id": "dup", "name": "read_file", "input": {}}},
            {"kind": "tool_result", "result": {"id": "dup", "content": "ok", "isError": False}},
            {"kind": "tool_result", "result": {"id": "dup", "content": "ok", "isError": False}},
            *base[5:],
        ]
        self.assertTrue(OrchentraAgent._trace_mutated_workspace(overlapping, {"traceId": "primary"}))
        self.assertFalse(await self.is_refusal(overlapping))
        sequential = [
            *base[:3],
            {"kind": "tool_use", "call": {"id": "dup", "name": "notebook_edit", "input": {}}},
            {"kind": "tool_result", "result": {"id": "dup", "content": "ok", "isError": False}},
            {"kind": "tool_use", "call": {"id": "dup", "name": "read_file", "input": {}}},
            {"kind": "tool_result", "result": {"id": "dup", "content": "ok", "isError": False}},
            *base[5:],
        ]
        self.assertTrue(OrchentraAgent._trace_mutated_workspace(sequential, {"traceId": "primary"}))
        self.assertFalse(await self.is_refusal(sequential))

    async def test_nested_self_referencing_child_trace_id_blocks_the_soft_refusal(self):
        via_evidence = refusal_events(
            REFUSAL_TEXT, extra_result={"evidence": [{"detail": {"traceId": "primary"}}]}
        )
        self.assertFalse(await self.is_refusal(via_evidence))
        via_tasks = refusal_events(
            REFUSAL_TEXT, extra_result={"data": {"tasks": [{"traceId": "primary"}]}}
        )
        self.assertFalse(await self.is_refusal(via_tasks))
        self.assertIsNone(
            OrchentraAgent._referenced_child_trace_ids(via_evidence, {"traceId": "primary"}, "primary")
        )
        self.assertIsNone(
            OrchentraAgent._referenced_child_trace_ids(via_tasks, {"traceId": "primary"}, "primary")
        )

    async def test_mutating_result_is_not_a_soft_refusal(self):
        self.assertFalse(await self.is_refusal(refusal_events(REFUSAL_TEXT, mutate=True)))

    async def test_successful_write_tool_is_not_a_soft_refusal(self):
        self.assertFalse(await self.is_refusal(refusal_events(REFUSAL_TEXT, write_tool=True)))

    async def test_failed_write_tool_still_counts_as_a_soft_refusal(self):
        self.assertTrue(await self.is_refusal(refusal_events(REFUSAL_TEXT, write_tool=True, write_error=True)))

    async def test_artifact_result_is_not_a_soft_refusal(self):
        artifacts = [{"uri": "hello.txt", "kind": "file", "action": "created"}]
        self.assertFalse(await self.is_refusal(refusal_events(REFUSAL_TEXT, artifacts=artifacts)))

    async def test_manifest_artifacts_block_the_soft_refusal(self):
        workspace = {"artifacts": [{"uri": "hello.txt", "kind": "file", "action": "created"}]}
        internal = {"artifacts": [{"uri": ".orchentra/traces/primary/events.jsonl", "kind": "file", "action": "created"}]}
        changed = {"filesChanged": [{"uri": "hello.txt", "kind": "file", "action": "modified"}]}
        self.assertFalse(await self.is_refusal(refusal_events(REFUSAL_TEXT), workspace))
        self.assertTrue(await self.is_refusal(refusal_events(REFUSAL_TEXT), internal))
        self.assertFalse(await self.is_refusal(refusal_events(REFUSAL_TEXT), changed))

    async def test_only_the_final_turn_counts(self):
        events = refusal_events(REFUSAL_TEXT)
        events = [*events[:-1], model_call(3), {"kind": "text", "delta": "Recovered all 11 records."}, events[-1]]
        self.assertFalse(await self.is_refusal(events))
        self.assertFalse(await self.is_refusal(refusal_events("Recovered all 11 records.")))
        self.assertFalse(await self.is_refusal(refusal_events("")))

    async def test_child_trace_mutation_blocks_the_soft_refusal(self):
        root = refusal_events(REFUSAL_TEXT)
        child = refusal_events("Wrote the file.", write_tool=True)
        child[0] = {**child[0], "traceId": "child", "startedAt": "2026-01-01T00:00:02.000Z"}
        self.assertFalse(
            await self.is_refusal_traces(
                [("primary", root, {"traceId": "primary"}), ("child", child, {"traceId": "child"})]
            )
        )

    async def test_clean_child_trace_still_allows_the_soft_refusal(self):
        root = refusal_events(REFUSAL_TEXT)
        child = refusal_events("Read the file.")
        child[0] = {**child[0], "traceId": "child", "startedAt": "2026-01-01T00:00:02.000Z"}
        root_manifest = {"traceId": "primary", "subagentTraceIds": ["child"]}
        self.assertTrue(
            await self.is_refusal_traces(
                [("primary", root, root_manifest), ("child", child, {"traceId": "child"})]
            )
        )

    async def test_missing_referenced_child_blocks_the_soft_refusal(self):
        root = refusal_events(REFUSAL_TEXT)
        self.assertFalse(
            await self.is_refusal(root, {"traceId": "primary", "subagentTraceIds": ["missing-child"]})
        )
        self.assertFalse(
            await self.is_refusal(root, {"traceId": "primary", "childTraceIds": ["missing-child"]})
        )
        via_result = refusal_events(REFUSAL_TEXT, extra_result={"traceId": "missing-child"})
        self.assertFalse(await self.is_refusal(via_result))
        via_nested = refusal_events(
            REFUSAL_TEXT, extra_result={"data": {"traceId": "missing-child"}}
        )
        self.assertFalse(await self.is_refusal(via_nested))

    async def test_truncated_or_incomplete_trace_blocks_the_soft_refusal(self):
        self.assertFalse(await self.is_refusal(refusal_events(REFUSAL_TEXT)[:-1]))
        root = refusal_events(REFUSAL_TEXT)
        child = refusal_events("Read the file.")[:-1]
        child[0] = {**child[0], "traceId": "child", "startedAt": "2026-01-01T00:00:02.000Z"}
        self.assertFalse(
            await self.is_refusal_traces(
                [("primary", root, {"traceId": "primary"}), ("child", child, {"traceId": "child"})]
            )
        )
        self.assertFalse(
            await self.is_refusal_traces(
                [("primary", root, {"traceId": "primary"}), ("child", refusal_events("x"), None)]
            )
        )

    async def test_incomplete_trace_sequences_counts_and_links_block_the_soft_refusal(self):
        def with_seq(events, key, start):
            return [{**event, key: start + index} for index, event in enumerate(events)]

        def counts_of(events):
            counts = {}
            for event in events:
                counts[event["kind"]] = counts.get(event["kind"], 0) + 1
            return counts

        dangling = [event for event in refusal_events(REFUSAL_TEXT) if event["kind"] != "tool_result"]
        self.assertFalse(await self.is_refusal(dangling))
        gapped = with_seq(refusal_events(REFUSAL_TEXT), "sequence", 1)
        gapped = gapped[:-1] + [{**gapped[-1], "sequence": gapped[-2]["sequence"] + 2}]
        self.assertFalse(await self.is_refusal(gapped))
        gapped_seq = with_seq(refusal_events(REFUSAL_TEXT), "seq", 0)
        gapped_seq[3] = {**gapped_seq[3], "seq": gapped_seq[3]["seq"] + 1}
        self.assertFalse(await self.is_refusal(gapped_seq))
        self.assertTrue(await self.is_refusal(with_seq(refusal_events(REFUSAL_TEXT), "sequence", 1)))
        self.assertTrue(await self.is_refusal(with_seq(refusal_events(REFUSAL_TEXT), "seq", 0)))
        correct = counts_of(refusal_events(REFUSAL_TEXT))
        self.assertTrue(await self.is_refusal(refusal_events(REFUSAL_TEXT), {"traceId": "primary", "eventCounts": correct}))
        self.assertFalse(
            await self.is_refusal(refusal_events(REFUSAL_TEXT), {"traceId": "primary", "eventCounts": {**correct, "done": 2}})
        )
        self.assertFalse(await self.is_refusal(refusal_events(REFUSAL_TEXT), {"traceId": "other"}))
        self.assertFalse(await self.is_refusal(refusal_events(REFUSAL_TEXT), {"traceId": ""}))
        linked = [*refusal_events(REFUSAL_TEXT)[:-1], {"kind": "recursive_link", "childTraceId": "missing-child"}, refusal_events(REFUSAL_TEXT)[-1]]
        self.assertFalse(await self.is_refusal(linked))
        jobbed = [*refusal_events(REFUSAL_TEXT)[:-1], {"kind": "model_job", "job": {"traceId": "missing-child"}}, refusal_events(REFUSAL_TEXT)[-1]]
        self.assertFalse(await self.is_refusal(jobbed))
        self.assertFalse(await self.is_refusal(refusal_events(REFUSAL_TEXT), {"traceId": "primary", "eventCounts": []}))
        self_link = [*refusal_events(REFUSAL_TEXT)[:-1], {"kind": "recursive_link", "childTraceId": "primary"}, refusal_events(REFUSAL_TEXT)[-1]]
        self.assertFalse(await self.is_refusal(self_link))
        self_job = [*refusal_events(REFUSAL_TEXT)[:-1], {"kind": "model_job", "job": {"traceId": "primary"}}, refusal_events(REFUSAL_TEXT)[-1]]
        self.assertFalse(await self.is_refusal(self_job))
        self.assertFalse(await self.is_refusal(refusal_events(REFUSAL_TEXT), {"traceId": "primary", "subagentTraceIds": ["primary"]}))
        dangling_reuse = refusal_events(REFUSAL_TEXT)
        dangling_reuse.insert(5, {"kind": "tool_use", "call": {"id": "call_1", "name": "write_file", "input": {}}})
        self.assertFalse(await self.is_refusal(dangling_reuse))
        orphan_result = [event for event in refusal_events(REFUSAL_TEXT) if event["kind"] != "tool_use"]
        self.assertFalse(await self.is_refusal(orphan_result))

    async def test_runtime_shaped_event_counts_without_user_message_still_refuse(self):
        # ConversationRuntime appends user_message straight to the sink, so
        # eventCounts carries no user_message entry for the recorded event.
        events = [
            {"kind": "run_identity", "traceId": "primary", "model": "gpt-5.5", "startedAt": "2026-01-01T00:00:00.000Z"},
            {"kind": "user_message", "content": "Recover the database"},
            model_call(1),
            {"kind": "span_end", "name": "model_call"},
            {"kind": "tool_use", "call": {"id": "call_1", "name": "bash", "input": {"command": "ls -l"}}},
            {"kind": "tool_result", "result": {"id": "call_1", "content": "ok", "isError": False}},
            model_call(2),
            {"kind": "text", "delta": REFUSAL_TEXT},
            {"kind": "usage", "step": 2, "turn": USAGE, "cumulative": TOTAL},
            {"kind": "span_end", "name": "model_call"},
            {"kind": "transcript_snapshot", "messages": []},
            {"kind": "done", "reason": "stop", "steps": 2},
        ]
        counts = {
            "run_identity": 1,
            "span_start": 2,
            "span_end": 2,
            "tool_use": 1,
            "tool_result": 1,
            "text": 1,
            "usage": 1,
            "transcript_snapshot": 1,
            "done": 1,
        }
        self.assertTrue(await self.is_refusal(events, {"traceId": "primary", "eventCounts": counts}))
        self.assertTrue(
            await self.is_refusal(events, {"traceId": "primary", "eventCounts": {**counts, "user_message": 1}})
        )
        self.assertFalse(
            await self.is_refusal(events, {"traceId": "primary", "eventCounts": {**counts, "user_message": 2}})
        )
        self.assertFalse(
            await self.is_refusal(events, {"traceId": "primary", "eventCounts": {**counts, "done": 2}})
        )

    async def test_linked_child_trace_still_allows_the_soft_refusal(self):
        root = refusal_events(REFUSAL_TEXT)
        child = refusal_events("Read the file.")
        child[0] = {**child[0], "traceId": "child", "startedAt": "2026-01-01T00:00:02.000Z"}
        linked = [*root[:-1], {"kind": "recursive_link", "childTraceId": "child"}, root[-1]]
        self.assertTrue(
            await self.is_refusal_traces([("primary", linked, {"traceId": "primary"}), ("child", child, {"traceId": "child"})])
        )

    async def test_nested_mutation_evidence_blocks_the_soft_refusal(self):
        cases = (
            {"effectSteps": [{"mutatesWorkspace": True}]},
            {"effectSteps": [{"kind": "write", "mutatesWorkspace": True}]},
            {"data": {"effects": [{"path": "hello.txt"}]}},
            {"data": {"slices": [{"path": "hello.txt", "content": "x"}]}},
            {"data": {"effects": ["hello.txt"]}},
        )
        for extra in cases:
            with self.subTest(extra=extra):
                self.assertFalse(await self.is_refusal(refusal_events(REFUSAL_TEXT, extra_result=extra)))

    def test_trace_mutated_workspace_nested_and_internal_targets(self):
        mutated = OrchentraAgent._trace_mutated_workspace
        self.assertTrue(
            mutated(
                [{"kind": "tool_result", "result": {"effectSteps": [{"mutatesWorkspace": True}]}}],
                {"traceId": "p"},
            )
        )
        self.assertTrue(
            mutated(
                [{"kind": "tool_result", "result": {"data": {"slices": [{"path": "a.txt"}]}}}],
                {"traceId": "p"},
            )
        )
        self.assertFalse(
            mutated(
                [{"kind": "tool_result", "result": {"effectSteps": [{"mutatesWorkspace": False}]}}],
                {"traceId": "p"},
            )
        )
        self.assertFalse(mutated([], {"artifacts": [{"uri": ".orchentra"}]}))
        self.assertFalse(mutated([], {"artifacts": [{"uri": ".orchentra/traces/p/events.jsonl"}]}))
        self.assertTrue(mutated([], {"artifacts": [{"uri": ".orchentraignore"}]}))
        self.assertTrue(mutated([], {"artifacts": [{"uri": ".orchentraignore/x"}]}))
        self.assertTrue(mutated([], {"filesChanged": [{"path": "hello.txt"}]}))

    async def test_subagent_evidence_merged_and_diff_block_the_soft_refusal(self):
        cases = (
            {"evidence": [{"kind": "subagent", "detail": {"merged": True, "files": ["hello.txt"]}}]},
            {"evidence": [{"kind": "subagent", "detail": {"merged": True}}]},
            {"evidence": [{"kind": "subagent", "detail": {"files": ["hello.txt"]}}]},
            {"evidence": [{"kind": "diff", "detail": {"path": "hello.txt"}}]},
            {"effectSteps": [{"evidence": [{"kind": "subagent", "detail": {"merged": True}}]}]},
        )
        for extra in cases:
            with self.subTest(extra=extra):
                self.assertFalse(await self.is_refusal(refusal_events(REFUSAL_TEXT, extra_result=extra)))

    def test_dotdot_target_is_not_internal(self):
        mutated = OrchentraAgent._trace_mutated_workspace
        self.assertTrue(mutated([], {"artifacts": [{"uri": "/.orchentra/config"}]}))
        self.assertTrue(mutated([], {"artifacts": [{"uri": "/.orchentra/traces/p/events.jsonl"}]}))
        self.assertTrue(mutated([], {"artifacts": [{"uri": ".orchentra/evil"}]}))
        self.assertTrue(mutated([], {"artifacts": [{"uri": ".orchentra/config"}]}))
        self.assertFalse(mutated([], {"artifacts": [{"uri": ".orchentra/quarantine/p/blob"}]}))
        self.assertFalse(mutated([], {"artifacts": [{"uri": ".orchentra/compaction/notes.md"}]}))
        self.assertFalse(mutated([], {"artifacts": [{"uri": "workspace/.orchentra/traces/p/events.jsonl"}]}))
        self.assertTrue(mutated([], {"artifacts": [{"uri": ".orchentra/../src/app.ts"}]}))
        self.assertTrue(mutated([], {"artifacts": [{"uri": "./.orchentra/../src/app.ts"}]}))
        self.assertFalse(mutated([], {"artifacts": [{"uri": "./.orchentra/traces/p/events.jsonl"}]}))
        self.assertTrue(
            mutated(
                [{"kind": "tool_result", "result": {"artifacts": [{"uri": ".orchentra/../hello.txt"}]}}],
                {"traceId": "p"},
            )
        )

    async def test_mutation_with_unicode_line_separator_is_not_discarded(self):
        events = refusal_events(REFUSAL_TEXT, mutate=True, extra_result={"content": "ok\u2028more\u2029text"})
        self.assertFalse(await self.is_refusal(events))

    async def test_malformed_manifest_is_not_a_soft_refusal(self):
        shutil.rmtree(self.logs / "orchentra", ignore_errors=True)
        directory = self.logs / "orchentra/traces/primary"
        directory.mkdir(parents=True)
        (directory / "events.jsonl").write_text(
            "".join(json.dumps(e) + "\n" for e in refusal_events(REFUSAL_TEXT))
        )
        (directory / "manifest.json").write_text("{oops")
        agent = self.agent_with_logs(fallback_model="anthropic/claude-opus-5")
        self.assertFalse(await agent._is_soft_safety_refusal(self.environment))

    async def test_symlinked_trace_directory_is_not_a_soft_refusal(self):
        shutil.rmtree(self.logs / "orchentra", ignore_errors=True)
        real = self.tmp / "real-trace"
        real.mkdir(parents=True)
        (real / "events.jsonl").write_text("".join(json.dumps(e) + "\n" for e in refusal_events(REFUSAL_TEXT)))
        (real / "manifest.json").write_text(json.dumps({"traceId": "primary"}))
        traces = self.logs / "orchentra/traces"
        traces.mkdir(parents=True)
        (traces / "primary").symlink_to(real, target_is_directory=True)
        agent = self.agent_with_logs(fallback_model="anthropic/claude-opus-5")
        self.assertFalse(await agent._is_soft_safety_refusal(self.environment))

    async def test_symlinked_state_directory_is_not_a_soft_refusal(self):
        shutil.rmtree(self.logs / "orchentra", ignore_errors=True)
        real = self.tmp / "real-state"
        directory = real / "traces/primary"
        directory.mkdir(parents=True)
        (directory / "events.jsonl").write_text("".join(json.dumps(e) + "\n" for e in refusal_events(REFUSAL_TEXT)))
        (directory / "manifest.json").write_text(json.dumps({"traceId": "primary"}))
        (self.logs / "orchentra").symlink_to(real, target_is_directory=True)
        agent = self.agent_with_logs(fallback_model="anthropic/claude-opus-5")
        self.assertFalse(await agent._is_soft_safety_refusal(self.environment))

    async def test_too_many_traces_is_not_a_soft_refusal(self):
        traces = [(f"t{index:02d}", refusal_events(REFUSAL_TEXT), {"traceId": "primary"}) for index in range(65)]
        self.assertFalse(await self.is_refusal_traces(traces))

    async def test_cumulative_trace_size_is_not_a_soft_refusal(self):
        traces = []
        for index in range(17):
            events = [
                *refusal_events(REFUSAL_TEXT)[:-1],
                {"kind": "text", "delta": "x" * 1_100_000},
                refusal_events(REFUSAL_TEXT)[-1],
            ]
            traces.append((f"b{index:02d}", events, {"traceId": "primary"}))
        self.assertFalse(await self.is_refusal_traces(traces))

    async def test_unreadable_workspace_traces_listing_is_unknown(self):
        traces = self.workspace / ".orchentra/traces/primary"
        traces.mkdir(parents=True)
        (self.workspace / ".orchentra").chmod(0o000)
        try:
            agent = self.agent_with_logs(fallback_model="anthropic/claude-opus-5")
            self.assertIsNone(await agent._workspace_traces(self.environment))
        finally:
            (self.workspace / ".orchentra").chmod(0o755)

    def test_trace_listing_output_validation(self):
        parse = OrchentraAgent._parse_trace_name_output
        self.assertEqual(parse('{"names": ["good-1", "child_2"]}'), {"good-1", "child_2"})
        self.assertIsNone(parse('{"names": ["bad\\nname"]}'))
        self.assertIsNone(parse('{"names": ["bad/name"]}'))
        self.assertIsNone(parse('{"names": [".."]}'))
        self.assertIsNone(parse('{"error": "malformed"}'))
        self.assertIsNone(parse("not json"))
        self.assertIsNone(parse(""))

    async def test_missing_or_unreadable_traces_are_not_a_soft_refusal(self):
        agent = self.agent_with_logs(fallback_model="anthropic/claude-opus-5")
        self.assertFalse(await agent._is_soft_safety_refusal(self.environment))

        class BrokenEnvironment(RecordingEnvironment):
            async def exec(self, command, cwd=None, env=None, timeout_sec=None, user=None):
                raise RuntimeError("container gone")

        self.assertFalse(await agent._is_soft_safety_refusal(BrokenEnvironment()))

    async def test_split_final_text_deltas_are_rejoined(self):
        # The first delta ends mid-word; the joined final turn still refuses.
        joined = refusal_events("")
        joined[6] = {"kind": "text", "delta": REFUSAL_TEXT[:40]}
        joined.insert(7, {"kind": "text", "delta": REFUSAL_TEXT[40:]})
        self.assertTrue(await self.is_refusal(joined))


class SoftRefusalWiringTests(AdapterTestCase):
    def setUp(self):
        super().setUp()
        os.environ.update(OPENAI_API_KEY=KEY, ANTHROPIC_API_KEY="anthropic-key-123")

    @staticmethod
    def succeeded():
        return SimpleNamespace(return_code=0, stdout="", stderr="")

    async def test_soft_refusal_retries_with_fallback_after_wiping_state(self):
        agent = self.agent(fallback_model="anthropic/claude-opus-5")
        wipe_text = (
            f"rm -rf {shlex.quote(str(agent.environment_logs_dir / 'orchentra'))} "
            f"{shlex.quote(str(agent.environment_logs_dir / 'orchentra.txt'))}"
        )
        remaining = [self.succeeded(), self.succeeded()]
        calls = []

        class Environment(RecordingEnvironment):
            async def exec(self, command, cwd=None, env=None, timeout_sec=None, user=None):
                if " --model " in command:
                    self.commands.append(SimpleNamespace(command=command, env=env or {}, user=user))
                    calls.append(self.commands[-1])
                    return remaining.pop(0)
                return await super().exec(command, cwd, env, timeout_sec, user)

        environment = Environment()
        with mock.patch.object(agent, "_is_soft_safety_refusal", new=mock.AsyncMock(return_value=True)):
            await agent.run("do it", environment, AgentContext())
        self.assertEqual(len(calls), 2)
        self.assertIn("--model claude-opus-5 -p ", calls[1].command)
        self.assertEqual(calls[1].env, {**HEADLESS_ENV, "ANTHROPIC_API_KEY": "anthropic-key-123"})
        commands = [c.command for c in environment.commands]
        wipe = next(i for i, c in enumerate(commands) if wipe_text in c)
        models = [i for i, c in enumerate(commands) if " --model " in c]
        self.assertLess(wipe, models[1])

    async def test_soft_refusal_without_trace_discard_keeps_the_primary_run(self):
        agent = self.agent(fallback_model="anthropic/claude-opus-5")
        calls = []

        class Environment(RecordingEnvironment):
            async def exec(self, command, cwd=None, env=None, timeout_sec=None, user=None):
                if " --model " in command:
                    self.commands.append(SimpleNamespace(command=command, env=env or {}, user=user))
                    calls.append(self.commands[-1])
                return await super().exec(command, cwd, env, timeout_sec, user)

        discard = mock.patch.object(agent, "_discard_workspace_traces", new=mock.AsyncMock(return_value=False))
        detect = mock.patch.object(agent, "_is_soft_safety_refusal", new=mock.AsyncMock(return_value=True))
        with discard, detect:
            await agent.run("do it", Environment(), AgentContext())
        self.assertEqual(len(calls), 1)

    async def test_soft_refusal_with_a_failed_wipe_keeps_the_primary_run(self):
        agent = self.agent(fallback_model="anthropic/claude-opus-5")
        wipe_text = (
            f"rm -rf {shlex.quote(str(agent.environment_logs_dir / 'orchentra'))} "
            f"{shlex.quote(str(agent.environment_logs_dir / 'orchentra.txt'))}"
        )
        calls = []

        class Environment(RecordingEnvironment):
            async def exec(self, command, cwd=None, env=None, timeout_sec=None, user=None):
                if " --model " in command:
                    self.commands.append(SimpleNamespace(command=command, env=env or {}, user=user))
                    calls.append(self.commands[-1])
                    return SimpleNamespace(return_code=0, stdout="", stderr="")
                if wipe_text in command:
                    self.commands.append(SimpleNamespace(command=command, env=env or {}, user=user))
                    return SimpleNamespace(return_code=1, stdout="", stderr="cannot remove")
                return await super().exec(command, cwd, env, timeout_sec, user)

        discard = mock.patch.object(agent, "_discard_workspace_traces", new=mock.AsyncMock(return_value=True))
        detect = mock.patch.object(agent, "_is_soft_safety_refusal", new=mock.AsyncMock(return_value=True))
        with discard, detect:
            await agent.run("do it", Environment(), AgentContext())
        self.assertEqual(len(calls), 1)

    async def test_soft_refusal_with_failed_cleanup_keeps_the_primary_run(self):
        agent = self.agent(fallback_model="anthropic/claude-opus-5")
        calls = []

        class Environment(RecordingEnvironment):
            async def exec(self, command, cwd=None, env=None, timeout_sec=None, user=None):
                if "readlink .orchentra" in command:
                    raise RuntimeError("cleanup exploded")
                if " --model " in command:
                    self.commands.append(SimpleNamespace(command=command, env=env or {}, user=user))
                    calls.append(self.commands[-1])
                    return SimpleNamespace(return_code=0, stdout="", stderr="")
                return await super().exec(command, cwd, env, timeout_sec, user)

        detect = mock.patch.object(agent, "_is_soft_safety_refusal", new=mock.AsyncMock(return_value=True))
        with detect, self.assertLogs(agent.logger, "WARNING"):
            await agent.run("do it", Environment(), AgentContext())
        self.assertEqual(len(calls), 1)
        self.assertFalse(agent._last_cleanup_ok)

    async def test_success_without_a_soft_refusal_does_not_fall_back(self):
        agent = self.agent(fallback_model="anthropic/claude-opus-5")
        call, _ = await self.run_command(agent)
        self.assertIn("--model gpt-5.5 -p ", call.command)


class SoftRefusalShellTests(AdapterTestCase):
    def setUp(self):
        super().setUp()
        self.workspace = self.tmp / "app"
        self.workspace.mkdir()
        self.install_dir = self.tmp / "installed-agent"
        for name, value in (
            ("INSTALL_DIR", PurePosixPath(self.install_dir)),
            ("RUNTIME_DIR", PurePosixPath(self.tmp / "runtime")),
        ):
            patch = mock.patch.object(orchentra_agent, name, value)
            patch.start()
            self.addCleanup(patch.stop)
        (self.install_dir / "bun/bin").mkdir(parents=True)
        self.cli = self.install_dir / "bun/bin/bun"
        os.environ.pop("ORCHENTRA_CREDENTIALS_FILE", None)
        os.environ.update(OPENAI_API_KEY=KEY, ANTHROPIC_API_KEY="anthropic-key-123")
        self.environment = LocalEnvironment(self.workspace, self.tmp)

    def write_cli(self, body):
        self.cli.write_text("#!/usr/bin/env bash\n" + bun_dispatch_script() + body)
        self.cli.chmod(0o755)

    def trace_files(self, name, events, model):
        events_path = self.tmp / f"{name}-events.jsonl"
        events_path.write_text("".join(json.dumps(e) + "\n" for e in events))
        manifest_path = self.tmp / f"{name}-manifest.json"
        manifest_path.write_text(json.dumps({**MANIFEST, "traceId": name, "model": model}))
        return events_path, manifest_path

    def write_project_trace(self, trace_id, started_at):
        directory = self.workspace / ".orchentra/traces" / trace_id
        directory.mkdir(parents=True)
        events = [{**EVENTS[0], "traceId": trace_id, "startedAt": started_at}, *EVENTS[1:]]
        (directory / "events.jsonl").write_text("".join(json.dumps(e) + "\n" for e in events))
        (directory / "manifest.json").write_text(json.dumps({**MANIFEST, "traceId": trace_id}))

    def model_script(self, primary_events, primary_manifest):
        return (
            'model=""\nprev=""\n'
            'for a in "$@"; do if [ "$prev" = "--model" ]; then model="$a"; fi; prev="$a"; done\n'
            'if [ "$model" = "gpt-5.5" ]; then\n'
            "  mkdir -p .orchentra/traces/primary\n"
            f"  cp {shlex.quote(str(primary_events))} .orchentra/traces/primary/events.jsonl\n"
            f"  cp {shlex.quote(str(primary_manifest))} .orchentra/traces/primary/manifest.json\n"
            "  exit 0\n"
            "fi\n"
        )

    async def execute(self, agent):
        await asyncio.wait_for(agent.run("do it", self.environment, AgentContext()), 20)

    def model_calls(self):
        return [c for c in self.environment.commands if " --model " in c.command]

    async def test_soft_refusal_retries_and_exports_only_the_fallback_trace(self):
        primary_events, primary_manifest = self.trace_files("primary", refusal_events(REFUSAL_TEXT), "gpt-5.5")
        fallback_events = [
            {**event, "traceId": "fallback"} if event.get("kind") == "run_identity" else event
            for event in refusal_events("Recovered all 11 records from the database.")
        ]
        fallback_files, fallback_manifest = self.trace_files("fallback", fallback_events, "claude-opus-5")
        self.write_cli(
            self.model_script(primary_events, primary_manifest)
            + 'if [ -e .orchentra/traces/primary ]; then touch "$HOME/primary-visible"; fi\n'
            + 'if [ -e "$HOME/logs/orchentra/traces/primary" ]; then touch "$HOME/state-primary-visible"; fi\n'
            + "mkdir -p .orchentra/traces/fallback\n"
            + f"cp {shlex.quote(str(fallback_files))} .orchentra/traces/fallback/events.jsonl\n"
            + f"cp {shlex.quote(str(fallback_manifest))} .orchentra/traces/fallback/manifest.json\n"
        )
        self.write_project_trace("old", "2020-01-01T00:00:00.000Z")
        agent = self.agent(fallback_model="anthropic/claude-opus-5", environment_logs_dir=PurePosixPath(self.logs))
        await self.execute(agent)
        self.assertEqual(len(self.model_calls()), 2)
        self.assertFalse((self.tmp / "primary-visible").exists())
        self.assertFalse((self.tmp / "state-primary-visible").exists())
        self.assertEqual(os.listdir(self.logs / "orchentra/traces"), ["fallback"])
        self.assertEqual(sorted(os.listdir(self.workspace / ".orchentra/traces")), ["fallback", "old"])
        agent.populate_context_post_run(AgentContext())
        trajectory = Trajectory.model_validate_json((self.logs / "trajectory.json").read_text())
        self.assertEqual(trajectory.trajectory_id, "fallback")
        self.assertEqual(trajectory.steps[-1].message, "Recovered all 11 records from the database.")

    async def test_soft_refusal_after_a_mutation_does_not_fall_back(self):
        primary_events, primary_manifest = self.trace_files(
            "primary", refusal_events(REFUSAL_TEXT, mutate=True), "gpt-5.5"
        )
        self.write_cli(self.model_script(primary_events, primary_manifest) + 'touch "$HOME/fallback-invoked"\n')
        self.write_project_trace("old", "2020-01-01T00:00:00.000Z")
        agent = self.agent(fallback_model="anthropic/claude-opus-5", environment_logs_dir=PurePosixPath(self.logs))
        await self.execute(agent)
        self.assertEqual(len(self.model_calls()), 1)
        self.assertFalse((self.tmp / "fallback-invoked").exists())
        self.assertEqual(os.listdir(self.logs / "orchentra/traces"), ["primary"])
        agent.populate_context_post_run(AgentContext())
        trajectory = Trajectory.model_validate_json((self.logs / "trajectory.json").read_text())
        self.assertEqual(trajectory.trajectory_id, "primary")

    async def test_child_mutation_in_shell_traces_does_not_fall_back(self):
        primary_events, primary_manifest = self.trace_files("primary", refusal_events(REFUSAL_TEXT), "gpt-5.5")
        child_events_list = refusal_events("Wrote the file.", write_tool=True)
        child_events_list[0] = {**child_events_list[0], "traceId": "child"}
        child_events, child_manifest = self.trace_files("child", child_events_list, "gpt-5.5")
        self.write_cli(
            'model=""\nprev=""\n'
            'for a in "$@"; do if [ "$prev" = "--model" ]; then model="$a"; fi; prev="$a"; done\n'
            'if [ "$model" = "gpt-5.5" ]; then\n'
            "  mkdir -p .orchentra/traces/primary .orchentra/traces/child\n"
            f"  cp {shlex.quote(str(primary_events))} .orchentra/traces/primary/events.jsonl\n"
            f"  cp {shlex.quote(str(primary_manifest))} .orchentra/traces/primary/manifest.json\n"
            f"  cp {shlex.quote(str(child_events))} .orchentra/traces/child/events.jsonl\n"
            f"  cp {shlex.quote(str(child_manifest))} .orchentra/traces/child/manifest.json\n"
            "  exit 0\n"
            "fi\n"
            'touch "$HOME/fallback-invoked"\n'
        )
        self.write_project_trace("old", "2020-01-01T00:00:00.000Z")
        agent = self.agent(fallback_model="anthropic/claude-opus-5", environment_logs_dir=PurePosixPath(self.logs))
        await self.execute(agent)
        self.assertEqual(len(self.model_calls()), 1)
        self.assertFalse((self.tmp / "fallback-invoked").exists())
        self.assertEqual(sorted(os.listdir(self.logs / "orchentra/traces")), ["child", "primary"])

    async def test_truncated_shell_trace_does_not_fall_back(self):
        primary_events, primary_manifest = self.trace_files(
            "primary", refusal_events(REFUSAL_TEXT)[:-1], "gpt-5.5"
        )
        self.write_cli(self.model_script(primary_events, primary_manifest) + 'touch "$HOME/fallback-invoked"\n')
        self.write_project_trace("old", "2020-01-01T00:00:00.000Z")
        agent = self.agent(fallback_model="anthropic/claude-opus-5", environment_logs_dir=PurePosixPath(self.logs))
        await self.execute(agent)
        self.assertEqual(len(self.model_calls()), 1)
        self.assertFalse((self.tmp / "fallback-invoked").exists())

    async def test_soft_refusal_trace_with_unexpected_entry_is_not_discarded(self):
        primary_events, primary_manifest = self.trace_files("primary", refusal_events(REFUSAL_TEXT), "gpt-5.5")
        self.write_cli(
            'model=""\nprev=""\n'
            'for a in "$@"; do if [ "$prev" = "--model" ]; then model="$a"; fi; prev="$a"; done\n'
            'if [ "$model" = "gpt-5.5" ]; then\n'
            "  mkdir -p .orchentra/traces/primary\n"
            f"  cp {shlex.quote(str(primary_events))} .orchentra/traces/primary/events.jsonl\n"
            f"  cp {shlex.quote(str(primary_manifest))} .orchentra/traces/primary/manifest.json\n"
            "  echo keep > .orchentra/traces/primary/notes.txt\n"
            "  exit 0\n"
            "fi\n"
            'touch "$HOME/fallback-invoked"\n'
        )
        self.write_project_trace("old", "2020-01-01T00:00:00.000Z")
        agent = self.agent(fallback_model="anthropic/claude-opus-5", environment_logs_dir=PurePosixPath(self.logs))
        await self.execute(agent)
        self.assertEqual(len(self.model_calls()), 1)
        self.assertFalse((self.tmp / "fallback-invoked").exists())
        self.assertTrue((self.workspace / ".orchentra/traces/primary/notes.txt").is_file())

    async def test_runtime_shaped_counts_without_user_message_trigger_fallback(self):
        events = [
            {"kind": "run_identity", "traceId": "primary", "model": "gpt-5.5", "startedAt": "2026-01-01T00:00:00.000Z"},
            {"kind": "user_message", "content": "Recover the database"},
            model_call(1),
            {"kind": "span_end", "name": "model_call"},
            {"kind": "tool_use", "call": {"id": "call_1", "name": "bash", "input": {"command": "ls -l"}}},
            {"kind": "tool_result", "result": {"id": "call_1", "content": "ok", "isError": False}},
            model_call(2),
            {"kind": "text", "delta": REFUSAL_TEXT},
            {"kind": "usage", "step": 2, "turn": USAGE, "cumulative": TOTAL},
            {"kind": "span_end", "name": "model_call"},
            {"kind": "transcript_snapshot", "messages": []},
            {"kind": "done", "reason": "stop", "steps": 2},
        ]
        counts = {
            "run_identity": 1,
            "span_start": 2,
            "span_end": 2,
            "tool_use": 1,
            "tool_result": 1,
            "text": 1,
            "usage": 1,
            "transcript_snapshot": 1,
            "done": 1,
        }
        primary_events = self.tmp / "runtime-events.jsonl"
        primary_events.write_text("".join(json.dumps(e) + "\n" for e in events))
        primary_manifest = self.tmp / "runtime-manifest.json"
        primary_manifest.write_text(json.dumps({**MANIFEST, "traceId": "primary", "model": "gpt-5.5", "eventCounts": counts}))
        fallback_events = [
            {**event, "traceId": "fallback"} if event.get("kind") == "run_identity" else event
            for event in refusal_events("Recovered all 11 records from the database.")
        ]
        fallback_files, fallback_manifest = self.trace_files("fallback", fallback_events, "claude-opus-5")
        self.write_cli(
            self.model_script(primary_events, primary_manifest)
            + "mkdir -p .orchentra/traces/fallback\n"
            + f"cp {shlex.quote(str(fallback_files))} .orchentra/traces/fallback/events.jsonl\n"
            + f"cp {shlex.quote(str(fallback_manifest))} .orchentra/traces/fallback/manifest.json\n"
        )
        self.write_project_trace("old", "2020-01-01T00:00:00.000Z")
        agent = self.agent(fallback_model="anthropic/claude-opus-5", environment_logs_dir=PurePosixPath(self.logs))
        await self.execute(agent)
        self.assertEqual(len(self.model_calls()), 2)
        self.assertEqual(os.listdir(self.logs / "orchentra/traces"), ["fallback"])

    async def test_symlinked_workspace_traces_directory_fails_startup_closed(self):
        (self.workspace / ".orchentra").mkdir()
        victim = self.workspace / "victim-traces"
        victim.mkdir()
        (self.workspace / ".orchentra/traces").symlink_to(victim, target_is_directory=True)
        primary_events, primary_manifest = self.trace_files("primary", refusal_events(REFUSAL_TEXT), "gpt-5.5")
        self.write_cli(
            'touch "$HOME/model-invoked"\n'
            + self.model_script(primary_events, primary_manifest)
            + 'touch "$HOME/fallback-invoked"\n'
        )
        agent = self.agent(fallback_model="anthropic/claude-opus-5", environment_logs_dir=PurePosixPath(self.logs))
        with self.assertRaises(NonZeroAgentExitCodeError):
            await self.execute(agent)
        self.assertFalse((self.tmp / "model-invoked").exists())
        self.assertFalse((self.tmp / "fallback-invoked").exists())
        self.assertFalse((victim / "primary/events.jsonl").exists())

    async def test_soft_refusal_without_a_fallback_model_is_not_retried(self):
        primary_events, primary_manifest = self.trace_files("primary", refusal_events(REFUSAL_TEXT), "gpt-5.5")
        self.write_cli(self.model_script(primary_events, primary_manifest) + 'touch "$HOME/fallback-invoked"\n')
        self.write_project_trace("old", "2020-01-01T00:00:00.000Z")
        agent = self.agent(environment_logs_dir=PurePosixPath(self.logs))
        await self.execute(agent)
        self.assertEqual(len(self.model_calls()), 1)
        self.assertFalse((self.tmp / "fallback-invoked").exists())


if __name__ == "__main__":
    unittest.main()
