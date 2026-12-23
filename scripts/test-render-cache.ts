import { hostApi, rowRenderers, startToolSession } from "./host-api.mjs";
import { register, registerHooks } from "node:module";
import { pathToFileURL } from "node:url";
import { root, tuiRoot } from "./pi-paths.mjs";

register("./ts-resolve-loader.mjs", import.meta.url);
// Both the test and the extension must patch the same host prototypes.
registerHooks({ resolve(specifier, context, next) {
	if (specifier === "@earendil-works/pi-coding-agent") specifier = pathToFileURL(`${root}/dist/index.js`).href;
	if (specifier === "@earendil-works/pi-tui") specifier = pathToFileURL(`${tuiRoot}/dist/index.js`).href;
	return next(specifier, context);
} });
const { AssistantMessageComponent, CustomMessageComponent, UserMessageComponent } = await import("@earendil-works/pi-coding-agent");
const { Container, Spacer } = await import("@earendil-works/pi-tui");
const { initTheme, theme } = await import(`${root}/dist/modes/interactive/theme/theme.js`);

initTheme("dark", false);

// Load the extension onto a fake pi so the render patches apply.
const fakePi = {
	...hostApi,
	tools: new Map(), commands: new Map(), handlers: new Map<string, any[]>(),
	registerTool(d: any) { this.tools.set(d.name, d); },
	registerCommand(n: string, c: any) { this.commands.set(n, c); },
	registerShortcut(_k: string, _s: any) {},
	on(n: string, h: any) { this.handlers.set(n, [...(this.handlers.get(n) ?? []), h]); },
	getThinkingLevel() { return "off"; },
	getAllTools() { return [...this.tools.values()]; },
};
const magicContextToolNames = ["ctx_search", "ctx_memory", "ctx_note", "ctx_expand", "ctx_reduce", "todowrite"];
const oldMagicRenderCall = () => new Container();
const oldMagicRenderResult = () => new Container();
for (const name of magicContextToolNames) {
	fakePi.registerTool({
		name,
		label: name,
		description: `${name} test tool`,
		parameters: {},
		execute: async (_id: string, params: any) => ({ content: [{ type: "text", text: `${name}:${params.value}` }] }),
		renderCall: oldMagicRenderCall,
		renderResult: oldMagicRenderResult,
	});
}
const ext = await import("../extensions/index.ts");
ext.default(fakePi as any);

const W = 120;
const screen = Object.assign(new Container(), { terminal: {}, requestRender() {} });
const stopScreen = await startToolSession(fakePi.handlers, screen);

// Snapshot string-array output for comparison (copy so later mutations don't matter).
const snap = (v: string[]) => v.join("\n");
const eq = (a: string[], b: string[], label: string) => {
	if (snap(a) !== snap(b)) throw new Error(`MISMATCH: ${label}`);
};
const neq = (a: string[], b: string[], label: string) => {
	if (snap(a) === snap(b)) throw new Error(`UNEXPECTED EQUAL: ${label}`);
};

// ---------------------------------------------------------------------------
// 1. Assistant message: cache hit is byte-identical; updateContent invalidates.
// ---------------------------------------------------------------------------
{
	const msg = {
		role: "assistant",
		content: [{ type: "text", text: "Hello world\n\n- one\n- two\n\n```ts\nconst x = 1;\n```" }],
		stopReason: "end_turn",
	};
	const c = new AssistantMessageComponent(msg as any, false);
	screen.addChild(c);
	const a = c.render(W);
	const b = c.render(W); // warm → cache hit
	eq(b, a, "assistant: warm cache hit must equal cold render");

	// Mutate content via updateContent; cache must invalidate.
	const msg2 = {
		role: "assistant",
		content: [{ type: "text", text: "Completely different content that should produce different lines." }],
		stopReason: "end_turn",
	};
	c.updateContent(msg2 as any);
	const d = c.render(W);
	neq(d, a, "assistant: updateContent did NOT invalidate the render cache (stale output)");
	const e = c.render(W); // warm again after recompute
	eq(e, d, "assistant: warm cache hit after updateContent must equal the recompute");
	console.log("OK  assistant message: cache identical + updateContent invalidates");
}

