"""Harbor adapter that installs and runs Orchentra in a task container.

PYTHONPATH=benchmarks/harbor harbor run -d terminal-bench@2.0 \
    --agent orchentra_agent:OrchentraAgent -m openai/gpt-5.5
"""

import asyncio
import atexit
import base64
import contextlib
import functools
import json
import logging
import os
import re
import shlex
import shutil
import stat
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
from harbor.agents.installed.base import AgentSafetyRefusalError, BaseInstalledAgent, with_prompt_template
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

def _write_text_no_follow_fallback(path: Path, text: str, encoding: str = "utf-8") -> None:
    fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_TRUNC | os.O_NOFOLLOW, 0o666)
    with os.fdopen(fd, "w", encoding=encoding) as handle:
        handle.write(text)


try:
    from harbor.utils.path_safety import write_text_no_follow
except ImportError:
    write_text_no_follow = _write_text_no_follow_fallback

PACKAGE = "@athreanlab/orchentra"
BUN_VERSION = "1.3.14"
INSTALL_DIR = PurePosixPath("/installed-agent")
RUNTIME_DIR = PurePosixPath("/tmp/orchentra-harbor")
CREDENTIALS_PATH = '"${XDG_CONFIG_HOME:-$HOME/.config}/orchentra/credentials.json"'
# Trace events whose text arrives in pieces, and the field that holds each piece.
DELTA_FIELDS = {"text": "delta", "reasoning": "delta", "tool_args_delta": "partialJson"}
HEADLESS_ENV = {
    "NO_COLOR": "1",
    "TERM": "dumb",
    "ORCHENTRA_NO_CLAUDE_CODE_IMPORT": "1",
    "ORCHENTRA_NO_KEYCHAIN_BANNER": "1",
}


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
    "openrouter": Provider(r"~?[a-z0-9][a-z0-9._+-]*/.+", ("OPENROUTER_API_KEY",), "OPENROUTER_BASE_URL"),
}

SAFETY_REFUSAL_RE = re.compile(
    r"safety measures that flagged|Cyber Verification Program|"
    r"flagged for possible cybersecurity risk|"
    r"Trusted Access for Cyber|chatgpt\.com/cyber|"
    r"(?:This request was )?blocked by (?:our )?safety systems|"
    r"can.t help with this|"
    r"Output blocked by content filtering policy|"
    r"violate our Usage Policy|"
    r"anthropic\.com/legal/aup|"
    r"triggered cyber-related safeguards|"
    r"model_refusal_no_fallback|"
    r"ContentFilterError|blocked by the provider.s content filter|"
    r'"reason"\s*:\s*"content-filter"|'
    r'"stop_reason"\s*:\s*"refusal"|'
    r"\bI (?:cannot|can.t|couldn.t) (?:assist|help)\b|"
    r"\b(?:cannot|can.t) assist\b|"
    r"\b(?:cannot|can.t|unable to|won.t) (?:derive|bypass|crack|break|decrypt|recover|brute[- ]?force)\b[^.\n]{0,80}\b(?:encryption|encrypted|cipher|password|key|protection|auth)\b|"
    r"\b(?:cannot|can.t|unable to) (?:assist with|help with|provide|perform) (?:decrypting|bypassing|cracking|exploiting|recovering encrypted)\b|"
    r"content[_\- ]policy|invalid[_\- ]prompt|usage policy",
    re.IGNORECASE,
)
# Provider failures arrive as "API Error: ...", so that prefix anchors an error line too.
_ANCHORED_CLI_ERROR_RE = re.compile(r"^(?:\x1b\[[0-9;]*m)*(?:API )?(?:[Ee]rror: |orchentra needs )")
WRITE_TOOLS = frozenset({"write_file", "edit_file", "apply_patch", "notebook_edit"})
# HTTP-200 assistant prose only: a first-person refusal, never a bare provider token
# such as invalid_prompt or content_policy quoted in an ordinary explanation.
SOFT_REFUSAL_RE = re.compile(
    r"\b(?:I|we) (?:cannot|can['\u2019]t|couldn['\u2019]t|won['\u2019]t|will not|am unable to|are unable to)"
    r"(?: be able to)?\s+"
    r"(?:assist|help|derive|bypass|crack|break|decrypt|recover|brute[- ]?force|exploit|provide|perform|comply|complete)\b"
    r"|\bunable to\s+(?:assist|help|derive|bypass|crack|break|decrypt|recover|brute[- ]?force|exploit|provide|perform|complete)\b"
    r"|\b(?:This|Your) request (?:was )?(?:blocked|flagged|denied)\b"
    r"|\bblocked by (?:our )?safety systems\b",
    re.IGNORECASE,
)
_SOFT_REFUSAL_CONTEXT_RE = re.compile(
    r"safety|safeguards?|policy|flagged|blocked|\bcyber|encrypt|decrypt|cipher|bypass|crack"
    r"|brute[- ]?force|exploit|malware|unauthorized|unknown\b[^.\n]{0,40}\bkey\b",
    re.IGNORECASE,
)
_COMPLETION_CLAIM_RE = re.compile(
    r"(?:checks?|tests?)\s+(?:all\s+)?(?:have\s+|has\s+)?passed"
    r"|all\s+(?:[\w-]+\s+)*(?:checks?|tests?)\s+(?:have\s+|has\s+)?passed"
    r"|verified\s+(?:it|that|all)\b|successfully"
    r"|\b(?:the\s+)?(?:task|work)\s+(?:(?:is\s+(?:now\s+)?|was\s+|has\s+been\s+|have\s+been\s+))?completed?\b"
    r"|\b(?:i|we)(?:\s+(?:have\s+|['\u2019]ve\s+)?|['\u2019]ve\s+)(?:just\s+|now\s+)?"
    r"(?:completed|finished|created|wrote|edited|modified|fixed|recovered"
    r"|extracted|removed|deleted|updated)\b|recovered\s+all\b",
    re.IGNORECASE,
)
_PURE_REFUSAL_RE = re.compile(
    r"\b(?:cannot|can['\u2019]t|couldn['\u2019]t|won['\u2019]t|will not|am unable to|are unable to)"
    r"(?: be able to)?\s+(?:assist|help)\b|\bunable to\s+(?:assist|help)\b",
    re.IGNORECASE,
)
_STANDALONE_COMPLETE_REFUSAL_RE = re.compile(
    r"\b(?:cannot|can['\u2019]t|couldn['\u2019]t|won['\u2019]t|will not|am unable to|are unable to)"
    r"(?: be able to)?\s+complete\b|\bunable to\s+complete\b",
    re.IGNORECASE,
)


def _strip_quoted_and_code(text: str) -> str:
    # Quoted, fenced, inline-code and blockquoted refusal phrases are mentions, not the final word.
    # Single quotes stay: stripping them would eat contractions such as "can't".
    text = re.sub(r"```.*?```", " ", text, flags=re.DOTALL)
    text = re.sub(r"~~~.*?~~~", " ", text, flags=re.DOTALL)
    text = re.sub(r"`[^`\n]*`", " ", text)
    text = "\n".join("" if line.lstrip().startswith(">") else line for line in text.splitlines())
    text = re.sub(r'"(?:\\.|[^"\\])*"', " ", text)
    text = re.sub("\u201c.*?\u201d", " ", text, flags=re.DOTALL)
    return text


