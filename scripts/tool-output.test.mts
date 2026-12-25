import { hostApi, rowRenderers } from "./host-api.mjs";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { register } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import "./ts-resolve-loader.mjs";
register("./ts-resolve-loader.mjs", import.meta.url);

process.env.COLORTERM = "truecolor";
const agentDir = mkdtempSync(join(tmpdir(), "tool-output-"));
const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
process.env.PI_CODING_AGENT_DIR = agentDir;
writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ terminalTheme: false, liveToolPreview: true }));
test.after(() => {
	if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
	else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
	rmSync(agentDir, { recursive: true, force: true });
});

const { ToolExecutionComponent } = await import("@earendil-works/pi-coding-agent");
(await import("../node_modules/@earendil-works/pi-coding-agent/dist/modes/interactive/theme/theme.js")).initTheme("dark", false);
const { countMatches, parseListOutput, parseReadOutput } = await import("../extensions/presentation/tools/tool-output.ts");
const { describeWrite } = await import("../extensions/presentation/tools/write.ts");
const { COPY_MARK_PREFIX, removeCopySkipped } = await import("../extensions/presentation/ansi.ts");
(await import("../extensions/index.ts")).default({
	...hostApi, registerTool() {}, registerCommand() {}, registerShortcut() {}, on() {}, getThinkingLevel: () => "off", getAllTools: () => [],
} as any);

const ui = { terminal: {}, requestRender() {} } as any;
const plain = (row: any) => row.render(100).join("\n").replace(/\x1b(?:\[[0-9;]*m|\][^\x07]*\x07)/g, "");
function finished(name: string, args: any, text: string, details?: any, { expanded = false, isError = false } = {}) {
	const row = new ToolExecutionComponent(name, `${name}-${Math.random()}`, args, { showImages: false }, rowRenderers(name), ui, agentDir) as any;
	row.setArgsComplete();
	row.setExpanded(expanded);
	row.updateResult({ content: [{ type: "text", text }], details, isError }, false);
	return row;
}

test("read counts file lines, not Pi's notice", () => {
	const notice = "[Showing lines 1-2 of 9. Use offset=3 to continue.]";
	assert.deepEqual(parseReadOutput(`a\nb\n\n${notice}`, {}, { truncation: { truncated: true } }), { lines: ["a", "b"], notice, limited: true });
	assert.equal(parseReadOutput("a\n\n[7 more lines in file. Use offset=2 to continue.]", { limit: 1 }, undefined).lines.length, 1);
	// A file may contain that very line.
	assert.deepEqual(parseReadOutput(`a\n\n${notice}`, {}, undefined).lines, ["a", "", notice]);
	assert.equal(parseReadOutput("a\nb\n", {}, undefined).lines.length, 2);
	assert.equal(parseReadOutput("", {}, undefined).lines.length, 0);
	const long = "[Line 1 is 80.0KB, exceeds 50.0KB limit. Use bash: head]";
	assert.deepEqual(parseReadOutput(long, {}, { truncation: { truncated: true, firstLineExceedsLimit: true } }), { lines: [], notice: long, limited: true });
});

