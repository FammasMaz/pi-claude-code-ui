import { hostApi, rowRenderers, startToolSession } from "./host-api.mjs";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { register } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import "./ts-resolve-loader.mjs";
register("./ts-resolve-loader.mjs", import.meta.url);

// Unit coverage for click selection, scroll anchoring and reveal position. The
// real ScrollView dispatch path is covered separately in fullscreen-mouse.test.mjs.
process.env.COLORTERM = "truecolor";
const agentDir = mkdtempSync(join(tmpdir(), "click-toggle-"));
const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
process.env.PI_CODING_AGENT_DIR = agentDir;
writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ terminalTheme: false }));

const { ToolExecutionComponent } = await import("@earendil-works/pi-coding-agent");
const { Container } = await import("@earendil-works/pi-tui");
const themes = await import("../node_modules/@earendil-works/pi-coding-agent/dist/modes/interactive/theme/theme.js");
themes.initTheme("dark", false);
const extension = await import("../extensions/index.ts");
const interaction = await import("../extensions/presentation/interaction.ts");
const { toolRowPad } = await import("../extensions/presentation/groups.ts");

const tools = new Map<string, any>();
const handlers = new Map<string, any[]>();
extension.default({
	...hostApi,
	registerTool: (tool: any) => tools.set(tool.name, tool),
	registerCommand() {},
	registerShortcut() {},
	on(name: string, callback: any) { handlers.set(name, [...(handlers.get(name) ?? []), callback]); },
	getThinkingLevel: () => "off",
	getAllTools: () => [...tools.values()],
} as any);

test.after(() => {
	if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
	else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
	rmSync(agentDir, { recursive: true, force: true });
});

const plain = (text: string) => text.replace(/\x1b\[[0-9;]*m|\x1b\][^\x07]*\x07/g, "");

/** Pi's TUI as rows see it, with the fullscreen transcript's scroll view. */
async function fakeUi(t: test.TestContext, following: boolean) {
	const scrollCalls: Array<{ top: number; options?: unknown }> = [];
	const view = {
		isFollowingEnd: following,
		scrollTop: 40,
		scrollTo(top: number, options?: unknown) {
			scrollCalls.push({ top, options });
		},
	};
	const ui = { terminal: {}, requestRender() {}, getPrimaryScrollView: () => view };
	t.after(await startToolSession(handlers, ui));
	return { ui, scrollCalls };
}

function group(ui: any) {
	const chat = new Container();
	for (const [name, args, text] of [["read", { path: "a.ts" }, "1\n2"], ["bash", { command: "ls" }, "a"]] as const) {
		const row = new ToolExecutionComponent(name, `${name}-${Math.random()}`, args, { showImages: false }, rowRenderers(name), ui, agentDir) as any;
		row.setArgsComplete();
		row.updateResult({ content: [{ type: "text", text }], isError: false }, false);
		chat.addChild(row);
	}
	const [grouped] = chat.children as any[];
	return grouped;
}

/** A left click on the group's sentence (its first non-blank line), as pi dispatches it. */
function click(rows: any, clickCount: number) {
	const lines: string[] = rows.render(100); // also records where each row is, for hit-testing
	const y = lines.findIndex((line) => plain(line).trim());
	return { type: "click", button: "left", x: 5, y, width: 100, height: lines.length, screenY: 10 + y, clickCount };
}

test("a click toggles a group; the second click of a double-click does not undo it", async (t) => {
	const { ui } = await fakeUi(t, false);
	const rows = group(ui);
	assert.ok(rows.handleMouse(click(rows, 1))?.handled, "first click handled");
	assert.equal(rows.tools.every((tool: any) => tool.expanded === true), true, "expanded");
	assert.equal(rows.handleMouse(click(rows, 2)), undefined, "the double-click's second click is left to pi (word selection)");
	assert.equal(rows.tools.every((tool: any) => tool.expanded === true), true, "still expanded");
	assert.ok(rows.handleMouse(click(rows, 1))?.handled);
	assert.equal(rows.tools.some((tool: any) => tool.expanded === true), false, "a later single click collapses it");
});