// ---------------------------------------------------------------------------
// 2. User message: immutable content → deterministic across renders.
// ---------------------------------------------------------------------------
{
	const root = Object.assign(new Container(), { terminal: {}, requestRender() {} });
	const stop = await startToolSession(fakePi.handlers, root);
	const c = new UserMessageComponent("User asks a question with **bold** and `code`.");
	root.addChild(c);
	const a = c.render(W);
	const b = c.render(W);
	eq(b, a, "user: warm cache hit must equal cold render");
	if (a !== b || !a.join("").includes("❯")) throw new Error("user: mounted prompt did not reuse decorated lines");
	c.setOutputPad(5);
	neq(c.render(W), a, "user: rebuilt Markdown reused stale padding");
	await stop();
	console.log("OK  user message: warm hit and padding invalidation");
}

// ---------------------------------------------------------------------------
// 3. Custom message: rebuild() invalidates.
// ---------------------------------------------------------------------------
{
	const message = { customType: "subagent-notification", content: "✓ Done\n⎿ transcript: foo" };
	const root = Object.assign(new Container(), { terminal: {}, requestRender() {} });
	const stop = await startToolSession(fakePi.handlers, root);
	const c = new CustomMessageComponent(message as any, undefined as any);
	root.addChild(c);
	const a = c.render(W);
	const b = c.render(W);
	eq(b, a, "custom: warm cache hit must equal cold render");
	// invalidate() → rebuild() → cache cleared
	c.invalidate();
	const d = c.render(W);
	eq(d, a, "custom: after invalidate output should still be equivalent (same content)");
	const e = c.render(W);
	eq(e, d, "custom: warm cache hit after invalidate must equal recompute");
	if (a !== b || d !== e || a === d) throw new Error("custom: expected one cache per rebuilt child");
	let frame = "first";
	const dynamic = new CustomMessageComponent(message as any, () => ({ render: () => [frame], invalidate() {} }));
	root.addChild(dynamic);
	const before = dynamic.render(W);
	frame = "next";
	neq(before, dynamic.render(W), "custom renderer must not freeze on the first frame");
	await stop();
	console.log("OK  custom message: cache identical + rebuild invalidates");
}

// ---------------------------------------------------------------------------
// 4. Parent Container.render must NOT mutate the cached child array.
//    Render child, capture cached ref, wrap in a parent, render parent, then
//    re-render child and confirm the cached array is unchanged.
// ---------------------------------------------------------------------------
{
	const msg = { role: "assistant", content: [{ type: "text", text: "Line one\nLine two\nLine three" }], stopReason: "end_turn" };
	const child = new AssistantMessageComponent(msg as any, false);
	const parent = new Container();
	screen.addChild(parent);
	parent.addChild(child);
	const first = child.render(W); // populates cache, returns cached ref
	const snapshot = snap(first);
	parent.render(W); // spreads child's cached array — must not mutate it
	if (snap(first) !== snapshot) throw new Error("parent render mutated the child's cached array");
	if (snap(child.render(W)) !== snapshot) throw new Error("child cached array changed after parent render");
	console.log("OK  parent does not mutate cached child array");
}

