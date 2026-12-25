import { hostApi, rowRenderers, startToolSession } from "./host-api.mjs";
import { settled } from "./settled.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { register } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { visibleWidth } from "@earendil-works/pi-tui";

import "./ts-resolve-loader.mjs";
register("./ts-resolve-loader.mjs", import.meta.url);

// Issue #34: the `diffLayout` setting chooses between auto, always-split and always-unified diffs.
const agentDir = mkdtempSync(join(tmpdir(), "diff-layout-agent-"));
const cwd = mkdtempSync(join(tmpdir(), "diff-layout-"));
const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
process.env.PI_CODING_AGENT_DIR = agentDir;

const { ToolExecutionComponent } = await import("@earendil-works/pi-coding-agent");
const { initTheme } = await import("../node_modules/@earendil-works/pi-coding-agent/dist/modes/interactive/theme/theme.js");
initTheme("dark", false);
Object.defineProperty(process.stdout, "columns", { configurable: true, value: 240 });

const handlers = new Map<string, any[]>();
const tools = new Map<string, any>();
const fakePi = { ...hostApi, registerTool: (tool: any) => tools.set(tool.name, tool), registerCommand() {}, registerShortcut() {}, on(name: string, callback: any) { handlers.set(name, [...(handlers.get(name) ?? []), callback]); }, getThinkingLevel: () => "off", getAllTools: () => [...tools.values()] };
(await import("../extensions/index.ts")).default(fakePi as any);

const strip = (text: string) => text.replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, "").replace(/\x1b\][^\x07\x1b]*(\x07|\x1b\\)/g, "");
const { configs } = await import("../extensions/session/config.ts");
const ui = { terminal: {}, requestRender() {} };
test.after(await startToolSession(handlers, ui));
function setLayout(layout?: string) {
	configs().views.get(ui)!.values.diffLayout = layout as any;
}

let calls = 0;
async function renderEdit(width: number, change = { oldText: "const row30 = 30;", newText: "const row30 = 3000;" }, view = ui): Promise<string[]> {
	const path = join(cwd, `file${calls}.ts`);
	const rows = Array.from({ length: 60 }, (_, i) => `const row${i} = ${i};`);
	rows[30] = change.oldText;
	writeFileSync(path, `${rows.join("\n")}\n`);
	const args = { path, edits: [change] };
	const row = new ToolExecutionComponent("edit", `call-${calls++}`, args, { showImages: false }, rowRenderers("edit"), view as any, cwd) as any;
	row.setArgsComplete();
	return strip((await settled(row, width)).join("\n")).split("\n");
}

// Split puts the removed and added line side by side on one row; unified stacks them.
const isSplit = (lines: string[]) => lines.some((line) => line.includes("row30 = 30;") && line.includes("row30 = 3000;"));
const isUnified = (lines: string[]) => lines.some((line) => line.includes("row30 = 30;") && !line.includes("row30 = 3000;"))
	&& lines.some((line) => line.includes("row30 = 3000;") && !line.includes("row30 = 30;"));

test.after(() => {
	if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
	else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
	rmSync(agentDir, { recursive: true, force: true });
	rmSync(cwd, { recursive: true, force: true });
});

test("an unbound row does not inherit an unrelated command's layout", async () => {
	const command = { values: { diffLayout: "unified" as const }, trusted: true, projectKeys: new Set<string>() };
	await configs().scope.run({ config: command, view: false }, async () => {
		assert.ok(isSplit(await renderEdit(200, undefined, { terminal: {}, requestRender() {} })));
		assert.equal(configs().scope.getStore()?.config, command);
	});
});

test("auto (default) stays unified below the split width and splits on wide rows", async () => {
	setLayout();
	assert.ok(isUnified(await renderEdit(120)), "120 columns is below the auto split threshold");
	assert.ok(isSplit(await renderEdit(200)), "200 columns fits a clean split");
	setLayout("auto");
	assert.ok(isUnified(await renderEdit(120)));
});

test("split forces side-by-side where auto would stack", async () => {
	setLayout("split");
	assert.ok(isSplit(await renderEdit(120)));
	assert.ok(isSplit(await renderEdit(60)));
});

