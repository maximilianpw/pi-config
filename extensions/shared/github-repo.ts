/** GitHub `owner/name` slugs from user input and Git remote URLs, shared by the GitHub extensions. */

// Owner and name segments that are only dots would turn `repos/<repo>/...` into a path traversal.
const GITHUB_REPO_PATTERN = /^(?!\.{1,2}\/)[\w.-]+\/(?!\.{1,2}$)[\w.-]+$/;
const GITHUB_REMOTE_PATTERN =
  /^(?:git@github\.com:|ssh:\/\/git@github\.com\/|https?:\/\/(?:[^@/]+@)?github\.com\/)([^/]+\/[^/]+?)(?:\.git)?\/?$/;

/** The trimmed slug when `value` is exactly `owner/name`. */
export function parseOwnerNameRepo(value: string): string | undefined {
  const repo = value.trim();
  return GITHUB_REPO_PATTERN.test(repo) ? repo : undefined;
}

/** The slug of an SSH, `ssh://`, or HTTPS (optionally with credentials) GitHub remote URL. */
export function parseGitHubRepo(remoteUrl: string): string | undefined {
  const match = GITHUB_REMOTE_PATTERN.exec(remoteUrl);
  return match?.[1] === undefined ? undefined : parseOwnerNameRepo(match[1]);
}

/** The first GitHub remote in `git remote -v` or `jj git remote list` output, whose second column is the URL. */
export function githubRepoFromRemoteListing(listing: string): string | undefined {
  for (const line of listing.split("\n")) {
    const remoteUrl = line.trim().split(/\s+/)[1];
    const repo = remoteUrl === undefined ? undefined : parseGitHubRepo(remoteUrl);
    if (repo) return repo;
  }
  return undefined;
}