test("expanding by click stops the transcript from following its end; collapsing leaves it alone", async (t) => {
	const { ui, scrollCalls } = await fakeUi(t, true);
	const rows = group(ui);
	rows.handleMouse(click(rows, 1));
	assert.deepEqual(scrollCalls, [{ top: 40, options: { disableFollow: true } }], "the row stays where it was clicked");
	rows.handleMouse(click(rows, 1));
	assert.equal(scrollCalls.length, 1, "no scrolling on collapse");
});

test("the new lines are revealed without pushing the clicked row's header off screen", () => {
	const reveal = interaction.revealScrollTop;
	// A 10-line viewport scrolled to line 40, so lines 40-49 are visible.
	assert.equal(reveal(42, 5, 40, 10), 40, "fits below: nothing moves");
	assert.equal(reveal(47, 6, 40, 10), 43, "overflows by 3: scroll down 3");
	assert.equal(reveal(47, 30, 40, 10), 47, "taller than the screen: the header goes to the top, no further");
	assert.equal(reveal(30, 20, 40, 10), 40, "header above the screen: never scroll back up");
});

test("a wrapped last line continues under blank space, not under a connector", () => {
	const row = new ToolExecutionComponent("read", "read-err", { path: "missing.ts" }, { showImages: false }, rowRenderers("read"), { requestRender() {} } as any, agentDir) as any;
	row.setArgsComplete();
	row.updateResult({ content: [{ type: "text", text: "ENOENT: no such file or directory, open '/tmp/a/very/long/path/that/wraps/missing.ts'" }], isError: true }, false);
	row.setExpanded(true);
	const lines = row.render(50).map(plain).filter((line: string) => line.trim());
	const last = lines.findIndex((line: string) => line.includes("└"));
	assert.ok(last >= 0 && last < lines.length - 1, `the error wraps: ${JSON.stringify(lines)}`);
	const corner = lines[last].indexOf("└");
	for (const continuation of lines.slice(last + 1)) {
		assert.notEqual(continuation[corner], "│", JSON.stringify(lines));
	}
});

test("a click on any line of an expanded group closes the whole group", async (t) => {
	const { ui } = await fakeUi(t, false);
	const rows = group(ui);
	assert.ok(rows.handleMouse(click(rows, 1))?.handled);
	assert.ok(rows.tools.every((tool: any) => tool.expanded === true), "the sentence opens every call");
	const lines: string[] = rows.render(100);
	const inner = lines.findIndex((line) => plain(line).includes("Bash"));
	assert.ok(inner > 1, "a line inside the group, below the sentence");
	assert.ok(rows.handleMouse({ type: "click", button: "left", x: 30, y: inner, width: 100, height: lines.length, screenY: 10 + inner, clickCount: 1 })?.handled);
	assert.ok(rows.tools.every((tool: any) => tool.expanded !== true), "every call closed, not just the one clicked");
	assert.ok(rows.handleMouse(click(rows, 1))?.handled);
	assert.ok(rows.tools.every((tool: any) => tool.expanded === true), "and the next click opens it again");
});

test("a group that is partly open closes on the next click instead of opening the rest", async (t) => {
	const { ui } = await fakeUi(t, false);
	const rows = group(ui);
	rows.tools[0].setExpanded(true);
	rows.expanded = true;
	assert.ok(rows.handleMouse(click(rows, 1))?.handled);
	assert.ok(rows.tools.every((tool: any) => tool.expanded !== true));
});

