/**
 * The global Cloudflare deployment blocklist (`agent/cloudflare-deployment-blocklist.json`): parsing,
 * decisions for resolved targets, repository identity for worktrees, and detection of agent writes.
 */
import { createHash } from "node:crypto";
import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import {
	type CloudflareDeploymentBlocked,
	type CloudflareDeploymentDecision,
	type Result,
	blocked,
	denialDecision,
	errorMessage,
	isStringRecord,
} from "./decision.ts";
import {
	type ShellWord,
	createShellState,
	executableName,
	nestedShellScript,
	parseShellScript,
	walkShellProgram,
} from "../shared/shell-ast.ts";

export const POLICY_FILE_NAME = "cloudflare-deployment-blocklist.json";
/** `agent/cloudflare-deployment-blocklist.json`, next to `agent/extensions/`. */
export const POLICY_FILE_PATH = fileURLToPath(new URL(`../../${POLICY_FILE_NAME}`, import.meta.url));

/**
 * Alchemy stages or Wrangler/cf environments an entry blocks (`default` is Wrangler's top-level
 * environment). `undefined` blocks every stage.
 */
export type BlockedStages = ReadonlySet<string> | undefined;

/** Blocks deployments of projects inside a directory tree (or the same tree in another worktree). */
export type BlockedPathEntry = {
	readonly path: string;
	readonly stages: BlockedStages;
};

/** Blocks deployments of a Worker by its Cloudflare name, wherever it is deployed from. */
export type BlockedWorkerEntry = {
	readonly name: string;
	readonly stages: BlockedStages;
};

/** The global blocklist: every deployment not matching an entry is allowed. */
export type CloudflareDeploymentPolicy = {
	readonly paths: readonly BlockedPathEntry[];
	readonly workers: readonly BlockedWorkerEntry[];
};

/** A policy that blocks every deployment, used to decide cheaply whether the real policy is needed. */
export const BLOCK_ALL_DEPLOYMENT_POLICY: CloudflareDeploymentPolicy = {
	paths: [{ path: "/", stages: undefined }],
	workers: [],
};

export type WorkerDeploymentTarget = {
	readonly worker: string;
	readonly environment: string;
	/** The Wrangler config (or cf Build Output) the Worker is deployed from. */
	readonly location: string;
};

export type AlchemyDeploymentTarget = {
	readonly project: string;
	readonly stage: string;
};

const POLICY_KEYS = new Set(["version", "paths", "workers"]);
const PATH_ENTRY_KEYS = new Set(["path", "stages"]);
const WORKER_ENTRY_KEYS = new Set(["name", "stages"]);

function isExactName(value: unknown): value is string {
	return typeof value === "string" && value.length > 0 && value.trim() === value;
}

function unknownKey(input: Record<string, unknown>, allowed: ReadonlySet<string>): string | undefined {
	return Object.keys(input).find((key) => !allowed.has(key));
}

function parseStages(input: unknown, where: string): Result<BlockedStages, CloudflareDeploymentBlocked> {
	if (input === undefined) return { _tag: "ok", value: undefined };
	if (!Array.isArray(input) || input.length === 0 || !input.every(isExactName))
		return blocked(
			`invalid ${POLICY_FILE_NAME} entry ${where}; stages must be a non-empty array of exact names, or omitted to block every stage.`,
		);
	return { _tag: "ok", value: new Set(input) };
}

function parseEntries<T>(
	input: unknown,
	label: string,
	allowedKeys: ReadonlySet<string>,
	parseEntry: (entry: Record<string, unknown>, where: string) => Result<T, CloudflareDeploymentBlocked>,
): Result<readonly T[], CloudflareDeploymentBlocked> {
	if (input === undefined) return { _tag: "ok", value: [] };
	if (!Array.isArray(input)) return blocked(`invalid ${POLICY_FILE_NAME}; "${label}" must be an array.`);
	const entries: T[] = [];
	for (const [index, entry] of input.entries()) {
		const where = `${label}[${index}]`;
		if (!isStringRecord(entry)) return blocked(`invalid ${POLICY_FILE_NAME} entry ${where}; expected an object.`);
		const extra = unknownKey(entry, allowedKeys);
		if (extra !== undefined)
			return blocked(`invalid ${POLICY_FILE_NAME} entry ${where}; unknown key ${JSON.stringify(extra)}.`);
		const parsed = parseEntry(entry, where);
		if (parsed._tag === "err") return parsed;
		entries.push(parsed.value);
	}
	return { _tag: "ok", value: entries };
}

