import { hostApi, mergedTool, rowRenderers, startToolSession } from "./host-api.mjs";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { register } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import "./ts-resolve-loader.mjs";
register("./ts-resolve-loader.mjs", import.meta.url);

const agentDir = mkdtempSync(join(tmpdir(), "bash-intent-agent-"));
const cwd = mkdtempSync(join(tmpdir(), "bash-intent-cwd-"));
const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
const previousCwd = process.cwd();
process.env.PI_CODING_AGENT_DIR = agentDir;
process.chdir(cwd);
// bashIntent is opt-in; these tests turn it on.
writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ bashIntent: true }));

const handlers = new Map<string, any[]>();
const tools = new Map<string, any>();
const fakePi = {
	...hostApi,
	registerTool: (tool: any) => tools.set(tool.name, tool),
	registerCommand() {},
	registerShortcut() {},
	on(name: string, callback: any) { handlers.set(name, [...(handlers.get(name) ?? []), callback]); },
	getThinkingLevel: () => "off",
	getAllTools: () => [...tools.values()],
};
(await import("../extensions/index.ts")).default(fakePi as any);
const { ToolExecutionComponent } = await import("@earendil-works/pi-coding-agent");
const { Container } = await import("@earendil-works/pi-tui");
const themes = await import("../node_modules/@earendil-works/pi-coding-agent/dist/modes/interactive/theme/theme.js");
themes.initTheme("dark", false);
const ui = { terminal: {}, requestRender() {} } as any;
test.after(await startToolSession(handlers, ui));
const plain = (text: string) => text.replace(/\x1b\[[0-9;]*m|\x1b\][^\x07]*\x07/g, "");

test.after(() => {
	process.chdir(previousCwd);
	if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
	else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
	rmSync(agentDir, { recursive: true, force: true });
	rmSync(cwd, { recursive: true, force: true });
});

test("bash accepts optional user-facing intent without changing command execution", async () => {
	const bash = mergedTool("bash");
	assert.ok(bash.parameters.properties.displaySummary, "bash exposes displaySummary");
	assert.ok(!bash.parameters.required?.includes("displaySummary"), "displaySummary remains optional");
	assert.match((bash.promptGuidelines ?? []).join("\n"), /displaySummary/);

	const params = { command: "printf intent-safe", displaySummary: "Check shell output" };
	const result = await bash.execute("bash-intent", params, undefined, undefined);
	assert.equal(result.content[0].text, "intent-safe");
	assert.equal(params.displaySummary, "Check shell output", "execution does not mutate model arguments");
});


test("a labelled bash row shows the label in place of the command; expanding shows the command", () => {
	const row = new ToolExecutionComponent(
		"bash",
		"bash-intent-row",
		{ command: "npm test", displaySummary: "Check the test suite" },
		{ showImages: false },
		rowRenderers("bash"),
		ui,
		cwd,
	) as any;
	row.setArgsComplete();
	row.updateResult({ content: [{ type: "text", text: "pass" }], details: undefined, isError: false }, false);
	const collapsed = row.render(100).map(plain).join("\n");
	assert.match(collapsed, /● Bash Check the test suite/);
	assert.doesNotMatch(collapsed, /npm test/, "the command is hidden while collapsed");
	const headerLine = row.render(100).find((line: string) => plain(line).includes("Check the test suite")) ?? "";
	assert.ok(headerLine.includes(`${themes.theme.getFgAnsi("text")}Check the test suite`), "the label is plain text, not the command color");
	assert.ok(!headerLine.includes(`${themes.theme.getFgAnsi("accent")}Check the test suite`));
	row.setExpanded(true);
	const expanded = row.render(100).map(plain).join("\n");
	assert.match(expanded, /● Bash Check the test suite/);
	assert.match(expanded, /npm test/, "expanding shows the command");
});

test("bash rows preserve visible words while removing terminal controls and normalizing whitespace", () => {
	const row = new ToolExecutionComponent(
		"bash",
		"bash-intent-controls",
		{
			command: "npm test",
			displaySummary: "Run\n\ttests \x1b]8;;https://example.test\x1b\\first\x1b]8;;\x1b\\ \x9b31mred \x1b(Bcharset \x00 value",
		},
		{ showImages: false },
		rowRenderers("bash"),
		ui,
		cwd,
	) as any;
	row.setArgsComplete();
	const line = row.render(100).map(plain).find((value: string) => value.includes("Bash")) ?? "";
	assert.match(line, /Bash Run tests first red charset value/);
	assert.doesNotMatch(line, /[\x00-\x1f\x7f-\x9f]/);
});


test("by default bash gains displaySummary and guidance; an explicit off keeps the stock schema", () => {
	const runWith = (settings: object) => {
		const { parameters, promptGuidelines } = mergedTool("bash", { settings });
		return { hasDisplaySummary: "displaySummary" in parameters.properties, promptGuidelines };
	};
	// Default (unset): labels on, model mode.
	const on = runWith({});
	assert.equal(on.hasDisplaySummary, true);
	assert.ok(on.promptGuidelines?.join("\n").includes("displaySummary"));
	// Explicit off: exactly the stock schema and guidance from before 1.0.112.
	const off = runWith({ bashIntent: "off" });
	assert.equal(off.hasDisplaySummary, false);
	assert.ok(!off.promptGuidelines?.join("\n").includes("displaySummary"));
});


test("Bash file-edit rows append intent without replacing their file target", () => {
	const row = new ToolExecutionComponent(
		"bash",
		"bash-intent-file-edit",
		{ command: "sed -i.bak 's/old/new/' stats.py", displaySummary: "Update the statistic" },
		{ showImages: false },
		rowRenderers("bash"),
		ui,
		cwd,
	) as any;
	row.setArgsComplete();
	const line = row.render(100).map(plain).find((value: string) => value.includes("Edit")) ?? "";
	assert.match(line, /Edit \(sed\) stats\.py — Update the statistic/);
});

test("group summaries stay unchanged while expanded Bash rows show intent", () => {
	const chat = new Container();
	const read = new ToolExecutionComponent(
		"read",
		"bash-intent-group-read",
		{ path: "package.json" },
		{ showImages: false },
		rowRenderers("read"),
		ui,
		cwd,
	) as any;
	read.setArgsComplete();
	const row = new ToolExecutionComponent(
		"bash",
		"bash-intent-grouped",
		{ command: "npm test", displaySummary: "Check the test suite" },
		{ showImages: false },
		rowRenderers("bash"),
		ui,
		cwd,
	) as any;
	row.setArgsComplete();
	chat.addChild(read);
	chat.addChild(row);
	const [group] = chat.children as any[];
	assert.doesNotMatch(group.render(100).map(plain).join("\n"), /Check the test suite/);
	group.setExpanded(true);
	const expanded = group.render(100).map(plain).join("\n");
	assert.match(expanded, /● Bash Check the test suite/);
	assert.match(expanded, /npm test/, "the expanded group shows the command under its label");
});
