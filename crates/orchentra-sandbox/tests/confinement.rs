//! Runs the real binary. Needs a kernel with Landlock ABI 3 or newer; a kernel
//! without it fails these tests rather than skipping them.
#![cfg(target_os = "linux")]

use std::fs;
use std::os::unix::fs::symlink;
use std::path::{Path, PathBuf};
use std::process::{Command, Output};

/// A fresh directory holding `work/` (writable) and `outside/secret`.
struct Fixture(PathBuf);

impl Fixture {
    fn new(name: &str) -> Self {
        let root = Path::new(env!("CARGO_TARGET_TMPDIR")).join(name);
        let _ = fs::remove_dir_all(&root);
        fs::create_dir_all(root.join("work")).unwrap();
        fs::create_dir_all(root.join("outside")).unwrap();
        fs::write(root.join("outside/secret"), "secret").unwrap();
        Self(root)
    }

    fn run(&self, flags: &[&str], script: &str) -> Output {
        Command::new(env!("CARGO_BIN_EXE_orchentra-sandbox"))
            .current_dir(self.0.join("work"))
            .args(["--rw", "."])
            .args(flags)
            .args(["--", "sh", "-c", script])
            .output()
            .unwrap()
    }

    #[track_caller]
    fn allows(&self, flags: &[&str], script: &str) {
        let out = self.run(flags, script);
        assert!(out.status.success(), "should work: {script}\n{out:?}");
    }

    #[track_caller]
    fn denies(&self, flags: &[&str], script: &str) {
        let out = self.run(flags, script);
        assert!(!out.status.success(), "should fail: {script}\n{out:?}");
        assert_ne!(
            out.status.code(),
            Some(125),
            "sandbox never started: {out:?}"
        );
        assert_eq!(
            fs::read_to_string(self.0.join("outside/secret")).unwrap(),
            "secret"
        );
        assert_eq!(fs::read_dir(self.0.join("outside")).unwrap().count(), 1);
    }
}

#[test]
fn ordinary_work_inside_the_workspace_succeeds() {
    let f = Fixture::new("inside");
    f.allows(
        &[],
        "echo a > a && mkdir -p d/e && mv a d/e/b && ln -s d l && cat l/e/b && rm -r d l",
    );
    f.allows(
        &[],
        "echo x > /dev/null && head -c 4 /dev/urandom > r && echo y | cat > /dev/stderr",
    );
}

#[test]
fn writes_outside_the_workspace_fail() {
    let f = Fixture::new("outside");
    for script in [
        "echo x > ../outside/new",
        "echo x > ../outside/secret",
        "echo x >> ../outside/secret",
        "rm ../outside/secret",
        "mkdir ../outside/dir",
        "mv ../outside/secret .",
        "touch own && mv own ../outside/own",
        "ln ../outside/secret hard && echo x > hard",
    ] {
        f.denies(&["--ro", "/"], script);
    }
}

#[test]
fn symlinks_and_child_processes_do_not_escape() {
    let f = Fixture::new("escape");
    f.denies(
        &["--ro", "/"],
        "ln -s ../outside out && echo x > out/secret",
    );
    f.denies(
        &["--ro", "/"],
        "sh -c 'sh -c \"echo x > ../outside/secret\"'",
    );
    f.denies(&["--ro", "/"], "echo x > /proc/self/cwd/../outside/secret");
}

#[test]
fn a_planted_symlink_does_not_widen_the_next_run() {
    let f = Fixture::new("planted");
    f.allows(&[], "ln -s ../outside home");
    f.denies(&["--ro", "/", "--rw", "home"], "echo x > ../outside/secret");
    f.denies(&["--ro", "home"], "cat ../outside/secret");
}

#[test]
fn a_root_named_through_a_symlink_grants_nothing() {
    let f = Fixture::new("alias");
    symlink("outside", f.0.join("link")).unwrap();
    symlink("work", f.0.join("alias")).unwrap();
    // `../alias/cache` is `work/cache`, which a command controls, but its name does not say so.
    f.allows(&[], "ln -s ../outside cache");
    for root in ["../link", "../alias/cache"] {
        f.denies(&["--ro", "/", "--rw", root], "echo x > ../outside/secret");
        f.denies(&["--ro", root], "cat ../outside/secret");
        let out = f.run(&["--rw", root], "true");
        let warning = String::from_utf8(out.stderr).unwrap();
        assert!(warning.contains("symlink"), "{warning:?}");
    }
}

#[test]
fn real_roots_outside_the_workspace_are_writable() {
    let f = Fixture::new("extra");
    fs::create_dir(f.0.join("extra")).unwrap();
    fs::write(f.0.join("file"), "").unwrap();
    let flags = ["--rw", "../extra/", "--rw", "../file", "--rw", "../missing"];
    f.allows(&flags, "echo x > ../extra/new && echo x > ../file");
    assert!(f.run(&flags, "true").stderr.is_empty());
}

#[test]
fn reads_need_ro() {
    let f = Fixture::new("reads");
    f.denies(&[], "cat ../outside/secret");
    f.allows(&["--ro", "../outside"], "cat ../outside/secret");
    f.denies(&["--ro", "../outside"], "echo x > ../outside/secret");
}

#[test]
fn exit_status_passes_through() {
    let f = Fixture::new("status");
    assert_eq!(f.run(&[], "exit 7").status.code(), Some(7));
    let missing = Command::new(env!("CARGO_BIN_EXE_orchentra-sandbox"))
        .args(["--", "no-such-program"])
        .output();
    assert_eq!(missing.unwrap().status.code(), Some(127));
}
