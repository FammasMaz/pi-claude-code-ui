import { hostApi, nameStepDots, rowRenderers } from "./host-api.mjs";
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
const { coloredText, MARK_PREFIX, removeCopySkipped, withoutControls } = await import("../extensions/presentation/ansi.ts");
(await import("../extensions/index.ts")).default({
	...hostApi, registerTool() {}, registerCommand() {}, registerShortcut() {}, on() {}, getThinkingLevel: () => "off", getAllTools: () => [],
} as any);

const ui = { terminal: {}, requestRender() {} } as any;
const plain = (row: any) => nameStepDots(row.render(100).join("\n")).replace(/\x1b(?:\[[0-9;]*m|\][^\x07]*\x07)/g, "");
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
	// Trailing blank line inside a ranged read must not be dropped, while limit:0 returns 0 lines.
	assert.deepEqual(parseReadOutput("a\n\n\n[1 more lines in file. Use offset=3 to continue.]", { limit: 2 }, undefined).lines, ["a", ""]);
	assert.deepEqual(parseReadOutput("\n\n[1 more lines in file. Use offset=2 to continue.]", { limit: 1 }, undefined).lines, [""]);
	assert.deepEqual(parseReadOutput("\n\n[84 more lines in file. Use offset=1 to continue.]", { limit: 0 }, undefined).lines, []);
	const long = "[Line 1 is 80.0KB, exceeds 50.0KB limit. Use bash: head]";
	assert.deepEqual(parseReadOutput(long, {}, { truncation: { truncated: true, firstLineExceedsLimit: true } }), { lines: [], notice: long, limited: true });
	// Missing text block is an error, distinct from an empty file, and fails the row/group too.
	const noText = new ToolExecutionComponent("read", "no-text", { path: "a.ts" }, { showImages: false }, rowRenderers("read"), ui, agentDir) as any;
	noText.setArgsComplete();
	noText.updateResult({ content: [], isError: false }, false);
	assert.match(plain(noText), /No text content/);
	assert.equal(noText.rendererState._toolStatus, "error");
});