test("a press and release one cell apart is a click; a longer move is a drag", () => {
	const state = {};
	const applyClickSlop = (raw: Parameters<typeof interaction.applyClickSlop>[0]) => interaction.applyClickSlop(raw, state);
	const press = { button: 0, x: 10, y: 5 };
	assert.deepEqual(applyClickSlop(press), press);
	assert.equal(applyClickSlop({ button: 32, x: 11, y: 5 }), undefined, "a one-cell move while pressed is dropped");
	assert.deepEqual(applyClickSlop({ button: 0, x: 11, y: 6, release: true }), { button: 0, x: 10, y: 5, release: true }, "the release is reported at the press");

	applyClickSlop({ button: 0, x: 10, y: 5 });
	assert.deepEqual(applyClickSlop({ button: 32, x: 14, y: 5 }), { button: 32, x: 14, y: 5 }, "a real drag passes through");
	assert.deepEqual(applyClickSlop({ button: 32, x: 10, y: 5 }), { button: 32, x: 10, y: 5 }, "and stays a drag even if it comes back");
	assert.deepEqual(applyClickSlop({ button: 0, x: 11, y: 5, release: true }), { button: 0, x: 11, y: 5, release: true });

	assert.deepEqual(applyClickSlop({ button: 64, x: 3, y: 3 }), { button: 64, x: 3, y: 3 }, "wheel untouched");
	assert.deepEqual(applyClickSlop({ button: 35, x: 4, y: 4 }), { button: 35, x: 4, y: 4 }, "plain moves untouched");
	assert.deepEqual(applyClickSlop({ button: 2, x: 5, y: 5 }), { button: 2, x: 5, y: 5 }, "right button untouched");
});

test("a row's padding is measured from its label, so a blinking dot does not move the lines below", () => {
	assert.equal(toolRowPad(" ● Bash command"), 1);
	assert.equal(toolRowPad("   Bash command"), 1, "dot blinked off");
	assert.equal(toolRowPad(" \x1b[32m●\x1b[39m Bash"), 1);
	assert.equal(toolRowPad(" · Agent"), 1);
});

// pi's ScrollView, reduced to what the hold uses.
function fakeView(following: boolean) {
	const calls: string[] = [];
	const view = {
		isFollowingEnd: following,
		scrollTop: 40,
		scrollTo(top: number, options?: { disableFollow?: boolean }) {
			calls.push(`scrollTo ${top}${options?.disableFollow ? " hold" : ""}`);
			this.scrollTop = top;
			if (options?.disableFollow) this.isFollowingEnd = false;
		},
		scrollToEnd() {
			calls.push("scrollToEnd");
			this.isFollowingEnd = true;
		},
	};
	return { view, calls, tui: { getPrimaryScrollView: () => view, requestRender() {} } };
}

test("interleaved presses keep independent click origins and scroll holds", () => {
	const { dispatchMouseWithClickFixes: send, pressHoldsViewAtEnd } = interaction;
	const a = fakeView(true), b = fakeView(true);
	const pass = (raw: any) => raw.x;
	send(a.tui, { button: 0, x: 5, y: 3 }, pass);
	send(b.tui, { button: 0, x: 15, y: 3 }, pass);
	assert.ok(pressHoldsViewAtEnd(a.view));
	assert.ok(pressHoldsViewAtEnd(b.view));
	assert.equal(send(a.tui, { button: 0, x: 6, y: 3, release: true }, pass), 5);
	assert.equal(a.view.isFollowingEnd, true);
	assert.equal(b.view.isFollowingEnd, false);
	assert.equal(send(b.tui, { button: 0, x: 14, y: 3, release: true }, pass), 15);
	assert.equal(b.view.isFollowingEnd, true);
});

test("the stable Pi proxy authorizes only the current renderer on a reused terminal", async () => {
	const { bindMouse, mouseState, ownsMouse } = await import("../extensions/session/mouse.ts");
	const terminal = {};
	const first = { terminal, children: [] };
	const next = { terminal, children: [] };
	let current = first;
	const ui = new Proxy(first, { get: (_, key) => Reflect.get(current, key) });
	const owner = { active: true };
	const stop = bindMouse(ui, owner);
	assert.ok(ownsMouse(first));
	mouseState(first).press = { x: 1, y: 2, dragging: false };
	current = next;
	assert.ok(!ownsMouse(first));
	assert.ok(ownsMouse(next));
	assert.equal(mouseState(next).press, undefined);
	stop();
	assert.ok(!ownsMouse(next));
});

