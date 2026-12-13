// Adapted from dimk90/pi-context-view@083695f814ee2ff9373e1e7ff5196cc5c410e139 (MIT, see LICENSE).
// src/prompt-blocks.ts: retain only the fenced XML section locator.
interface TextSpan { start: number; end: number }

/** One complete top-level XML section, with transport framing separated from its body. */
export interface PromptSection extends TextSpan {
	readonly name: string;
	/** Includes the newline before the body, but not the newline before the closing tag. */
	readonly body: TextSpan;
}

/**
 * Locate pi's sections in rendered order. Skip whole sections and fenced examples
 * so tags in instruction files, skills, addenda, and custom sections are not blocks.
 */
export function findPromptSections(prompt: string): PromptSection[] {
	const sections: PromptSection[] = [];
	let fence: string | undefined;
	const pattern = /^<([a-z][a-z0-9_-]*)>\n|^ {0,3}(`{3,}|~{3,})([^\n]*)/gm;
	for (let match = pattern.exec(prompt); match !== null; match = pattern.exec(prompt)) {
		const marker = match[2];
		if (marker !== undefined) {
			if (fence === undefined)
				fence = marker;
			else if (marker[0] === fence[0] && marker.length >= fence.length && match[3].trim() === "")
				fence = undefined;
			continue;
		}
		if (fence !== undefined)
			continue;

		const name = match[1];
		const closing = `\n</${name}>`;
		const end = prompt.indexOf(closing, pattern.lastIndex);
		if (end === -1)
			continue;

		const after = end + closing.length;
		if (after < prompt.length && prompt[after] !== "\n")
			continue;
		sections.push({ name, start: match.index, end: after, body: { start: pattern.lastIndex - 1, end } });
		pattern.lastIndex = after;
	}

	return sections;
}
