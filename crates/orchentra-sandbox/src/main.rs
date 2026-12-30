//! Confines a command's filesystem access with Landlock, then `exec`s it.
//!
//! Invariant callers rely on: if the command ran at all, writes are confined to
//! the `--rw` paths. Anything that prevents that exits 125 without running it.

use std::ffi::{OsStr, OsString};
use std::os::unix::process::CommandExt;
use std::path::{Component, Path, PathBuf};
use std::process::{Command, ExitCode};

const USAGE: &str = "\
usage: orchentra-sandbox [--rw <path>]... [--ro <path>]... -- <command> [args...]

  --rw <path>  allow reads, writes and exec beneath <path> (e.g. --rw /tmp)
  --ro <path>  allow reads and exec beneath <path> (use --ro / to read anything)

System directories are always readable. Paths that do not exist are ignored, and
so are paths that go through a symlink; pass the real path instead.
Exit status: 125 if the sandbox could not be applied, 126 if <command> cannot be
executed, 127 if it is not found, otherwise the status of <command>.";

/// Readable without `--ro`: enough to load and run ordinary programs.
#[cfg(target_os = "linux")]
const SYSTEM_READ: &[&str] = &[
    "/usr",
    "/bin",
    "/sbin",
    "/lib",
    "/lib64",
    "/etc",
    "/opt",
    "/nix/store",
    "/proc",
    "/sys",
    "/dev",
    // Where /etc/resolv.conf usually points. The rest of /run can hold secrets.
    "/run/systemd/resolve",
];

/// Device nodes ordinary programs write to. Never all of /dev: that has disks.
#[cfg(target_os = "linux")]
const DEVICE_WRITE: &[&str] = &[
    "/dev/null",
    "/dev/zero",
    "/dev/full",
    "/dev/random",
    "/dev/urandom",
    "/dev/tty",
    "/dev/ptmx",
    "/dev/pts",
];

#[derive(Debug, Default, PartialEq)]
struct Args {
    rw: Vec<PathBuf>,
    ro: Vec<PathBuf>,
    command: Vec<OsString>,
}

/// Absolute, with `..` resolved by name so [`rules`] can compare paths.
fn normalize(path: &OsStr) -> std::io::Result<PathBuf> {
    let mut normal = PathBuf::new();
    for part in std::path::absolute(path)?.components() {
        if part == Component::ParentDir {
            normal.pop();
        } else {
            normal.push(part);
        }
    }
    Ok(normal)
}

fn parse(args: impl IntoIterator<Item = OsString>) -> Result<Args, String> {
    let mut args = args.into_iter();
    let mut parsed = Args::default();
    while let Some(flag) = args.next() {
        let paths = match flag.to_str() {
            Some("--rw") => &mut parsed.rw,
            Some("--ro") => &mut parsed.ro,
            Some("--") => {
                parsed.command = args.collect();
                break;
            }
            _ => return Err(format!("unexpected argument {flag:?}")),
        };
        let path = args.next().ok_or(format!("{flag:?} needs a path"))?;
        paths.push(normalize(&path).map_err(|e| format!("bad path {path:?}: {e}"))?);
    }
    if parsed.command.is_empty() {
        return Err("no command given after --".into());
    }
    Ok(parsed)
}

/// What the arguments grant, on top of the system directories and devices.
#[derive(Debug, PartialEq)]
#[cfg_attr(not(target_os = "linux"), allow(dead_code))]
struct Rules {
    read: Vec<PathBuf>,
    write: Vec<PathBuf>,
}

/// Landlock follows symlinks when a rule is added, and a sandboxed command can
/// replace anything beneath a writable root with a symlink to `/`, which would
/// hand the *next* command the whole disk. Such paths are already covered by
/// their root, so drop them by name, before anything resolves them.
/// [`open_real`] refuses the symlinks that names alone do not reveal.
fn rules(args: &Args) -> Rules {
    let exposed = |path: &Path| {
        args.rw
            .iter()
            .any(|root| path != root && path.starts_with(root))
    };
    let keep = |paths: &[PathBuf]| -> Vec<PathBuf> {
        paths.iter().filter(|p| !exposed(p)).cloned().collect()
    };
    Rules {
        read: keep(&args.ro),
        write: keep(&args.rw),
    }
}

/// Opens the paths that exist, leaving out any reached through a symlink: a
/// command may control the link under another name (`/home/me/.cache`, where
/// `/home/me` links to a writable `/data/me`).
///
/// The kernel is asked where the open descriptor really is, and the rule is made
/// from that descriptor, so swapping the path at any point gains nothing.
#[cfg(target_os = "linux")]
fn open_real(paths: &[PathBuf]) -> Result<Vec<landlock::PathFd>, String> {
    let mut opened = Vec::new();
    for path in paths {
        let Ok(fd) = landlock::PathFd::new(path) else {
            continue;
        };
        let real = std::fs::read_link(fd_path(&fd))
            .map_err(|e| format!("cannot check {path:?} for symlinks: {e}"))?;
        if real == *path {
            opened.push(fd);
        } else {
            eprintln!("orchentra-sandbox: ignoring {path:?}: symlink to {real:?}");
        }
    }
    Ok(opened)
}

