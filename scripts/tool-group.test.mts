import { hostApi, rowRenderers, startToolSession } from "./host-api.mjs";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { register } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import "./ts-resolve-loader.mjs";
register("./ts-resolve-loader.mjs", import.meta.url);

// A call in a group tells the same as in a row of its own: its status, its light and all of its output.
process.env.COLORTERM = "truecolor";
const agentDir = mkdtempSync(join(tmpdir(), "tool-group-"));
const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
process.env.PI_CODING_AGENT_DIR = agentDir;
const { ToolExecutionComponent } = await import("@earendil-works/pi-coding-agent");
const { Container } = await import("@earendil-works/pi-tui");
const themes = await import("../node_modules/@earendil-works/pi-coding-agent/dist/modes/interactive/theme/theme.js");
themes.initTheme("dark", false);
const handlers = new Map<string, any[]>();
(await import("../extensions/index.ts")).default({
	...hostApi, registerCommand() {}, registerShortcut() {}, getThinkingLevel: () => "off",
	on(name: string, callback: any) { handlers.set(name, [...(handlers.get(name) ?? []), callback]); },
} as any);

test.after(() => {
	if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
	else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
	rmSync(agentDir, { recursive: true, force: true });
});

const plain = (lines: string[]) => lines.map((line) => line.replace(/\x1b\[[0-9;]*m|\x1b\][^\x07]*\x07/g, "").trimEnd());

/** Starts a session and an agent run. `chat` puts rows into a chat, which groups them. */
async function session(t: test.TestContext, settings = {}) {
	writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ terminalTheme: false, ...settings }));
	const ui = Object.assign(new Container(), { terminal: {}, requestRender() {} });
	const sessionManager = {};
	t.after(await startToolSession(handlers, ui, sessionManager));
	const fire = async (event: string) => {
		for (const handler of handlers.get(event) ?? []) await handler({}, { sessionManager, hasUI: true, ui });
	};
	const chat = (...rows: any[]) => {
		const container = new Container();
		ui.addChild(container);
		for (const row of rows) container.addChild(row);
		return container.children as any[];
	};
	const call = (name: string, args: any, result?: any) => {
		const row = new ToolExecutionComponent(name, `${name}-${Math.random()}`, args, { showImages: false }, rowRenderers(name), ui as any, agentDir) as any;
		row.setArgsComplete();
		if (result) row.updateResult({ isError: false, ...typeof result === "string" ? { content: [{ type: "text", text: result }] } : result }, false);
		return row;
	};
	return { chat, call, fire };
}

for (const toolBackground of ["transparent", "outlines", "default"]) {
	test(`an open group shows every line of its calls (${toolBackground})`, async (t) => {
		const { chat, call } = await session(t, { toolBackground });
		const text = "left\n\n───\n│ x │\nright";
		const own = call("read", { path: "a.ts" }, text);
		chat(own);
		own.setExpanded(true);
		const body = (lines: string[]) => lines.slice(lines.findIndex((line) => line.endsWith("left")), lines.findIndex((line) => line.endsWith("right")) + 1)
			.map((line) => line.replace(/^ {3}│?\s*/, "").trim());
		const [group] = chat(call("read", { path: "a.ts" }, text), call("read", { path: "b.ts" }, "z"));
		group.setExpanded(true);
		const drawn = plain(group.render(80));
		assert.deepEqual(body(drawn), text.split("\n"));
		assert.deepEqual(body(plain(own.render(80))), text.split("\n"));
		assert.doesNotMatch(drawn.join("\n"), /─{9}/, "the rules around a row stay out of the group");
	});
}

test("a dot at the start of a name is not taken for the light of the row", async (t) => {
	const { chat, call } = await session(t);
	const [group] = chat(call("read", { path: "● a.txt" }, "x"), call("read", { path: "• b.txt" }, "x"));
	group.setExpanded(true);
	const drawn = plain(group.render(80)).join("\n");
	assert.match(drawn, /├ ● ● a\.txt\n/);
	assert.match(drawn, /└ ● • b\.txt\n/);
});

test("a call without a summary keeps its name and a line of its own", async (t) => {
	const { chat, call } = await session(t);
	const [group] = chat(call("read", {}, "x"), call("read", { path: "b.ts" }, "x"));
	group.setExpanded(true);
	assert.deepEqual(plain(group.render(80)).slice(2, 4), ["   ├ ● Read", "   │   └ 1 line loaded"]);
});