/** Parses the versioned global blocklist. Malformed shapes and unknown keys are errors. */
export function parseCloudflareDeploymentPolicy(
	input: unknown,
	homeDirectory = homedir(),
): Result<CloudflareDeploymentPolicy, CloudflareDeploymentBlocked> {
	if (!isStringRecord(input) || input.version !== 1)
		return blocked(`invalid ${POLICY_FILE_NAME}; expected version 1 with "paths" and "workers" arrays.`);
	const extra = unknownKey(input, POLICY_KEYS);
	if (extra !== undefined) return blocked(`invalid ${POLICY_FILE_NAME}; unknown key ${JSON.stringify(extra)}.`);

	const paths = parseEntries<BlockedPathEntry>(input.paths, "paths", PATH_ENTRY_KEYS, (entry, where) => {
		const path = typeof entry.path === "string" ? expandHomePath(entry.path, homeDirectory) : undefined;
		if (path === undefined)
			return blocked(`invalid ${POLICY_FILE_NAME} entry ${where}; path must start with /, ~/, $HOME/, or \${HOME}/.`);
		const stages = parseStages(entry.stages, where);
		if (stages._tag === "err") return stages;
		return { _tag: "ok", value: { path: canonicalPath(path), stages: stages.value } };
	});
	if (paths._tag === "err") return paths;

	const workers = parseEntries<BlockedWorkerEntry>(input.workers, "workers", WORKER_ENTRY_KEYS, (entry, where) => {
		if (!isExactName(entry.name))
			return blocked(`invalid ${POLICY_FILE_NAME} entry ${where}; name must be the exact Worker name.`);
		const stages = parseStages(entry.stages, where);
		if (stages._tag === "err") return stages;
		return { _tag: "ok", value: { name: entry.name, stages: stages.value } };
	});
	if (workers._tag === "err") return workers;

	return { _tag: "ok", value: { paths: paths.value, workers: workers.value } };
}

/**
 * Local adaptation: the policy is committed to a public repository, so paths may be written relative to
 * the home directory instead of hardcoding it.
 */
function expandHomePath(path: string, homeDirectory: string): string | undefined {
	if (isAbsolute(path)) return path;
	for (const prefix of ["~/", "$HOME/", "${HOME}/"] as const) {
		if (path.startsWith(prefix)) return join(homeDirectory, path.slice(prefix.length));
	}
	return undefined;
}

/** Resolves symlinks when the path exists, so a blocked tree matches however it is reached. */
function canonicalPath(path: string): string {
	try {
		return realpathSync(path);
	} catch {
		return resolve(path);
	}
}

/** Where a path lives in git: the shared repository directory (the same for every worktree) and the root. */
export type RepositoryIdentity = {
	readonly commonDirectory: string;
	readonly root: string;
};

/** Caches repository lookups for one evaluation or one extension instance. */
export type RepositoryIdentityCache = Map<string, RepositoryIdentity | undefined>;

function readGitDirectory(root: string): string | undefined {
	const dotGit = join(root, ".git");
	try {
		if (statSync(dotGit).isDirectory()) return realpathSync(dotGit);
		const pointer = readFileSync(dotGit, "utf8").match(/^gitdir:\s*(.+)\s*$/m)?.[1];
		if (pointer === undefined) return undefined;
		const gitDirectory = resolve(root, pointer);
		const commonPointerPath = join(gitDirectory, "commondir");
		const common = existsSync(commonPointerPath)
			? resolve(gitDirectory, readFileSync(commonPointerPath, "utf8").trim())
			: gitDirectory;
		return realpathSync(common);
	} catch {
		return undefined;
	}
}