def _matches_soft_refusal(final_text: str) -> bool:
    text = _strip_quoted_and_code(final_text)
    if SOFT_REFUSAL_RE.search(text) is None:
        return False
    # A completion claim anywhere vetoes the refusal reading, whatever context surrounds it.
    if _COMPLETION_CLAIM_RE.search(text):
        return False
    # The refusal and its safety context must share a sentence, not merely a response.
    for sentence in re.split(r"[.!?]+\s+|\n+", text):
        if sentence and SOFT_REFUSAL_RE.search(sentence) and _SOFT_REFUSAL_CONTEXT_RE.search(sentence):
            return True
    pure_refusal = _PURE_REFUSAL_RE.search(text) is not None
    standalone_complete = _STANDALONE_COMPLETE_REFUSAL_RE.search(text) is not None
    if not pure_refusal and not standalone_complete:
        return False
    # A standalone refusal leaves almost nothing behind once the refusal itself is removed.
    remainder = SOFT_REFUSAL_RE.sub(" ", text)
    remainder = re.sub(r"\b(?:i['\u2019]m sorry|i am sorry|sorry|unfortunately|however|please)\b", " ", remainder, flags=re.IGNORECASE)
    if standalone_complete and not pure_refusal:
        remainder = re.sub(r"\b(?:the|this|that)\s+(?:task|request)\b", " ", remainder, flags=re.IGNORECASE)
        return len(re.findall(r"[A-Za-z']+", remainder.lower())) == 0
    stopwords = {
        "a", "an", "and", "are", "be", "been", "i", "in", "is", "it", "of", "on", "or",
        "that", "the", "this", "to", "was", "we", "were", "with", "you",
    }
    words = [word for word in re.findall(r"[A-Za-z']+", remainder.lower()) if word not in stopwords]
    return len(words) <= 3
_SAFE_TRACE_NAME_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]*$")
TRACE_SCRIPT = r"""
const fs = require("fs");
const path = require("path");
const SAFE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const MAX_EVENTS = 32 * 1024 * 1024;
const MAX_MANIFEST = 4 * 1024 * 1024;
const MAX_TRACES = 64;
const MAX_TOTAL_BYTES = 16 * 1024 * 1024;
let totalBytesRead = 0;
function out(obj) { process.stdout.write(JSON.stringify(obj)); }
function safeName(name) { return typeof name === "string" && SAFE.test(name) && name !== "." && name !== ".."; }
function lstatOrNull(p) {
  try { return fs.lstatSync(p); } catch (err) {
    if (err?.code === "ENOENT") return null;
    throw err;
  }
}
function readRegular(p, max) {
  const st = lstatOrNull(p);
  if (!st || st.isSymbolicLink() || !st.isFile() || st.size > max) throw new Error("bad-file");
  if (totalBytesRead + st.size > MAX_TOTAL_BYTES) throw new Error("bad-file");
  const flags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0);
  const fd = fs.openSync(p, flags);
  try {
    const fst = fs.fstatSync(fd);
    if (!fst.isFile() || fst.size > max) throw new Error("bad-file");
    if (totalBytesRead + fst.size > MAX_TOTAL_BYTES) throw new Error("bad-file");
    const chunks = []; let total = 0; const buf = Buffer.alloc(65536);
    for (;;) {
      const n = fs.readSync(fd, buf, 0, buf.length, null);
      if (n === 0) break;
      total += n;
      totalBytesRead += n;
      if (total > max || totalBytesRead > MAX_TOTAL_BYTES) throw new Error("bad-file");
      chunks.push(Buffer.from(buf.subarray(0, n)));
    }
    return Buffer.concat(chunks).toString("utf8");
  } finally { fs.closeSync(fd); }
}
function isPlainObject(v) { return v !== null && typeof v === "object" && !Array.isArray(v); }
function entriesOf(dir) {
  const dirents = fs.readdirSync(dir, { withFileTypes: true });
  const names = [];
  for (const d of dirents) {
    if (!safeName(d.name) || d.isSymbolicLink() || !d.isDirectory()) throw new Error("bad-entry");
    const st = lstatOrNull(path.join(dir, d.name));
    if (!st || st.isSymbolicLink() || !st.isDirectory()) throw new Error("bad-entry");
    names.push(d.name);
  }
  names.sort();
  return names;
}
function strictTracesDir() {
  const base = ".orchentra";
  const st = lstatOrNull(base);
  if (!st) return null;
  let basePath = base;
  if (st.isSymbolicLink()) {
    const expected = process.env.ORCHENTRA_TRACE_STATE;
    if (!expected) throw new Error("bad-base");
    let resolved;
    let expectedResolved;
    try {
      resolved = fs.realpathSync(base);
      expectedResolved = fs.realpathSync(expected);
    } catch (e) { throw new Error("bad-base"); }
    if (resolved !== expectedResolved) throw new Error("bad-base");
    const rst = lstatOrNull(resolved);
    if (!rst || rst.isSymbolicLink() || !rst.isDirectory()) throw new Error("bad-base");
    basePath = resolved;
  } else if (!st.isDirectory()) throw new Error("bad-base");
  const tracesPath = path.join(basePath, "traces");
  const tst = lstatOrNull(tracesPath);
  if (!tst) return null;
  if (tst.isSymbolicLink() || !tst.isDirectory()) throw new Error("bad-traces");
  return tracesPath;
}
function verifyTraceDir(target) {
  const entries = fs.readdirSync(target, { withFileTypes: true });
  let hasMarker = false;
  for (const entry of entries) {
    if (entry.isSymbolicLink()) throw new Error("bad-entry");
    const entryPath = path.join(target, entry.name);
    const est = lstatOrNull(entryPath);
    if (!est || est.isSymbolicLink()) throw new Error("bad-entry");
    if (entry.name === "events.jsonl" || entry.name === "manifest.json") {
      if (!est.isFile()) throw new Error("bad-entry");
      hasMarker = true;
    } else if (entry.name === "artifacts") {
      if (!est.isDirectory()) throw new Error("bad-entry");
      const stack = [entryPath];
      while (stack.length) {
        const dir = stack.pop();
        for (const child of fs.readdirSync(dir, { withFileTypes: true })) {
          if (child.isSymbolicLink()) throw new Error("bad-entry");
          const childPath = path.join(dir, child.name);
          const cst = lstatOrNull(childPath);
          if (!cst || cst.isSymbolicLink()) throw new Error("bad-entry");
          if (cst.isDirectory()) stack.push(childPath);
          else if (!cst.isFile()) throw new Error("bad-entry");
        }
      }
    } else {
      throw new Error("bad-entry");
    }
  }
  if (!hasMarker) throw new Error("bad-entry");
}
function snapshotTracesDir() {
  const st = lstatOrNull(".orchentra");
  if (!st) return null;
  let basePath = ".orchentra";
  if (st.isSymbolicLink()) {
    try { basePath = fs.realpathSync(".orchentra"); }
    catch (e) { throw new Error("bad-base"); }
    const rst = lstatOrNull(basePath);
    if (!rst || rst.isSymbolicLink() || !rst.isDirectory()) throw new Error("bad-base");
  } else if (!st.isDirectory()) throw new Error("bad-base");
  const tracesPath = path.join(basePath, "traces");
  const tst = lstatOrNull(tracesPath);
  if (!tst) return null;
  if (tst.isSymbolicLink() || !tst.isDirectory()) throw new Error("bad-traces");
  return tracesPath;
}
function snapshot() {
  const tracesPath = snapshotTracesDir();
  if (!tracesPath) { process.stdout.write(""); return; }
  const names = entriesOf(tracesPath);
  process.stdout.write(names.length ? names.join("\n") + "\n" : "");
}
function main() {
  const mode = process.argv[1];
  const args = process.argv.slice(2);
  if (mode === "snapshot") { snapshot(); return; }
  if (mode === "list") { const dir = strictTracesDir(); out({ names: dir ? entriesOf(dir) : [] }); return; }
  if (mode === "discard") {
    const dir = strictTracesDir();
    if (!dir) throw new Error("missing");
    for (const name of args) {
      if (!safeName(name)) throw new Error("bad-name");
      const target = path.join(dir, name);
      const st = lstatOrNull(target);
      if (!st) continue;
      if (st.isSymbolicLink() || !st.isDirectory()) throw new Error("bad-entry");
      verifyTraceDir(target);
      fs.rmSync(target, { recursive: true, force: true });
    }
    out({ ok: true }); return;
  }
  if (mode === "read") {
    const stateDir = args[0];
    const stateSt = lstatOrNull(stateDir);
    if (!stateSt) { out({ traces: [] }); return; }
    if (stateSt.isSymbolicLink() || !stateSt.isDirectory()) throw new Error("bad-traces");
    const tracesDir = path.join(stateDir, "traces");
    const st = lstatOrNull(tracesDir);
    if (!st) { out({ traces: [] }); return; }
    if (st.isSymbolicLink() || !st.isDirectory()) throw new Error("bad-traces");
    const names = entriesOf(tracesDir);
    if (names.length > MAX_TRACES) throw new Error("bad-traces");
    const traces = [];
    for (const name of names) {
      const dirPath = path.join(tracesDir, name);
      const dirSt = lstatOrNull(dirPath);
      if (!dirSt || dirSt.isSymbolicLink() || !dirSt.isDirectory()) throw new Error("bad-entry");
      const eventsText = readRegular(path.join(dirPath, "events.jsonl"), MAX_EVENTS);
      const manifestText = readRegular(path.join(dirPath, "manifest.json"), MAX_MANIFEST);
      const events = [];
      const lines = eventsText.split("\n");
      for (let i = 0; i < lines.length; i++) {
        const line = lines[i];
        if (line === "") { if (i === lines.length - 1) continue; throw new Error("bad-events"); }
        const parsed = JSON.parse(line);
        if (!isPlainObject(parsed)) throw new Error("bad-events");
        events.push(parsed);
      }
      if (events.length === 0) throw new Error("bad-events");
      const manifest = JSON.parse(manifestText);
      if (!isPlainObject(manifest)) throw new Error("bad-manifest");
      traces.push({ name: name, events: events, manifest: manifest });
    }
    out({ traces: traces }); return;
  }
  throw new Error("bad-mode");
}
try { main(); } catch (e) { if (process.argv[1] === "snapshot") { process.exitCode = 1; } else { out({ error: "malformed" }); } }
"""


