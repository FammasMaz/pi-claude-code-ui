import { settled } from "./settled.mjs";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { register } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import "./ts-resolve-loader.mjs";
register("./ts-resolve-loader.mjs", import.meta.url);

// Issue #55: bugs reported by @Jerry2003sky against 1.0.118.
process.env.COLORTERM = "truecolor";
const agentDir = mkdtempSync(join(tmpdir(), "issue-55-"));
const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
process.env.PI_CODING_AGENT_DIR = agentDir;
const previousFoo = process.env.FOO;
delete process.env.FOO;
const settings = (extra = {}) => writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ terminalTheme: false, ...extra }));
settings({ shellCommandPrefix: "export FOO=user" });
const cwd = mkdtempSync(join(tmpdir(), "issue-55-cwd-"));
const previousCwd = process.cwd();
process.chdir(cwd);

const { createAgentSession, DefaultResourceLoader, SessionManager, SettingsManager, ToolExecutionComponent } = await import("@earendil-works/pi-coding-agent");
const { Container } = await import("@earendil-works/pi-tui");
const { initTheme } = await import("../node_modules/@earendil-works/pi-coding-agent/dist/modes/interactive/theme/theme.js");
initTheme("dark", false);

const install = (await import("../extensions/index.ts")).default;
const disposals: Array<() => unknown> = [];
/** Pi runs the tools and reads the settings, so each load is a session of its own, with the extension or without. */
async function load({ piSettings = undefined as any, trusted = false, extension = true } = {}) {
	const settingsManager = piSettings ? SettingsManager.inMemory(piSettings) : SettingsManager.create(cwd, agentDir, { projectTrusted: trusted });
	const resourceLoader = new DefaultResourceLoader({ cwd, agentDir, settingsManager, noExtensions: true, noSkills: true, noThemes: true,
		noContextFiles: true, noPromptTemplates: true, extensionFactories: extension ? [install] : [] });
	await resourceLoader.reload();
	assert.deepEqual(resourceLoader.getExtensions().errors, []);
	const { session } = await createAgentSession({ cwd, agentDir, resourceLoader, settingsManager, sessionManager: SessionManager.inMemory(cwd) });
	disposals.push(() => session.dispose());
	const ui = Object.assign(new Container(), { terminal: {}, requestRender() {} }) as any;
	await session.bindExtensions({ mode: "tui", onError: ({ error }: any) => { throw new Error(error); }, uiContext: {
		notify() {}, setWidget() {}, getEditorComponent: () => () => ({ render: () => [] }), setEditorComponent: (factory: any) => factory(ui, {}, {}),
	} as any });
	const runner = session.extensionRunner;
	assert.equal(!!runner.resolveToolRenderers("bash", () => undefined)?.renderCall, extension);
	session.agent.state.messages = [{ role: "assistant", content: [{ type: "toolCall", id: "parent", name: "codemode", arguments: {} }], timestamp: 1 }] as any;
	return {
		ui, rendererFor: (name: string) => runner.resolveToolRenderers(name, () => session.getToolDefinition(name)),
		execute: (name: string, args: object) => (runner as any).createToolContext("parent", undefined).executeTool(name, args),
	};
}
const main = await load();

test.after(async () => {
	for (const dispose of disposals) await dispose();
	process.chdir(previousCwd);
	if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
	else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
	if (previousFoo !== undefined) process.env.FOO = previousFoo;
	for (const dir of [agentDir, cwd]) rmSync(dir, { recursive: true, force: true });
});

const plain = (text: string) => text.replace(/\x1b\[[0-9;]*m|\x1b\]8686;[a-z]\x07/g, "").replace(/[\uE000\uE001]/g, "");
let ids = 0;
function row(name: string, args: any, text?: string, options: any = {}, { rendererFor, ui } = main) {
	const component: any = new ToolExecutionComponent(name, `call-${ids++}`, args, undefined, rendererFor(name), ui, cwd);
	component.setArgsComplete();
	if (text !== undefined) component.updateResult({ content: [{ type: "text", text }], isError: false, details: options.details }, options.partial ?? false);
	if (options.expanded) component.setExpanded(true);
	return component;
}
const settle = async (component: any): Promise<string> => (await settled(component, 100)).join("\n");