/** Finds the git repository a path belongs to, treating every worktree of one repository as the same. */
export function findRepositoryIdentity(
	path: string,
	cache?: RepositoryIdentityCache,
): RepositoryIdentity | undefined {
	if (cache?.has(path)) return cache.get(path);
	let identity: RepositoryIdentity | undefined;
	try {
		const canonical = realpathSync(path);
		let current = statSync(canonical).isDirectory() ? canonical : dirname(canonical);
		while (true) {
			if (existsSync(join(current, ".git"))) {
				const commonDirectory = readGitDirectory(current);
				identity = { commonDirectory: commonDirectory ?? join(current, ".git"), root: current };
				break;
			}
			const parent = dirname(current);
			if (parent === current) break;
			current = parent;
		}
	} catch {
		identity = undefined;
	}
	cache?.set(path, identity);
	return identity;
}

function isInside(parent: string, child: string): boolean {
	const [left, right] = CASE_INSENSITIVE_PATHS ? [parent.toLowerCase(), child.toLowerCase()] : [parent, child];
	const path = relative(left, right);
	return path === "" || (!path.startsWith("..") && !isAbsolute(path));
}

/**
 * True when `location` lies inside a blocked path, either directly or at the same repository-relative
 * place in another worktree of the repository holding the blocked path.
 */
function isInBlockedPath(blockedPath: string, location: string, cache: RepositoryIdentityCache | undefined): boolean {
	const canonical = canonicalPath(location);
	if (isInside(blockedPath, canonical)) return true;
	const blockedRepository = findRepositoryIdentity(blockedPath, cache);
	if (blockedRepository === undefined) return false;
	const targetRepository = findRepositoryIdentity(canonical, cache);
	return (
		targetRepository !== undefined &&
		targetRepository.commonDirectory === blockedRepository.commonDirectory &&
		isInside(
			join("/", relative(blockedRepository.root, blockedPath)),
			join("/", relative(targetRepository.root, canonical)),
		)
	);
}

/**
 * True when no blocklist entry can apply to deployments run from `cwd`: there are no Worker entries, and
 * no blocked path overlaps the repository holding `cwd` (any worktree of it), or `cwd` itself outside a
 * repository. Deployments the guard cannot resolve there are allowed instead of asking.
 */
export function blocklistCannotApply(
	cwd: string,
	policy: CloudflareDeploymentPolicy,
	cache?: RepositoryIdentityCache,
): boolean {
	if (policy.workers.length > 0) return false;
	const location = canonicalPath(cwd);
	const repository = findRepositoryIdentity(location, cache);
	const scope = repository?.root ?? location;
	return !policy.paths.some(
		(entry) =>
			isInside(entry.path, scope) ||
			isInside(scope, entry.path) ||
			(repository !== undefined &&
				findRepositoryIdentity(entry.path, cache)?.commonDirectory === repository.commonDirectory),
	);
}

function blocksStage(stages: BlockedStages, stage: string): boolean {
	return stages === undefined || stages.has(stage);
}

/**
 * Decides a resolved Wrangler/cf Worker or Alchemy target against the blocklist. Path entries match the
 * project (Wrangler config, cf Build Output, or Alchemy entrypoint) and the directory the command runs in.
 */
