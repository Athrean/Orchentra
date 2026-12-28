# orchentra-sandbox

Confines a command's filesystem access with [Landlock](https://docs.kernel.org/userspace-api/landlock.html),
then `exec`s it. Orchentra runs shell commands through it on Linux. If the command
runs at all, its writes are confined to the paths you allow.

It restricts the filesystem only, not the network or process visibility.

## Requirements

Linux 6.2 or newer with Landlock enabled (ABI 3). Older kernels cannot stop
`truncate(2)` from emptying files outside the sandbox, so the helper refuses to
run the command on them.

## Usage

```
orchentra-sandbox [--rw <path>]... [--ro <path>]... -- <command> [args...]
```

| Flag          | Meaning                                                       |
| ------------- | ------------------------------------------------------------- |
| `--rw <path>` | Allow reads, writes and exec beneath `<path>`. Repeatable.    |
| `--ro <path>` | Allow reads and exec beneath `<path>`. Repeatable.            |
| `--`          | Ends the flags. Everything after it is the command. Required. |

```sh
# Read anything, write only to the current directory and /tmp.
orchentra-sandbox --ro / --rw . --rw /tmp -- sh -c 'make test'
```

- System directories (`/usr`, `/etc`, `/proc` and the like) are always readable,
  and device nodes such as `/dev/null` are always writable.
- Flags only add access: a `--ro` path inside a `--rw` path stays writable.
- Paths that do not exist are ignored.
- Paths that go through a symlink are ignored with a warning. Pass the real path.

## Exit status

| Status | Meaning                                                                                                    |
| ------ | ---------------------------------------------------------------------------------------------------------- |
| 125    | Bad arguments, or the sandbox could not be applied (note: `exec`ed commands can also exit 125 themselves). |
| 126    | The command could not be executed.                                                                         |
| 127    | The command was not found.                                                                                 |
| other  | The command's own status.                                                                                  |

## How Orchentra finds it

Release installs on Linux (the install script and the Homebrew formula) put
`orchentra-sandbox` next to the `orchentra` binary, where it is picked up with no
configuration. The npm package and source checkouts do not include it: build it
and set `ORCHENTRA_SANDBOX_BIN` to its absolute path. Keep it outside every
directory a sandboxed command can write to, or that command could replace it.

## Build and test

Run from this directory. The confinement tests run on Linux only and need a
kernel that meets the requirement above; they fail on older ones.

```sh
cargo build --locked --release   # target/release/orchentra-sandbox
cargo fmt --check
cargo clippy --all-targets -- -D warnings
cargo test
```

From macOS, run them in a container:

```sh
docker run --rm -v "$PWD":/src:ro -e CARGO_TARGET_DIR=/tmp/target -w /src rust cargo test --locked
```

Release binaries are statically linked, built for `x86_64-unknown-linux-musl`
and `aarch64-unknown-linux-musl`.
