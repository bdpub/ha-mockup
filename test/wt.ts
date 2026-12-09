// A test git repo with a Claude Code-style worktree at .claude/worktrees/x (a real, registered one), plus look-alikes
// that must be refused: a plain folder at .claude/worktrees/y, .claude/projects/z, and .claude/worktrees/s, a symlink
// to a registered worktree outside the allowed root. Built fresh in test/tmp-wt-<pid>-<n>/ (git-ignored): a new name
// every time, because Docker Desktop's file sharing keeps a stale view of a folder deleted and made again under the
// same name ("bind source path does not exist" for anything below it), which made repeat runs fail.
import { spawnSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const ROOT = realpathSync(join(import.meta.dir, ".."));
let outside = "", n = 0, base = "";

const git = (...args: string[]) => {
  const r = spawnSync("git", ["-c", "user.name=test", "-c", "user.email=test@example.invalid", "-c", "init.defaultBranch=main", ...args], { encoding: "utf8" });
  if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
};

export function makeWorktrees() {
  cleanWorktrees();
  base = join(ROOT, `test/tmp-wt-${process.pid}-${++n}`);
  const REPO = join(base, "repo");
  mkdirSync(REPO, { recursive: true });
  cpSync(join(ROOT, "test/projects/alpha/dist"), join(REPO, "dist"), { recursive: true });
  cpSync(join(ROOT, "test/projects/alpha/mock"), join(REPO, "mock"), { recursive: true, verbatimSymlinks: true });
  git("-C", REPO, "init", "-q");
  git("-C", REPO, "add", "-A");
  git("-C", REPO, "commit", "-q", "-m", "test project");
  git("-C", REPO, "worktree", "add", "-q", join(REPO, ".claude/worktrees/x"), "-b", "x");
  // look-alikes
  for (const d of [".claude/worktrees/y", ".claude/projects/z"]) cpSync(join(REPO, "mock"), join(REPO, d, "mock"), { recursive: true, verbatimSymlinks: true });
  for (const d of [".claude/worktrees/y", ".claude/projects/z"]) cpSync(join(REPO, "dist"), join(REPO, d, "dist"), { recursive: true });
  mkdirSync(join(REPO, ".claude/worktrees/x/.config"), { recursive: true });
  outside = realpathSync(mkdtempSync(join(tmpdir(), "ha-mockup-wt-")));
  git("-C", REPO, "worktree", "add", "-q", join(outside, "s"), "-b", "s");
  symlinkSync(join(outside, "s"), join(REPO, ".claude/worktrees/s"));
  return { repo: REPO, x: join(REPO, ".claude/worktrees/x"), y: join(REPO, ".claude/worktrees/y"), z: join(REPO, ".claude/projects/z"), s: join(REPO, ".claude/worktrees/s") };
}

export function cleanWorktrees() {
  if (base) rmSync(base, { recursive: true, force: true });
  if (outside) rmSync(outside, { recursive: true, force: true });
}
