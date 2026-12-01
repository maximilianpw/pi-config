import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";

import type { CloudflareDeploymentDecision } from "../decision.ts";
import { evaluateCloudflareDeploymentCommand } from "../evaluate.ts";
import {
	POLICY_FILE_NAME,
	POLICY_FILE_PATH,
	findsCloudflarePolicyMutation,
	parseCloudflareDeploymentPolicy,
	type CloudflareDeploymentPolicy,
} from "../policy.ts";

type PathEntry = { readonly path: string; readonly stages?: readonly string[] };

function makePolicy(input: {
	readonly paths?: readonly PathEntry[];
	readonly workers?: readonly { readonly name: string; readonly stages?: readonly string[] }[];
}): CloudflareDeploymentPolicy {
	const parsed = parseCloudflareDeploymentPolicy({ version: 1, ...input });
	if (parsed._tag === "err") assert.fail(parsed.error.message);
	return parsed.value;
}

/** Blocks the named Workers; an `undefined` stage list blocks every environment. */
function blockWorkers(workers: Readonly<Record<string, readonly string[] | undefined>>): CloudflareDeploymentPolicy {
	return makePolicy({
		workers: Object.entries(workers).map(([name, stages]) => (stages === undefined ? { name } : { name, stages })),
	});
}

function blockPaths(...paths: readonly PathEntry[]): CloudflareDeploymentPolicy {
	return makePolicy({ paths });
}

const NOTHING_BLOCKED = makePolicy({});

function assertBlocklisted(decision: CloudflareDeploymentDecision, message: string): void {
	assert.equal(decision._tag, "block", message);
	if (decision._tag === "block") {
		assert.equal(decision.confirmable, false, `${message}: ${decision.reason}`);
		assert.match(decision.reason, /blocklisted/, message);
	}
}

function assertConfirmable(decision: CloudflareDeploymentDecision, reason: RegExp, message: string): void {
	assert.equal(decision._tag, "block", message);
	if (decision._tag === "block") {
		assert.equal(decision.confirmable, true, `${message}: ${decision.reason}`);
		assert.match(decision.reason, reason, message);
	}
}

function makeAlchemyWorkspace(): {
	readonly root: string;
	readonly designSystem: string;
	readonly introKit: string;
} {
	const root = mkdtempSync(join(tmpdir(), "cloudflare-alchemy-guard-"));
	const designSystem = join(root, "apps", "design-system");
	const introKit = join(root, "apps", "intro-kit");
	mkdirSync(designSystem, { recursive: true });
	mkdirSync(introKit, { recursive: true });
	writeFileSync(join(root, "pnpm-workspace.yaml"), "packages:\n  - apps/*\n");
	writeFileSync(
		join(root, "package.json"),
		JSON.stringify({
			name: "example-monorepo",
			scripts: {
				"deploy:design-system": "pnpm --filter @example/design-system run deploy",
				"deploy:intro-kit": "pnpm --filter @example/intro-kit run deploy",
			},
		}),
	);
	writeFileSync(
		join(designSystem, "package.json"),
		JSON.stringify({
			name: "@example/design-system",
			scripts: {
				deploy: "alchemy deploy --stage prod --profile work",
				plan: "alchemy plan --stage prod",
			},
		}),
	);
	writeFileSync(
		join(introKit, "package.json"),
		JSON.stringify({
			name: "@example/intro-kit",
			scripts: { deploy: "alchemy deploy --stage prod --profile work" },
		}),
	);
	writeFileSync(
		join(designSystem, "alchemy.run.ts"),
		'export default Alchemy.Stack("DesignSystem", {}, Effect.void);\n',
	);
	writeFileSync(join(introKit, "alchemy.run.ts"), 'export default Alchemy.Stack("IntroKit", {}, Effect.void);\n');
	return { root, designSystem, introKit };
}

