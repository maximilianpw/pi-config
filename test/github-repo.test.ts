import assert from "node:assert/strict";
import test from "node:test";

import { githubRepoFromRemoteListing, parseGitHubRepo, parseOwnerNameRepo } from "../extensions/shared/github-repo.ts";

test("parses every GitHub remote form and ignores other hosts", () => {
  for (const remote of [
    "git@github.com:owner/repo.git",
    "ssh://git@github.com/owner/repo.git",
    "https://github.com/owner/repo",
    "https://github.com/owner/repo.git/",
    "https://token@github.com/owner/repo.git",
  ]) {
    assert.equal(parseGitHubRepo(remote), "owner/repo", remote);
  }
  assert.equal(parseGitHubRepo("https://gitlab.com/owner/repo"), undefined);
  assert.equal(parseGitHubRepo("https://example.com/owner/repo.git"), undefined);
  assert.equal(parseGitHubRepo("git@github.com:owner/.."), undefined);
});

test("parseOwnerNameRepo accepts only a GitHub owner/name slug", () => {
  assert.equal(parseOwnerNameRepo(" owner/repo "), "owner/repo");
  assert.equal(parseOwnerNameRepo("owner"), undefined);
  assert.equal(parseOwnerNameRepo("owner/repo/extra"), undefined);
  assert.equal(parseOwnerNameRepo("https://github.com/owner/repo"), undefined);
  assert.equal(parseOwnerNameRepo("../.."), undefined);
  assert.equal(parseOwnerNameRepo("owner/.."), undefined);
  assert.equal(parseOwnerNameRepo("./repo"), undefined);
  assert.equal(parseOwnerNameRepo("owner/.github"), "owner/.github");
});

test("remote listings from git and jj yield their first GitHub remote", () => {
  const git = "upstream\thttps://gitlab.com/x/y (fetch)\norigin\tgit@github.com:owner/repo.git (fetch)\n";
  assert.equal(githubRepoFromRemoteListing(git), "owner/repo");
  assert.equal(githubRepoFromRemoteListing("origin https://github.com/owner/repo\n"), "owner/repo");
  assert.equal(githubRepoFromRemoteListing(""), undefined);
});
