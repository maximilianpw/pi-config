import assert from "node:assert/strict";
import test from "node:test";

import type { Api, Model } from "@earendil-works/pi-ai";
import type { TUI } from "@earendil-works/pi-tui";

import { EXTRACTION_MODELS, parseExtractionResult, QnAComponent, selectExtractionModel } from "../index.ts";

const ENTER = "\r";
const ESCAPE = "\x1b";

test("extraction output is read from a fenced block, bare JSON, or JSON inside prose", () => {
	const json = '{"questions":[{"question":"Which formatter?","context":"Prettier runs in fmt"}]}';
	const expected = { questions: [{ question: "Which formatter?", context: "Prettier runs in fmt" }] };
	assert.deepEqual(parseExtractionResult(`\`\`\`json\n${json}\n\`\`\``), expected);
	assert.deepEqual(parseExtractionResult(json), expected);
	assert.deepEqual(parseExtractionResult(`Here you go: ${json} Done.`), expected);
});

test("extraction output with a malformed question is rejected, and empty context is dropped", () => {
	assert.equal(parseExtractionResult('{"questions":[{"context":"no question"}]}'), null);
	assert.equal(parseExtractionResult("no json here"), null);
	assert.deepEqual(parseExtractionResult('{"questions":[{"question":"Q?","context":""}]}'), {
		questions: [{ question: "Q?" }],
	});
});

function fakeModel(provider: string, id: string): Model<Api> {
	// SAFETY: selectExtractionModel only compares and returns the model.
	return { provider, id } as Model<Api>;
}

function fakeRegistry(available: Record<string, boolean>) {
	return {
		find: (provider: string, id: string) =>
			`${provider}/${id}` in available ? fakeModel(provider, id) : undefined,
		getApiKeyAndHeaders: async (model: Model<Api>) =>
			available[`${model.provider}/${model.id}`]
				? { ok: true as const, apiKey: "k", headers: {} }
				: { ok: false as const, error: "no auth" },
	};
}

test("extraction uses the first configured and authenticated cheap model", async () => {
	const [first, second] = EXTRACTION_MODELS.map(([provider, id]) => `${provider}/${id}`);
	const current = fakeModel("pi-claude-cli", "claude-opus-5-5");
	// SAFETY: the fake implements the two registry methods selectExtractionModel uses.
	const pick = async (available: Record<string, boolean>) => {
		const model = await selectExtractionModel(current, fakeRegistry(available) as never);
		return `${model.provider}/${model.id}`;
	};

	assert.equal(await pick({ [first!]: true, [second!]: true }), first);
	assert.equal(await pick({ [first!]: false, [second!]: true }), second, "skips a model without auth");
	assert.equal(await pick({}), "pi-claude-cli/claude-opus-5-5", "falls back to the current model");
});

function qna(questions: { question: string; context?: string }[]) {
	let result: string | null | undefined;
	// SAFETY: the component's editor only needs requestRender and the terminal size.
	const tui = { requestRender() {}, terminal: { rows: 40, columns: 100 } } as unknown as TUI;
	const component = new QnAComponent(questions, tui, (value) => (result = value));
	return { component, result: () => result, type: (text: string) => [...text].forEach((c) => component.handleInput(c)) };
}

test("answers are collected per question and submitted with their context after confirmation", () => {
	const { component, result, type } = qna([
		{ question: "Which formatter?", context: "Both are configured" },
		{ question: "Which style?" },
	]);
	assert.ok(component.render(100).some((line) => line.includes("Both are configured")));
	type("Prettier");
	component.handleInput(ENTER);
	type("single quotes");
	component.handleInput(ENTER);
	assert.equal(result(), undefined, "the last Enter asks for confirmation first");
	component.handleInput(ENTER);
	assert.equal(
		result(),
		"Q: Which formatter?\n> Both are configured\nA: Prettier\n\nQ: Which style?\nA: single quotes",
	);
});

test("Esc cancels the questions without submitting", () => {
	const { component, result, type } = qna([{ question: "Which formatter?" }]);
	type("Biome");
	component.handleInput(ESCAPE);
	assert.equal(result(), null);
});
