import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { register } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import "./ts-resolve-loader.mjs";
register("./ts-resolve-loader.mjs", import.meta.url);

// Pi's Markdown only redraws the block that changed, but only when the same Markdown object is
// updated. The paragraph wrappers must survive updates, and still draw what a new message would.
process.env.COLORTERM = "truecolor";
const agentDir = mkdtempSync(join(tmpdir(), "streaming-reuse-"));
const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
process.env.PI_CODING_AGENT_DIR = agentDir;
writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ terminalTheme: false }));

const { AssistantMessageComponent } = await import("@earendil-works/pi-coding-agent");
const themes = await import("../node_modules/@earendil-works/pi-coding-agent/dist/modes/interactive/theme/theme.js");
themes.initTheme("dark", false);
(await import("../extensions/index.ts")).default({
	registerTool() {}, registerCommand() {}, registerShortcut() {}, on() {}, getThinkingLevel: () => "high", getAllTools: () => [],
} as any);

test.after(() => {
	if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
	else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
	rmSync(agentDir, { recursive: true, force: true });
});

const doc = "## Plan\n\nHere is **one** `thing`:\n\n- a\n- b\n\n```ts\nconst a = 1;\n```\n\n$$\nx^2\n$$\n\n| a | b |\n|---|---|\n| 1 | 2 |\n\nDone.";
const message = (type: "text" | "thinking", text: string): any => ({
	role: "assistant", content: [type === "text" ? { type, text } : { type, thinking: text }], stopReason: "stop",
});

for (const type of ["text", "thinking"] as const) {
	test(`a streamed ${type} block keeps its paragraph and draws like a new one`, () => {
		const live: any = new AssistantMessageComponent(undefined, false);
		const paragraph = () => {
			const child = live.contentContainer.children.at(-1);
			return child?.child ?? child;
		};
		let first: unknown;
		for (let end = 8; end <= doc.length; end += 5) {
			live.updateContent(message(type, doc.slice(0, end)));
			first ??= paragraph();
			assert.equal(paragraph(), first, `the paragraph was rebuilt at ${end}`);
			for (const width of [80, 30]) {
				assert.deepEqual(live.render(width), new AssistantMessageComponent(message(type, doc.slice(0, end)), false).render(width), `at ${end}, width ${width}`);
			}
		}
	});
}

test("a theme change recolors a reused paragraph", () => {
	const live: any = new AssistantMessageComponent(message("text", doc), false);
	const dark = live.render(80);
	themes.initTheme("light", false);
	try {
		live.invalidate();
		assert.notDeepEqual(live.render(80), dark);
		assert.deepEqual(live.render(80), new AssistantMessageComponent(message("text", doc), false).render(80));
	} finally {
		themes.initTheme("dark", false);
	}
});