test("only real matches are counted", () => {
	assert.equal(countMatches(["a.ts-1- before", "a.ts:2: hit", "a.ts-3- x:9: y", "b-1.ts:4: "]), 2);
	assert.equal(countMatches(["a.ts:2: hit", "b.ts"]), undefined);
	const notice = "[1 matches limit reached. Use limit=2 for more, or refine pattern]";
	assert.deepEqual(parseListOutput(`a.ts:2: hit\n\n${notice}`, { matchLimitReached: 1 }), { lines: ["a.ts:2: hit"], notice, limited: true });

	assert.match(plain(finished("grep", { pattern: "x" }, "a.ts-1- before\na.ts:2: hit")), /└ 1 match \(/);
	assert.match(plain(finished("grep", { pattern: "x" }, "a.ts\nb.ts")), /2 lines returned/);
	assert.match(plain(finished("grep", { pattern: "x" }, "No matches found")), /no matches/);
	assert.match(plain(finished("find", { pattern: "x" }, "No files found matching pattern")), /no files found/);
	assert.match(plain(finished("ls", {}, "(empty directory)")), /empty directory/);
	for (const name of ["grep", "find", "ls"]) {
		const failed = plain(finished(name, { pattern: "x" }, "Path not found: /gone", undefined, { isError: true }));
		assert.match(failed, /Path not found/, name);
		assert.doesNotMatch(failed, /1 (match|file|entry)/, name);
	}
	assert.match(plain(finished("grep", { pattern: "x" }, `a.ts:2: hit\n\n${notice}`, { matchLimitReached: 1 }, { expanded: true })), /1 match \(truncated\)[\s\S]*a\.ts:2: hit[\s\S]*limit reached/);
});

test("a skill read is one line until it is opened", () => {
	const args = { path: "skills/review/SKILL.md" };
	const closed = plain(finished("read", args, "---\nname: review\n---\nBody"));
	assert.match(closed, /\[skill\] review/);
	assert.doesNotMatch(closed, /name:|loaded/);
	assert.match(plain(finished("read", args, "---\nname: review\n---\nBody", undefined, { expanded: true })), /4 lines loaded[\s\S]*Body/);
	assert.match(plain(finished("read", args, "ENOENT", undefined, { isError: true })), /ENOENT/);
});

test("a codemode row tells its nested calls' time, errors and cost", () => {
	const args = { code: "// @options: {}\nconst r = await tools.grep({ pattern: 'x' });\nreturn r" };
	const content = [{ type: "text", text: "Script completed\nWall time 0.3 seconds\nOutput:\n" }, { type: "text", text: "found it" }];
	const calls = [
		{ id: "1", name: "grep", args: '{"pattern":"x"}', status: "ok", durationMs: 14 },
		{ id: "2", name: "read", args: '{"path":"gone"}', status: "error", durationMs: 1200, error: "ENOENT: gone" },
		{ id: "3", name: "models.classify", args: "{}", status: "ok", durationMs: 95_000, cost: 0.0004 },
	];
	const row = new ToolExecutionComponent("codemode", "code", args, {}, rowRenderers("codemode"), ui, agentDir) as any;
	row.setArgsComplete();
	row.updateResult({ content: [], details: { calls: [{ ...calls[0], status: "running", durationMs: undefined }] } }, true);
	assert.match(plain(row), /Codemode const r = await[\s\S]*… Grep "x"/);
	row.updateResult({ content, details: { calls }, isError: false }, false);
	const closed = plain(row);
	assert.match(closed, /└ Searched 1 pattern, read 1 file, called models\.classify · 1 failed · \$0\.00040 \(ctrl\+o to\s+toggle\)\s*$/);
	assert.doesNotMatch(closed, /ENOENT|Wall time|found it/);
	row.setExpanded(true);
	const open = plain(row);
	for (const part of ["return r", "✓ Grep \"x\"", "14ms", "✗ Read gone", "1.2s", "1m 35s", "ENOENT: gone", "found it"]) assert.ok(open.includes(part), `${part}\n${open}`);
	row.setExpanded(false);
	row.updateResult({ content: [content[0], { type: "text", text: "Script error:\nTypeError: no\n\nNo tool calls were made." }], details: { calls: [] }, isError: true }, false);
	assert.match(plain(row), /└ TypeError: no \+2 lines/);
	// Not a script's output: nothing in it is a label.
	row.setExpanded(true);
	row.updateResult({ content: [{ type: "text", text: "==> text 1/2 <==\n<console_output>" }], details: {}, isError: true }, false);
	assert.match(plain(row), /==> text 1\/2 <==\s+<console_output>/);
	row.setExpanded(false);
	// Cut in the middle of a long error, or refused before it ran.
	row.updateResult({ content: [{ type: "text", text: "Script failed\nWall time 0.3 seconds\nOutput:\n" }, { type: "text", text: "half a line" }], details: { calls: [] }, isError: true }, false);
	assert.match(plain(row), /└ Failed \(/);
	row.updateResult({ content: [{ type: "text", text: "Invalid @options" }], details: {}, isError: true }, false);
	assert.match(plain(row), /└ Invalid @options/);
	// What Pi adds for the model.
	row.updateResult({ content: [content[0], { type: "text", text: "==> text 1/2 <==\n  one\n==> text 2/2 <==\n\n  two\n<console_output>\nlogged\n</console_output>" }], details: { calls: [] }, isError: false }, false);
	assert.match(plain(row), /└ one \+2 lines/);
	row.setExpanded(true);
	assert.match(plain(row).replace(/ +$/gm, ""), /└   one\n\n +two\n +logged\s*$/);
	assert.doesNotMatch(plain(row), /==>|console_output/);
	row.setExpanded(false);
	// Whatever a script or an old session left there.
	row.updateResult({ content: [content[0], { type: "text", text: "[Image saved to /tmp/a.png (image/png, 1KB)]\n\x1b[2J\x1b]0;title\x07shown" }], details: { calls: [{ name: "read", args: '{"path":5}', status: "cancelled" }, { name: "bash", args: '{"command":"cut' }, {}, null] }, isError: false }, false);
	assert.match(plain(row), /Read 1 file, ran 1 shell command · 1 cancelled \(/);
	row.setExpanded(true);
	assert.match(plain(row), /⊘ Read 5\s+… Bash \{"command":"cut/);
	assert.doesNotMatch(row.render(100).join("\n"), /\x1b\[2J|title/);
});

test("a single line that fits is shown without opening the row", () => {
	const tool = (text: string, options = {}) => plain(finished("their_tool", {}, text, undefined, options)).replace(/ +$/gm, "").trim();
	for (const text of ["x".repeat(99), "x".repeat(100), "字".repeat(50)]) {
		const shown = tool(text).replace(/\n\s+/g, "");
		assert.ok(shown.endsWith(`└ ${text}`), shown);
	}
	for (const text of ["x".repeat(101), "字".repeat(51)]) assert.match(tool(text), /└ 1 line returned \(/);
	assert.match(tool("a\nb"), /└ 2 lines returned \(/);
	assert.match(tool("\x1b[2Jsaved\x1b]0;title\x07"), /└ saved$/);
	assert.match(tool("no such thing", { isError: true }), /└ no such thing/);
	assert.match(plain(finished("web_search", { query: "a" }, "one", { queryCount: 1, successfulQueries: 1, totalResults: 4 })), /└ 4 sources \(/);
});

test("a closed preview takes one row for each line, however long the lines are", () => {
	const long = "word ".repeat(400).trim(), rows = (row: any) => plain(row).split("\n").map((line) => line.trim()).filter(Boolean);
	const json = finished("mcp__srv__list", {}, long);
	assert.equal(rows(json).length, 2);
	assert.match(rows(json)[1], /^└ word word .*…$/);
	json.setExpanded(true);
	assert.ok(rows(json).length > 20);
	const text = `${Array(12).fill(long).join("\n")}\n`;
	for (const row of [finished("mcp__srv__list", {}, text), finished("read", { path: "a.md" }, text)]) {
		assert.equal(rows(row).length, 11);
		assert.match(rows(row).at(-1)!, /^\.\.\. \(4 more lines/);
	}
});

test("a failed tool tells why once, and in full when it is opened", () => {
	const args = { path: "a.ts", content: "a", patchText: "*** Begin Patch\n*** Delete File: a.ts\n*** End Patch" };
	for (const name of ["their_tool", "mcp__server__tool", "TaskList", "apply_patch", "write", "edit"]) {
		const failed = (text: string, expanded: boolean) => plain(finished(name, args, text, undefined, { isError: true, expanded })).replace(/ +$/gm, "").trimEnd();
		assert.match(failed("no such id\ntry another", false), /└ no such id \(ctrl\+o to toggle\)$/, name);
		assert.match(failed("no such id\ntry another", true), /(?<!no such id\n[^]*)└ no such id\n +try another$/, name);
		for (const expanded of [false, true]) assert.match(failed("no such id", expanded), /(?<!no such id\n[^]*)└ no such id$/, name);
	}
});

test("a web search says how many sources it found and how many queries failed", () => {
	const row = new ToolExecutionComponent("web_search", "web", { queries: ["a", "b", "c"] }, {}, rowRenderers("web_search"), ui as any, process.cwd()) as any;
	const show = (details?: object) => {
		row.updateResult({ content: [{ type: "text", text: "one\ntwo" }], details, isError: false }, false);
		return plain(row);
	};
	// The fields pi-web-access 0.49.0 saves.
	assert.match(show({ queryCount: 3, successfulQueries: 2, totalResults: 6 }), /6 sources from 2 of 3 queries/);
	assert.match(show({ queryCount: 2, successfulQueries: 2, totalResults: 9 }), /9 sources from 2 queries/);
	assert.match(show({ queryCount: 1, successfulQueries: 1, totalResults: 1 }), /└ 1 source \(/);
	assert.match(show(), /2 lines returned/);
});

test("what a row leaves out would mislead: an image the model could not see, a script that starts with a blank line", () => {
	for (const expanded of [false, true]) {
		const row = finished("read", { path: "a.png" }, "Read image file [image/png]", undefined, { expanded });
		row.updateResult({ content: [{ type: "image", data: "", mimeType: "image/png" }], details: { imageUnsupportedByModel: "text-only" }, isError: false }, false);
		assert.match(plain(row), /text-only does not support images/);
	}
	assert.match(plain(finished("codemode", { code: "\nconst x = 1;\nreturn x;" }, "done", undefined, { expanded: true })), /return x;/);
	const aborted = new ToolExecutionComponent("write", "w", {}, {}, rowRenderers("write"), ui, agentDir) as any;
	aborted.updateResult({ content: [{ type: "text", text: "Operation aborted" }], isError: true }, false);
	assert.doesNotMatch(plain(aborted), /lines/);
});

test("copying text with half a mark in it comes to an end", () => {
	assert.equal(removeCopySkipped(`a${COPY_MARK_PREFIX}s\x07│${COPY_MARK_PREFIX}e\x07b${COPY_MARK_PREFIX}s`), "ab");
});

test("a long line of a running tool takes one row until the row is opened", () => {
	for (const name of ["bash", "their_tool"]) {
		const row = finished(name, { command: "x" }, "");
		row.updateResult({ content: [{ type: "text", text: "y".repeat(300) }], isError: false }, true);
		const height = () => plain(row).split("\n").filter((line: string) => line.includes("y")).length;
		assert.equal(height(), 1, name);
		row.setExpanded(true);
		assert.equal(height(), 4, name);
	}
});

test("a new file without text is not called unchanged", () => {
	assert.match(plain(finished("write", { path: "a.ts", content: "" }, "ok", { _type: "new", lines: 0, filePath: "a.ts" })), /└ new file *$/m);
});

test("a write that an extension changed saves no more of its text than a diff may", () => {
	const line = "x".repeat(99) + "\n", content = line.repeat(30_000);
	const describe = (before: null | undefined) => describeWrite({ path: "/a.ts", content, before }, "id", { path: "/a.ts" }, undefined) as any;
	for (const before of [null, undefined]) {
		const details = describe(before);
		assert.ok(JSON.stringify(details).length < 5_000_000, `${JSON.stringify(details).length}`);
		assert.ok((details.content?.length ?? 0) <= 2_000_000);
		const row = plain(finished("write", { path: "/a.ts" }, "ok", details, { expanded: true }));
		assert.equal(details.lines, 30_000);
		assert.match(row, /10000 (?:changed )?lines not saved/);
	}
});

test("a written file counts the lines it has, and one is a line", () => {
	for (const [content, count] of [["a\n", "1 line"], ["a", "1 line"], ["a\nb\n", "2 lines"], ["a\n\n", "2 lines"], ["\n", "1 line"]]) {
		assert.match(plain(finished("write", { path: "a.ts", content }, "ok")), new RegExp(`Write a\\.ts \\(${count}\\)`), JSON.stringify(content));
	}
});