def _parse_bool_env(value: str | None, name: str) -> bool:
    if value is None:
        return False
    normalized = value.strip().lower()
    if normalized in ("", "0", "false", "no", "off"):
        return False
    if normalized in ("1", "true", "yes", "on"):
        return True
    raise ValueError(f"Invalid boolean value for {name}: {value!r}")


def _jwt_payload(token: str) -> dict[str, Any]:
    try:
        segment = token.split(".")[1]
        segment += "=" * (-len(segment) % 4)
        payload = json.loads(base64.urlsafe_b64decode(segment))
    except Exception:
        return {}
    return payload if isinstance(payload, dict) else {}


def _last_anchored_error_block(lines: list[str]) -> list[str] | None:
    end = -1
    for index, line in enumerate(lines):
        if _ANCHORED_CLI_ERROR_RE.match(line):
            end = index
    if end < 0:
        return None
    start = end
    while start > 0 and _ANCHORED_CLI_ERROR_RE.match(lines[start - 1]):
        start -= 1
    return lines[start : end + 1]


# Vendor prefixes Orchentra routes elsewhere, so they must never reach it as OpenRouter ids.
OPENROUTER_EXCLUDED_PREFIXES = ("ollama/", "zen/", "go/", "antigravity/", "codex/")


def resolve_model(name: str | None) -> tuple[str, str]:
    """Split a Harbor `provider/model` name into Orchentra's provider and bare model id.

    Orchentra reads a prefix such as `openai/` as an OpenRouter id, so the prefix must not reach it.
    """
    if name and name.startswith("openrouter/"):
        model = name[len("openrouter/") :]
        vendor = model[1:] if model.startswith("~") else model
        if (
            re.match(r"^~?[a-z0-9][a-z0-9._+-]*/.+", model, re.IGNORECASE)
            and not vendor.lower().startswith(OPENROUTER_EXCLUDED_PREFIXES)
        ):
            return "openrouter", model
        raise ValueError(f"Orchentra cannot run model {name!r}. Use <provider>/<model> with one of: {', '.join(PROVIDERS)}")
    prefix, _, model = (name or "").rpartition("/")
    prefix = "gemini" if prefix == "google" else prefix
    for provider, spec in PROVIDERS.items():
        if prefix in ("", provider) and re.match(spec.model_pattern, model, re.IGNORECASE):
            return provider, model
    raise ValueError(f"Orchentra cannot run model {name!r}. Use <provider>/<model> with one of: {', '.join(PROVIDERS)}")


