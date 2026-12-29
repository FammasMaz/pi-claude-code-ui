import { hostApi, rowRenderers, startToolSession } from "./host-api.mjs";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { register } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import "./ts-resolve-loader.mjs";
register("./ts-resolve-loader.mjs", import.meta.url);

// thinkingMode "latest": only the latest assistant message keeps its thinking. Earlier ones drop
// it entirely (no "Thought for Xs"), and the tool rows their thinking used to separate merge.
process.env.COLORTERM = "truecolor";
const agentDir = mkdtempSync(join(tmpdir(), "thinking-latest-"));
const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
process.env.PI_CODING_AGENT_DIR = agentDir;
const settingsPath = join(agentDir, "settings.json");
writeFileSync(settingsPath, JSON.stringify({ terminalTheme: false, thinkingMode: "latest" }));

const { AssistantMessageComponent, ToolExecutionComponent } = await import("@earendil-works/pi-coding-agent");
const { Container, visibleWidth } = await import("@earendil-works/pi-tui");
const themes = await import("../node_modules/@earendil-works/pi-coding-agent/dist/modes/interactive/theme/theme.js");
themes.initTheme("dark", false);

const handlers = new Map<string, any[]>();
const tools = new Map<string, any>();
const commands = new Map<string, any>();
(await import("../extensions/index.ts")).default({
	...hostApi,
	registerTool: (tool: any) => tools.set(tool.name, tool),
	registerCommand: (name: string, command: any) => commands.set(name, command),
	registerShortcut() {},
	on(name: string, callback: any) { handlers.set(name, [...(handlers.get(name) ?? []), callback]); },
	getThinkingLevel: () => "off",
	getAllTools: () => [...tools.values()],
} as any);

const { HiddenThinkingSummary } = await import("../extensions/presentation/thinking.ts");
const { ThinkingParagraph } = await import("../extensions/presentation/markdown.ts");
const { palette } = await import("../extensions/presentation/palette.ts");
const { LineCache } = await import("../extensions/presentation/text.ts");

test.after(() => {
	if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
	else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
	rmSync(agentDir, { recursive: true, force: true });
});

const plain = (text: string) => text.replace(/\x1b\[[0-9;]*m|\x1b\][^\x07]*\x07/g, "");
const ui = Object.assign(new Container(), { terminal: {}, requestRender() {} });
const sessionManager = {};
test.after(await startToolSession(handlers, ui, sessionManager));

/** An assistant message as pi adds it: thinking, then text and/or tool calls. */
function assistant(thought: string, extra: any[]) {
	const message = { role: "assistant", content: [{ type: "thinking", thinking: thought }, ...extra], stopReason: "toolUse" };
	return new AssistantMessageComponent(message as any, true);
}

function tool(path: string) {
	const row = new ToolExecutionComponent("read", `read-${path}`, { path }, { showImages: false }, rowRenderers("read"), ui as any, agentDir) as any;
	row.setArgsComplete();
	row.updateResult({ content: [{ type: "text", text: "1\n2" }], isError: false }, false);
	return row;
}

test("the row of a hidden thought is never wider than the window", () => {
	for (const width of [1, 8, 30]) for (const line of new HiddenThinkingSummary("Thought for 1h 23m 45s", 0).render(width)) assert.equal(visibleWidth(line), width);
});

test("a thought takes the new color when the palette changes, also while it streams", () => {
	const colors = palette(), { epoch, WORKED_LINE_FG: before } = colors;
	const drawn = [
		new HiddenThinkingSummary("Thinking…", 0), new ThinkingParagraph("Look at a.ts.", 0, {} as any),
		new ThinkingParagraph("Look at a.ts.", 0, {} as any, undefined, new LineCache()),
	];
	try {
		for (const row of drawn) row.render(30);
		Object.assign(colors, { WORKED_LINE_FG: "\x1b[38;2;1;2;3m", epoch: epoch + 0.5 });
		for (const row of drawn) {
			const text = row.render(30).join("\n");
			assert.ok(text.includes("\x1b[38;2;1;2;3m") && !text.includes(before), JSON.stringify(text));
		}
	} finally {
		Object.assign(colors, { WORKED_LINE_FG: before, epoch });
	}
});

