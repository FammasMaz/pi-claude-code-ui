import { hostApi, rowRenderers, startToolSession } from "./host-api.mjs";
import { settled } from "./settled.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { register } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Container, getKeybindings, KeybindingsManager, setKeybindings, TUI_KEYBINDINGS, visibleWidth } from "@earendil-works/pi-tui";

import "./ts-resolve-loader.mjs";
register("./ts-resolve-loader.mjs", import.meta.url);

// The window that shows one whole diff, without the terminal around it.
const { ToolExecutionComponent } = await import("@earendil-works/pi-coding-agent");
const { initTheme } = await import("../node_modules/@earendil-works/pi-coding-agent/dist/modes/interactive/theme/theme.js");
initTheme("dark", false);
Object.defineProperty(process.stdout, "columns", { configurable: true, value: 240 });

const handlers = new Map<string, any[]>();
const commands = new Map<string, any>();
const fakePi = {
	...hostApi, registerCommand(name: string, command: any) { commands.set(name, command); }, registerShortcut() {}, getThinkingLevel: () => "off",
	on(name: string, callback: any) { handlers.set(name, [...(handlers.get(name) ?? []), callback]); },
};
(await import("../extensions/index.ts")).default(fakePi as any);
const { configs } = await import("../extensions/session/config.ts");
const { parseDiff } = await import("../extensions/diff/lines.ts");
const { openDiffWindow } = await import("../extensions/presentation/diff-window.ts");

const cwd = mkdtempSync(join(tmpdir(), "diff-window-"));
test.after(() => rmSync(cwd, { recursive: true, force: true }));
const plain = (line: string) => line.replace(/\x1b\[[0-9;:]*m|\x1b\]8686;\w+\x07/g, "");
const code = (count: number, value: string) => Array.from({ length: count }, (_, i) => `const item${i} = "${value}"; // ${i}`).join("\n");
const key = { up: "\x1b[A", down: "\x1b[B", left: "\x1b[D", right: "\x1b[C", page: "\x1b[6~", home: "\x1b[H", end: "\x1b[F", escape: "\x1b" };

async function transcript(run: (view: any) => Promise<void> | void) {
	const chat = new Container();
	const view: any = {
		mode: "fullscreen", terminal: { rows: 20, columns: 240 }, children: [chat], requestRender() {},
		showOverlay(component: any) {
			view.window = component;
			return { hide() { view.window = undefined; } };
		},
	};
	let calls = 0;
	const add = (name: string, args: any, result?: any, renderers = rowRenderers(name)) => {
		const row = new ToolExecutionComponent(name, `call-${calls++}`, args, { showImages: false }, renderers, view, cwd) as any;
		// For history Pi only has the message with the result.
		if (result) row.updateResult({ role: "toolResult", content: [], isError: false, ...result });
		else row.setArgsComplete();
		chat.addChild(row);
		return row;
	};
	const stop = await startToolSession(handlers, view);
	const config = configs().views.get(view)!;
	try {
		await run(Object.assign(view, {
			config, stop, add,
			write: (path: string, before: string, after: string, language?: string) => add("write", { path, content: after }, { details: { _type: "diff", diff: parseDiff(before, after), language } }),
			edit(path: string, edits: Array<{ oldText: string; newText: string }>, result?: any) {
				writeFileSync(join(cwd, path), edits.map((edit) => edit.oldText).join("\n"));
				return add("edit", { path, edits }, result);
			},
			open: () => openDiffWindow(config),
			press(...keys: string[]) { for (const data of keys) view.window.handleInput(data); },
			lines: (width = 100): string[] => view.window.render(width).map(plain),
			click(row: any, find: RegExp, width = 100) {
				const lines = row.render(width) as string[], y = lines.findIndex((line) => find.test(plain(line)));
				assert.ok(y >= 0, "the row has such a line");
				row.handleMouse({ type: "press", button: "left", x: 5, y, screenX: 5, screenY: y, width, height: lines.length, clickCount: 1 });
				row.handleMouse({ type: "click", button: "left", x: 5, y, screenX: 5, screenY: y, width, height: lines.length, clickCount: 1 });
			},
		}));
	} finally {
		await stop();
	}
}