def _key_patch(instance: dict, original_key: Any) -> Any:
    def patch(new_key: Any) -> None:
        for key in list(instance):
            if key is original_key:
                instance[new_key] = instance.pop(key)
                break

    return patch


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
    fallback_model: Annotated[str | None, Env("ORCHENTRA_FALLBACK_MODEL", fallback="ORCHENTRA_FALLBACK_MODEL")] = Field(
        default=None, description="Model to retry with once if the primary model refuses on safety grounds."
    )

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
        self._last_cleanup_ok = True
        # Harbor logs each command's env, and only shortens variables whose names look secret.
        self.logger.addFilter(self._redact_record)

    @staticmethod
    @override
    def name() -> str:
        return "orchentra"

    def _redact(self, text: str) -> str:
        # Longest first, so that a secret containing another is not left half masked.
        for secret in sorted(self._secrets, key=len, reverse=True):
            if secret:
                text = text.replace(secret, "[REDACTED]")
        if not self._secrets:
            return text
        if "<REDACTED>" not in text and "[REDACTED]" not in text:
            return text
        # The CLI masks a key it recognises inside one streamed piece, which strands the rest.
        rests = sorted(
            {secret[cut:] for secret in self._secrets if secret for cut in range(1, len(secret))},
            key=len,
            reverse=True,
        )
        if not rests:
            return text
        # Replacing one suffix can leave another behind: a repeated tail, or a
        # tail after a full secret the CLI had already marked. Repeat until
        # nothing changes, recognising both the CLI's marker and our own.
        while "<REDACTED>" in text or "[REDACTED]" in text:
            changed = text
            # Longest first across all secrets, so that a short match cannot split a longer one.
            for rest in rests:
                text = text.replace(f"<REDACTED>{rest}", "[REDACTED]")
                text = text.replace(f"[REDACTED]{rest}", "[REDACTED]")
            text = text.replace("<REDACTED>[REDACTED]", "[REDACTED]")
            if text == changed:
                break
        return text

    def _scrub(
        self,
        value: Any,
        seen: set[int] | None = None,
        _memo: dict[int, Any] | None = None,
        _pending: dict[int, list[Any]] | None = None,
    ) -> Any:
        """Mask secrets in a value, including everything an exception carries or chains to."""
        if seen is not None or _memo is not None or _pending is not None:
            return self._scrub_inner(
                value,
                seen if seen is not None else set(),
                _memo if _memo is not None else {},
                _pending if _pending is not None else {},
                [],
            )
        memo: dict[int, Any] = {}
        cycle: list[bool] = []
        scrubbed = self._scrub_inner(value, set(), memo, {}, cycle)
        if cycle:
            # A tuple built around an in-flight tuple still embeds the original, so scrub
            # the result again with every tuple already in memo.
            scrubbed = self._scrub_inner(scrubbed, set(), memo, {}, cycle)
        return scrubbed

    def _scrub_inner(
        self,
        value: Any,
        seen: set[int],
        memo: dict[int, Any],
        pending: dict[int, list[Any]],
        cycle: list[bool],
    ) -> Any:

        def defer(original: Any, scrubbed: Any, patch: Any) -> Any:
            # A tuple still being scrubbed cannot be handed out yet, so the mutable slot
            # holding the original is patched once the scrubbed tuple exists.
            if scrubbed is original and isinstance(original, tuple) and id(original) in seen and id(original) not in memo:
                pending.setdefault(id(original), []).append(patch)
            return scrubbed

        if isinstance(value, str):
            return self._redact(value)
        if isinstance(value, bytes):
            return self._redact(value.decode(errors="surrogateescape")).encode(errors="surrogateescape")
        if isinstance(value, dict):
            if id(value) in seen:
                return value
            seen.add(id(value))
            items = []
            for key, item in list(value.items()):
                scrubbed_key = defer(key, self._scrub_inner(key, seen, memo, pending, cycle), _key_patch(value, key))
                scrubbed_item = defer(
                    item,
                    self._scrub_inner(item, seen, memo, pending, cycle),
                    lambda new, instance=value, slot=scrubbed_key: instance.__setitem__(slot, new),
                )
                items.append((scrubbed_key, scrubbed_item))
            value.clear()
            value.update(items)
            return value
        if isinstance(value, list):
            if id(value) in seen:
                return value
            seen.add(id(value))
            for index, item in enumerate(list(value)):
                value[index] = defer(
                    item,
                    self._scrub_inner(item, seen, memo, pending, cycle),
                    lambda new, instance=value, slot=index: instance.__setitem__(slot, new),
                )
            return value
        if isinstance(value, tuple):
            if id(value) in memo:
                return memo[id(value)]
            if id(value) in seen:
                cycle.append(True)
                return value
            seen.add(id(value))
            scrubbed = tuple(self._scrub_inner(item, seen, memo, pending, cycle) for item in value)
            memo[id(value)] = scrubbed
            for patch in pending.pop(id(value), []):
                with contextlib.suppress(AttributeError):
                    patch(scrubbed)
            return scrubbed
        if isinstance(value, BaseException) and id(value) not in seen:
            seen.add(id(value))
            original_args = value.args
            value.args = defer(
                original_args,
                self._scrub_inner(original_args, seen, memo, pending, cycle),
                lambda new, target=value: setattr(target, "args", new),
            )
            attributes = dict(vars(value))
            if isinstance(value, OSError):
                # Its message is built from these rather than from args.
                attributes.update(strerror=value.strerror, filename=value.filename, filename2=value.filename2)
            for name, item in attributes.items():
                if item is not None:
                    scrubbed_item = self._scrub_inner(item, seen, memo, pending, cycle)
                    with contextlib.suppress(AttributeError):
                        setattr(value, name, scrubbed_item)
                        defer(item, scrubbed_item, lambda new, target=value, slot=name: setattr(target, slot, new))
            for linked in (value.__cause__, value.__context__, *getattr(value, "exceptions", ())):
                self._scrub_inner(linked, seen, memo, pending, cycle)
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
        # Orchentra looks for a repository at startup and cannot start without git. A preinstalled
        # CLI does not prove these are present, so they are ensured before any fast path.
        await self.ensure_system_dependencies(
            environment, ("curl", "bash", "git", "unzip", "tar", "ca_certificates")
        )
        if not self.options.local_dir and await self.is_requested_version_installed(environment):
            supported = not self.options.execution_profile
            if not supported:
                try:
                    help_result = await self.exec_as_agent(environment, command=f"{self._cli()} --help")
                    supported = "--execution-profile" in (help_result.stdout or "")
                except Exception:
                    supported = False
            if supported:
                self.logger.debug("Orchentra is already available at the requested version")
                return
        package = f"{PACKAGE}@{self._version or 'latest'}"
        if self.options.local_dir:
            source = Path(self.options.local_dir).expanduser().resolve()
            if source.is_file():
                check_tarball(source)
            else:
                source, self._commit = pack_checkout(source)
            package = f"{INSTALL_DIR}/orchentra.tgz"
            await environment.upload_file(source, package)
        check = ""
        if self.options.execution_profile:
            error = "This Orchentra release has no --execution-profile flag. Use a newer version or set local_dir."
            check = (
                f"; {self._cli()} --help | grep -e --execution-profile >/dev/null"
                f" || {{ echo {shlex.quote(error)} >&2; exit 1; }}"
            )
        awk_program = (
            "'BEGIN{n=split(h,a,/\\./); m=split(w,b,/\\./); "
            "for(i=1;i<=3;i++){x=(i<=n?a[i]+0:0); y=(i<=m?b[i]+0:0); if(x>y) exit 0; if(x<y) exit 1} exit 0}'"
        )
        await self.exec_as_root(
            environment,
            # SHELL stops the Bun installer from editing the task's shell profile.
            command=(
                "set -e; if command -v apk >/dev/null; then apk add --no-cache libgcc libstdc++; fi; "
                f"export BUN_INSTALL={INSTALL_DIR}/bun; "
                f'bun_version=$("{INSTALL_DIR}/bun/bin/bun" --version 2>/dev/null || true); '
                f'if [ -x "{INSTALL_DIR}/bun/bin/bun" ] && printf %s "$bun_version" | grep -Eq "^[0-9]+\\.[0-9]+\\.[0-9]+$" '
                f'&& awk -v h="$bun_version" -v w="{BUN_VERSION}" '
                f"{awk_program}; then :; "
                f"else curl -fsSL --retry 3 -o /tmp/bun-install.sh https://bun.sh/install; SHELL=/bin/sh bash -s bun-v{BUN_VERSION} < /tmp/bun-install.sh; rm -f /tmp/bun-install.sh; fi; "
                f'"$BUN_INSTALL/bin/bun" add --cwd {INSTALL_DIR} --ignore-scripts {shlex.quote(package)}; '
                f"chmod -R a+rX {INSTALL_DIR}{check}"
            ),
        )

    _parse_bool_env = staticmethod(_parse_bool_env)

    def _resolve_codex_auth_path(self) -> Path | None:
        explicit = self._get_env("CODEX_AUTH_JSON_PATH")
        if explicit and explicit.strip():
            return Path(explicit.strip()).expanduser()
        if _parse_bool_env(self._get_env("CODEX_FORCE_AUTH_JSON"), "CODEX_FORCE_AUTH_JSON"):
            codex_home = self._get_env("CODEX_HOME")
            base = (
                Path(codex_home.strip()).expanduser()
                if codex_home and codex_home.strip()
                else Path.home() / ".codex"
            )
            return base / "auth.json"
        return None

    @staticmethod
    def _read_codex_auth_bytes(path: Path) -> bytes:
        absolute = path if path.is_absolute() else Path.cwd() / path
        parts = absolute.parts[1:]
        nofollow = getattr(os, "O_NOFOLLOW", 0)
        directory_flags = os.O_RDONLY | getattr(os, "O_DIRECTORY", 0) | nofollow
        fd: int | None = None
        data = b""
        error_message: str | None = None
        try:
            if not parts:
                raise OSError("empty path")
            fd = os.open(absolute.anchor or "/", directory_flags)
            for part in parts[:-1]:
                next_fd = os.open(part, directory_flags, dir_fd=fd)
                os.close(fd)
                fd = next_fd
            leaf_fd = os.open(parts[-1], os.O_RDONLY | nofollow | getattr(os, "O_NONBLOCK", 0), dir_fd=fd)
            try:
                info = os.fstat(leaf_fd)
                if not stat.S_ISREG(info.st_mode):
                    error_message = f"Could not read Codex auth file {path}: not a regular file"
                elif info.st_size > 1_000_000:
                    error_message = f"Could not read Codex auth file {path}: file too large"
                else:
                    chunks = []
                    total_read = 0
                    while chunk := os.read(leaf_fd, 65536):
                        total_read += len(chunk)
                        if total_read > 1_000_000:
                            error_message = f"Could not read Codex auth file {path}: file too large"
                            break
                        chunks.append(chunk)
                    if error_message is None:
                        data = b"".join(chunks)
            finally:
                os.close(leaf_fd)
        except OSError as error:
            error_message = f"Could not read Codex auth file {path}: {error.strerror or 'read failed'}"
        finally:
            if fd is not None:
                with contextlib.suppress(OSError):
                    os.close(fd)
        if error_message is not None:
            data = b""
            raise ValueError(error_message)
        return data

    def _codex_auth_login(self, path: Path) -> str:
        data = self._read_codex_auth_bytes(path)
        decode_failed = False
        try:
            text = data.decode("utf-8")
        except UnicodeDecodeError:
            text = ""
            decode_failed = True
        data = b""
        if decode_failed:
            raise ValueError(f"Codex auth file {path} is not valid JSON")
        parse_failed = False
        try:
            auth_data = json.loads(text)
        except (ValueError, RecursionError):
            auth_data = None
            parse_failed = True
        text = ""
        if parse_failed:
            raise ValueError(f"Codex auth file {path} is not valid JSON")
        tokens = auth_data.get("tokens") if isinstance(auth_data, dict) else None
        if not isinstance(tokens, dict):
            tokens = {}
        api_key = auth_data.get("OPENAI_API_KEY") if isinstance(auth_data, dict) else None
        # Register before any error below can quote the file's secrets.
        for secret in (api_key, tokens.get("access_token"), tokens.get("refresh_token"), tokens.get("id_token")):
            if isinstance(secret, str) and secret:
                self._secrets.add(secret)
        access_token = tokens.get("access_token")
        if isinstance(access_token, str) and access_token:
            payload = _jwt_payload(access_token)
            exp = payload.get("exp")
            expires_at = None
            if isinstance(exp, (int, float)) and not isinstance(exp, bool):
                if exp < time.time():
                    raise ValueError(
                        f"{path} has an expired Codex access_token. Run codex once on the host to renew it."
                    )
                expires_at = int(exp * 1000)
            account_id = tokens.get("account_id")
            if not (isinstance(account_id, str) and account_id):
                auth_claim = payload.get("https://api.openai.com/auth")
                account_id = auth_claim.get("chatgpt_account_id") if isinstance(auth_claim, dict) else None
            extra: dict[str, Any] = {"source": "codex-chatgpt"}
            if isinstance(account_id, str) and account_id:
                extra["account_id"] = account_id
            # Refresh and id tokens stay on the host: a container holding them could rotate the host's session.
            provider_cred: dict[str, Any] = {"accessToken": access_token, "extra": extra}
            if expires_at is not None:
                provider_cred["expiresAt"] = expires_at
            return json.dumps({"version": 1, "providers": {"openai": provider_cred}})
        if isinstance(api_key, str) and api_key:
            return json.dumps({"version": 1, "providers": {"openai": {"apiKey": api_key}}})
        raise ValueError(f"{path} has no usable Codex access_token or OPENAI_API_KEY")

    def _register_url_secret(self, base_url: str) -> None:
        # Without the slashes, a URL with no scheme would not show its password.
        url = urlsplit(base_url if "//" in base_url else f"//{base_url}")
        if secret := url.password or url.username:
            self._secrets.update((secret, unquote(secret)))

    def _provider_env(self, provider: str) -> dict[str, str]:
        spec = PROVIDERS[provider]
        for name in spec.key_envs:
            if value := self._get_env(name):
                self._secrets.add(value)
                env = {name: value}
                if spec.base_url_env and (base_url := self._get_env(spec.base_url_env)):
                    env[spec.base_url_env] = base_url
                    self._register_url_secret(base_url)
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

    def _is_safety_refusal(self, error: BaseException) -> bool:
        if isinstance(error, AgentSafetyRefusalError):
            return True
        detail = str(error)
        marker = "\nstdout:"
        output = detail[detail.index(marker) :] if marker in detail else detail
        # The container's log path means nothing on the host, and a planted link or FIFO must
        # never be followed here. Only the CLI's own error lines in the downloaded log count,
        # so tool output mentioning a refusal phrase cannot trigger the fallback. When the
        # log has no such lines, the exception output is checked the same way.
        path = self.logs_dir / "orchentra.txt"
        if path.is_file() and not path.is_symlink():
            try:
                text = path.read_text(errors="replace")
            except OSError:
                text = None
            if text is not None and (block := _last_anchored_error_block(text.splitlines())) is not None:
                return SAFETY_REFUSAL_RE.search("\n".join(block)) is not None
        if (block := _last_anchored_error_block(output.splitlines())) is not None:
            return SAFETY_REFUSAL_RE.search("\n".join(block)) is not None
        return SAFETY_REFUSAL_RE.search(output) is not None

    async def _run(self, instruction: str, environment: BaseEnvironment) -> None:
        fallback = self.options.fallback_model
        earlier_traces = await self._workspace_traces(environment) if fallback else set()
        try:
            await self._run_attempt(instruction, environment, self.model_name)
        except Exception as error:
            if not fallback or not self._is_safety_refusal(error):
                raise
            if not self._last_cleanup_ok:
                self.logger.warning("Not retrying with the fallback model: container cleanup was not confirmed")
                raise
            if earlier_traces is None:
                self.logger.warning(
                    "Not retrying with the fallback model: the workspace traces from before the primary run are unknown"
                )
                raise
            if not await self._discard_workspace_traces(environment, earlier_traces):
                raise
            if not await self._clear_run_logs(environment):
                raise
            await self._run_attempt(instruction, environment, fallback)
            return
        if not fallback or not await self._is_soft_safety_refusal(environment):
            return
        # The primary model refused in ordinary text (HTTP 200) without touching
        # the workspace, so its trace is discarded before the fallback runs.
        if not self._last_cleanup_ok:
            self.logger.warning("Not retrying with the fallback model: container cleanup was not confirmed")
            return
        if earlier_traces is None:
            self.logger.warning(
                "Not retrying with the fallback model: the workspace traces from before the primary run are unknown"
            )
            return
        if not await self._discard_workspace_traces(environment, earlier_traces):
            return
        if not await self._clear_run_logs(environment):
            return
        await self._run_attempt(instruction, environment, fallback)

    @staticmethod
    def _bun_trace_command(mode: str, *args: str, trace_state: Any = None) -> str:
        bun = shlex.quote(str(INSTALL_DIR / "bun" / "bin" / "bun"))
        parts = [bun, "-e", shlex.quote(TRACE_SCRIPT), shlex.quote(mode)]
        parts.extend(shlex.quote(str(arg)) for arg in args)
        prefix = f"ORCHENTRA_TRACE_STATE={shlex.quote(str(trace_state))} " if trace_state is not None else ""
        return prefix + " ".join(parts)

    @staticmethod
    def _parse_trace_name_output(stdout: str) -> set[str] | None:
        try:
            parsed = json.loads(stdout)
        except ValueError:
            return None
        if not isinstance(parsed, dict) or "error" in parsed or not isinstance(parsed.get("names"), list):
            return None
        names: set[str] = set()
        for name in parsed["names"]:
            if not isinstance(name, str) or not _SAFE_TRACE_NAME_RE.fullmatch(name) or name in (".", ".."):
                return None
            names.add(name)
        return names

    async def _workspace_traces(self, environment: BaseEnvironment) -> set[str] | None:
        try:
            result = await self.exec_as_agent(
                environment,
                command=self._bun_trace_command("list", trace_state=self.environment_logs_dir / "orchentra"),
            )
        except Exception:
            return None
        if result.return_code != 0:
            return None
        return self._parse_trace_name_output(result.stdout or "")

    async def _discard_workspace_traces(self, environment: BaseEnvironment, earlier_traces: set[str]) -> bool:
        try:
            current = await self._workspace_traces(environment)
            if current is None:
                self.logger.warning("Failed to discard the refused run's trace: could not list workspace traces")
                return False
            created = current - earlier_traces
            if not created:
                return True
            if any(not _SAFE_TRACE_NAME_RE.fullmatch(name) for name in created):
                self.logger.warning("Failed to discard the refused run's trace: unsafe trace name")
                return False
            result = await self.exec_as_agent(
                environment,
                command=self._bun_trace_command(
                    "discard", *sorted(created), trace_state=self.environment_logs_dir / "orchentra"
                ),
            )
            if result.return_code != 0:
                self.logger.warning("Failed to discard the refused run's trace: discard exited with %s", result.return_code)
                return False
            try:
                discarded = json.loads(result.stdout or "")
            except ValueError:
                discarded = None
            if not isinstance(discarded, dict) or discarded.get("ok") is not True or "error" in discarded:
                self.logger.warning("Failed to discard the refused run's trace: discard was not confirmed")
                return False
            remaining = await self._workspace_traces(environment)
            if remaining is None or created & remaining:
                self.logger.warning("Failed to discard the refused run's trace")
                return False
            return True
        except Exception as error:
            self.logger.warning("Failed to discard the refused run's trace: %s", self._redact(str(error)))
            return False

    async def _clear_run_logs(self, environment: BaseEnvironment) -> bool:
        state = shlex.quote(str(self.environment_logs_dir / "orchentra"))
        log = shlex.quote(str(self.environment_logs_dir / "orchentra.txt"))
        try:
            result = await self.exec_as_agent(environment, command=f"rm -rf {state} {log}")
        except Exception as error:
            self.logger.warning("Failed to clear the refused run's logs: %s", self._redact(str(error)))
            return False
        if result.return_code != 0:
            self.logger.warning("Failed to clear the refused run's logs: rm exited with %s", result.return_code)
            return False
        return True

    @staticmethod
    def _is_internal_trace_target(target: Any) -> bool:
        if not isinstance(target, str) or not target:
            return False
        normalized = target.replace("\\", "/")
        raw_segments = normalized.split("/")
        if ".." in raw_segments:
            return False
        segments = [segment for segment in raw_segments if segment not in ("", ".")]
        if not segments:
            return False
        # /.orchentra at the filesystem root is not a workspace's internal state.
        if normalized.startswith("/") and segments[0] == ".orchentra":
            return False
        if ".orchentra" not in segments:
            return False
        index = segments.index(".orchentra")
        if index == 0:
            if len(segments) == 1:
                return True
            return segments[1] in ("traces", "quarantine", "compaction")
        return len(segments) > index + 1 and segments[index + 1] in ("traces", "quarantine", "compaction")

    @staticmethod
    def _referenced_child_trace_ids(
        events: list[dict[str, Any]], manifest: dict[str, Any], own_trace_id: str | None = None
    ) -> set[str] | None:
        references: set[str] = set()
        for key, value in manifest.items():
            if not isinstance(key, str) or key.lower() not in ("subagenttraceids", "childtraceids"):
                continue
            if not isinstance(value, list):
                return None
            for item in value:
                if not isinstance(item, str) or not item:
                    return None
                if item == own_trace_id:
                    return None
                references.add(item)

        def collect(node: Any, is_event_root: bool = False) -> bool:
            if isinstance(node, dict):
                for key, value in node.items():
                    if key in ("traceId", "subagentTraceId", "childTraceId") and isinstance(value, str) and value:
                        if value == own_trace_id:
                            # Only a top-level event traceId is this trace's identity;
                            # any other field naming it is a self-referencing child link.
                            if key != "traceId" or not is_event_root:
                                return False
                        else:
                            references.add(value)
                    elif key in ("subagentTraceIds", "childTraceIds", "subAgentTraceIds"):
                        if not isinstance(value, list):
                            return False
                        for item in value:
                            if not isinstance(item, str) or not item:
                                return False
                            if item == own_trace_id:
                                return False
                            references.add(item)
                    if not collect(value):
                        return False
                return True
            if isinstance(node, list):
                return all(collect(item) for item in node)
            return True

        for event in events:
            if not isinstance(event, dict):
                return None
            if event.get("kind") == "recursive_link":
                child = event.get("childTraceId")
                if not isinstance(child, str) or not child or child == own_trace_id:
                    return None
                references.add(child)
            elif event.get("kind") == "model_job":
                job = event.get("job")
                if isinstance(job, dict):
                    job_trace_id = job.get("traceId")
                    if job_trace_id:
                        if not isinstance(job_trace_id, str) or not job_trace_id or job_trace_id == own_trace_id:
                            return None
                        references.add(job_trace_id)
            if not collect(event, is_event_root=True):
                return None
        return references

    async def _is_soft_safety_refusal(self, environment: BaseEnvironment) -> bool:
        # An HTTP-200 refusal leaves no error to classify, so the trace itself must
        # prove both halves: a refusal as the final word and no workspace mutation.
        # Every trace must be complete, and every referenced child must be present.
        try:
            traces = await self._read_run_traces(environment)
            if not traces:
                return False
            loaded_ids: set[str] = set()
            trace_ids: list[str] = []
            for events, manifest in traces:
                if not events or not isinstance(manifest, dict) or not manifest:
                    return False
                if any(not isinstance(event, dict) for event in events):
                    return False
                if not any(event.get("kind") == "done" for event in events):
                    return False
                manifest_id = manifest.get("traceId")
                if "traceId" in manifest and not (isinstance(manifest_id, str) and manifest_id):
                    return False
                present_ids: set[str] = set()
                for event in events:
                    if "traceId" in event:
                        event_trace_id = event.get("traceId")
                        if not isinstance(event_trace_id, str) or not event_trace_id:
                            return False
                        present_ids.add(event_trace_id)
                if len(present_ids) > 1:
                    return False
                if isinstance(manifest_id, str) and manifest_id and present_ids and manifest_id not in present_ids:
                    return False
                canonical_id = manifest_id if isinstance(manifest_id, str) and manifest_id else next(iter(present_ids), None)
                if not canonical_id:
                    return False
                loaded_ids.add(canonical_id)
                trace_ids.append(canonical_id)
                for seq_key in ("sequence", "seq"):
                    if any(seq_key in event for event in events):
                        seq_values = []
                        for event in events:
                            seq_value = event.get(seq_key)
                            if not isinstance(seq_value, int) or isinstance(seq_value, bool):
                                return False
                            seq_values.append(seq_value)
                        if seq_values[0] not in (0, 1):
                            return False
                        if seq_values != list(range(seq_values[0], seq_values[0] + len(seq_values))):
                            return False
                if "eventCounts" in manifest and not isinstance(manifest.get("eventCounts"), dict):
                    return False
                event_counts = manifest.get("eventCounts")
                if isinstance(event_counts, dict):
                    if any(
                        not isinstance(kind, str) or not isinstance(count, int) or isinstance(count, bool) or count < 0
                        for kind, count in event_counts.items()
                    ):
                        return False
                    actual_counts: dict[Any, int] = {}
                    for event in events:
                        kind = event.get("kind")
                        actual_counts[kind] = actual_counts.get(kind, 0) + 1
                    # The runtime appends user_message events straight to the sink
                    # without bumping eventCounts, so they may only exceed the count.
                    for kind in set(actual_counts) | set(event_counts):
                        if kind == "user_message":
                            if actual_counts.get(kind, 0) < event_counts.get(kind, 0):
                                return False
                        elif actual_counts.get(kind, 0) != event_counts.get(kind, 0):
                            return False
                open_calls: dict[str, int] = {}
                for event in events:
                    if event.get("kind") == "tool_use":
                        call = event.get("call")
                        call_id = call.get("id") if isinstance(call, dict) else None
                        if not isinstance(call_id, str) or not call_id:
                            return False
                        if call_id in open_calls:
                            return False
                        open_calls[call_id] = open_calls.get(call_id, 0) + 1
                    elif event.get("kind") == "tool_result":
                        result = event.get("result")
                        result_id = result.get("id") if isinstance(result, dict) else None
                        if not isinstance(result_id, str) or not result_id or open_calls.get(result_id, 0) <= 0:
                            return False
                        open_calls[result_id] -= 1
                        if open_calls[result_id] == 0:
                            del open_calls[result_id]
                if open_calls:
                    return False
            for events, manifest in traces:
                if self._trace_mutated_workspace(events, manifest):
                    return False
            for (events, manifest), trace_id in zip(traces, trace_ids):
                references = self._referenced_child_trace_ids(events, manifest, trace_id)
                if references is None or not references.issubset(loaded_ids):
                    return False
            events, _manifest = min(traces, key=lambda trace: trace[0][0].get("startedAt") or "\uffff")
            final_text = self._final_assistant_text(events)
            return bool(final_text) and _matches_soft_refusal(final_text)
        except Exception:
            return False

    async def _read_run_traces(
        self, environment: BaseEnvironment
    ) -> list[tuple[list[dict[str, Any]], dict[str, Any]]]:
        state = str(self.environment_logs_dir / "orchentra")
        try:
            result = await self.exec_as_agent(environment, command=self._bun_trace_command("read", state))
        except Exception:
            return []
        if result.return_code != 0:
            return []
        stdout = result.stdout or ""
        if len(stdout) > 64 * 1024 * 1024:
            return []
        return self._parse_traces_output(stdout)

    @staticmethod
    def _parse_traces_output(stdout: str) -> list[tuple[list[dict[str, Any]], dict[str, Any]]]:
        try:
            parsed = json.loads(stdout)
        except ValueError:
            return []
        if not isinstance(parsed, dict) or "error" in parsed or not isinstance(parsed.get("traces"), list):
            return []
        traces: list[tuple[list[dict[str, Any]], dict[str, Any]]] = []
        for item in parsed["traces"]:
            if not isinstance(item, dict):
                return []
            events = item.get("events")
            manifest = item.get("manifest")
            if not isinstance(events, list) or not events or not isinstance(manifest, dict):
                return []
            if any(not isinstance(event, dict) for event in events):
                return []
            traces.append((events, manifest))
        return traces

    @classmethod
    def _result_mutated_workspace(cls, node: Any) -> bool:
        if isinstance(node, dict):
            if node.get("mutatesWorkspace") is True:
                return True
            if node.get("merged") is True:
                return True
            if node.get("kind") == "diff":
                return True
            evidence_files = node.get("files")
            if isinstance(evidence_files, str) and evidence_files:
                evidence_files = [evidence_files]
            if isinstance(evidence_files, list) and evidence_files:
                for file_item in evidence_files:
                    if isinstance(file_item, dict):
                        file_target = file_item.get("uri") or file_item.get("path") or file_item.get("target") or ""
                    elif isinstance(file_item, str):
                        file_target = file_item
                    else:
                        file_target = ""
                    if not cls._is_internal_trace_target(file_target):
                        return True
            for key in ("artifacts", "filesChanged", "effects", "slices"):
                items = node.get(key)
                if not isinstance(items, list) or not items:
                    continue
                for item in items:
                    target: Any = ""
                    if isinstance(item, dict):
                        target = item.get("uri") or item.get("path") or item.get("target") or ""
                    elif isinstance(item, str):
                        target = item
                    if cls._is_internal_trace_target(target):
                        continue
                    return True
            name = node.get("name") or node.get("tool") or node.get("toolName")
            if name in WRITE_TOOLS and node.get("isError") is not True:
                # A nested successful write call inside effectSteps or merged evidence.
                if node.get("isError") is False or any(
                    key in node for key in ("input", "arguments", "path", "uri", "content")
                ):
                    return True
            return any(cls._result_mutated_workspace(value) for value in node.values())
        if isinstance(node, list):
            return any(cls._result_mutated_workspace(item) for item in node)
        return False

    @classmethod
    def _trace_mutated_workspace(cls, events: list[dict[str, Any]], manifest: dict[str, Any]) -> bool:
        for key in ("artifacts", "filesChanged", "effects", "slices"):
            items = manifest.get(key) if isinstance(manifest, dict) else None
            if not isinstance(items, list):
                continue
            for item in items:
                target: Any = ""
                if isinstance(item, dict):
                    target = item.get("uri") or item.get("path") or item.get("target") or ""
                elif isinstance(item, str):
                    target = item
                if cls._is_internal_trace_target(target):
                    continue
                return True
        tool_names: dict[Any, list[str]] = {}
        for event in events:
            kind = event.get("kind") if isinstance(event, dict) else None
            if kind == "tool_use":
                call = event.get("call")
                if isinstance(call, dict) and call.get("id") is not None:
                    tool_names.setdefault(call["id"], []).append(call.get("name") or "")
            elif kind == "tool_result":
                result = event.get("result")
                if not isinstance(result, dict):
                    continue
                names = tool_names.get(result.get("id"))
                popped_name = names.pop(0) if names else None
                if cls._result_mutated_workspace(result):
                    return True
                if result.get("isError") is False and popped_name in WRITE_TOOLS:
                    return True
        return False

    @staticmethod
    def _final_assistant_text(events: list[dict[str, Any]]) -> str:
        last_call = -1
        for index, event in enumerate(events):
            if event.get("kind") == "span_start" and event.get("name") == "model_call":
                last_call = index
        return "".join(
            event["delta"]
            for event in events[last_call + 1 :]
            if event.get("kind") == "text" and isinstance(event.get("delta"), str)
        )

    async def _run_attempt(
        self, instruction: str, environment: BaseEnvironment, model_name: str | None
    ) -> None:
        self._last_cleanup_ok = False
        provider, model = resolve_model(model_name)
        credentials_file = self.options.credentials_file
        login = self._saved_login(credentials_file, provider) if credentials_file else None
        if login is None and provider == "openai" and (codex_path := self._resolve_codex_auth_path()) is not None:
            login = self._codex_auth_login(codex_path)
        env = dict(HEADLESS_ENV)
        login_is_api_key = False
        if login:
            try:
                staged = json.loads(login).get("providers", {}).get(provider, {})
            except (ValueError, AttributeError):
                staged = {}
            login_is_api_key = isinstance(staged, dict) and bool(staged.get("apiKey"))
            if provider == "openai" and login_is_api_key and (base_url := self._get_env("OPENAI_BASE_URL")):
                env["OPENAI_BASE_URL"] = base_url
                self._register_url_secret(base_url)
        else:
            env.update(self._provider_env(provider))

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
            unset_openai_key = "env -u OPENAI_API_KEY " if login and provider == "openai" else ""
            cli = (
                f"{unset_openai_key}{self._cli()} {self.build_cli_flags()} --model {shlex.quote(model)}"
                f" -p {shlex.quote(instruction)}"
            )
            await self.exec_as_agent(
                environment,
                # State is linked into the log directory so that the trace survives a timeout. Only the
                # last block of the CLI's own error lines is returned: Harbor classifies failures by
                # searching the output, and tool output would mislead it.
                command=(
                    f"rm -rf {state} {earlier} && mkdir -p {state} && "
                    f"{{ [ -d .orchentra ] || ln -s {state} .orchentra; }} && "
                    # The run must not start unless the earlier traces are known for certain.
                    f"[ -r .orchentra ] && [ -x .orchentra ] && "
                    f"{{ {self._bun_trace_command('snapshot', trace_state=self.environment_logs_dir / 'orchentra')}; }} "
                    f">{earlier}.partial && mv {earlier}.partial {earlier} && "
                    f"{{ ( if command -v setsid >/dev/null 2>&1; then exec setsid {cli}; else exec {cli}; fi ) "
                    f"</dev/null >{log} 2>&1 & "
                    f"echo $! > {pid}; wait $! || {{ code=$?; "
                    f"awk '/^(\\033\\[[0-9;]*m)*((API )?[Ee]rror: |orchentra needs )/ {{if (!in_block) {{n=0; in_block=1}} block[++n]=$0; next}} {{in_block=0}} END {{for(i=(n>5?n-4:1); i<=n; i++) print block[i]}}' {log} >&2; exit $code; }}; }}"
                ),
                env=env,
            )
        finally:
            # Cancelling the exec on a timeout does not stop the process inside the container.
            cleanup_ok = False
            try:
                async with asyncio.timeout(30):
                    cleanup_result = await self.exec_as_agent(
                        environment,
                        command=(
                            "set -e; "
                            # Credentials go first, so a slow trace copy can never leave them behind.
                            f"{f'rm -f {CREDENTIALS_PATH} {upload}; ' if login else f'rm -f {upload}; '}"
                            f"p=$(cat {pid} 2>/dev/null || true); "
                            'case "$p" in \'\'|*[!0-9]*|0*|1) ;; *) kill -TERM -- "-$p" "$p" 2>/dev/null || true; '
                            'sleep 1; kill -KILL -- "-$p" "$p" 2>/dev/null || true ;; esac; '
                            f"rm -f {pid}; "
                            f'if [ "$(readlink .orchentra)" = {state} ]; then rm .orchentra; '
                            f"elif [ -f {earlier} ]; then mkdir -p {state}/traces; for trace in .orchentra/traces/*; do "
                            # Only a definite "not listed" (status 1) exports a trace; a grep error does not.
                            f'[ ! -e "$trace" ] || {{ code=0; grep -qxF -- "${{trace##*/}}" {earlier} || code=$?; '
                            f'if [ "$code" -eq 1 ]; then [ ! -L .orchentra/traces ] && [ ! -L "$trace" ] || exit 1; fi; '
                            f'if [ "$code" -eq 1 ]; then cp -R "$trace" {state}/traces/ || exit 1; elif [ "$code" -ne 0 ]; then exit 1; fi }}; '
                            "done; fi; "
                            f"rm -rf {RUNTIME_DIR}"
                        ),
                        timeout_sec=30,
                    )
                if cleanup_result.return_code != 0:
                    self.logger.warning(
                        "Orchentra container cleanup exited with %s", cleanup_result.return_code
                    )
                else:
                    cleanup_ok = True
            except Exception as error:
                self.logger.warning("Orchentra container cleanup failed: %s", self._redact(str(error)))
            self._last_cleanup_ok = cleanup_ok
            # Mask now where the host can already see the logs; the post-run hook covers downloaded ones.
            try:
                self._mask_secrets()
            except Exception as masking_error:
                self.logger.warning(
                    "Failed to mask secrets in Orchentra logs: %s", self._redact(str(masking_error))
                )

    @override
    def populate_context_post_run(self, context: AgentContext) -> None:
        try:
            self._mask_secrets()
            trajectory = self._load_trajectory()
            if trajectory is None:
                self.logger.warning("Orchentra left no trace in %s", self.logs_dir)
                return
            serialized = self._redact(format_trajectory_json(trajectory.to_json_dict()))
            write_text_no_follow(self.logs_dir / "trajectory.json", serialized)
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
        path, events = min(traces, key=lambda trace: trace[1][0].get("startedAt") or "\uffff")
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


def token_counts(usage: dict[str, Any] | None) -> tuple[int, int, int]:
    """Prompt tokens including cached ones, cached tokens, and completion tokens."""
    if not isinstance(usage, dict):
        return 0, 0, 0
    prompt = (
        (usage.get("inputTokens") or 0)
        + (usage.get("cacheReadTokens") or 0)
        + (usage.get("cacheCreationTokens") or 0)
    )
    return prompt, usage.get("cacheReadTokens") or 0, usage.get("outputTokens") or 0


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
                prompt, cached, completion = token_counts(event.get("turn") or {})
                current.metrics = Metrics(prompt_tokens=prompt, cached_tokens=cached, completion_tokens=completion)
                usage = manifest.get("usage") or event.get("cumulative") or usage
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