/** A repository whose deployment tasks the guard cannot resolve: a Node script spawns the deploy. */
function makeUnresolvableDeploymentRepository(): { readonly root: string; readonly api: string } {
	const root = mkdtempSync(join(tmpdir(), "cloudflare-unresolvable-"));
	const api = join(root, "apps", "api");
	mkdirSync(join(root, ".git"));
	mkdirSync(join(api, "scripts"), { recursive: true });
	writeFileSync(join(root, "pnpm-workspace.yaml"), 'packages:\n  - "apps/*"\n');
	writeFileSync(
		join(root, "package.json"),
		JSON.stringify({
			name: "overseer-fixture",
			scripts: {
				"test:e2e:deployed": "vp run --no-cache @overseer/api#test:e2e:deployed",
				"deploy:malformed": 42,
				"deploy:unsupported": "vp run --unknown @overseer/api#test:e2e:deployed",
			},
		}),
	);
	writeFileSync(
		join(api, "package.json"),
		JSON.stringify({
			name: "@overseer/api",
			scripts: { "test:e2e:deployed": "node scripts/run-e2e.ts deployed" },
		}),
	);
	writeFileSync(
		join(api, "scripts", "run-e2e.ts"),
		'ChildProcess.make("alchemy", ["deploy", "--stage", "test-stage"]);\n',
	);
	writeFileSync(join(api, "alchemy.run.ts"), 'export default Alchemy.Stack("Overseer");\n');
	return { root, api };
}

function makeJsonWorkerProject(): string {
	const cwd = mkdtempSync(join(tmpdir(), "cloudflare-deployment-guard-"));
	writeFileSync(
		join(cwd, "package.json"),
		JSON.stringify({
			devDependencies: { wrangler: "4.108.0" },
			scripts: {
				"ship-worker": "wrangler deploy --env staging",
				test: "node --test",
			},
		}),
	);
	writeFileSync(
		join(cwd, "wrangler.jsonc"),
		`{
		// The named environment deliberately has a different Worker target.
		"name": "example-api",
		"env": {
			"staging": { "name": "example-api-staging-target", },
			"production": {},
		},
	}`,
	);
	return cwd;
}

function decide(
	command: string,
	cwd: string,
	policy: CloudflareDeploymentPolicy,
	environmentVariables?: Readonly<Record<string, string>>,
) {
	return evaluateCloudflareDeploymentCommand(command, { cwd, policy, environmentVariables });
}

test("blocks blocklisted Worker environments and allows every other target", () => {
	const cwd = makeJsonWorkerProject();
	const policy = blockWorkers({ "example-api": ["production"] });

	assert.equal(decide("wrangler deploy", cwd, policy)._tag, "allow");
	assert.equal(decide("pnpm exec wrangler deploy -e staging", cwd, policy)._tag, "allow");
	for (const command of [
		"npx wrangler@4.108.0 deploy --env production",
		"bunx wrangler deploy --name example-api --env production",
		"wrangler versions deploy --env production",
		"npm exec wrangler -- triggers deploy --env production",
		"wrangler --log-level debug deploy --env production",
	])
		assertBlocklisted(decide(command, cwd, policy), command);

	const everyEnvironment = blockWorkers({ "example-api": undefined });
	assertBlocklisted(decide("wrangler deploy", cwd, everyEnvironment), "wrangler deploy");
	assert.equal(decide("wrangler deploy -e staging", cwd, everyEnvironment)._tag, "allow");
});

test("path entries block Workers deployed from inside them, per environment", () => {
	const cwd = makeJsonWorkerProject();
	assertBlocklisted(decide("wrangler deploy", cwd, blockPaths({ path: cwd })), "wrangler deploy");
	const productionOnly = blockPaths({ path: cwd, stages: ["production"] });
	assertBlocklisted(decide("wrangler deploy --env production", cwd, productionOnly), "production");
	assert.equal(decide("wrangler deploy --env staging", cwd, productionOnly)._tag, "allow");
	// The config decides, wherever the command runs from.
	assert.equal(decide("wrangler deploy", "/", blockPaths({ path: cwd }))._tag, "block");
	assertBlocklisted(decide(`wrangler deploy --config ${join(cwd, "wrangler.jsonc")}`, "/", blockPaths({ path: cwd })), "--config");
});

test("intercepts Vite+, pnpx, and package-manager wrappers", () => {
	const cwd = makeJsonWorkerProject();
	const policy = blockWorkers({ "example-api-staging-target": ["staging"] });
	for (const command of [
		"vpx wrangler@4.108.0 deploy --env staging",
		"pnpx wrangler deploy --env staging",
		"vp exec wrangler deploy --env staging",
		"vp dlx wrangler@4.108.0 deploy --env staging",
	]) {
		assertBlocklisted(decide(command, cwd, policy), command);
		assert.equal(decide(command, cwd, NOTHING_BLOCKED)._tag, "allow", command);
	}
});