/// Names an open descriptor, so that opening the name yields the same file.
#[cfg(target_os = "linux")]
fn fd_path(fd: &landlock::PathFd) -> String {
    use std::os::fd::{AsFd, AsRawFd};
    format!("/proc/self/fd/{}", fd.as_fd().as_raw_fd())
}

#[cfg(target_os = "linux")]
fn restrict(rules: &Rules) -> Result<(), String> {
    use landlock::{
        ABI, Access, AccessFs, CompatLevel, Compatible, Ruleset, RulesetAttr, RulesetCreatedAttr,
        path_beneath_rules,
    };
    // Before ABI 3 (Linux 6.2) truncate(2) can empty files outside the sandbox,
    // so older kernels are refused. Rights added since then are best-effort.
    const REQUIRED: ABI = ABI::V3;
    const WANTED: ABI = ABI::V5;

    let (read, write) = (open_real(&rules.read)?, open_real(&rules.write)?);
    let apply = || {
        Ruleset::default()
            .set_compatibility(CompatLevel::HardRequirement)
            .handle_access(AccessFs::from_all(REQUIRED))?
            .set_compatibility(CompatLevel::BestEffort)
            .handle_access(AccessFs::from_all(WANTED))?
            .create()?
            .add_rules(path_beneath_rules(SYSTEM_READ, AccessFs::from_read(WANTED)))?
            .add_rules(path_beneath_rules(DEVICE_WRITE, AccessFs::from_all(WANTED)))?
            .add_rules(path_beneath_rules(
                read.iter().map(fd_path),
                AccessFs::from_read(WANTED),
            ))?
            .add_rules(path_beneath_rules(
                write.iter().map(fd_path),
                AccessFs::from_all(WANTED),
            ))?
            .restrict_self()
    };
    apply()
        .map(drop)
        .map_err(|e| format!("Landlock unavailable (needs Linux 6.2+): {e}"))
}

#[cfg(not(target_os = "linux"))]
fn restrict(_: &Rules) -> Result<(), String> {
    Err("Landlock requires Linux".into())
}

fn fail(code: u8, message: &str) -> ExitCode {
    eprintln!("orchentra-sandbox: {message}");
    ExitCode::from(code)
}

fn main() -> ExitCode {
    let args = match parse(std::env::args_os().skip(1)) {
        Ok(args) => args,
        Err(message) => return fail(125, &format!("{message}\n{USAGE}")),
    };
    if let Err(message) = restrict(&rules(&args)) {
        return fail(125, &message);
    }
    let error = Command::new(&args.command[0])
        .args(&args.command[1..])
        .exec();
    let code = if error.kind() == std::io::ErrorKind::NotFound {
        127
    } else {
        126
    };
    fail(code, &format!("{:?}: {error}", args.command[0]))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn parse_strs(args: &[&str]) -> Result<Args, String> {
        parse(args.iter().map(OsString::from))
    }

    fn paths(paths: &[&str]) -> Vec<PathBuf> {
        paths.iter().map(PathBuf::from).collect()
    }

    #[test]
    fn parses_repeated_paths_and_leaves_the_command_alone() {
        let args = parse_strs(&[
            "--rw", "/a", "--ro", "/", "--rw", "/b", "--", "sh", "--rw", "--",
        ]);
        let expected = Args {
            rw: paths(&["/a", "/b"]),
            ro: paths(&["/"]),
            command: ["sh", "--rw", "--"].map(OsString::from).to_vec(),
        };
        assert_eq!(args, Ok(expected));
    }

    #[test]
    fn rejects_bad_usage() {
        for bad in [
            &[][..],
            &["--"],
            &["--rw", "/a"],
            &["--rw"],
            &["--rw", "", "--", "true"],
            &["--write", "/a", "--", "true"],
            &["true"],
        ] {
            assert!(parse_strs(bad).is_err(), "{bad:?}");
        }
    }

    #[test]
    fn relative_paths_are_resolved_against_the_working_directory() {
        let args = parse_strs(&["--rw", ".", "--ro", "/a/../../b/./c", "--", "true"]).unwrap();
        assert_eq!(args.rw, [std::env::current_dir().unwrap()]);
        assert_eq!(args.ro, paths(&["/b/c"]));
    }

    #[test]
    fn drops_paths_a_sandboxed_command_could_have_replaced() {
        let args = parse_strs(&[
            "--rw",
            "/w",
            "--rw",
            "/w/.home",
            "--rw",
            "/w-sibling",
            "--ro",
            "/w/x",
            "--ro",
            "/data",
            "--",
            "true",
        ]);
        let rules = rules(&args.unwrap());
        assert_eq!(rules.write, paths(&["/w", "/w-sibling"]));
        assert_eq!(rules.read, paths(&["/data"]));
    }

    #[test]
    fn nothing_is_writable_by_default() {
        let rules = rules(&parse_strs(&["--ro", "/", "--", "true"]).unwrap());
        assert_eq!(rules.write, paths(&[]));
    }
}