test("only real matches are counted", () => {
	assert.equal(countMatches(["a.ts-1- before", "a.ts:2: hit", "a.ts-3- x:9: y", "b-1.ts:4: "]), 2);
	assert.equal(countMatches(["file-1- foo:2: x"]), 1);
	assert.equal(countMatches(["file:1: hit", "file-1- foo:2: hit"]), 2);
	assert.equal(countMatches(["file-1- foo-1- a:9: y", "file-1- foo:2: hit"]), 1);
	assert.equal(countMatches(["file-1- foo:2: match", "file-1- foo-3- ctx:9: text"]), 1);
	assert.equal(countMatches(["file:2: hit", "file-1- foo:2: hit"], false), 2);
	assert.match(plain(finished("grep", { pattern: "hit" }, "file:2: hit\nfile-1- foo:2: hit")), /└ 2 matches \(/);
	assert.equal(countMatches(["a.ts:2: hit", "b.ts"]), undefined);
	const notice = "[1 matches limit reached. Use limit=2 for more, or refine pattern]";
	assert.deepEqual(parseListOutput(`a.ts:2: hit\n\n${notice}`, { matchLimitReached: 1 }), { lines: ["a.ts:2: hit"], notice, limited: true });

	assert.match(plain(finished("grep", { pattern: "x" }, "a.ts-1- before\na.ts:2: hit")), /└ 1 match \(/);
	assert.match(plain(finished("grep", { pattern: "x" }, "a.ts\nb.ts")), /2 lines returned/);
	assert.match(plain(finished("grep", { pattern: "x" }, "No matches found")), /no matches/);
	assert.match(plain(finished("find", { pattern: "x" }, "No files found matching pattern")), /no files found/);
	assert.match(plain(finished("ls", {}, "(empty directory)")), /empty directory/);
	// A real file named "No matches found" is not swallowed by ls or find.
	assert.match(plain(finished("ls", {}, "No matches found")), /1 entry/);
	assert.match(plain(finished("find", { pattern: "*" }, "No matches found")), /1 file/);
	for (const name of ["grep", "find", "ls"]) {
		const failed = plain(finished(name, { pattern: "x" }, "Path not found: /gone", undefined, { isError: true }));
		assert.match(failed, /Path not found/, name);
		assert.doesNotMatch(failed, /1 (match|file|entry)/, name);
	}
	assert.match(plain(finished("grep", { pattern: "x" }, `a.ts:2: hit\n\n${notice}`, { matchLimitReached: 1 }, { expanded: true })), /1 match \(truncated\)[\s\S]*a\.ts:2: hit[\s\S]*limit reached/);
});

test("a skill read stays a single compact row until opened in preview mode", () => {
	const args = { path: "skills/review/SKILL.md" };
	const closed = plain(finished("read", args, "---\nname: review\n---\nBody"));
	assert.match(closed, /\[skill\] review/);
	assert.doesNotMatch(closed, /lines loaded|name:/);
	assert.match(plain(finished("read", args, "---\nname: review\n---\nBody", undefined, { expanded: true })), /4 lines loaded[\s\S]*Body/);
	assert.match(plain(finished("read", args, "ENOENT", undefined, { isError: true })), /ENOENT/);
});

test("a codemode row tells its nested calls' time, errors and cost", async () => {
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
	// The title takes the width there is.
	const wide = finished("codemode", { code: `await tools.bash({ command: "${"x".repeat(300)}" })` }, "done").render(200).join("\n");
	assert.match(wide.replace(/\x1b(?:\[[0-9;]*m|\][^\x07]*\x07)/g, ""), /x{150,}…/);
	row.updateResult({ content, details: { calls }, isError: false }, false);
	const closed = plain(row);
	assert.match(closed, /└ Searched 1 pattern, read 1 file, called models\.classify · 1 failed · \$0\.00040 \(ctrl\+o to\s+toggle\)\s*$/);
	assert.doesNotMatch(closed, /ENOENT|Wall time|found it/);
	row.setExpanded(true);
	const open = plain(row);
	for (const part of ["Codemode 3 lines", "return r", "├ ✓ Grep \"x\" · 14ms", "├ ✗ Read gone · 1.2s", "│ ENOENT: gone", " · 1m 35s · $0.00040", "found it"]) assert.ok(open.includes(part), `${part}\n${open}`);
	assert.doesNotMatch(open, /Searched 1 pattern/);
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
	assert.match(plain(row), /├ … Read 5 · cancelled\s+├ ✓ Bash \{"command":"cut/);
	assert.doesNotMatch(row.render(100).join("\n"), /\x1b\[2J|title/);
	row.updateResult({ content, details: { calls: [{ name: "read", args: "{}", status: "done", cost: "0.5", error: 5, durationMs: null }] }, isError: false }, false);
	assert.match(plain(row), /Codemode 3 lines[\s\S]*├ ✓ Read\s+└ found it/);
	assert.doesNotMatch(plain(row), /Read 1 file/);
	// A comment-only script (including after leading blank lines) keeps its line in the title.
	const commentOnly = plain(finished("codemode", { code: "\n// hello" }, ""));
	assert.match(commentOnly, /Codemode \/\/ hello/);
	const multiComment = plain(finished("codemode", { code: "// hello\n// world" }, ""));
	assert.match(multiComment, /Codemode \/\/ hello[\s\S]*└ Done \(ctrl\+o to toggle\)/);
	// Truncated expanded calls keep hidden failure and cost summary on the tail line.
	const { configs } = await import("../extensions/session/config.ts");
	const cappedCalls = configs().scope.run(
		{ config: { values: { expandedPreviewMaxLines: 1 }, trusted: false, projectKeys: new Set() } as any, view: new WeakRef(ui) },
		() => {
			const r = new ToolExecutionComponent("codemode", "capped", { code: "x" }, {}, rowRenderers("codemode"), ui, agentDir) as any;
			r.setArgsComplete();
			r.setExpanded(true);
			r.updateResult({ content: [], details: { calls: [{ name: "read", args: '{"path":"a.ts"}', status: "ok" }, { name: "bash", args: '{"command":"bad"}', status: "error", cost: 0.02 }] } }, false);
			return plain(r);
		},
	);
	assert.match(cappedCalls, /\.\.\. 1 more call · 1 failed · \$0\.02/);
});

test("a finished command ends its preview as its live one did, and avoids duplicate toggle hints", async () => {
	const { configs } = await import("../extensions/session/config.ts");
	const config = { values: { bashOutputMode: "preview", liveToolPreview: true, liveToolPreviewLines: 10, bashCollapsedLines: 5 }, trusted: false, projectKeys: new Set() } as any;
	const output = Array.from({ length: 100 }, (_, i) => `line ${i + 1}`).join("\n");
	const drawn = configs().scope.run({ config, view: new WeakRef(ui) }, () => plain(finished("bash", { command: "seq" }, output)));
	const lines = drawn.split("\n").map((line: string) => line.trim()).filter(Boolean);
	assert.deepEqual(lines.slice(-11), ["... (90 earlier lines)", ...Array.from({ length: 10 }, (_, i) => `line ${i + 91}`)]);

	const noLive = (bashCollapsedLines: number) => configs().scope.run(
		{ config: { values: { bashOutputMode: "preview", liveToolPreview: false, bashCollapsedLines }, trusted: false, projectKeys: new Set() } as any, view: new WeakRef(ui) },
		() => plain(finished("bash", { command: "seq" }, "a\nb\nc")),
	);
	const zero = noLive(0);
	assert.equal(zero.match(/ctrl\+o to toggle/g)?.length, 1);
	assert.doesNotMatch(zero, /more lines/);
	const two = noLive(2);
	assert.equal(two.match(/ctrl\+o to toggle/g)?.length, 1);
	assert.match(two, /1 more lines/);
});

test("a running call counts its lines, and shows the last of them where asked to", async () => {
	const { configs } = await import("../extensions/session/config.ts");
	const drawn = (name: string, values: object, isExpanded = false) => configs().scope.run({ config: { values, trusted: false, projectKeys: new Set() } as any, view: new WeakRef(ui) }, () => {
		const row = finished(name, { command: "seq" }, "");
		row.setExpanded(isExpanded);
		row.updateResult({ content: [{ type: "text", text: Array.from({ length: 9 }, (_, i) => `line ${i + 1}\n\n`).join("") }], isError: false }, true);
		// Without a session to count them beforehand, the header learns of the lines after they were drawn.
		row.invalidate();
		return plain(row).split("\n").map((line: string) => line.trim()).filter(Boolean);
	});
	for (const name of ["bash", "read", "their_tool", "mcp__a__b"]) {
		const [header, ...rest] = drawn(name, {});
		assert.match(header, /9 lines/, name);
		assert.deepEqual(rest, [], name);
		const [, note, ...lines] = drawn(name, { liveToolPreview: true, liveToolPreviewLines: 2 });
		assert.match(note, /^└ \.\.\. \(7 earlier lines • /, name);
		assert.deepEqual(lines, ["line 8", "line 9"], name);
		assert.deepEqual(drawn(name, { liveToolPreview: true }, true).slice(-9).map((line: string) => line.slice(-6)), Array.from({ length: 9 }, (_, i) => `line ${i + 1}`), name);
	}
});

test("a failed command is told from its output in no time, however much of that is blank", () => {
	const start = performance.now();
	const failed = plain(finished("bash", { command: "x" }, `a\n${" ".repeat(50_000)}x\n\n\nCommand exited with code 3`, undefined, { isError: true }));
	assert.match(failed, /Exit 3 \(2 lines\)/);
	assert.ok(performance.now() - start < 500);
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

test("what a closed and an opened row show is up to the output mode", async () => {
	const { configs } = await import("../extensions/session/config.ts");
	const { hidesImages, staysClosed } = await import("../extensions/presentation/components.ts");
	const long = "word ".repeat(400).trim(), text = (value: string) => ({ content: [{ type: "text", text: value }] });
	const image = { content: [{ type: "image", mimeType: "image/png", data: "" }] };
	const lines = (row: any) => plain(row).split("\n").map((line) => line.trim()).filter(Boolean).slice(1);
	const both = (mode: string, name: string, args: any, result: any) => {
		const values = { readOutputMode: mode, mcpOutputMode: mode, searchOutputMode: mode === "summary" ? "count" : mode };
		return configs().scope.run({ config: { values, trusted: false, projectKeys: new Set() } as any, view: new WeakRef(ui) }, () => {
			const row = finished(name, args, "", undefined);
			row.updateResult({ isError: false, ...result }, false);
			const closed = lines(row), images = [!hidesImages(row)];
			row.setExpanded(true);
			return { closed, open: lines(row), opens: !staysClosed(row), images: [...images, !hidesImages(row)] };
		});
	};
	for (const [name, args, result, line, inside] of [
		["read", { path: "a.md" }, text(`${long}\n${long}`), "2 lines loaded", /word/],
		["read", { path: "a.png" }, image, "Image loaded [image/png]", /Image: /],
		["grep", { pattern: "a" }, text("a.ts:1: hit"), "1 match", /hit/],
		["find", { pattern: "a" }, text("a.ts"), "1 file", /a\.ts/],
		["ls", {}, text("a.ts"), "1 entry", /a\.ts/],
		["mcp__srv__list", {}, text(long), "1 line returned", /word/],
		["mcp__srv__list", {}, image, "Image returned", /./],
	] as any[]) {
		const preview = both("preview", name, args, result);
		assert.deepEqual(preview.closed, [`└ ${line} (ctrl+o to toggle)`], name);
		assert.equal(preview.open[0], `└ ${line}`);
		if (result !== image || name === "read") assert.match(preview.open.slice(1).join("\n"), inside);
		assert.ok(preview.opens);
		for (const [mode, shown] of [["summary", [`└ ${line}`]], ["hidden", []]] as const) {
			const { closed, open, opens, images } = both(mode, name, args, result);
			assert.deepEqual([closed, open, opens], [shown, shown, false], `${name} ${mode}`);
			if (result === image) assert.deepEqual(images, [false, false]);
		}
		if (result === image) assert.deepEqual(preview.images, [false, true]);
	}
	const failed = { ...text("bad\nmore"), isError: true };
	for (const mode of ["preview", "summary", "hidden"]) for (const name of ["read", "grep", "find", "ls"]) {
		const { closed, open, opens } = both(mode, name, {}, failed);
		assert.deepEqual([closed, open, opens], [["└ bad (ctrl+o to toggle)"], ["└ bad", "more"], true], `${name} ${mode}`);
	}
	assert.deepEqual(both("preview", "mcp__srv__list", {}, failed).open, ["└ bad", "more"]);
	assert.deepEqual(both("summary", "mcp__srv__list", {}, failed).open, ["└ bad"]);
	assert.deepEqual(both("hidden", "mcp__srv__list", {}, failed).open, []);
	// One line, however long or narrow, and what a color code adds to it is not counted.
	const wide = { content: [{ ...image.content[0], mimeType: `image/${"x".repeat(200)}` }] };
	for (const mode of ["preview", "summary"]) assert.equal(both(mode, "read", {}, wide).closed.length, 1);
	assert.equal(both("summary", "mcp__srv__list", {}, { ...text(long), isError: true }).closed.join(" "), `└ ${long}`);
	for (const [name, output, line] of [
		["grep", "\x1b[33mNo matches found\x1b[0m", "no matches"], ["grep", "a.ts:\x1b[31m1\x1b[0m: hit\n\x1b[0m", "1 match (ctrl+o to toggle)"],
		["read", "\x1b[31ma\x1b[0m\n\x1b[0m", "1 line loaded (ctrl+o to toggle)"], ["mcp__srv__list", "\x1b[31ma\n\x1b[0m", "1 line returned (ctrl+o to toggle)"],
	]) assert.deepEqual(both("preview", name, {}, text(output)).closed, [`└ ${line}`]);
	// The model saw no picture: that shows in every mode, as an error does.
	const unseen = { ...image, details: { imageUnsupportedByModel: "text-only" } };
	for (const mode of ["preview", "summary", "hidden"]) assert.match(both(mode, "read", {}, unseen).closed.join("\n"), /^└ text-only cannot see images( \(ctrl\+o to toggle\))?$/);
	// Pi 1.0.1 has it in the text only.
	const noted = { content: [{ type: "text", text: "Read image file [image/png]\n[Current model does not support images. The image will be omitted from this request.]" }, ...image.content] };
	for (const mode of ["preview", "summary", "hidden"]) assert.match(both(mode, "read", {}, noted).closed.join("\n"), /^└ The model cannot see images( \(ctrl\+o to toggle\))?$/);
	assert.equal(both("preview", "read", {}, noted).open.filter((line) => /does not support images/.test(line)).length, 1);
	assert.deepEqual(both("preview", "read", {}, { content: [...text("bad").content, ...image.content], isError: true }).closed, ["└ bad"]);
	const skill = { path: "skills/review/SKILL.md" };
	assert.deepEqual(both("preview", "read", skill, text("Body")).closed, []);
	assert.deepEqual(both("preview", "read", skill, text("Body")).open, ["└ 1 line loaded", "Body"]);
	assert.deepEqual(both("summary", "read", skill, text("Body")).open, []);
	assert.deepEqual(both("hidden", "read", skill, text("Body")).open, []);
	// Truncated ls and find close cleanly with tree tail / file count semantics.
	const capped = (name: string, body: string) => configs().scope.run(
		{ config: { values: { searchOutputMode: "preview", expandedPreviewMaxLines: 2 }, trusted: false, projectKeys: new Set() } as any, view: new WeakRef(ui) },
		() => plain(finished(name, {}, body, undefined, { expanded: true })),
	);
	assert.match(capped("ls", "a\nb\nc\nd"), /├── .*b[\s\S]*└── … 2 more entries/);
	assert.match(capped("find", "a.ts\nb.ts\nc.ts\nd.ts"), /… 2 more files/);
	// Not one line fitted: what pi says instead can be read too.
	const notice = { ...text("[Line 1 is 80.0KB]"), details: { truncation: { truncated: true, firstLineExceedsLimit: true } } };
	assert.deepEqual(both("preview", "read", {}, notice).closed, ["└ 0 lines loaded (truncated) (ctrl+o to toggle)"]);
	assert.deepEqual(both("preview", "read", {}, notice).open, ["└ 0 lines loaded (truncated)", "[Line 1 is 80.0KB]"]);
});

test("control sequences are left out whole, and colors stay only in output", () => {
	const off = "\x1b[0m";
	for (const [text, colored] of [
		["a\x1bPq\x1b\\b", "ab"], ["a\x1b_x\x07b\x1b^y\x1b\\c\x1bXz\x9cd", "abcd"], ["a\x9d52;c;eA==\x9cb\x90q\x9cc\x9b2Jd", "abcd"],
		["a\x1b[?25lb\x1b(0c\x1bcd", "abcd"], ["a\x1b[1;38:5:1mb\x1b[0mc", `a\x1b[1;38:5:1mb\x1b[0mc${off}`], ["a\x1b\x00[2Jb", "a[2Jb"], ["a\tb\r\nc\rd", "a\tb\nc\nd"],
		["\x1b[41ma\nb\n\x1b[0m\n \x1b[7m", `\x1b[41ma${off}\nb\n\n `],
	]) {
		assert.equal(coloredText(text), colored);
		assert.equal(withoutControls(text), colored.replace(/\x1b\[[0-9;:]*m/g, ""));
	}
	const start = performance.now();
	for (const piece of ["\x1b]", "\x1b]a", "\x9d", "\x1b[1;", "\x1b"]) coloredText(piece.repeat(200_000));
	assert.ok(performance.now() - start < 1_000);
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
		assert.match(plain(row), expanded ? /text-only does not support images/ : /text-only cannot see images/);
	}
	assert.match(plain(finished("codemode", { code: "\nconst x = 1;\nreturn x;" }, "done", undefined, { expanded: true })), /return x;/);
	const aborted = new ToolExecutionComponent("write", "w", {}, {}, rowRenderers("write"), ui, agentDir) as any;
	aborted.updateResult({ content: [{ type: "text", text: "Operation aborted" }], isError: true }, false);
	assert.doesNotMatch(plain(aborted), /lines/);
});

test("copying text with half a mark in it comes to an end", () => {
	assert.equal(removeCopySkipped(`a${MARK_PREFIX}s\x07│${MARK_PREFIX}e\x07b${MARK_PREFIX}s`), "ab");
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