/** The chat the way pi builds it, one message after another. */
function buildChat() {
	const chat = new Container();
	ui.addChild(chat);
	const call = (id: string) => ({ type: "toolCall", id, name: "read", arguments: {} });
	chat.addChild(assistant("Look at a.ts first.", [call("1")]));
	chat.addChild(tool("a.ts"));
	chat.addChild(assistant("Now b.ts.", [call("2")]));
	chat.addChild(tool("b.ts"));
	chat.addChild(assistant("And c.ts.", [call("3")]));
	chat.addChild(tool("c.ts"));
	chat.addChild(assistant("Time to answer.", [{ type: "text", text: "All three files are fine." }]));
	return chat;
}

const visible = (chat: any) => chat.render(100).map((line: string) => plain(line).trimEnd()).filter((line: string) => line.trim());

test("earlier messages drop their thinking and the reads around it merge into one group", () => {
	const lines = visible(buildChat());
	const text = lines.join("\n");
	assert.equal((text.match(/Thought for|Thinking/g) ?? []).length, 1, `only the latest message shows its thinking:\n${text}`);
	assert.match(text, /Read 3 files/, `one group for the three reads:\n${text}`);
	assert.ok(lines.findIndex((line: string) => /Thought for|Thinking/.test(line)) > lines.findIndex((line: string) => /Read 3 files/.test(line)), "the latest thinking comes after the reads");
	assert.match(text, /All three files are fine\./);
});

test("text in an earlier message still separates tool rows", () => {
	const chat = new Container();
	ui.addChild(chat);
	const call = (id: string) => ({ type: "toolCall", id, name: "read", arguments: {} });
	chat.addChild(assistant("First.", [call("1")]));
	chat.addChild(tool("a.ts"));
	chat.addChild(assistant("Second.", [{ type: "text", text: "Checking b.ts next." }, call("2")]));
	chat.addChild(tool("b.ts"));
	chat.addChild(assistant("Done.", [{ type: "text", text: "Fine." }]));
	const text = visible(chat).join("\n");
	assert.doesNotMatch(text, /Read 2 files/, text);
	assert.match(text, /Checking b\.ts next\./);
	assert.equal((text.match(/Thought for|Thinking/g) ?? []).length, 1, text);
});

test("switching back to live restores every thinking row in its place", async () => {
	const chat = buildChat();
	const handler = commands.get("cc-tools").handler;
	const notes: string[] = [];

	const ctx = { sessionManager, hasUI: true, ui: { notify: (m: string) => notes.push(m), setToolsExpanded() {}, getToolsExpanded: () => false } };
	await handler("thinking live", ctx);
	const lines = visible(chat);
	const order = lines.filter((line: string) => /Thought for|Thinking|Read a\.ts|Read b\.ts|Read c\.ts/.test(line))
		.map((line: string) => (/Read (\w)\.ts/.exec(line)?.[1] ?? "thought"));
	assert.deepEqual(order, ["thought", "a", "thought", "b", "thought", "c", "thought"], lines.join("\n"));

	await handler("thinking latest", ctx);
	assert.match(visible(chat).join("\n"), /Read 3 files/, "and merges again");
	assert.ok(notes.some((note) => /Thinking → latest/.test(note)));
});

test("the default (live) mode keeps every thinking row", async () => {
	writeFileSync(settingsPath, JSON.stringify({ terminalTheme: false }));
	await new Promise((resolve) => setTimeout(resolve, 0));
	const handler = commands.get("cc-tools").handler;
	await handler("thinking live", { sessionManager, hasUI: false, ui: {} });
	const text = visible(buildChat()).join("\n");
	assert.equal((text.match(/Thought for|Thinking/g) ?? []).length, 4, text);
	assert.doesNotMatch(text, /Read 3 files/);
});