test("every line can be reached, in order and in full", () => transcript((view) => {
	const long = Array.from({ length: 600 }, (_, i) => `word${i}`).join(" "), wide = "漢字👩‍👩‍👧é".repeat(300);
	const before = code(300, "old"), after = [code(150, "new"), long, wide, code(150, "new")].join("\n");
	for (const width of [30, 100, 230]) {
		view.write("a.ts", before, after);
		assert.ok(view.open());
		const body = () => (view.lines(width) as string[]).slice(1, -1);
		const read = (step: string, rows: number) => {
			view.press(key.home);
			const all = body();
			for (let i = 0; i < 5000; i++) {
				view.press(step);
				const last = body();
				if (view.lines(width).at(-1).trimEnd().endsWith("end")) {
					// The last step may be shorter.
					const at = all.findIndex((_, from) => from > all.length - 19 && last.slice(0, all.length - from).every((line, j) => line === all[from + j]));
					return [...all, ...last.slice(all.length - at)];
				}
				all.push(...last.slice(-rows));
			}
			throw new Error("never at the end");
		};
		const all = read(key.down, 1);
		const content = (side: string) => all.map((line) => line.split("│").filter((_, i) => i % 2)).map((parts) => (side === "right" ? parts.at(-1) : parts[0]) ?? "").join("").replace(/\s/g, "");
		for (const text of [long, wide]) assert.ok(content(width === 230 ? "right" : "left").includes(text.replace(/\s/g, "")), `${width}: all of a long line`);
		for (let i = 0; i < 300; i++) assert.ok(all.some((line) => line.includes(`item${i} = "old"`)) || width === 30, `line ${i}`);
		assert.equal(read(key.page, 17).length, all.length, "pages leave nothing out");
	}
}));

test("rows fill the window at any size, and the end stays at the bottom", () => transcript((view) => {
	view.write("a.ts", code(100, "old"), `${code(100, "new")}\n${"漢👩‍👩‍👧x".repeat(200)}\n${"\uff9e".repeat(500)}\n\u093f\u0902abc\n🇹🇭ำກຳ\n${"\u093f\u0902".repeat(300)}`);
	view.open();
	for (const place of [key.home, key.end]) for (const rows of [3, 20, 90]) for (const width of [1, 8, 20, 33, 80, 200, 240]) {
		view.terminal.rows = rows;
		view.press(place);
		const lines: string[] = view.window.render(width);
		assert.equal(lines.length, rows);
		for (const line of lines) assert.equal(visibleWidth(line), width, `${rows}x${width}: ${JSON.stringify(plain(line))}`);
		assert.doesNotMatch(lines.join(""), /[\u0e33\u0eb3]/, "Pi would take these apart after measuring them");
		if (place === key.end) assert.ok(plain(lines.at(-2)!).trim() !== "", "no empty rows below a long diff");
	}
	view.terminal.rows = 20;
	view.press(key.end);
	const end = view.lines();
	view.press(key.down, key.page, key.end);
	assert.deepEqual(view.lines(), end);
	view.press(key.up);
	assert.equal(view.lines()[2], end[1]);
}));

test("a click on what an open row leaves out shows that diff, any other one closes the row", () => transcript((view) => {
	view.config.values.expandedPreviewMaxLines = 60;
	const edits = [1, 2, 3].map((n) => ({ oldText: code(40, `old${n}`), newText: code(40, `new${n}`) }));
	const row = view.edit("a.ts", edits, {});
	view.write("b.ts", "a", "b");
	view.click(row, /more diff lines/);
	assert.equal(view.window, undefined, "a closed row opens in place");
	assert.equal(row.expanded, true);
	const lines = (row.render(100) as string[]).map(plain);
	const hints = (hint: string) => (row.render(100) as string[]).filter((line) => plain(line).includes(hint)).length;
	assert.equal(hints("click or /cc-tools diff to see all"), 3);
	view.mode = "regular";
	row.invalidate();
	assert.deepEqual([hints("click"), hints("/cc-tools diff to see all")], [0, 3], "there are no clicks in this mode");
	view.mode = "fullscreen";
	row.invalidate();
	row.handleMouse({ type: "click", button: "left", x: 5, y: lines.findIndex((line) => line.includes("Edit 2/3")) + 23, width: 100, height: lines.length, screenX: 5, screenY: 0, clickCount: 1 });
	assert.match(view.lines()[0], /Edit a\.ts \(2\/3\) .* 2 of 4/);
	assert.match(view.lines()[2], /old2/);
	view.press(key.right, key.right);
	assert.match(view.lines()[0], /Write b\.ts .* 4 of 4/);
	view.press(key.right, key.left);
	assert.match(view.lines()[0], /Edit a\.ts \(3\/3\)/);
	view.press(key.escape);
	assert.equal(view.window, undefined);
	assert.equal(row.expanded, true);
	view.click(row, /Edit 1\/3/);
	assert.equal(row.expanded, false);
}));