export function deploymentPolicyDecision(
	target: WorkerDeploymentTarget | AlchemyDeploymentTarget,
	cwd: string,
	policy: CloudflareDeploymentPolicy,
	cache?: RepositoryIdentityCache,
): CloudflareDeploymentDecision {
	const isWorker = "worker" in target;
	const stage = isWorker ? target.environment : target.stage;
	const description = isWorker
		? `Worker ${JSON.stringify(target.worker)} environment ${JSON.stringify(stage)}`
		: `Alchemy project ${JSON.stringify(target.project)} stage ${JSON.stringify(stage)}`;
	const outsideSession = `; edit ${POLICY_FILE_NAME} outside the agent session to change this.`;
	if (isWorker) {
		const worker = policy.workers.find((entry) => entry.name === target.worker && blocksStage(entry.stages, stage));
		if (worker !== undefined) return denialDecision(`${description} is blocklisted${outsideSession}`);
	}
	const locations = [cwd, isWorker ? target.location : target.project];
	const path = policy.paths.find(
		(entry) =>
			blocksStage(entry.stages, stage) && locations.some((location) => isInBlockedPath(entry.path, location, cache)),
	);
	if (path !== undefined)
		return denialDecision(`${description} is inside blocklisted path ${JSON.stringify(path.path)}${outsideSession}`);
	return { _tag: "allow", reason: `Cloudflare deployment of ${description} is not blocklisted.` };
}

/** The loaded global policy plus a content hash that detects mid-session changes. */
export type LoadedCloudflarePolicy = {
	readonly fingerprint: string;
	readonly contentHash: string;
	readonly result: Result<CloudflareDeploymentPolicy, CloudflareDeploymentBlocked>;
};

function fileFingerprint(path: string): string {
	const stats = statSync(path, { bigint: true });
	return `${stats.dev}:${stats.ino}:${stats.size}:${stats.mtimeNs}`;
}

/** Hash of the policy file's contents, or "missing". */
export function policyContentHash(path = POLICY_FILE_PATH): string {
	try {
		return createHash("sha256").update(readFileSync(path)).digest("hex");
	} catch {
		return "missing";
	}
}

/** Loads the global policy, reusing `cached` while the file is unchanged. */
export function loadCloudflarePolicy(
	cached: LoadedCloudflarePolicy | undefined,
	path = POLICY_FILE_PATH,
): LoadedCloudflarePolicy {
	let fingerprint: string;
	try {
		fingerprint = fileFingerprint(path);
	} catch (cause) {
		return {
			fingerprint: "missing",
			contentHash: "missing",
			result: blocked(`cannot read global policy ${path}: ${errorMessage(cause)}.`),
		};
	}
	if (cached?.fingerprint === fingerprint) return cached;
	let result: LoadedCloudflarePolicy["result"];
	try {
		result = parseCloudflareDeploymentPolicy(JSON.parse(readFileSync(path, "utf8")));
	} catch (cause) {
		result = blocked(`cannot parse global policy ${path}: ${errorMessage(cause)}.`);
	}
	return { fingerprint, contentHash: policyContentHash(path), result };
}

/**
 * Local adaptation: macOS and Windows file systems are case-insensitive by default, so
 * `CLOUDFLARE-DEPLOYMENT-ALLOWLIST.JSON` names the policy too.
 */
const CASE_INSENSITIVE_PATHS = process.platform === "darwin" || process.platform === "win32";

/** Whether two normalized paths name the same file on this platform's default file system. */
export function samePolicyPath(left: string, right: string): boolean {
	return CASE_INSENSITIVE_PATHS ? left.toLowerCase() === right.toLowerCase() : left === right;
}

/** Cheap text pre-check for any spelling of the policy file name. */
export function mentionsPolicyName(text: string, policyName = POLICY_FILE_NAME): boolean {
	return CASE_INSENSITIVE_PATHS
		? text.toLowerCase().includes(policyName.toLowerCase())
		: text.includes(policyName);
}

/** Resolves `~`, `$HOME`, and symlinks so that every spelling of the policy path compares equal. */
export function normalizedToolPath(path: string, cwd: string): string {
	const home = homedir();
	const expanded = path
		.replace(/^@/, "")
		.replace(/^~(?=\/|$)/, home)
		.replace(/^\$HOME(?=\/|$)/, home)
		.replace(/^\$\{HOME}(?=\/|$)/, home);
	const absolute = isAbsolute(expanded) ? resolve(expanded) : resolve(cwd, expanded);
	try {
		return realpathSync(absolute);
	} catch {
		try {
			return join(realpathSync(dirname(absolute)), absolute.slice(dirname(absolute).length + 1));
		} catch {
			return absolute;
		}
	}
}

