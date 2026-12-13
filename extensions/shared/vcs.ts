/** Which version control system owns a directory, shared by the VCS status widget and `/changes`. */
import { execFile } from "node:child_process";
import { promisify } from "node:util";

export const GIT_ENV_PREFIX = "export GIT_EDITOR=true GIT_SEQUENCE_EDITOR=true GIT_MERGE_AUTOEDIT=no\n";

const execFileAsync = promisify(execFile);

export type VcsKind = "jj" | "git";

/** Runs a VCS command and returns its trimmed stdout; rejects when the command fails. */
export type RunVcsCommand = (command: string, args: string[], cwd: string) => Promise<string>;

export const runVcsCommand: RunVcsCommand = async (command, args, cwd) => {
  const { stdout } = await execFileAsync(command, args, { cwd, timeout: 2_000, maxBuffer: 1024 * 1024 });
  return stdout.trimEnd();
};

/**
 * jj wins in colocated jj/Git repositories. `--ignore-working-copy` keeps the probe from snapshotting the
 * working copy, which on a large tree is slow and races the agent's own jj commands.
 */
export async function detectVcs(cwd: string, run: RunVcsCommand = runVcsCommand): Promise<VcsKind | undefined> {
  try {
    await run("jj", ["root", "--ignore-working-copy"], cwd);
    return "jj";
  } catch {}
  try {
    await run("git", ["rev-parse", "--show-toplevel"], cwd);
    return "git";
  } catch {
    return undefined;
  }
}
