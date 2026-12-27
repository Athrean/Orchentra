# Harbor adapter

Runs Orchentra on [Harbor](https://harborframework.com/docs) datasets such as `terminal-bench@2.0`. It is written for Harbor 0.24.0 and needs Docker.

```sh
uv tool install harbor==0.24.0
```

## Run

From the repository root:

```sh
export OPENAI_API_KEY=...

PYTHONPATH=benchmarks/harbor ORCHENTRA_LOCAL_DIR="$PWD" \
  harbor run -d terminal-bench@2.0 --agent orchentra_agent:OrchentraAgent -m openai/gpt-5.5
```

- `-l 1` runs a single task, and `-i <name>` picks tasks by name.
- `-n 4` sets how many trials run at once, and `-k 5` repeats every task five times.
- `--dry-run` checks the configuration without running anything.

Harbor 0.24.0 still accepts the older `--agent-import-path` in place of `--agent`.

Each trial saves `agent/trajectory.json` (ATIF), `agent/orchentra.txt` (console output) and `agent/orchentra/` (the native trace). Token counts and cost are in the trial's `result.json`. A run that times out keeps its trace and token counts but has no cost. Traces that the project already had in `.orchentra/traces` are left out, and the trial fails before the agent starts if they cannot be listed.

## What gets installed

| Source                   | How                                                      |
| ------------------------ | -------------------------------------------------------- |
| A checkout, unpublished  | `ORCHENTRA_LOCAL_DIR=<checkout>` or `--ak local_dir=...` |
| A package that is packed | The same setting, pointing at a `.tgz` or `.tar.gz` file |
| The latest npm release   | Leave `ORCHENTRA_LOCAL_DIR` unset                        |
| A particular npm release | `--ak version=<version>`                                 |

A checkout needs `bun install` first. It is packed once per job, including uncommitted changes, and the commit is added to the reported version, for example `0.9.0+28f8cad`.

Any other file or directory is rejected, so that it is never copied into a container.

An npm release must support `--execution-profile`. Setup fails with a clear message if it does not.

## Options

Pass these with `--ak name=value`. `harbor agent schema orchentra_agent:OrchentraAgent` lists them all.

| Option              | Default       | Values                                                 |
| ------------------- | ------------- | ------------------------------------------------------ |
| `execution_profile` | `minimal`     | `minimal`, `direct`, `rlm`, or `null` to omit the flag |
| `permission_mode`   | `full-access` | `full-access`, `workspace-write`, `read-only`          |

With `full-access`, commands run without Orchentra's sandbox, so the task container is the only isolation.

## Models and credentials

Only the credentials of the chosen provider are sent to the container, and only while the agent runs.

| Model name           | Credentials, first one set wins                                        |
| -------------------- | ---------------------------------------------------------------------- |
| `anthropic/claude-*` | `ANTHROPIC_API_KEY`, `ANTHROPIC_AUTH_TOKEN`, `CLAUDE_CODE_OAUTH_TOKEN` |
| `openai/gpt-*`       | `OPENAI_API_KEY`                                                       |
| `gemini/gemini-*`    | `GEMINI_API_KEY`, `GOOGLE_API_KEY`, `GEMINI_OAUTH_TOKEN`               |
| `xai/grok-*`         | `XAI_API_KEY`                                                          |
| `dashscope/qwen*`    | `DASHSCOPE_API_KEY`                                                    |

`OPENAI_BASE_URL`, `GEMINI_BASE_URL`, `XAI_BASE_URL` and `DASHSCOPE_BASE_URL` are passed along with the matching key.

To use a login saved by `orchentra login` instead, name the file explicitly:

```sh
export ORCHENTRA_CREDENTIALS_FILE=~/.config/orchentra/credentials.json
```

API keys in the environment are then ignored. The container gets the chosen provider's entry without its refresh token, and the file is deleted when the agent stops. A login that expires during a trial fails that trial, so prefer an API key for long jobs.

The agent, and any program it runs, can read the credentials during the trial. They are masked in the saved logs, the trajectory, error messages and the adapter's debug log, as is a password in `*_BASE_URL`.

## Tests

The tests need Harbor's Python environment, but not Docker or a model:

```sh
uv run --no-project --python 3.13 --with harbor==0.24.0 \
  python -m unittest discover -s benchmarks/harbor/tests
```