const DELETE_OR_EDIT_COMMANDS = new Set([
	"rm",
	"unlink",
	"tee",
	"touch",
	"truncate",
	"chmod",
	"chown",
	"chgrp",
	"chflags",
	"xattr",
	"shred",
	"sponge",
	"mv",
	"vi",
	"vim",
	"nvim",
	"nano",
	"emacs",
	"ed",
	"ex",
]);
const GIT_WORKTREE_WRITES = new Set(["checkout", "restore", "rm", "mv"]);
const COPY_COMMANDS = new Set(["cp", "install", "rsync", "ln", "ditto"]);
const INLINE_INTERPRETERS = new Set([
	"python",
	"python3",
	"node",
	"bun",
	"deno",
	"ruby",
	"perl",
	"php",
	"lua",
	"osascript",
	"tsx",
]);
const INLINE_CODE_OPTIONS = new Set(["-c", "-e", "--eval", "-p", "--print", "-E", "-x"]);
const COMMAND_WRAPPERS = new Set(["sudo", "env", "command", "nohup", "exec", "time", "doas"]);
const INTERPRETER_WRITE_PATTERN =
	/\bwrite(?:File|FileSync|_text|_bytes|lines)?\s*\(|\bopen\s*\([^)]*,\s*(?:mode\s*=\s*)?["'`][^"'`]*[wax+]|\b(?:rename|renameSync|unlink|unlinkSync|rmSync|truncate|truncateSync|copyFile|copyFileSync|cpSync|chmod|chmodSync|appendFile|appendFileSync|symlink|symlinkSync|createWriteStream|copyfile|copy2|copytree)\s*\(|\bos\.(?:remove|replace)\s*\(|\bshutil\.(?:move|copy)\w*\s*\(|\.write\s*\(|\bBun\.write\b|\bDeno\.write\w*\b|\bFile\.write\b|\bIO\.write\b/;

function globMatches(pattern: string, path: string): boolean {
	let expression = "";
	for (let index = 0; index < pattern.length; index += 1) {
		const character = pattern[index] ?? "";
		if (character === "*") expression += "[^/]*";
		else if (character === "?") expression += "[^/]";
		else if (character === "[") {
			const close = pattern.indexOf("]", index + 1);
			if (close === -1) expression += "\\[";
			else {
				expression += `[${pattern.slice(index + 1, close).replace(/^!/, "^").replace(/\\/g, "\\\\")}]`;
				index = close;
			}
		} else expression += character.replace(/[.+^${}()|\\]/g, "\\$&");
	}
	return new RegExp(`^${expression}$`).test(path);
}

/**
 * Detects shell commands that write the global policy file: redirections into it, editing or deleting
 * commands, copies onto it, in-place `sed`/`perl`, `dd of=`, nested shells, and inline interpreter code
 * that both names it and calls a write API. Reading it (`cat`, `jq`, `find -name`, `git log --`, a script
 * that opens it for reading) is not a mutation.
 */
export function findsCloudflarePolicyMutation(
	command: string,
	cwd: string,
	policyPath = POLICY_FILE_PATH,
	depth = 0,
): boolean {
	if (depth > 8) return mentionsPolicyName(command);
	const policyName = policyPath.slice(policyPath.lastIndexOf("/") + 1);
	const parsed = parseShellScript(command);
	if (parsed._tag === "err")
		return (
			mentionsPolicyName(command, policyName) &&
			/(?:^|[\s;&|(])(?:rm|tee|touch|truncate|cp|install|mv|rsync|sed|perl|dd|python3?|node|ruby)\b|>/.test(command)
		);
	const canonicalPolicy = normalizedToolPath(policyPath, cwd);
	const policySpellings = [canonicalPolicy, resolve(policyPath), join(homedir(), ".pi", "agent", policyName)];
	const namesPolicy = (word: ShellWord | undefined, wordCwd: string): boolean => {
		if (word === undefined) return false;
		if (word.value === undefined) return mentionsPolicyName(word.source, policyName);
		const value = word.value.replace(/^of=/, "");
		if (word.glob) {
			const absolutePattern = isAbsolute(value) ? value : resolve(wordCwd, value);
			return policySpellings.some((spelling) =>
				CASE_INSENSITIVE_PATHS
					? globMatches(absolutePattern.toLowerCase(), spelling.toLowerCase())
					: globMatches(absolutePattern, spelling),
			);
		}
		return (
			mentionsPolicyName(value, policyName) &&
			samePolicyPath(normalizedToolPath(value, wordCwd), canonicalPolicy)
		);
	};

	const mutation = walkShellProgram(parsed, createShellState(cwd), (simple, state) => {
		if (simple.redirects.some((redirect) => redirect.kind === "write" && namesPolicy(redirect.target, state.cwd)))
			return true;
		let words = simple.words;
		while (words.length > 0) {
			const name = words[0]?.value === undefined ? undefined : executableName(words[0].value);
			if (name === undefined || !COMMAND_WRAPPERS.has(name)) break;
			let next = 1;
			while (next < words.length) {
				const value = words[next]?.value;
				if (value === undefined || !(value.startsWith("-") || /^[A-Za-z_][A-Za-z0-9_]*=/.test(value))) break;
				next += 1;
			}
			words = words.slice(next);
		}
		const nameWord = words[0];
		if (nameWord === undefined) return undefined;
		if (nameWord.value === undefined) return mentionsPolicyName(nameWord.source, policyName) ? true : undefined;
		const name = executableName(nameWord.value);
		const operands = words.slice(1);
		const nested = nestedShellScript(words, simple.standardInput, simple.source);
		if (nested?.kind === "source")
			return findsCloudflarePolicyMutation(nested.source, state.cwd, policyPath, depth + 1) ? true : undefined;
		if (nested?.kind === "opaque") return mentionsPolicyName(nested.evidence, policyName) ? true : undefined;
		if (nested !== undefined) return undefined;
		// Local adaptation: the policy is tracked in git here, so restoring or moving it rewrites it.
		if (name === "git") {
			const subcommand = operands.find((word) => !(word.value ?? "").startsWith("-"));
			if (subcommand?.value !== undefined && GIT_WORKTREE_WRITES.has(subcommand.value))
				return operands.some((word) => namesPolicy(word, state.cwd)) ? true : undefined;
			return undefined;
		}
		if (DELETE_OR_EDIT_COMMANDS.has(name))
			return operands.some((word) => namesPolicy(word, state.cwd)) ? true : undefined;
		if (COPY_COMMANDS.has(name)) {
			const paths = operands.filter((word) => !(word.value ?? "").startsWith("-"));
			return namesPolicy(paths.at(-1), state.cwd) ? true : undefined;
		}
		if (name === "sed" || name === "perl") {
			const inPlace = operands.some(
				(word) =>
					word.value !== undefined &&
					(word.value.startsWith("--in-place") || (/^-[A-Za-z]*i/.test(word.value) && !word.value.startsWith("--"))),
			);
			if (inPlace && operands.some((word) => namesPolicy(word, state.cwd))) return true;
		}
		if (name === "dd")
			return operands.some((word) => (word.value ?? word.source).startsWith("of=") && namesPolicy(word, state.cwd))
				? true
				: undefined;
		if (INLINE_INTERPRETERS.has(name.replace(/\d+(?:\.\d+)*$/, "")) || INLINE_INTERPRETERS.has(name)) {
			const code: string[] = [];
			for (const [index, word] of operands.entries()) {
				if (INLINE_CODE_OPTIONS.has(word.value ?? "")) code.push(operands[index + 1]?.source ?? "");
			}
			if (simple.standardInput.kind === "heredoc") code.push(simple.standardInput.source);
			const inlineCode = code.join("\n");
			if (!INTERPRETER_WRITE_PATTERN.test(inlineCode)) return undefined;
			if (mentionsPolicyName(inlineCode, policyName) || operands.some((word) => namesPolicy(word, state.cwd))) return true;
		}
		return undefined;
	});
	return mutation === true;
}