/** As from an extension that puts its own renderers around those of this one. */
const wrapped = (name: string) => {
	const { renderCall, renderResult } = rowRenderers(name);
	return { renderCall: (...args: any[]) => (renderCall as any)(...args), renderResult: (...args: any[]) => (renderResult as any)(...args) } as any;
};

test("a row that another extension wraps says the same, and its diffs open too", () => transcript((view) => {
	view.config.values.expandedPreviewMaxLines = 10;
	// Pi draws its own frame around these rows.
	const says = (row: any) => (row.render(100) as string[]).map((line) => plain(line).trim().replace(/─+/g, "─")).filter(Boolean);
	const edits = [{ oldText: code(20, "old"), newText: code(20, "new") }], place = { oldLine: 7, newLine: 7 };
	const patchText = `*** Begin Patch\n*** Update File: a.ts\n@@ -3 +3 @@\n${code(20, "old").replace(/^/gm, "-")}\n${code(20, "new").replace(/^/gm, "+")}\n*** End Patch`;
	const cases: Array<[string, any, any, RegExp]> = [
		["edit", { path: "a.ts", edits }, { details: { preview: [place], executed: { path: "a.ts", edits } } }, /old/],
		["apply_patch", { patchText }, {}, /old/],
		["write", { path: "b.ts", content: "a\nb" }, { details: { _type: "new", lines: 2, filePath: "b.ts" } }, /Create b\.ts/],
		["bash", { command: "sed -i s/a/b/ c.ts" }, { details: { fileEdits: false } }, /Bash sed/],
		["their_tool", { query: "x" }, { content: [{ type: "text", text: "no\nmore" }], isError: true }, /no/],
	];
	for (const [name, args, result, expected] of cases) {
		const [own, other] = [undefined, wrapped(name)].map((renderers) => view.add(name, args, undefined, renderers));
		for (const partial of [true, false]) {
			for (const row of [own, other]) {
				row.markExecutionStarted();
				row.updateResult(partial ? { content: [{ type: "text", text: "one\ntwo" }], isError: false } : { content: [], isError: false, ...result }, partial);
			}
			assert.deepEqual(says(other), says(own), name);
		}
		const [saved, history] = [undefined, wrapped(name)].map((renderers) => view.add(name, args, result, renderers));
		assert.deepEqual(says(history), says(saved), `${name} from history`);
		assert.match(says(history).join("\n"), expected);
	}
	// Only the header is theirs.
	const header = { ...rowRenderers("edit"), renderCall: () => new Container() } as any;
	assert.match(says(view.add("edit", { path: "a.ts", edits }, { details: { preview: [place] } }, header)).join("\n"), /\+20 -20.* at line 7/);
	// Theirs until there is a result.
	const { renderCall } = rowRenderers("write") as any;
	const late = { ...rowRenderers("write"), renderCall: (args: any, theme: any, ctx: any) => ctx.isPartial ? new Container() : renderCall(args, theme, ctx) } as any;
	assert.match(says(view.add("write", { path: "b.ts", content: "a" }, { details: { _type: "new", lines: 1, filePath: "b.ts" } }, late)).join("\n"), /Create b\.ts/);
	const row = view.add("edit", { path: "last.ts", edits }, { details: { preview: [place] } }, wrapped("edit"));
	view.open();
	assert.match(view.lines()[0], /Edit last\.ts/);
	view.press(key.escape);
	row.setExpanded(true);
	view.click(row, /click or \/cc-tools diff to see all/);
	assert.match(view.lines()[0], /Edit last\.ts/);
}));