const odd = [123, 0, true, ["a"], { a: 1 }, null];
for (const [name, key] of [["read", "path"], ["ls", "path"], ["grep", "pattern"], ["grep", "path"], ["find", "pattern"], ["find", "path"], ["bash", "command"], ["edit", "path"], ["write", "path"], ["write", "content"], ["codemode", "code"], ["apply_patch", "patchText"], ["mcp__docs__search", "query"], ["subagent", "agent"], ["todo", "action"]]) {
	test(`${name} rows draw when ${key} is not text, alone and grouped`, () => {
		for (const value of odd) for (const expanded of [false, true]) for (const count of [1, 2]) {
			const chat = new Container();
			for (let i = 0; i < count; i++) chat.addChild(row(name, { path: "a.txt", [key]: value }, "ok", { expanded }));
			assert.ok(chat.render(80).some((line) => plain(line).trim()));
		}
	});
}

test("a number searched for is shown in the group", () => {
	const chat = new Container();
	for (let i = 0; i < 2; i++) chat.addChild(row("grep", { pattern: 123 }, "a.txt:1: 123"));
	assert.equal(chat.children.length, 1);
	for (const child of chat.children as any[]) child.setExpanded?.(true);
	assert.match(plain(chat.render(80).join("\n")), /"123"/);
});

const evil = "start \x1b]52;c;ZXZpbA==\x07mid\x1b[2J\x1b[H\x1bc\x9b2J\x1bPq\x1b\\ \x1b]0;title\x1b\\end \x1b[31mred\x1b[0m\r";
/** A diff shows control characters as symbols: one that left them out would not show an edit that adds them. */
const symbols = "␛]52;c;ZXZpbA==␇";
const isDiff = (name: string) => ["write", "edit", "apply_patch"].includes(name);
/** What is left once the sequences these rows are meant to contain are taken out. */
const unsafe = (text: string, diff: boolean) => (diff ? text.replaceAll(symbols, "") : text)
	.replace(/\x1b\[[0-9;:]*m|\x1b\]8686;[a-z]\x07|\x1b\]133;[A-Z][^\x07]*\x07|\x1b\]8;[^\x07\x1b]*(?:\x07|\x1b\\)/g, "")
	.match(/[\x00-\x09\x0b-\x1f\x7f-\x9f]|52;c;/g);
for (const [name, args, details] of [
	["read", { path: evil }], ["bash", { command: `echo ${evil}` }], ["bash", { command: "ls" }], ["grep", { pattern: evil, path: evil }],
	["find", { pattern: evil, path: evil }], ["ls", { path: evil }], ["mcp__docs__search", { query: evil }], ["custom", { query: evil }],
	["codemode", { code: evil }], ["write", { path: "new.txt", content: evil }, { _type: "new", lines: 1, filePath: "new.txt" }],
	["write", { path: evil, content: evil }, { _type: "diff", summary: "+1", diff: { lines: [{ type: "add", oldNum: null, newNum: 1, content: evil }], added: 1, removed: 0, chars: 9 } }],
	["edit", { path: evil, edits: [{ oldText: "a", newText: evil }] }],
	["bash", { command: `cat > a.txt <<'E'\n${evil}\nE` }],
	["apply_patch", { patchText: `*** Begin Patch\n*** Add File: a.txt\n+${evil}\n*** End Patch` }],
] as any[]) {
	test(`${name} rows send no control sequence from ${JSON.stringify(args).slice(0, 40)} to the terminal`, async () => {
		const result = { details };
		for (const expanded of [false, true]) {
			const alone = await settle(row(name, args, evil, { ...result, expanded }));
			assert.equal(unsafe(alone, isDiff(name)), null);
			assert.equal(alone.includes(symbols), isDiff(name));
			// Not in the title above it.
			assert.ok(!alone.split("\n").find((line) => plain(line).trim())!.includes(symbols));
			const chat = new Container();
			for (let i = 0; i < 2; i++) chat.addChild(row(name, args, evil, { ...result, expanded }));
			assert.equal(unsafe(await settle(chat), isDiff(name)), null);
		}
	});
}