test("resolves static package scripts and asks about unresolved deployment tasks", () => {
	const cwd = makeJsonWorkerProject();
	const policy = blockWorkers({ "example-api-staging-target": ["staging"] });
	assertBlocklisted(decide("npm run ship-worker", cwd, policy), "npm run ship-worker");
	assert.equal(decide("npm run ship-worker", cwd, NOTHING_BLOCKED)._tag, "allow");

	for (const command of [
		"vp run deploy:staging",
		"vp run --filter apps/worker deploy:staging",
		"vpr -F apps/worker deploy:staging",
		"npm run deploy:staging",
		"pnpm deploy:staging",
		"yarn run deploy:staging",
		"bun run deploy:staging",
	]) {
		assertConfirmable(decide(command, cwd, policy), /script resolution/, command);
		assert.notEqual(decide(command, cwd, NOTHING_BLOCKED)._tag, "block", command);
	}

	for (const command of ["vp run test", "npm run test", "pnpm run check", "yarn test"]) {
		assert.equal(decide(command, cwd, policy)._tag, "unrelated", command);
	}
});

test("defaults Wrangler to the explicit default environment and honors CLOUDFLARE_ENV", () => {
	const cwd = makeJsonWorkerProject();
	const blockDefault = blockWorkers({ "example-api": ["default"] });
	const blockStaging = blockWorkers({ "example-api-staging-target": ["staging"] });

	assertBlocklisted(decide("wrangler deploy", cwd, blockDefault), "default");
	assert.equal(decide("wrangler deploy", cwd, blockStaging)._tag, "allow");
	assertBlocklisted(decide("CLOUDFLARE_ENV=staging yarn wrangler deploy", cwd, blockStaging), "inline env");
	assertBlocklisted(decide("wrangler deploy", cwd, blockStaging, { CLOUDFLARE_ENV: "staging" }), "ambient env");
	assertBlocklisted(decide("export CLOUDFLARE_ENV=staging && wrangler deploy", cwd, blockStaging), "export");
	assertBlocklisted(
		decide("CLOUDFLARE_ENV=staging wrangler deploy -e production", cwd, blockWorkers({ "example-api": ["production"] })),
		"--env wins over CLOUDFLARE_ENV",
	);
});

test("resolves --cwd, --config, chained cd, TOML names, redirection, and global flags", () => {
	const root = mkdtempSync(join(tmpdir(), "cloudflare-deployment-guard-"));
	const worker = join(root, "apps", "worker");
	mkdirSync(worker, { recursive: true });
	writeFileSync(
		join(worker, "custom.toml"),
		`name = "toml-api"
[env.staging]
name = "toml-stage-target"
`,
	);
	const policy = blockWorkers({ "toml-stage-target": ["staging"] });

	for (const command of [
		"wrangler --cwd apps/worker --config custom.toml deploy -e staging > /tmp/deploy.log",
		"cd apps/worker && pnpm exec wrangler --config=custom.toml deploy --env=staging",
	])
		assertBlocklisted(decide(command, root, policy), command);
});

test("asks about unknown and ambiguous Wrangler targets", () => {
	const cwd = makeJsonWorkerProject();
	const policy = blockWorkers({ "blocked-api": undefined });
	const cases = [
		"wrangler deploy --env missing",
		"wrangler deploy --env production --env staging",
		"wrangler deploy --config missing.json",
		"wrangler deploy --name blocked-api",
		// Nested shells are parsed and their deployments held to the same policy.
		"sh -c 'wrangler deploy --name blocked-api'",
		"bash <<'EOF'\nwrangler deploy --env missing\nEOF",
		"echo 'wrangler deploy' | sh",
		"cd missing; wrangler deploy",
		"cd missing || wrangler deploy",
	];
	for (const command of cases) {
		const decision = decide(command, cwd, policy);
		assert.equal(decision._tag, "block", command);
		if (decision._tag === "block") assert.match(decision.reason, /^BLOCKED: Cloudflare deployment guard:/);
	}
});

test("always blocks destructive Wrangler Worker deletion", () => {
	const cwd = makeJsonWorkerProject();
	for (const command of [
		"npx wrangler delete exa-mcp-proxy-poc",
		"npx wrangler delete exa-mcp-proxy-poc --force",
		"npx wrangler delete --force exa-mcp-proxy-poc",
		"pnpm exec wrangler delete exa-mcp-proxy-poc --force",
	]) {
		const decision = decide(command, cwd, NOTHING_BLOCKED);
		assert.equal(decision._tag, "block", command);
		if (decision._tag === "block") {
			assert.equal(decision.confirmable, false, command);
			assert.match(decision.reason, /Worker deletion.*never allowed/);
		}
	}
	assert.equal(decide("npx wrangler delete --help", cwd, NOTHING_BLOCKED)._tag, "unrelated");
});