test("/cc-tools diff opens the latest diff, and tells when there is none", () => transcript(async (view) => {
	const notes: string[] = [], ctx = { hasUI: true, mode: "tui", sessionManager: {}, ui: { notify: (text: string) => notes.push(text) } };
	configs().managers.set(ctx.sessionManager, view.config);
	const run = () => commands.get("cc-tools").handler("diff", ctx);
	await run();
	assert.deepEqual(notes, ["No diffs in the transcript yet"]);
	view.edit("a.ts", [{ oldText: "a", newText: "b" }], { isError: true, content: [{ type: "text", text: "no" }] });
	await run();
	assert.match(view.lines()[0], /Edit a\.ts \(failed\)/);
	assert.doesNotMatch(view.lines()[0], /1 of 1/);
	assert.equal(notes.length, 1);
}));

test("a saved diff that makes no sense is left out", () => transcript((view) => {
	const line = { type: "add", oldNum: null, newNum: 1, content: "text" };
	view.add("write", { path: "x.ts", content: "" }, { details: { _type: "diff", writtenPath: 4, diff: parseDiff("a", "b") } });
	view.add("bash", { command: "sed -i s/a/b/ y.ts" }, { details: { fileEdits: [null] } });
	view.add("bash", { command: "sed -i s/a/b/ y.ts" }, { details: { fileEdits: [{ path: "y.ts", diff: { lines: [null], added: 1, removed: 0 } }] } });
	view.write("c.txt", "a", "b");
	for (const counts of [{ omitted: { toString: 5 } }, { added: null }, { removed: -1 }]) {
		view.add("bash", { command: "sed -i s/a/b/ y.ts" }, { details: { fileEdits: [{ path: "y.ts", diff: { ...parseDiff("a", "b"), ...counts } }] } });
	}
	for (const wrong of [null, { ...line, content: null }, { ...line, newNum: -1 }, { ...line, type: "x" }]) {
		view.add("write", { path: "a.txt", content: "" }, { details: { _type: "diff", diff: { lines: [line, wrong], added: 1, removed: 0, chars: 4 } } });
		view.open();
		assert.match(view.lines()[0], /Write c\.txt/);
		assert.doesNotMatch(view.lines()[0], / of /);
		view.press(key.escape);
	}
}));

test("keys that come faster than drawings do what they say", () => transcript((view) => {
	view.write("a.ts", code(100, "old"), code(100, "new"));
	view.open();
	view.press(key.end, key.down);
	view.lines();
	view.press(key.end);
	const end = view.lines();
	view.press(key.home);
	view.lines();
	view.press(key.end, key.down, key.up);
	assert.equal(view.lines()[2], end[1]);
	view.press(key.home, key.page, key.down);
	assert.match(view.lines()[1], /item18 = "old"/);
	view.write("b.ts", "a", "b");
	view.open();
	view.press(key.left, key.page);
	assert.match(view.lines()[1], /item17 = "old"/);
	view.press(key.escape);
	view.open();
	view.press(key.left, key.page);
	assert.match(view.lines()[1], /item17 = "old"/, "also before the first drawing");
}));

test("another layout keeps the place", () => transcript((view) => {
	view.write("a.ts", code(200, "old"), code(200, "new"));
	view.open();
	view.lines(230);
	view.press(...Array(5).fill(key.page));
	const place = view.lines(230)[1].match(/item\d+ /)![0];
	assert.ok(view.lines(100)[1].includes(place));
	assert.ok(view.lines(230)[1].includes(place));
	view.press(key.end);
	view.lines(230);
	assert.match(view.lines(100).at(-1)!, /end $/);
	assert.match(view.lines(100).at(-2)!, /item199 = "new"/);
	view.terminal.rows = 10;
	assert.match(view.lines(100).at(-2)!, /item199 = "new"/, "the end stays the end in a lower window");
	view.terminal.rows = 20;
	view.press(...Array(5).fill("\x1b[5~"));
	const added = view.lines(100)[1];
	assert.match(added, /item\d+ = "new"/);
	view.lines(230);
	assert.equal(view.lines(100)[1], added, "back on the side it was on");
	for (const presses of [[], ...[10, 21].map((pages) => [...Array(pages).fill(key.page), key.up])]) {
		view.press(key.home, ...presses);
		const [, first] = view.lines(100);
		view.lines(230);
		view.terminal.rows = 40;
		view.lines(230);
		view.terminal.rows = 20;
		assert.equal(view.lines(100)[1], first, "where it was, however little of it is left below");
	}
	view.press(key.end);
	view.config.values.diffLayout = "unified";
	assert.match(view.lines(230).at(-1)!, /end $/);
	delete view.config.values.diffLayout;
	view.press(key.escape);

	view.write("long.txt", "", "漢字".repeat(5000));
	view.open();
	view.press(key.end);
	view.lines(230);
	assert.match(view.lines(100).at(-1)!, /end $/);
	view.press(key.escape);
	view.write("short.txt", "", code(15, "a"));
	view.open();
	view.lines(100);
	view.terminal.rows = 10;
	assert.match(view.lines(100)[1], /item0/, "what fitted in the window has no end to stay at");
}));