test("cleaning keeps text and colors, and leaves the stored result alone", async () => {
	const component = row("read", { path: "a.txt" }, evil, { expanded: true });
	const text = component.render(100).join("\n");
	assert.match(plain(text), /start mid end red/);
	assert.ok(text.includes("\x1b[31mred"));
	assert.equal(component.result.content[0].text, evil);
});

const run = async (session: Awaited<ReturnType<typeof load>>, command = 'echo "[$FOO]"') => {
	const { result, isError } = await session.execute("bash", { command });
	assert.ok(!isError);
	return result.content[0].text.trim();
};
test("bash uses shellCommandPrefix and shellPath from pi's settings", async () => {
	const shellPath = join(cwd, "shell.sh");
	writeFileSync(shellPath, "#!/bin/sh\necho custom-shell\n", { mode: 0o755 });
	const shown = [];
	for (const extension of [false, true]) {
		assert.equal(await run(await load({ extension, piSettings: { shellCommandPrefix: "export FOO=pi" } })), "[pi]");
		assert.equal(await run(await load({ extension, piSettings: { shellPath } })), "custom-shell");
		assert.equal(await run(await load({ extension, piSettings: {} })), "[]");
		// Not text: up to 1.11.0 pi itself does not start with it, and the extension changes nothing about that.
		shown.push(await load({ extension, piSettings: { shellPath: 5 } }).then(run, (error) => `${error.name}: ${error.message}`));
	}
	assert.equal(shown[0], shown[1]);
	assert.match(shown[0], /^(TypeError: .*|\[\])$/);
});
test("only the user's own file picks the prefix, unless the project is trusted", async () => {
	const { mkdirSync } = await import("node:fs");
	mkdirSync(join(cwd, ".pi"), { recursive: true });
	writeFileSync(join(cwd, ".pi", "settings.json"), JSON.stringify({ shellCommandPrefix: "export FOO=project" }));
	try {
		for (const extension of [false, true]) {
			assert.equal(await run(await load({ extension })), "[user]");
			assert.equal(await run(await load({ extension, trusted: true })), "[project]");
		}
	} finally {
		rmSync(join(cwd, ".pi"), { recursive: true, force: true });
	}
});

const write = async (before: string, after: string) => {
	writeFileSync(join(cwd, "big.txt"), before);
	const started = performance.now();
	const { result, isError } = await main.execute("write", { path: "big.txt", content: after });
	const ms = performance.now() - started;
	assert.ok(!isError);
	assert.equal(readFileSync(join(cwd, "big.txt"), "utf8"), after);
	return { ms, diff: result.details.diff };
};
const numbered = (count: number, line: (i: number) => string) => Array.from({ length: count }, (_, i) => line(i)).join("\n") + "\n";
test("replacing a 20,000 line file does not hold up pi", async () => {
	const { ms, diff } = await write(numbered(20_000, (i) => `old ${i}`), numbered(20_000, (i) => `new ${i}`));
	assert.deepEqual([diff.added, diff.removed], [20_000, 20_000]);
	assert.ok(ms < 4_000, `took ${Math.round(ms)} ms`); // 72 s before the fix
});
test("a large rewrite keeps the lines both versions have", async () => {
	const same = (i: number) => i % 100 === 0;
	const { diff } = await write(numbered(10_000, (i) => (same(i) ? `same ${i}` : `old ${i}`)), numbered(10_000, (i) => (same(i) ? `same ${i}` : `new ${i}`)));
	assert.deepEqual([diff.added, diff.removed], [9_900, 9_900]);
	const context = diff.lines.filter((line: any) => line.type === "ctx");
	assert.ok(context.length > 0 && context.every((line: any) => line.content.startsWith("same ") && line.oldNum === line.newNum));
});
test("a large rewrite far apart folds the unchanged lines between", async () => {
	const { diff } = await write(
		numbered(3_000, (i) => `old ${i}`) + numbered(100, (i) => `same ${i}`) + numbered(3_000, (i) => `was ${i}`),
		numbered(3_000, (i) => `new ${i}`) + numbered(100, (i) => `same ${i}`) + numbered(3_000, (i) => `now ${i}`),
	);
	assert.deepEqual([diff.added, diff.removed], [6_000, 6_000]);
	assert.deepEqual(diff.lines.filter((line: any) => line.type === "sep").map((line: any) => line.newNum), [94]);
	assert.equal(diff.lines.filter((line: any) => line.type === "ctx").length, 6);
	assert.deepEqual(diff.lines.at(-1), { type: "add", oldNum: null, newNum: 6_100, content: "now 2999" });
});
test("a large file in reverse order still gets a diff at once", async () => {
	const { ms, diff } = await write(numbered(10_000, (i) => `line ${i}`), numbered(10_000, (i) => `line ${9_999 - i}`));
	assert.ok(diff.added > 0 && diff.added === diff.removed);
	assert.ok(ms < 4_000, `took ${Math.round(ms)} ms`); // 10 s before the fix
});