test("retiring a screen releases a press without revoking its replacement", async () => {
	const { bindMouse, mouse, ownsMouse } = await import("../extensions/session/mouse.ts");
	const { dispatchMouseWithClickFixes: send, pressHoldsViewAtEnd } = interaction;
	const { tui, view } = fakeView(true);
	const owner = { active: true };
	const old = bindMouse(tui, owner);
	send(tui, { button: 0, x: 5, y: 3 }, () => {});
	assert.ok(pressHoldsViewAtEnd(view));
	const current = bindMouse(tui, owner);
	assert.equal(view.isFollowingEnd, true);
	assert.ok(!pressHoldsViewAtEnd(view));
	old();
	assert.ok(ownsMouse(tui));
	const failure = new Error("host error");
	assert.throws(() => send(tui, { button: 0, x: 5, y: 3 }, () => { throw failure; }), e => e === failure);
	assert.equal(mouse.dispatch, undefined);
	current();
	assert.equal(mouse.screens.has(tui), false);
	assert.ok(!pressHoldsViewAtEnd(view));
});

test("the transcript holds still while the button is down, then follows its end again", () => {
	const { dispatchMouseWithClickFixes } = interaction;
	const seen: any[] = [];
	const pass = (raw: any) => { seen.push(raw); return undefined; };
	const { view, calls, tui } = fakeView(true);
	dispatchMouseWithClickFixes(tui, { button: 0, x: 5, y: 3 }, pass);
	assert.deepEqual(calls, ["scrollTo 40 hold"], "pressing stops the view from following new output");
	dispatchMouseWithClickFixes(tui, { button: 0, x: 5, y: 3, release: true }, pass);
	assert.deepEqual(calls, ["scrollTo 40 hold", "scrollToEnd"], "releasing follows the end again");
	assert.equal(view.isFollowingEnd, true);
	assert.equal(seen.length, 2);
});

test("after a click that opens a row, or a scroll during the press, the view stays where it is", async (t) => {
	const { dispatchMouseWithClickFixes } = interaction;
	// The click opens a group, which keeps the row in place (no snap back to the end).
	const { ui } = await fakeUi(t, false);
	const rows = group(ui);
	const opened = fakeView(true);
	dispatchMouseWithClickFixes(opened.tui, { button: 0, x: 5, y: 3 }, () => undefined);
	dispatchMouseWithClickFixes(opened.tui, { button: 0, x: 5, y: 3, release: true }, () => rows.handleMouse(click(rows, 1)));
	assert.ok(rows.tools.every((tool: any) => tool.expanded === true));
	assert.ok(!opened.calls.includes("scrollToEnd"), opened.calls.join(", "));
	// Something else scrolled the view while the button was down (a scrollbar drag).
	const dragged = fakeView(true);
	dispatchMouseWithClickFixes(dragged.tui, { button: 0, x: 99, y: 3 }, () => undefined);
	dragged.view.scrollTop = 12;
	dispatchMouseWithClickFixes(dragged.tui, { button: 0, x: 99, y: 3, release: true }, () => undefined);
	assert.ok(!dragged.calls.includes("scrollToEnd"), "no snap back after scrolling away");
	// A view that was not following is left alone.
	const still = fakeView(false);
	dispatchMouseWithClickFixes(still.tui, { button: 0, x: 5, y: 3 }, () => undefined);
	dispatchMouseWithClickFixes(still.tui, { button: 0, x: 5, y: 3, release: true }, () => undefined);
	assert.deepEqual(still.calls, []);
});