test("allows genuine dry runs and unrelated read-only CLI commands", () => {
	const cwd = makeJsonWorkerProject();
	const policy = blockWorkers({ "example-api": undefined });
	const commands = [
		"wrangler deploy --dry-run",
		"npx cf deploy --mode production --dry-run",
		"wrangler whoami",
		"wrangler types",
		"wrangler deploy --help",
		"cf --help",
		"cf auth login",
		"cf versions upload",
	];
	for (const command of commands) {
		assert.notEqual(decide(command, cwd, policy)._tag, "block", command);
	}
	assertBlocklisted(decide("wrangler deploy --dry-run=false", cwd, policy), "--dry-run=false");
});

test("maps explicit cf deployment mode to the logical environment", () => {
	const cwd = makeJsonWorkerProject();
	const policy = blockWorkers({ "example-api-staging-target": ["staging"] });

	assertBlocklisted(decide("cf deploy --mode staging", cwd, policy), "--mode");
	assertBlocklisted(decide("npx cf@0.6.0 --profile work deploy -m staging", cwd, policy), "-m");
	assert.equal(decide("cf deploy --mode staging", cwd, NOTHING_BLOCKED)._tag, "allow");
	assertConfirmable(decide("cf deploy", cwd, policy), /explicit --mode/, "cf deploy");
	assertConfirmable(decide("cf versions deploy", cwd, policy), /cf versions deploy/, "cf versions deploy");
});

test("resolves cf --prebuilt from Build Output instead of repository configuration", () => {
	const cwd = makeJsonWorkerProject();
	const output = join(cwd, ".cloudflare", "output", "v0", "workers", "default");
	mkdirSync(output, { recursive: true });
	writeFileSync(join(output, "config.json"), JSON.stringify({ name: "built-api" }));

	assertBlocklisted(
		decide("cf deploy --prebuilt --mode production", cwd, blockWorkers({ "built-api": ["production"] })),
		"built-api",
	);
	assert.equal(
		decide("cf deploy --prebuilt --mode production", cwd, blockWorkers({ "example-api": ["production"] }))._tag,
		"allow",
	);
});

test("asks about direct cf Worker traffic deployment without blocking read-only deployment queries", () => {
	const cwd = makeJsonWorkerProject();
	const policy = blockWorkers({ "example-api": ["production"] });
	for (const command of [
		"cf workers deployments create --worker example-api --strategy percentage",
		"npx cf@0.6.0 workers deployments create --worker example-api --strategy percentage",
		"pnpm exec cf workers deployments create --worker example-api --strategy percentage",
	])
		assertConfirmable(decide(command, cwd, policy), /cf workers deployments create changes Worker traffic directly/, command);

	for (const command of [
		"cf workers deployments list --worker example-api",
		"npx cf@0.6.0 workers deployments get deployment-id --worker example-api",
		"pnpm exec cf workers deployments list --worker example-api",
	])
		assert.equal(decide(command, cwd, policy)._tag, "unrelated", command);
});

test("asks when cf project discovery cannot identify a Worker", () => {
	const cwd = mkdtempSync(join(tmpdir(), "cloudflare-deployment-guard-"));
	writeFileSync(join(cwd, "package.json"), JSON.stringify({ name: "vite-project" }));
	assertConfirmable(
		decide("cf deploy --mode production", cwd, blockWorkers({ "vite-project": ["production"] })),
		/project discovery/,
		"cf deploy",
	);
});

test("blocks Alchemy deployments inside blocklisted paths by stage", () => {
	const workspace = makeAlchemyWorkspace();
	const policy = blockPaths({ path: workspace.designSystem, stages: ["prod"] });

	for (const [command, cwd] of [
		["alchemy deploy --stage prod --profile work", workspace.designSystem],
		["pnpm exec alchemy deploy --stage prod", workspace.designSystem],
		["npx alchemy@2.0.0-beta.72 deploy --stage prod", workspace.designSystem],
		["cd apps/design-system && alchemy deploy --stage prod", workspace.root],
	] as const)
		assertBlocklisted(decide(command, cwd, policy), command);
	assert.equal(decide("alchemy deploy --stage staging", workspace.designSystem, policy)._tag, "allow");
	assert.equal(decide("alchemy deploy --stage prod", workspace.introKit, policy)._tag, "allow");

	const entrypoint = blockPaths({ path: join(workspace.designSystem, "alchemy.run.ts") });
	assertBlocklisted(decide("alchemy deploy --stage staging", workspace.designSystem, entrypoint), "entrypoint");
});