test("split still stacks when two code columns cannot fit", async () => {
	setLayout("split");
	const lines = await renderEdit(30);
	assert.ok(!isSplit(lines));
});

test("unified never splits, even on wide rows", async () => {
	setLayout("unified");
	assert.ok(isUnified(await renderEdit(200)));
});

test("an unknown value falls back to auto", async () => {
	setLayout("sideways");
	assert.ok(isUnified(await renderEdit(120)));
	assert.ok(isSplit(await renderEdit(200)));
});

test("split wraps long lines in full instead of cutting them off (#34)", async () => {
	setLayout("split");
	const oldText = "const message = 'the quick brown fox jumps over the lazy dog and keeps running across the field until the end';";
	const newText = oldText.replace("lazy dog", "sleepy cat");
	for (const width of [80, 100]) {
		const lines = await renderEdit(width, { oldText, newText });
		const body = lines.filter((line) => line.includes("│▌"));
		assert.ok(body.length > 1, `${width}: the changed line wraps onto continuation rows`);
		assert.ok(!body.some((line) => line.includes("›")), `${width}: nothing is cut off`);
		const [left, right] = [0, 1].map((side) => body.map((line) => line.split("│▌")[side].replace(/^(?:.*▌)?[^│]*│ /, "").trimEnd()).join(""));
		assert.match(left.replace(/\s+/g, ""), /lazydogandkeepsrunningacrossthefielduntiltheend';$/);
		assert.match(right.replace(/\s+/g, ""), /sleepycatandkeepsrunningacrossthefielduntiltheend';$/);
	}
});

// CJK glyphs are one UTF-16 unit but two terminal cells, so measuring a line by
// `text.length` treated it as half as wide as it draws and let it overflow into the
// column beside it (the divider and the removed side's stripes drifted with it).
function barColumns(line: string): number[] {
	const columns: number[] = [];
	let column = 0;
	for (const glyph of line) {
		if (glyph === "│") columns.push(column);
		column += visibleWidth(glyph);
	}
	return columns;
}

const compact = (text: string) => text.replace(/\s+/g, "");

const cjkOld = "职责接管： spec 只写方向（为什么做、做成什么样、不做什么、怕什么、定了什么、怎么算完成）。";
const cjkNew = "职责接管： spec 只写方向（为什么做、做成什么样、不做什么、怕什么、定了什么、怎么算完成）以下全部由本计划承接。";

test("split keeps double-width text inside its own column", async () => {
	setLayout("split");
	for (const width of [80, 120]) {
		const body = (await renderEdit(width, { oldText: cjkOld, newText: cjkNew })).filter((line) => line.includes("│▌"));
		assert.ok(body.length > 1, `${width}: the CJK line wraps onto continuation rows instead of one long row`);
		assert.equal(new Set(body.map((line) => barColumns(line)[1])).size, 1, `${width}: the new column keeps a single left edge`);
		const newSide = body.map((line) => line.split("│").pop() ?? "").join("");
		assert.equal(compact(newSide), compact(cjkNew), `${width}: the whole added line is wrapped, not cut`);
	}
});

test("unified keeps double-width text inside the row", async () => {
	setLayout("unified");
	const change = { oldText: cjkOld.repeat(2), newText: cjkOld + cjkNew };
	const changed = (lines: string[]) => lines.filter((line) => line.includes("▌") && line.includes("│"));
	for (const width of [130, 200]) {
		const body = changed(await renderEdit(width, change));
		assert.ok(body.length > 2, `${width}: the CJK lines wrap onto continuation rows instead of one long row`);
		assert.equal(new Set(body.map((line) => barColumns(line)[1])).size, 1, `${width}: the code column keeps a single left edge`);
		const added = body.map((line) => line.split("│").pop() ?? "").join("");
		assert.ok(compact(added).includes(compact("以下全部由本计划承接")), `${width}: the added line is wrapped, not cut`);
	}
	// A narrow row has no space for continuation rows: each line is cut, and says so.
	const lines = await renderEdit(80, change);
	assert.deepEqual(changed(lines).map((line) => line.trimEnd().endsWith("›")), [true, true]);
	assert.ok(lines.every((line) => visibleWidth(line) <= 80));
});