test("a press in the editor does not hold the transcript; a press in the transcript does", () => {
	const { dispatchMouseWithClickFixes, pressInsideScrollView } = interaction;
	let followSuppressed = false;
	const view = {
		scrollTop: 10, contentHeight: 30, viewportHeight: 20,
		get isFollowingEnd() { return !followSuppressed; },
		scrollTo(_top: number, o: any) { if (o?.disableFollow) followSuppressed = true; },
		scrollToEnd() { followSuppressed = false; },
	};
	const tui = {
		getPrimaryScrollView: () => view,
		requestRender() {},
		currentLayout: { root: { rect: { x: 0, y: 0, width: 80, height: 24 }, children: [
			{ scrollView: view, rect: { x: 0, y: 0, width: 80, height: 20 }, children: [] },
			{ rect: { x: 0, y: 20, width: 80, height: 4 }, children: [] },
		] } },
	};
	assert.equal(pressInsideScrollView(tui, view, 5, 5), true);
	assert.equal(pressInsideScrollView(tui, view, 5, 22), false);
	const noop = () => undefined;
	dispatchMouseWithClickFixes(tui, { button: 0, x: 5, y: 22 }, noop);
	assert.equal(followSuppressed, false, "editor press keeps following the end (no jump-to-latest indicator)");
	dispatchMouseWithClickFixes(tui, { button: 0, x: 5, y: 22, release: true }, noop);
	dispatchMouseWithClickFixes(tui, { button: 0, x: 5, y: 5 }, noop);
	assert.equal(followSuppressed, true, "transcript press holds the view");
	// A layout change while held clamps scrollTop to the new end; release must still restore follow.
	view.scrollTop = 8; view.contentHeight = 28;
	dispatchMouseWithClickFixes(tui, { button: 0, x: 5, y: 5, release: true }, noop);
	assert.equal(followSuppressed, false, "release restores follow when the view is still at its end");
});

test("pi's jump-to-latest indicator stays hidden while a press holds the view at its end (#47)", () => {
	const { dispatchMouseWithClickFixes, pressHoldsViewAtEnd } = interaction;
	let followSuppressed = false;
	const view = {
		scrollTop: 10, contentHeight: 30, viewportHeight: 20,
		get isFollowingEnd() { return !followSuppressed; },
		scrollTo(_top: number, o: any) { if (o?.disableFollow) followSuppressed = true; },
		scrollToEnd() { followSuppressed = false; },
	};
	const tui = {
		getPrimaryScrollView: () => view,
		requestRender() {},
		currentLayout: { root: { rect: { x: 0, y: 0, width: 80, height: 24 }, children: [
			{ scrollView: view, rect: { x: 0, y: 0, width: 80, height: 20 }, children: [] },
			{ rect: { x: 0, y: 20, width: 80, height: 4 }, children: [] },
		] } },
	};
	const noop = () => undefined;
	assert.equal(pressHoldsViewAtEnd(view), false, "nothing held before a press");
	dispatchMouseWithClickFixes(tui, { button: 0, x: 5, y: 5 }, noop);
	assert.equal(followSuppressed, true, "the transcript press holds the view");
	assert.equal(pressHoldsViewAtEnd(view), true, "held at the end: the indicator would lie, hide it");
	assert.equal(pressHoldsViewAtEnd({ scrollTop: 10, contentHeight: 30, viewportHeight: 20 }), false, "only the held view");
	// Output arrives while held: the view now really sits above the end, so the indicator is true.
	view.contentHeight = 34;
	assert.equal(pressHoldsViewAtEnd(view), false, "held view moved off the end: indicator shows");
	view.contentHeight = 30;
	dispatchMouseWithClickFixes(tui, { button: 0, x: 5, y: 5, release: true }, noop);
	assert.equal(followSuppressed, false, "release follows the end again");
	assert.equal(pressHoldsViewAtEnd(view), false, "nothing held after release");
	// A press in the editor never holds, so never hides the indicator either.
	dispatchMouseWithClickFixes(tui, { button: 0, x: 5, y: 22 }, noop);
	assert.equal(pressHoldsViewAtEnd(view), false);
	dispatchMouseWithClickFixes(tui, { button: 0, x: 5, y: 22, release: true }, noop);
});