test("asks when the Alchemy stage is ambiguous", () => {
	const workspace = makeAlchemyWorkspace();
	const policy = blockPaths({ path: workspace.designSystem, stages: ["prod"] });
	for (const [command, reason] of [
		["alchemy deploy", /requires explicit Alchemy --stage or STAGE/],
		["STAGE=staging alchemy deploy --stage prod", /conflicting Alchemy --stage and STAGE/],
		["alchemy deploy --stage prod --stage staging", /conflicting Alchemy --stage/],
	] as const)
		assertConfirmable(decide(command, workspace.designSystem, policy), reason, command);
	assertBlocklisted(decide("STAGE=prod alchemy deploy", workspace.designSystem, policy), "STAGE=prod");
	assert.notEqual(decide("alchemy deploy", workspace.designSystem, NOTHING_BLOCKED)._tag, "block");
});

test("resolves static Vite task selectors to Alchemy projects", () => {
	const workspace = makeAlchemyWorkspace();
	writeFileSync(
		join(workspace.designSystem, "vite.config.ts"),
		`import { defineConfig } from "vite-plus";
export default defineConfig({
  run: {
    tasks: {
      "deploy:prod": {
        cache: false,
        command: "alchemy deploy --stage prod --profile work",
      },
    },
  },
});
`,
	);
	const command = "vp run @example/design-system#deploy:prod";
	assertBlocklisted(decide(command, workspace.root, blockPaths({ path: workspace.designSystem })), command);
	assert.equal(decide(command, workspace.root, NOTHING_BLOCKED)._tag, "allow");
});

test("resolves complete pnpm workspace deployment script chains", () => {
	const workspace = makeAlchemyWorkspace();
	const policy = blockPaths({ path: workspace.designSystem });
	assertBlocklisted(decide("pnpm deploy:design-system", workspace.root, policy), "design-system");
	assert.equal(decide("pnpm deploy:intro-kit", workspace.root, policy)._tag, "allow");

	for (const command of [
		"pnpm --filter @example/missing run deploy",
		"pnpm --filter apps/missing run deploy",
	])
		assertConfirmable(decide(command, workspace.root, policy), /script resolution.*workspace package/, command);
});

/** An npm workspace shaped like home/.pi: root package.json `workspaces`, no pnpm-workspace.yaml. */
function makeNpmWorkspace(workspaces: unknown = ["agent/extensions/*"]): {
	readonly root: string;
	readonly app: string;
} {
	const root = mkdtempSync(join(tmpdir(), "cloudflare-npm-workspace-"));
	const app = join(root, "agent", "extensions", "app");
	const lib = join(root, "agent", "extensions", "lib");
	mkdirSync(app, { recursive: true });
	mkdirSync(lib, { recursive: true });
	writeFileSync(
		join(root, "package.json"),
		JSON.stringify({
			name: "npm-workspace-root",
			workspaces,
			scripts: {
				check: "npm run check --workspace=pi-lib && npm run check --workspace=@example/app",
				"deploy:app": "npm run deploy -w @example/app",
			},
		}),
	);
	writeFileSync(
		join(app, "package.json"),
		JSON.stringify({
			name: "@example/app",
			scripts: { check: "npm run typecheck && npm run test", typecheck: "tsc --noEmit", test: "node --test", deploy: "alchemy deploy --stage prod" },
		}),
	);
	writeFileSync(
		join(lib, "package.json"),
		JSON.stringify({ name: "pi-lib", scripts: { check: "tsc --noEmit" } }),
	);
	writeFileSync(join(app, "alchemy.run.ts"), 'export default Alchemy.Stack("App", {}, Effect.void);\n');
	return { root, app };
}

