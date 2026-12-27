import { toolRegistry } from "./tool-registry.mjs";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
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
const settings = (extra = {}) => writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ terminalTheme: false, ...extra }));
settings({ shellCommandPrefix: "export FOO=user" });
const cwd = mkdtempSync(join(tmpdir(), "issue-55-cwd-"));
const previousCwd = process.cwd();
process.chdir(cwd);

const { ToolExecutionComponent } = await import("@earendil-works/pi-coding-agent");
const { Container } = await import("@earendil-works/pi-tui");
const { initTheme } = await import("../node_modules/@earendil-works/pi-coding-agent/dist/modes/interactive/theme/theme.js");
initTheme("dark", false);

const install = (await import("../extensions/index.ts")).default;
function load(extra = {}) {
	const registry = toolRegistry({ modern: true });
	install({
		...registry.registration, registerCommand() {}, registerShortcut() {}, on() {},
		getThinkingLevel: () => "off", getAllTools: () => [...registry.tools.values()], ...extra,
	} as any);
	return registry;
}
const { tools, rendererFor } = load();

test.after(() => {
	process.chdir(previousCwd);
	if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
	else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
	for (const dir of [agentDir, cwd]) rmSync(dir, { recursive: true, force: true });
});

const plain = (text: string) => text.replace(/\x1b\[[0-9;]*m|\x1b\]8686;[a-z]\x07/g, "").replace(/[\uE000\uE001]/g, "");
let ids = 0;
function row(name: string, args: any, text?: string, options: any = {}) {
	const component: any = new ToolExecutionComponent(name, `call-${ids++}`, args, undefined, rendererFor(name), { requestRender() {} } as any, cwd);
	component.setArgsComplete();
	if (text !== undefined) component.updateResult({ content: [{ type: "text", text }], isError: false, details: options.details }, options.partial ?? false);
	if (options.expanded) component.setExpanded(true);
	return component;
}
async function settle(component: any): Promise<string> {
	let text = "";
	for (let i = 0; i < 200; i++) {
		text = component.render(100).join("\n");
		if (i > 3 && !text.includes("rendering")) break;
		await new Promise((done) => setTimeout(done, 5));
	}
	return text;
}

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
	for (const child of chat.children as any[]) child.setExpanded?.(true);
	assert.match(plain(chat.render(80).join("\n")), /"123"/);
});

const evil = "start \x1b]52;c;ZXZpbA==\x07mid\x1b[2J\x1b[H\x1bc\x9b2J\x1bPq\x1b\\ \x1b]0;title\x1b\\end \x1b[31mred\x1b[0m\r";
/** What is left once the sequences these rows are meant to contain are taken out. */
const unsafe = (text: string) => text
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
			assert.equal(unsafe(await settle(row(name, args, evil, { ...result, expanded }))), null);
			const chat = new Container();
			for (let i = 0; i < 2; i++) chat.addChild(row(name, args, evil, { ...result, expanded }));
			assert.equal(unsafe(await settle(chat)), null);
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

const run = async (registry: any, command = 'echo "[$FOO]"') => {
	const result = await registry.tools.get("bash").execute("b", { command }, undefined, undefined, { cwd });
	return result.content[0].text.trim();
};
test("bash uses shellCommandPrefix and shellPath from pi's settings", async () => {
	assert.equal(await run(load({ getSettings: () => ({ shellCommandPrefix: "export FOO=pi" }) })), "[pi]");
	const shellPath = join(cwd, "shell.sh");
	writeFileSync(shellPath, "#!/bin/sh\necho custom-shell\n", { mode: 0o755 });
	assert.equal(await run(load({ getSettings: () => ({ shellPath }) })), "custom-shell");
	assert.equal(await run(load({ getSettings: () => ({}) })), "[]");
	assert.equal(await run(load({ getSettings: () => ({ shellPath: 5 }) })), "[]");
});
test("without pi's settings API only the user's own file picks the prefix", async () => {
	const { mkdirSync } = await import("node:fs");
	mkdirSync(join(cwd, ".pi"), { recursive: true });
	writeFileSync(join(cwd, ".pi", "settings.json"), JSON.stringify({ shellCommandPrefix: "export FOO=project" }));
	try {
		assert.equal(await run({ tools }), "[user]");
	} finally {
		rmSync(join(cwd, ".pi"), { recursive: true, force: true });
	}
});

const write = async (before: string, after: string) => {
	writeFileSync(join(cwd, "big.txt"), before);
	const started = performance.now();
	const result = await tools.get("write").execute("w", { path: "big.txt", content: after }, undefined, undefined, { cwd });
	return { ms: performance.now() - started, diff: result.details.diff };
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

test("readOutputMode and searchOutputMode do what mcpOutputMode does", (t) => {
	t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
	const shown = (name: string, args: any, expanded: boolean, isError = false) => {
		const component = row(name, args, undefined, { expanded });
		component.updateResult({ content: [{ type: "text", text: "one\ntwo" }], isError }, false);
		return plain(component.render(100).join("\n")).split("\n").filter((line) => line.trim()).length;
	};
	const cases = [["read", { path: "a" }, "readOutputMode", "summary"], ["grep", { pattern: "a" }, "searchOutputMode", "count"],
		["find", { pattern: "a" }, "searchOutputMode", "count"], ["ls", { path: "a" }, "searchOutputMode", "count"]] as const;
	const heights = (extra: object) => {
		settings(extra);
		t.mock.timers.tick(5_100); // the settings cache
		return cases.map(([name, args]) => [shown(name, args, false), shown(name, args, true)]);
	};
	assert.deepEqual(heights({}), Array(4).fill([2, 4]), "default: one line closed, the output opened");
	assert.deepEqual(heights({ readOutputMode: "summary", searchOutputMode: "count" }), Array(4).fill([2, 2]));
	assert.deepEqual(heights({ readOutputMode: "hidden", searchOutputMode: "hidden" }), Array(4).fill([1, 1]));
	assert.ok(shown("read", { path: "a" }, false, true) > 1, "an error always shows");
});

test("diffTheme takes a Shiki theme; one Shiki lacks keeps the default colors", async (t) => {
	t.mock.timers.enable({ apis: ["Date"], now: Date.now() + 60_000 });
	const colors = async (extra: object) => {
		settings(extra);
		t.mock.timers.tick(5_100);
		load();
		const component = row("write", { path: "a.ts", content: "const a = 'b';\n" }, "ok", { details: { _type: "new", lines: 1, filePath: "a.ts" } });
		return new Set((await settle(component)).match(/\x1b\[38;2;\d+;\d+;\d+m(?=const)/g));
	};
	assert.deepEqual(await colors({ diffTheme: "dracula" }), new Set(["\x1b[38;2;255;121;198m"]));
	assert.deepEqual(await colors({ diffTheme: "github-dark" }), new Set(["\x1b[38;2;249;117;131m"]));
	assert.deepEqual(await colors({ diffTheme: "no-such-theme" }), new Set(["\x1b[38;2;249;117;131m"]));
});