// ---------------------------------------------------------------------------
// 5. Custom (subagent) message framing follows toolBackgroundMode. Switching
//    mode must invalidate the cached framing. Uses an isolated temp HOME so the
//    real ~/.pi/settings.json is never touched.
// ---------------------------------------------------------------------------
{
	const realHome = process.env.HOME;
	const tmpHome = `${realHome}/.pi-cache-test-home-${Date.now()}`;
	const fs = await import("node:fs");
	fs.mkdirSync(`${tmpHome}/.pi`, { recursive: true });
	process.env.HOME = tmpHome;
	const root = Object.assign(new Container(), { terminal: {}, requestRender() {} });
	const sessionManager = {};
	const stop = await startToolSession(fakePi.handlers, root, sessionManager);
	try {
		const ccTools = (fakePi as any).commands.get("cc-tools");
		if (!ccTools) throw new Error("cc-tools command not registered");
		const ctx = { sessionManager, hasUI: true, ui: { theme, notify() {}, getToolsExpanded() { return false; }, setToolsExpanded() {} } } as any;
		const stripAnsi = (s: string) => s.replace(/\x1b\[[0-9;]*m/g, "");
		// A full-width rule line (borderLine) is all '─' chars; branch connectors '└' are not.
		const hasFullWidthRule = (lines: string[]) =>
			lines.some((l) => { const p = stripAnsi(l); return /^─+$/.test(p) && p.length > 5; });

		// Start in outlines mode. Render subagent msg → has full-width border rules.
		await ccTools.handler("outlines", ctx);
		const message = { customType: "subagent-notification", content: "✓ Done\n⎿ transcript: foo" };
		const c = new CustomMessageComponent(message as any, undefined as any);
		root.addChild(c);
		const outlines = c.render(W);
		const outlinesWarm = c.render(W);
		eq(outlinesWarm, outlines, "custom: warm cache identical in outlines mode");
		if (!hasFullWidthRule(outlines)) {
			throw new Error("outlines mode did not produce full-width border rule lines");
		}

		// Switch to default mode (no borders). Cache must miss and reframe.
		await ccTools.handler("default", ctx);
		const def = c.render(W);
		neq(def, outlines, "custom: switching toolBackgroundMode did NOT reframe (stale cache)");
		if (hasFullWidthRule(def)) {
			throw new Error("default mode still shows full-width border rule lines");
		}
		const defWarm = c.render(W);
		eq(defWarm, def, "custom: warm cache identical in default mode");

		// Switch back to outlines — must reframe again.
		await ccTools.handler("outlines", ctx);
		const outlinesAgain = c.render(W);
		eq(outlinesAgain, outlines, "custom: switching back to outlines did not restore original framing");
		console.log("OK  custom message: toolBackgroundMode change invalidates framing");
	} finally {
		await stop();
		process.env.HOME = realHome;
		fs.rmSync(tmpHome, { recursive: true, force: true });
	}
}

// ---------------------------------------------------------------------------
// 6. Magic Context keeps running its own tools; only their rows are ours.
// ---------------------------------------------------------------------------
{
	for (const name of magicContextToolNames) {
		const tool = (fakePi as any).tools.get(name);
		if (tool.renderCall !== oldMagicRenderCall) throw new Error(`${name} was registered again`);
		const row = rowRenderers(name, tool);
		if (row.renderCall === oldMagicRenderCall || row.renderResult === oldMagicRenderResult) {
			throw new Error(`${name} kept its old Magic Context renderer`);
		}
	}
	console.log("OK  Magic Context tools: local renderers replace extension defaults");
}

// ---------------------------------------------------------------------------
// 7. Magic Context todo overlay receives local branch chrome and one indent.
// ---------------------------------------------------------------------------
{
	const stripAnsi = (s: string) => s.replace(/\x1b\[[0-9;]*m/g, "");
	const widget = new Container();
	screen.addChild(widget);
	widget.addChild({
		render: () => [
			theme.fg("accent", "● Todos — 1/2 completed"),
			`${theme.fg("dim", "├─")} ${theme.fg("success", "✓")} #done Done`,
			`${theme.fg("dim", "└─")} ${theme.fg("warning", "◐")} #next Next`,
		],
		invalidate() {},
	} as any);
	const lines = widget.render(W);
	const plain = lines.map(stripAnsi);
	if (plain[0] !== " ● Todos — 1/2 completed") throw new Error("todo overlay heading did not gain one indent");
	if (plain[1] !== "   ├ ✓ done Done" || plain[2] !== "   └ ◐ next Next") {
		throw new Error("todo overlay branch rows did not strip arm, indent, and remove todo ID hashes: " + JSON.stringify(plain));
	}
	if (!lines[1].includes("\x1b[38;")) throw new Error("todo overlay branch did not receive branch chrome");
	console.log("OK  todo overlay: branch chrome + one indent");
}

// ---------------------------------------------------------------------------
// 7. Hermes auto-review notice is restyled locally without changing Hermes.
// ---------------------------------------------------------------------------
{
	const notices: string[] = [];
	const ui = {
		theme,
		notify(message: string) { notices.push(message); },
		getToolsExpanded() { return false; },
		setToolsExpanded() {},
	};
	const turnStart = (fakePi as any).handlers.get("turn_start")?.[0];
	if (!turnStart) throw new Error("turn_start handler not registered");
	const root = Object.assign(new Container(), { terminal: {}, requestRender() {} });
	const ctx = { mode: "tui", hasUI: true, ui: Object.assign(ui, {
		getEditorComponent: () => () => ({ render: () => [] }),
		setEditorComponent: (factory: any) => factory(root, {}, {}),
	}), sessionManager: {}, isProjectTrusted: () => false };
	for (const start of fakePi.handlers.get("session_start") ?? []) await start({}, ctx);
	await turnStart({}, ctx);
	ui.notify("💾 Memory auto-reviewed and updated");
	const notice = notices.at(-1) ?? "";
	if (!notice.includes("✻ Memory auto-reviewed and updated") || !notice.includes("\x1b[38;") || notice.includes("\x1b[2m")) {
		throw new Error("Hermes auto-review notice did not adopt thinking-text color without extra dimming");
	}
	for (const stop of fakePi.handlers.get("session_shutdown") ?? []) await stop({}, ctx);
	ui.notify("💾 Memory auto-reviewed and updated");
	if (notices.at(-1) !== "💾 Memory auto-reviewed and updated") throw new Error("retired UI still rewrites notices");
	console.log("OK  Hermes notice: thinking-text color without extra dimming; shutdown delegates");
}

// ---------------------------------------------------------------------------
// 8. Thinking blocks: Ctrl+T toggles between collapsed summary and expanded markdown.
// ---------------------------------------------------------------------------
{
	const clean = (s: string) => s.replace(/\x1b\[[0-9;]*m/g, "").replace(/\x1b\][^\x07]*\x07/g, "").trim();
	const oldMsg = {
		role: "assistant",
		content: [
			{ type: "thinking", thinking: "Detailed reasoning that was completed earlier." },
			{ type: "text", text: "Here is the final response." }
		],
		stopReason: "stop",
		_piClaudeStyleThinkingDurationMs: 4200
	};
	const comp = new AssistantMessageComponent(oldMsg as any, true);
	screen.addChild(comp);
	let lines = comp.render(W).map(clean).filter(Boolean);
	if (!lines.some((l) => l.includes("Thought for 4s"))) {
		throw new Error(`thinking block did not start collapsed with Thought for 4s; got: ${JSON.stringify(lines)}`);
	}

	// User presses Ctrl+T to expand thinking blocks
	comp.setHideThinkingBlock(false);
	lines = comp.render(W).map(clean).filter(Boolean);
	if (!lines.some((l) => l.includes("Detailed reasoning that was completed earlier."))) {
		throw new Error(`thinking block did not expand on Ctrl+T; got: ${JSON.stringify(lines)}`);
	}

	// User presses Ctrl+T again to collapse thinking blocks
	comp.setHideThinkingBlock(true);
	lines = comp.render(W).map(clean).filter(Boolean);
	if (!lines.some((l) => l.includes("Thought for 4s"))) {
		throw new Error(`thinking block did not collapse back on Ctrl+T; got: ${JSON.stringify(lines)}`);
	}
	console.log("OK  thinking blocks: Ctrl+T expands and collapses old thoughts on demand");
}

// ---------------------------------------------------------------------------
// 9. Tool grouping: consecutive tools (>= 8) group without any 4-tool truncation.
// ---------------------------------------------------------------------------
{
	const { ToolExecutionComponent } = await import("@earendil-works/pi-coding-agent");
	const parent = new Container();
	screen.addChild(parent);
	for (let i = 1; i <= 8; i++) {
		const tool = new ToolExecutionComponent("bash", "call_" + i, { command: "echo tool_" + i }, {}, rowRenderers("bash"), undefined as any, process.cwd());
		(tool as any).updateResult({ content: [{ type: "text", text: "tool " + i + " output\n" }], isError: false });
		parent.addChild(tool);
	}
	if (parent.children.length !== 1) throw new Error(`expected 1 ToolGroup child, got ${parent.children.length}`);
	const group = parent.children[0] as any;
	if (group.tools?.length !== 8) throw new Error(`expected 8 tools in group, got ${group.tools?.length}`);
	const clean = (s: string) => s.replace(/\x1b\[[0-9;]*m/g, "").replace(/\x1b\][^\x07]*\x07/g, "").trim();
	const lines = parent.render(W).map(clean).filter(Boolean);
	if (!lines.some((l) => l.includes("Ran 8 shell commands"))) throw new Error(`group header did not report Ran 8 shell commands; got: ${JSON.stringify(lines)}`);
	console.log("OK  tool grouping: 8 tools group into 1 group without 4-tool cap");
}

// ---------------------------------------------------------------------------
// 10. Merging consecutive thoughts: adjacent thinking-only messages merge into one summary.
// ---------------------------------------------------------------------------
{
	const parent = new Container();
	screen.addChild(parent);
	const comp1 = new AssistantMessageComponent({
		role: "assistant",
		content: [{ type: "thinking", thinking: "Thought part 1" }],
		stopReason: "toolUse",
		_piClaudeStyleThinkingDurationMs: 3000
	} as any, true);
	const comp2 = new AssistantMessageComponent({
		role: "assistant",
		content: [{ type: "thinking", thinking: "Thought part 2" }],
		stopReason: "toolUse",
		_piClaudeStyleThinkingDurationMs: 1000
	} as any, true);
	const comp3 = new AssistantMessageComponent({
		role: "assistant",
		content: [{ type: "thinking", thinking: "Thought part 3" }],
		stopReason: "stop",
		_piClaudeStyleThinkingDurationMs: 7000
	} as any, true);

	parent.addChild(comp1);
	parent.addChild(new Spacer(1));
	parent.addChild(comp2);
	parent.addChild(new Spacer(1));
	parent.addChild(comp3);

	const clean = (s: string) => s.replace(/\x1b\[[0-9;]*m/g, "").replace(/\x1b\][^\x07]*\x07/g, "").trim();
	const lines = parent.render(W).map(clean).filter(Boolean);
	if (parent.children.length !== 5 || parent.children[2] !== comp2 || (comp1 as any).lastMessage.content.length !== 1) {
		throw new Error("merging thoughts changed native history");
	}
	const thoughtLines = lines.filter((l) => l.includes("Thought for"));
	if (thoughtLines.length !== 1) {
		throw new Error(`expected exactly 1 merged thought line, got ${thoughtLines.length}: ${JSON.stringify(thoughtLines)}`);
	}
	if (!thoughtLines[0].includes("Thought for 11s")) {
		throw new Error(`expected Thought for 11s, got: ${thoughtLines[0]}`);
	}
	console.log("OK  consecutive thoughts: merged into single Thought for 11s");
}

// ---------------------------------------------------------------------------
// 11. Finished message with missing or fast duration never stuck on Thinking...
// ---------------------------------------------------------------------------
{
	const clean = (s: string) => s.replace(/\x1b\[[0-9;]*m/g, "").replace(/\x1b\][^\x07]*\x07/g, "").trim();
	const finishedFastMsg = {
		role: "assistant",
		content: [
			{ type: "thinking", thinking: "Short fast thought from provider without duration events" },
			{ type: "text", text: "Done!" }
		],
		stopReason: "stop"
	};
	const comp = new AssistantMessageComponent(finishedFastMsg as any, true);
	screen.addChild(comp);
	const lines = comp.render(W).map(clean).filter(Boolean);
	if (lines.some((l) => l.includes("Thinking…") || l.includes("Thinking..."))) {
		throw new Error(`finished message remained stuck on Thinking...: ${JSON.stringify(lines)}`);
	}
	if (!lines.some((l) => l.includes("Thought for"))) {
		throw new Error(`finished message did not resolve to Thought for Xs: ${JSON.stringify(lines)}`);
	}
	console.log("OK  finished thoughts: fast/untimed messages resolve to Thought for Xs");
}

// ---------------------------------------------------------------------------
// 12. Preserve the host MouseRegion when drawing a thinking summary.
// ---------------------------------------------------------------------------
{
	const clean = (s: string) => s.replace(/\x1b\[[0-9;]*m/g, "").replace(/\x1b\][^\x07]*\x07/g, "").trim();
	const thinkingMsg = {
		role: "assistant",
		content: [
			{ type: "thinking", thinking: "Detailed reasoning wrapped in MouseRegion." },
			{ type: "text", text: "Done with reasoning." }
		],
		stopReason: "stop",
		_piClaudeStyleThinkingDurationMs: 3500
	};

	const comp = new AssistantMessageComponent(thinkingMsg as any, true);
	screen.addChild(comp);
	const region = (comp as any).contentContainer.children.find((child: any) => child.child);
	if (!region) throw new Error("missing host MouseRegion");
	const nativeChild = region.child;
	let lines = comp.render(W).map(clean).filter(Boolean);
	if (!lines.some((l) => l.includes("Thought for 4s"))) {
		throw new Error(`MouseRegion-wrapped thinking did not collapse to Thought for 4s; got: ${JSON.stringify(lines)}`);
	}

	if (region.child !== nativeChild) throw new Error("thinking decoration replaced native mouse child");
	comp.setHideThinkingBlock(false);
	lines = comp.render(W).map(clean).filter(Boolean);
	if (!lines.some((l) => l.includes("Detailed reasoning wrapped in MouseRegion."))) {
		throw new Error(`MouseRegion-wrapped thinking did not expand; got: ${JSON.stringify(lines)}`);
	}
	const rawLines = comp.render(W).filter(Boolean);
	if (!rawLines.some((l) => l.includes("∴"))) {
		throw new Error(`expanded thinking missing ∴ glyph; got: ${JSON.stringify(rawLines)}`);
	}
	console.log("OK  MouseRegion wrapping: collapsed summary and expanded ∴ render correctly");
}

await stopScreen();
console.log("\nAll correctness checks passed.");