test("resolves npm workspace filters from package.json workspaces", () => {
	const workspace = makeNpmWorkspace();
	const policy = blockPaths({ path: workspace.app, stages: ["prod"] });
	for (const command of [
		"npm run check",
		"npm run check --workspace=pi-lib",
		"npm run check --workspace pi-lib",
		"npm run check -w pi-lib",
		"npm run check -w agent/extensions/app",
	]) {
		const decision = decide(command, workspace.root, policy);
		assert.notEqual(decision._tag, "block", `${command}: ${"reason" in decision ? decision.reason : ""}`);
	}
	// deployment scripts behind an npm workspace filter are still traced and checked
	assertBlocklisted(decide("npm run deploy:app", workspace.root, policy), "deploy:app");
	assertBlocklisted(decide("npm run deploy -w @example/app", workspace.root, policy), "-w");
	const stagingOnly = blockPaths({ path: workspace.app, stages: ["staging"] });
	assert.equal(decide("npm run deploy:app", workspace.root, stagingOnly)._tag, "allow");
	assertConfirmable(
		decide("npm run deploy -w @example/missing", workspace.root, policy),
		/no workspace package for exact filter/,
		"missing workspace",
	);
});

test("reads package.json workspaces in object form and asks on dynamic patterns", () => {
	const objectForm = makeNpmWorkspace({ packages: ["./agent/extensions/*"] });
	assertBlocklisted(decide("npm run deploy:app", objectForm.root, blockPaths({ path: objectForm.app })), "object form");

	for (const workspaces of [["agent/**"], ["!agent/extensions/app"], ["../outside/*"], "agent/*", [42]]) {
		const workspace = makeNpmWorkspace(workspaces);
		assertConfirmable(
			decide("npm run deploy:app", workspace.root, blockPaths({ path: workspace.app })),
			/workspace/,
			JSON.stringify(workspaces),
		);
	}
});

function makeNestedAlchemyWorkspace(): {
	readonly root: string;
	readonly siteApp: string;
	readonly policy: CloudflareDeploymentPolicy;
} {
	const root = mkdtempSync(join(tmpdir(), "cloudflare-nested-workspace-"));
	const siteApp = join(root, "apps", "online.example", "app");
	const sharedInfrastructure = join(root, "packages", "shared-infrastructure");
	mkdirSync(siteApp, { recursive: true });
	mkdirSync(sharedInfrastructure, { recursive: true });
	mkdirSync(join(root, "apps", "online.example", "notes"), { recursive: true });
	writeFileSync(
		join(root, "pnpm-workspace.yaml"),
		"packages:\n  - apps/*/*\n  - packages/*\n\ncatalog:\n  effect: 4.0.6\n",
	);
	writeFileSync(
		join(root, "package.json"),
		JSON.stringify({
			name: "nested-fixture",
			scripts: { "deploy:site": "vp run @example/online.example-app#deploy:production" },
		}),
	);
	writeFileSync(
		join(siteApp, "package.json"),
		JSON.stringify({ name: "@example/online.example-app" }),
	);
	writeFileSync(
		join(sharedInfrastructure, "package.json"),
		JSON.stringify({ name: "@example/shared-infrastructure" }),
	);
	writeFileSync(
		join(siteApp, "vite.config.ts"),
		`import { defineConfig } from "vite-plus";
export default defineConfig({
  run: {
    tasks: {
      "deploy:production": {
        cache: false,
        command: "alchemy deploy --stage production --yes",
      },
    },
  },
});
`,
	);
	writeFileSync(
		join(siteApp, "alchemy.run.ts"),
		'export default Alchemy.Stack("ExampleSiteApp", {}, Effect.void);\n',
	);
	return { root, siteApp, policy: blockPaths({ path: siteApp, stages: ["production"] }) };
}

test("resolves workspace patterns with one wildcard per path segment", () => {
	const workspace = makeNestedAlchemyWorkspace();
	for (const command of [
		"vp run deploy:site",
		"vp run @example/online.example-app#deploy:production",
		"vp run --filter apps/online.example/app deploy:production",
	])
		assertBlocklisted(decide(command, workspace.root, workspace.policy), command);

	const stagingOnly = blockPaths({ path: workspace.siteApp, stages: ["staging"] });
	assert.equal(decide("vp run deploy:site", workspace.root, stagingOnly)._tag, "allow");

	for (const pattern of ["apps/**", "apps/online.*/app", "../apps/*", "/apps/*"]) {
		writeFileSync(join(workspace.root, "pnpm-workspace.yaml"), `packages:\n  - ${pattern}\n`);
		assertConfirmable(decide("vp run deploy:site", workspace.root, workspace.policy), /workspace package pattern/, pattern);
	}
});