test("a running Codemode row keeps its height between two calls", () => {
	const component = row("codemode", { code: "await tools.read({ path: 'a' })" });
	const height = (calls: any[]) => {
		component.updateResult({ content: [{ type: "text", text: "" }], isError: false, details: { calls } }, true);
		return component.render(100).filter((line: string) => plain(line).trim()).length;
	};
	const done = { name: "read", args: { path: "a" }, status: "done" };
	assert.deepEqual([height([{ ...done, status: "running" }]), height([done]), height([done, { ...done, status: "running" }])], [2, 2, 2]);
});

test("readOutputMode and searchOutputMode do what mcpOutputMode does", async () => {
	let session = main;
	const shown = (name: string, args: any, expanded: boolean, isError = false) => {
		const component = row(name, args, undefined, { expanded }, session);
		component.updateResult({ content: [{ type: "text", text: "one\ntwo" }], isError }, false);
		return plain(component.render(100).join("\n")).split("\n").filter((line) => line.trim()).length;
	};
	const cases = [["read", { path: "a" }, "readOutputMode", "summary"], ["grep", { pattern: "a" }, "searchOutputMode", "count"],
		["find", { pattern: "a" }, "searchOutputMode", "count"], ["ls", { path: "a" }, "searchOutputMode", "count"]] as const;
	const heights = async (extra: object) => {
		settings(extra);
		session = await load();
		return cases.map(([name, args]) => [shown(name, args, false), shown(name, args, true)]);
	};
	assert.deepEqual(await heights({}), Array(4).fill([2, 4]), "default: one line closed, the output opened");
	assert.deepEqual(await heights({ readOutputMode: "summary", searchOutputMode: "count" }), Array(4).fill([2, 2]));
	assert.deepEqual(await heights({ readOutputMode: "hidden", searchOutputMode: "hidden", mcpOutputMode: "hidden" }), Array(4).fill([1, 1]));
	assert.ok(shown("read", { path: "a" }, false, true) > 1, "a read error always shows");
	assert.ok(shown("mcp__srv__list", {}, false, true) > 1, "an MCP error always shows");
});

test("diffTheme takes a Shiki theme; one Shiki lacks keeps the default colors", async () => {
	const colors = async (extra: object) => {
		settings(extra);
		const component = row("write", { path: "a.ts", content: "const a = 'b';\n" }, "ok", { details: { _type: "new", lines: 1, filePath: "a.ts" } }, await load());
		return new Set((await settle(component)).match(/\x1b\[38;2;\d+;\d+;\d+m(?=const)/g));
	};
	assert.deepEqual(await colors({ diffTheme: "dracula" }), new Set(["\x1b[38;2;255;121;198m"]));
	assert.deepEqual(await colors({ diffTheme: "github-dark" }), new Set(["\x1b[38;2;249;117;131m"]));
	assert.deepEqual(await colors({ diffTheme: "no-such-theme" }), new Set(["\x1b[38;2;249;117;131m"]));
});