test("a call that has not begun does not count as done", async (t) => {
	const { chat, call } = await session(t);
	const rows = [1, 11].map((offset) => call("read", { path: "a.ts", offset }));
	const [group] = chat(...rows);
	const dim = themes.theme.getFgAnsi("dim");
	assert.ok(group.render(80)[0].includes(`${dim}\x1b[1m●`), "the dim light of a call that waits");
	rows[0].markExecutionStarted();
	assert.match(plain(group.render(80))[0], /Read a\.ts ×2 • 1 running \(/);
	rows[0].updateResult({ content: [{ type: "text", text: "x" }], isError: false }, false);
	rows[1].markExecutionStarted();
	assert.match(plain(group.render(80))[0], /×2 • 1 running • 1 done \(/);
	rows[1].updateResult({ content: [{ type: "text", text: "x" }], isError: false }, false);
	assert.match(plain(group.render(80))[0], /×2 \(/);
	assert.ok(group.render(80)[0].includes(`${themes.theme.getFgAnsi("success")}\x1b[1m●`));
});

test("a group whose calls wait does not say that they are done", async (t) => {
	const { chat, call } = await session(t);
	const rows = ["ls", "pwd"].map((command) => call("bash", { command }));
	const [group] = chat(...rows), title = () => plain(group.render(80)).find(Boolean)!;
	assert.match(title(), /Running 2 shell commands/);
	rows[0].updateResult({ content: [{ type: "text", text: "x" }], isError: false }, false);
	assert.match(title(), /Running 2 shell commands/);
	rows[1].updateResult({ content: [{ type: "text", text: "x" }], isError: false }, false);
	assert.match(title(), /Ran 2 shell commands/);
});

test("in an open group only the calls blink that would blink on their own", async (t) => {
	const { chat, call } = await session(t);
	const rows = Array.from({ length: 6 }, (_, i) => call("read", { path: `${i}.ts` }));
	const [group] = chat(...rows);
	for (const row of rows) row.markExecutionStarted();
	group.setExpanded(true);
	const rendered = group.render(80).filter((line: string) => /[├└]/.test(line));
	const greenDot = `${themes.theme.getFgAnsi("success")}\x1b[1m●`;
	const dimDot = `${themes.theme.getFgAnsi("dim")}\x1b[1m●`;
	assert.deepEqual(rendered.map((line: string) => line.includes(greenDot)), [false, true, true, true, true, true]);
	assert.ok(rendered[0].includes(dimDot), "non-blinking running call keeps a steady muted dot");
});

test("historical calls without a result do not turn idle when a later run starts", async (t) => {
	const { chat, call, fire } = await session(t);
	await fire("agent_end");
	const stale = call("read", { path: "old.ts" });
	const [group] = chat(stale, call("read", { path: "done.ts" }, "x"));
	stale.render(80);
	assert.match(plain(group.render(80)).find(Boolean)!, /Read 2 files/);
	await fire("agent_start");
	assert.match(plain(group.render(80)).find(Boolean)!, /Read 2 files/);
});

test("narrow expanded groups do not duplicate the tool name or status dot", async (t) => {
	const { chat, call } = await session(t);
	const [group] = chat(call("read", { path: "a.ts" }, "hi"), call("bash", { command: "echo ok" }, "ok"));
	group.setExpanded(true);
	for (const w of [14, 15, 16]) {
		const lines = plain(group.render(w));
		assert.doesNotMatch(lines.join("\n"), /├ ● Read\s+│ Read/, `width ${w}`);
		assert.doesNotMatch(lines.join("\n"), /└ ● ●/, `width ${w}`);
	}
});

test("a group counts an agent as failed when its row does", async (t) => {
	const { chat, call } = await session(t);
	for (const [status, failed] of [["failed", true], ["error", true], ["completed", false], ["stopped", false]] as const) {
		const result = { content: [{ type: "text", text: "x" }], details: { status, error: "one\ntwo" } };
		const agent = call("Agent", { description: "Look" }, result);
		const [group] = chat(call("read", { path: "a.ts" }, "x"), agent);
		assert.equal(agent.rendererState._toolStatus, failed ? "error" : "success", status);
		assert.equal(/· 1 failed/.test(plain(group.render(80)).join("\n")), failed, status);
		if (!failed) continue;
		const red = themes.theme.getFgAnsi("error");
		const lines: string[] = agent.render(80).filter((line: string) => /one|two/.test(line));
		assert.ok(lines.length === 2 && lines.every((line) => line.includes(red)), "each line of the error is red");
	}
});

test("a row's own light is red when only its details tell that the call failed", async (t) => {
	const { chat, call } = await session(t);
	const light = (name: string, args: any, details: any) => {
		const row = call(name, args, { content: [{ type: "text", text: "x" }], details });
		chat(row);
		const lines: string[] = row.render(80).filter((line: string) => line.includes("●"));
		for (const line of lines.slice(1)) assert.match(line, /●(?:\x1b\[[\d;]*m)*\x1b\[22m/, "what follows a dot is not bold");
		return ["success", "error"].find((color) => lines[0].includes(`${themes.theme.getFgAnsi(color)}\x1b[1m●`));
	};
	const agent = (exitCode: number) => ({ mode: "single", results: [{ agent: "a", exitCode }] });
	assert.equal(light("subagent", { agent: "a", task: "x" }, agent(0)), "success");
	assert.equal(light("subagent", { agent: "a", task: "x" }, agent(1)), "error");
	assert.equal(light("todo", { action: "update", id: 9 }, { error: "#9 not found" }), "error");
	assert.equal(light("ask_user_question", { questions: [] }, { error: "no_ui" }), "error");
});

test("a file with a name that every object of JavaScript has gets the icon of any other file", async (t) => {
	const { chat, call } = await session(t);
	const drawn = ["constructor", "a.constructor", "plain"].map((name) => {
		const row = call("find", { pattern: "*" }, name);
		chat(row);
		row.setExpanded(true);
		return row.render(80).join("\n").replaceAll(name, "NAME").trimEnd();
	});
	assert.match(drawn[2], /\uf15b/);
	assert.deepEqual(drawn.slice(0, 2), [drawn[2], drawn[2]]);
});