test("ignores output redirection when resolving package tasks", () => {
	const workspace = makeNestedAlchemyWorkspace();
	for (const command of [
		"vp run deploy:site > /tmp/deploy.log 2>&1",
		"vp run deploy:site 2>&1 > /tmp/deploy.log",
		"vp run deploy:site >> /tmp/deploy.log",
		"vp run deploy:site 2>/dev/null",
		"vp run > /tmp/deploy.log deploy:site",
	]) {
		assertBlocklisted(decide(command, workspace.root, workspace.policy), command);
		assert.equal(decide(command, workspace.root, NOTHING_BLOCKED)._tag, "allow", command);
	}
});

test("allows unresolvable deployments where no blocklist entry can apply", () => {
	const repository = makeUnresolvableDeploymentRepository();
	const elsewhere = mkdtempSync(join(tmpdir(), "cloudflare-elsewhere-"));
	const alias = join(tmpdir(), `cloudflare-repository-alias-${Date.now()}`);
	symlinkSync(repository.root, alias);

	for (const policy of [NOTHING_BLOCKED, blockPaths({ path: elsewhere })])
		for (const [command, cwd] of [
			["pnpm test:e2e:deployed", repository.root],
			["pnpm --filter @overseer/api test:e2e:deployed", repository.root],
			["node scripts/run-e2e.ts deployed", repository.api],
			["pnpm deploy:malformed", repository.root],
			["pnpm test:e2e:deployed", alias],
			["node scripts/run-e2e.ts deployed", join(alias, "apps", "api")],
		] as const)
			assert.notEqual(decide(command, cwd, policy)._tag, "block", `${cwd}: ${command}`);
});

test("asks about unresolvable deployments where a blocklist entry could apply", () => {
	const repository = makeUnresolvableDeploymentRepository();
	for (const policy of [
		// A blocked path inside the repository, a blocked tree holding it, or any Worker entry.
		blockPaths({ path: join(repository.api, "alchemy.run.ts"), stages: ["production"] }),
		blockPaths({ path: dirname(repository.root) }),
		blockWorkers({ "unrelated-worker": undefined }),
	])
		for (const [command, cwd] of [
			["pnpm test:e2e:deployed", repository.root],
			["pnpm --filter @overseer/api test:e2e:deployed", repository.root],
			["node scripts/run-e2e.ts deployed", repository.api],
			["pnpm deploy:malformed", repository.root],
			["pnpm deploy:unsupported", repository.root],
		] as const)
			assertConfirmable(decide(command, cwd, policy), /script resolution/, `${cwd}: ${command}`);
});

test("an unresolvable deployment is judged where it runs, not where the command starts", () => {
	const repository = makeUnresolvableDeploymentRepository();
	const safe = mkdtempSync(join(tmpdir(), "cloudflare-safe-"));
	const policy = blockPaths({ path: repository.root });
	assertConfirmable(
		decide(`cd ${repository.api} && node scripts/run-e2e.ts deployed`, safe, policy),
		/script resolution/,
		"cd into a blocked repository",
	);
	assertConfirmable(
		decide(`sh -c 'cd ${repository.api} && node scripts/run-e2e.ts deployed'`, safe, policy),
		/script resolution/,
		"nested shell into a blocked repository",
	);
});

test("bounds recursive scripts and asks about cycles, dynamic intent, and hidden shells", () => {
	const workspace = makeAlchemyWorkspace();
	writeFileSync(
		join(workspace.root, "package.json"),
		JSON.stringify({
			scripts: {
				"deploy:cycle": "pnpm a",
				a: "pnpm b",
				b: "pnpm a",
				"deploy:dynamic": "alchemy deploy --stage $STAGE",
				"deploy:hidden": "sh -c 'cd apps/design-system && alchemy deploy --stage prod'",
				"deploy:ambiguous": "cd apps/design-system && alchemy deploy --stage prod || echo failed",
				"deploy:piped": "echo 'alchemy deploy --stage prod' | sh",
				"deploy:malformed": 42,
			},
		}),
	);
	const policy = blockPaths({ path: workspace.designSystem, stages: ["prod"] });
	for (const [command, reason] of [
		["pnpm deploy:cycle", /did not reach a recognized static deployment command/],
		["pnpm deploy:dynamic", /dynamic/],
		// The nested shell and the || list are evaluated; the design system is blocklisted.
		["pnpm deploy:hidden", /blocklisted/],
		["pnpm deploy:ambiguous", /blocklisted/],
		["pnpm deploy:piped", /shell reads its script from a pipe/],
		["pnpm deploy:malformed", /static non-empty string/],
		["pnpm --filter one --filter two run deploy", /conflicting workspace filters/],
	] as const) {
		const decision = decide(command, workspace.root, policy);
		assert.equal(decision._tag, "block", command);
		if (decision._tag === "block") assert.match(decision.reason, reason);
	}
});