test("changed words show in all that is on screen, however long that takes", () => transcript(async (view) => {
	view.config.values.diffLayout = "split";
	view.terminal.rows = 82;
	const text = (word: string) => Array.from({ length: 80 }, (_, i) => `longer_prefix_name${i} ${`${word} `.repeat(34)}`).join("\n");
	view.write("a.txt", text("a"), `${text("b")}\ntail`);
	view.open();
	const lines: string[] = await settled(view.window, 205);
	const word = lines.slice(1, -1).map((line) => new Set(line.split("│")[1].match(/\x1b\[48;[\d;]+m/g)).size);
	assert.ok(word.every((backgrounds: number) => backgrounds > 1), String(word));
}));

test("lines drawn before their colors get them when a later drawing completes them", () => transcript(async (view) => {
	view.config.values.diffLayout = "split";
	view.terminal.rows = 60;
	const text = (word: string) => Array.from({ length: 64 }, (_, i) => `name${i} longer ${word}`).join("\n");
	view.write("a.txt", text("a"), `${text("b")}\n${"tail\n".repeat(64)}`);
	view.open();
	const { now } = performance;
	try {
		performance.now = () => Infinity;
		view.lines(205);
		performance.now = () => 0;
		view.press(key.end);
		view.lines(205);
	} finally {
		performance.now = now;
	}
	view.press(key.home);
	const lines: string[] = await settled(view.window, 205);
	assert.ok(lines.slice(1, -1).every((line) => new Set(line.split("│")[1].match(/\x1b\[48;[\d;]+m/g)).size > 1));
}));

test("Escape closes the window whatever keys are configured", () => transcript((view) => {
	view.write("a.ts", "a", "b");
	view.open();
	const keys = getKeybindings();
	setKeybindings(new KeybindingsManager(TUI_KEYBINDINGS, { "tui.select.cancel": [] }));
	try {
		view.press(key.escape);
	} finally {
		setKeybindings(keys);
	}
	assert.equal(view.window, undefined);
}));

test("a narrow title still tells what was not saved", () => transcript((view) => {
	const row = view.write("src/components/editor/interactive-mode.ts", "", "a\nb");
	row.result.details.diff.omitted = 10000;
	view.open();
	assert.match(view.lines(80)[0], /^ Write src\/.*….* 10000 changed lines not saved/);
	assert.match(view.lines(160)[0], /interactive-mode\.ts .* split • 10000/);
}));

test("colors follow, also after a jump to the end, and stop when the window or the session does", () => transcript(async (view) => {
	view.write("a.py", "", code(6000, "x").replaceAll("const", "import"), "python");
	view.open();
	view.press(key.end);
	const first: string[] = view.window.render(100);
	const last: string[] = await settled(view.window, 100);
	assert.deepEqual(last.map(plain), first.map(plain));
	assert.ok(last[5].length > first[5].length);

	view.write("b.py", "", code(6000, "y"), "python");
	view.press(key.escape);
	view.open();
	view.press(key.end);
	view.window.render(100);
	assert.equal(configs().coloring!.size, 1);
	view.press(key.escape);
	await new Promise((done) => setImmediate(done));
	assert.equal(configs().coloring!.size, 0);

	view.open();
	await view.stop();
	assert.equal(view.window, undefined);
}));

test("colors that stop within a long line leave its characters whole", () => transcript(async (view) => {
	view.terminal.rows = 200;
	const text = (word: string) => `const a = "${`${word} `.padEnd(1988, "x")}😀${"y".repeat(1998)}😀${"z".repeat(50)}";`;
	assert.deepEqual([text("a").indexOf("😀"), text("a").lastIndexOf("😀")], [1999, 3999]);
	view.write("a.ts", text("old"), text("new"), "typescript");
	view.open();
	const drawn = (await settled(view.window, 100) as string[]).join("\n");
	assert.equal(drawn.split("😀").length, 5);
	assert.doesNotMatch(drawn, /\p{Surrogate}/u);
}));