test("clicking a finished multi-block thought toggles every block together", async () => {
	const handler = commands.get("cc-tools").handler;
	await handler("thinking live", { sessionManager, hasUI: false, ui: {} });
	const chat = new Container();
	ui.addChild(chat);
	const multi = new AssistantMessageComponent({
		role: "assistant",
		stopReason: "stop",
		content: [
			{ type: "thinking", thinking: "First thought" },
			{ type: "text", text: "Middle text" },
			{ type: "thinking", thinking: "Second thought" },
		],
	} as any, true) as any;
	chat.addChild(multi);
	const before = visible(multi).join("\n");
	assert.equal((before.match(/Thought for/g) ?? []).length, 1, before);
	const y = multi.render(80).findIndex((line: string) => /Thought for/.test(plain(line)));
	multi.handleMouse({ type: "click", button: "left", clickCount: 1, x: 4, y, width: 80, height: 10 });
	const opened = visible(multi).join("\n");
	assert.match(opened, /First thought/);
	assert.match(opened, /Second thought/);
	assert.doesNotMatch(opened, /Thought for/, "no duplicate summary row when opened");
	const y2 = multi.render(80).findIndex((line: string) => /First thought/.test(plain(line)));
	multi.handleMouse({ type: "click", button: "left", clickCount: 1, x: 4, y: y2, width: 80, height: 10 });
	const closed = visible(multi).join("\n");
	assert.equal((closed.match(/Thought for/g) ?? []).length, 1, closed);
	assert.doesNotMatch(closed, /First thought|Second thought/);
});

test("an opened merged thought stays open when another thinking-only message arrives or theme invalidates", async () => {
	const handler = commands.get("cc-tools").handler;
	await handler("thinking live", { sessionManager, hasUI: false, ui: {} });
	const chat = new Container();
	ui.addChild(chat);
	const m1 = new AssistantMessageComponent({ role: "assistant", stopReason: "stop", content: [{ type: "thinking", thinking: "Alpha thought" }] } as any, true) as any;
	const m2 = new AssistantMessageComponent({ role: "assistant", stopReason: "stop", content: [{ type: "thinking", thinking: "Beta thought" }] } as any, true) as any;
	chat.addChild(m1);
	chat.addChild(m2);
	const { projectedThoughts } = await import("../extensions/presentation/thinking.ts");
	const [merged] = projectedThoughts(chat)!;
	const y = merged.render(80).findIndex((line: string) => /Thought for/.test(plain(line)));
	assert.ok(y >= 0);
	merged.handleMouse({ type: "click", button: "left", clickCount: 1, x: 4, y, width: 80, height: 5 });
	assert.match(visible(merged).join("\n"), /Alpha thought[\s\S]*Beta thought/);
	// Appending a third thinking-only message rebuilds the merged component without collapsing it.
	const m3 = new AssistantMessageComponent({ role: "assistant", stopReason: "stop", content: [{ type: "thinking", thinking: "Gamma thought" }] } as any, true) as any;
	chat.addChild(m3);
	const [rebuilt] = projectedThoughts(chat)!;
	const text = visible(rebuilt).join("\n");
	assert.match(text, /Alpha thought[\s\S]*Beta thought[\s\S]*Gamma thought/);
	assert.doesNotMatch(text, /Thought for/);

	// Global Ctrl+T (setHideThinkingBlock) overrides prior per-row clicks in both directions.
	for (const row of [m1, m2, m3]) row.setHideThinkingBlock(false);
	const [allOpen] = projectedThoughts(chat)!;
	assert.match(visible(allOpen).join("\n"), /Alpha thought[\s\S]*Gamma thought/);
	for (const row of [m1, m2, m3]) row.setHideThinkingBlock(true);
	const [allClosed] = projectedThoughts(chat)!;
	assert.match(visible(allClosed).join("\n"), /Thought for/);
	assert.doesNotMatch(visible(allClosed).join("\n"), /Alpha thought/);

	// First merge (1 → 2) preserves an already-opened single thinking message.
	const chat2 = new Container();
	ui.addChild(chat2);
	const s1 = new AssistantMessageComponent({ role: "assistant", stopReason: "stop", content: [{ type: "thinking", thinking: "Solo open" }] } as any, true) as any;
	chat2.addChild(s1);
	const sy = s1.render(80).findIndex((line: string) => /Thought for/.test(plain(line)));
	s1.handleMouse({ type: "click", button: "left", clickCount: 1, x: 4, y: sy, width: 80, height: 5 });
	assert.match(visible(s1).join("\n"), /Solo open/);
	const s2 = new AssistantMessageComponent({ role: "assistant", stopReason: "stop", content: [{ type: "thinking", thinking: "Joined next" }] } as any, true) as any;
	chat2.addChild(s2);
	const [firstMerged] = projectedThoughts(chat2)!;
	assert.match(visible(firstMerged).join("\n"), /Solo open[\s\S]*Joined next/);
});