test("allows Alchemy inspection but always blocks destroy", () => {
	const workspace = makeAlchemyWorkspace();
	for (const command of [
		"alchemy plan",
		"alchemy plan --stage prod",
		"alchemy --help",
		"alchemy --version",
	]) {
		assert.notEqual(decide(command, workspace.designSystem, NOTHING_BLOCKED)._tag, "block", command);
	}
	for (const command of [
		"alchemy destroy --stage prod",
		"alchemy destroy --dry-run --stage prod",
		"pnpm exec alchemy destroy --stage prod",
	]) {
		const decision = decide(command, workspace.designSystem, NOTHING_BLOCKED);
		assert.equal(decision._tag, "block", command);
		if (decision._tag === "block") assert.match(decision.reason, /Alchemy destroy.*never allowed/);
	}
});

test("checks every deployment segment independently", () => {
	const workspace = makeAlchemyWorkspace();
	const decision = decide(
		"cd apps/design-system && alchemy deploy --stage prod; cd ../../apps/intro-kit && alchemy deploy --stage prod",
		workspace.root,
		blockPaths({ path: workspace.introKit }),
	);
	assertBlocklisted(decision, "second segment");
});

test("canonicalizes blocked paths and command paths through symlinks", () => {
	const workspace = makeAlchemyWorkspace();
	const alias = join(workspace.root, "design-system-alias");
	symlinkSync(workspace.designSystem, alias);
	const parsed = parseCloudflareDeploymentPolicy({ version: 1, paths: [{ path: alias }] });
	assert.equal(parsed._tag, "ok");
	if (parsed._tag !== "ok") return;
	assert.equal(parsed.value.paths[0]?.path, realpathSync(workspace.designSystem));
	assertBlocklisted(decide("alchemy deploy --stage prod", alias, parsed.value), "alias");
	assertBlocklisted(decide("alchemy deploy --stage prod", workspace.designSystem, parsed.value), "canonical");
});

test("rejects malformed policy shapes with actionable errors", () => {
	for (const input of [
		{},
		{ version: 2, paths: [] },
		{ version: 1, paths: {} },
		{ version: 1, paths: [{ path: "relative/dir" }] },
		{ version: 1, paths: [{ path: "/abs", stages: [] }] },
		{ version: 1, workers: [{ name: " api" }] },
		{ version: 1, workers: [{ name: "api", env: ["production"] }] },
		{ version: 1, alchemy: [] },
	]) {
		const parsed = parseCloudflareDeploymentPolicy(input);
		assert.equal(parsed._tag, "err", JSON.stringify(input));
		if (parsed._tag === "err") assert.match(parsed.error.message, /cloudflare-deployment-blocklist\.json/);
	}
	const minimal = parseCloudflareDeploymentPolicy({ version: 1 });
	assert.deepEqual(minimal, { _tag: "ok", value: { paths: [], workers: [] } });
});

test("detects high-confidence bash mutations of the global policy", () => {
	const cwd = process.cwd();
	const policyPath = POLICY_FILE_PATH;
	for (const command of [
		`printf '{}' > ${policyPath}`,
		`rm -f ${policyPath}`,
		`sed -i '' s/foo/bar/ ${policyPath}`,
		`cp /tmp/policy.json ${policyPath}`,
		`dd if=/tmp/policy.json of=${policyPath}`,
		`sh -c 'printf {} > ${policyPath}'`,
		`cd ${dirname(policyPath)} && cp /tmp/policy.json ./${POLICY_FILE_NAME}`,
		`python -c 'open("${policyPath}", "w").write("{}")'`,
	])
		assert.equal(findsCloudflarePolicyMutation(command, cwd), true, command);

	assert.equal(findsCloudflarePolicyMutation(`cat ${policyPath}`, cwd), false);
	assert.equal(
		findsCloudflarePolicyMutation(`cp ${policyPath} /tmp/policy.backup.json`, cwd),
		false,
	);
});
