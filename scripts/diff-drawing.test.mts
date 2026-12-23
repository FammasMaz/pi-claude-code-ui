import { hostApi, rowRenderers, startToolSession } from "./host-api.mjs";
import { settled } from "./settled.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { register } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { visibleWidth } from "@earendil-works/pi-tui";

import { bundledLanguages, getSingletonHighlighter } from "shiki";

import "./ts-resolve-loader.mjs";
register("./ts-resolve-loader.mjs", import.meta.url);

// How a diff gets on the screen: at once and without colors that take long, then once more with all of them.
const { ToolExecutionComponent } = await import("@earendil-works/pi-coding-agent");
const { initTheme } = await import("../node_modules/@earendil-works/pi-coding-agent/dist/modes/interactive/theme/theme.js");
initTheme("dark", false);
Object.defineProperty(process.stdout, "columns", { configurable: true, value: 240 });

const handlers = new Map<string, any[]>();
const fakePi = { ...hostApi, registerCommand() {}, registerShortcut() {}, on(name: string, callback: any) { handlers.set(name, [...(handlers.get(name) ?? []), callback]); }, getThinkingLevel: () => "off" };
(await import("../extensions/index.ts")).default(fakePi as any);
const { configs } = await import("../extensions/session/config.ts");
const { parseDiff } = await import("../extensions/diff/lines.ts");
const { diffBlock, lang } = await import("../extensions/presentation/diff-view.ts");
const { diffColoring, stopColoring } = await import("../extensions/presentation/diff-color-queue.ts");
const { displayed } = await import("../extensions/presentation/diff-colors.ts");
const { ToolText } = await import("../extensions/presentation/text.ts");
const { inView } = await import("../extensions/session/scope.ts");
const { applyThemePaletteIfNeeded, diffCard, palette, renderTheme } = await import("../extensions/presentation/palette.ts");
const { blockMark } = await import("../extensions/presentation/ansi.ts");

const cwd = mkdtempSync(join(tmpdir(), "diff-drawing-"));
test.after(() => rmSync(cwd, { recursive: true, force: true }));
const ui = { terminal: {}, requestRender() {} };
const stop = await startToolSession(handlers, ui);
const config = configs().views.get(ui)!, settings = config.values;

const plain = (line: string) => line.replace(/\x1b\[[0-9;:]*m/g, "");
let calls = 0;
function editRow(edits: Array<{ oldText: string; newText: string }>, { view = ui, name = "a.ts", expanded = false, outputPad = 1, renderers = rowRenderers("edit") } = {}) {
	const path = join(cwd, `${calls}-${name}`);
	writeFileSync(path, edits.map((edit) => edit.oldText).join("\n"));
	const row = new ToolExecutionComponent("edit", `call-${calls++}`, { path, edits }, { showImages: false, outputPad }, renderers, view as any, cwd) as any;
	row.setArgsComplete();
	row.setExpanded(expanded);
	return row;
}
const code = (count: number, value: string) => Array.from({ length: count }, (_, i) => `export const item${i} = { id: ${i}, name: "${value}" }; // ${value} ${i}`).join("\n");

test("colors never change the rows, and come to all diffs at once", async () => {
	const rows = [1, 2, 3].map((n) => editRow([{ oldText: code(600, `old${n}`), newText: code(600, `new${n}`) }], { expanded: true }));
	const first = rows.map((row) => row.render(200));
	assert.ok(configs().coloring!.size > 0, "too much to color in the first frame");
	// Only what changed: a slow machine draws thousands of frames until then.
	const text = (frame: string[][]) => frame.map((lines) => lines.join("\n")).join("\n");
	let last = first, changes = 0;
	while (configs().coloring!.size > 0) {
		await new Promise((done) => setImmediate(done));
		const frame = rows.map((row) => row.render(200));
		if (frame.some((lines, i) => lines !== last[i]) && text(frame) !== text(last)) changes++;
		last = frame;
	}
	assert.equal(changes, 1);
	last.forEach((lines, i) => {
		assert.notDeepEqual(lines, first[i]);
		assert.deepEqual(lines.map(plain), first[i].map(plain));
	});
	assert.equal(rows[0].render(200), rows[0].render(200), "nothing is drawn again");
});

test("in fullscreen mode the latest diffs get their colors first, a few times a second", async () => {
	const rows = Array.from({ length: 40 }, (_, n) => editRow([{ oldText: code(20, `early${n}`), newText: code(20, `late${n}`) }]));
	(ui as any).mode = "fullscreen";
	const { now } = performance;
	// Every look at the clock takes a millisecond, however fast the machine is.
	let time = now.call(performance);
	performance.now = () => ++time;
	const rounds: Array<{ at: number; rows: number[] }> = [];
	try {
		const first = rows.map((row) => row.render(200)), seen = new Set<number>();
		while (configs().coloring!.size > 0) {
			await new Promise((done) => setImmediate(done));
			const fresh = rows.flatMap((row, i) => !seen.has(i) && row.render(200) !== first[i] ? [i] : []);
			if (fresh.length) rounds.push({ at: time, rows: fresh });
			for (const i of fresh) seen.add(i);
		}
	} finally {
		performance.now = now;
		delete (ui as any).mode;
	}
	assert.ok(rounds.length > 2, "not all at once");
	assert.deepEqual(rounds.flatMap((round) => round.rows.reverse()), rows.map((_, i) => i).reverse());
	// The last round comes as soon as there is nothing left to do.
	rounds.slice(1, -1).forEach((round, i) => assert.ok(round.at - rounds[i].at > 80, `${round.at - rounds[i].at} ms`));
});

test("colors are kept while a row waits for them, and may be dropped once none does", async () => {
	// Two lines each for a context line, which costs least.
	const unchanged = (count: number) => ({
		lines: Array.from({ length: count }, (_, i) => ({ type: "ctx" as const, oldNum: i + 1, newNum: i + 1, content: "1" })), added: 0, removed: 0, chars: 0,
	});
	const lines = (size: number) => ({ old: size, now: size, pairs: [] });
	const more = 100_000, colorMore = () => {
		const diff = unchanged(more);
		const { size } = configs().scope.run({ config, view: false } as any, () => diffColoring(diff, "json", lines(more), {}, () => {}, true));
		assert.equal(size, 2 * more, "as much as is kept");
	};
	const idle = async () => { while (configs().coloring!.size > 0) await new Promise((done) => setImmediate(done)); };
	for (const shared of [false, true]) {
		const diff = unchanged(20_000), row = {}, other = {};
		let redraws = 0;
		const draw = (size: number, by = row) => inView(config, () => diffColoring(diff, "json", lines(size), by, () => { redraws++; }));
		draw(10);
		await idle();
		redraws = 0;
		const coloring = draw(20_000);
		assert.ok(configs().coloring!.size > 0, "too much for one frame");
		if (shared) draw(10, other);
		colorMore();
		await idle();
		assert.ok(draw(20_000) === coloring);
		assert.equal(redraws, 1);
		assert.equal(configs().coloring!.size, 0);
	}
	// More on the screen than is kept, and drawn again one after another.
	const rows = Array.from({ length: 6 }, () => ({ diff: unchanged(20_000), redraws: 0 }));
	const drawRow = (row: any) => inView(config, () => diffColoring(row.diff, "json", lines(20_000), row, () => { row.redraws++; }));
	const colorings = rows.map(drawRow);
	while (configs().coloring!.size > 0) {
		// Something else is drawn all the while, also right before these get their colors.
		drawRow({ diff: unchanged(1), redraws: 0 });
		await new Promise((done) => setImmediate(done));
	}
	rows.forEach((row, i) => assert.ok(drawRow(row) === colorings[i], `row ${i}`));
	assert.equal(configs().coloring!.size, 0);
	assert.deepEqual(rows.map((row) => row.redraws), [1, 1, 1, 1, 1, 1]);
	colorMore();
	assert.ok(drawRow(rows[5]) !== colorings[5]);
	await idle();

	// No drawing follows: the row is gone, or out of sight.
	for (const leave of [async (row: object) => stopColoring(row), idle]) {
		const row = {}, draw = (diff: any) => inView(config, () => diffColoring(diff, "json", lines(20_000), row, () => {}));
		const diff = unchanged(20_000), coloring = draw(diff);
		await leave(row);
		draw(unchanged(20_000));
		await idle();
		colorMore();
		assert.ok(draw(diff) !== coloring);
		await idle();
	}

	const whole = unchanged(more + 1), drawWhole = () => inView(config, () => diffColoring(whole, "json", lines(more + 1), rows, () => {}));
	const wholeColoring = drawWhole();
	await idle();
	for (let i = 0; i < 2; i++) {
		assert.ok(drawWhole() === wholeColoring, "one that is larger than all that is kept, as in a window of its own");
		await new Promise((done) => setImmediate(done));
	}

	// Many that nobody draws again leave room for the next ones.
	const frame = () => new Promise((done) => setImmediate(done));
	const draw = (diff: any, size: number, row = {}) => inView(config, () => diffColoring(diff, "json", lines(size), row, () => {}));
	// The last one is colored first, so it is the longest unused.
	const unseen = Array.from({ length: 6 }, () => unchanged(20_000)), [last] = unseen.map((diff) => draw(diff, 20_000)).reverse();
	await idle();
	const small = [unchanged(10), unchanged(10)], before = [];
	for (const diff of small) {
		before.push(draw(diff, 10));
		await frame();
	}
	assert.ok(draw(small[0], 10) === before[0]);
	assert.ok(draw(unseen[5], 20_000) !== last);
	await idle();

	const closed = Array.from({ length: 6 }, () => unchanged(20_000)), [other] = closed.map((diff) => draw(diff, 20_000)).reverse();
	await idle();
	stopColoring({});
	await frame();
	assert.ok(draw(closed[5], 20_000) !== other, "without another drawing");
	await idle();
});

test("a row with many diffs is built again only once for their colors", async () => {
	const edits = Array.from({ length: 300 }, (_, i) => ({ oldText: `const a = ${i};`, newText: `let b = ${i}; ${"x ".repeat(40)}` }));
	// Loading another language takes longer than any frame.
	const row = editRow(edits, { expanded: true, name: "a.rb" });
	let built = 0;
	const { invalidate } = row;
	row.invalidate = function () { built++; return invalidate.call(this); };
	row.render(200);
	assert.ok(configs().coloring!.size > 0);
	await settled(row, 200);
	assert.equal(built, 1);
});

test("every row that shows a diff gets its colors", async () => {
	const diff = parseDiff(code(600, "old"), code(600, "new"));
	const rows = [false, true].map((expanded) => {
		const row = new ToolExecutionComponent("write", `call-${calls++}`, { path: "a.ts", content: "" }, { showImages: false }, rowRenderers("write"), ui as any, cwd) as any;
		row.updateResult({ content: [], details: { _type: "diff", diff, language: "python" }, isError: false });
		row.setExpanded(expanded);
		return row;
	});
	const first = rows.map((row) => row.render(100).join("\n"));
	await settled(rows[1], 100);
	const last = rows.map((row) => row.render(100).join("\n"));
	first.forEach((frame, i) => {
		assert.equal(plain(last[i]), plain(frame));
		assert.ok(last[i].length > frame.length, `row ${i}`);
	});
});

const colorsWith = (values: object, theme = renderTheme()) =>
	configs().scope.run({ config: { ...config, [Symbol.for("pi-claude-code-ui:palette:v2")]: undefined, values: { ...settings, ...values } }, view: false }, () => {
		applyThemePaletteIfNeeded(theme);
		return palette();
	});

test("a color of one's own leaves the others as they are", () => {
	const own = colorsWith({}), fields = ["BG_ADD", "BG_DEL", "BG_ADD_W", "BG_DEL_W", "BG_GUTTER_ADD", "BG_GUTTER_DEL", "FG_ADD", "FG_DEL"] as const;
	const changed = (diffColors: object) => {
		const colors = colorsWith({ diffColors });
		return fields.filter((field) => colors[field] !== own[field]).map((field) => [field, colors[field]]);
	};
	assert.deepEqual(changed({ fgAdd: "#00cc44" }), [["FG_ADD", "\x1b[38;2;0;204;68m"]]);
	assert.deepEqual(changed({ bgDel: "#331111" }), [["BG_DEL", "\x1b[48;2;51;17;17m"]]);
	assert.deepEqual(changed({ shikiTheme: "nord" }), []);
});

test("a color in the settings that is none counts as not set", () => {
	for (const values of [{}, { diffTheme: "midnight" }]) {
		const { BG_ADD } = colorsWith(values);
		for (const diffColors of [null, { bgAdd: "red" }, { bgAdd: null }]) assert.equal(colorsWith({ ...values, diffColors }).BG_ADD, BG_ADD);
	}
	assert.equal(colorsWith({ diffTheme: "toString" }).hasPreset, false);
});

test("code on dark rows has light colors, also in a light theme", async () => {
	const { getThemeByName } = await import("../node_modules/@earendil-works/pi-coding-agent/dist/modes/interactive/theme/theme.js");
	const light = getThemeByName("light")!;
	assert.equal(colorsWith({}, light).onLightBg, true);
	for (const values of [{ themeAdaptive: false }, { diffTheme: "midnight" }]) {
		const { onLightBg, DIFF_THEME, BG_ADD } = colorsWith(values, light);
		assert.deepEqual([onLightBg, DIFF_THEME], [false, "github-dark"]);
		assert.ok(/48;2;(\d+)/.exec(BG_ADD)![1] < "80", BG_ADD);
	}
});

test("dark diffs in a light theme are dark as a whole, their unchanged lines too", async () => {
	const { getThemeByName } = await import("../node_modules/@earendil-works/pi-coding-agent/dist/modes/interactive/theme/theme.js");
	const lines = [{ type: "ctx", content: "const a = 1;", oldNum: 1, newNum: 1 }, { type: "add", content: "const b = 2;", oldNum: null, newNum: 2 }];
	const drawn = (values: object, name: string, width: number) => {
		const state = { ...config, [Symbol.for("pi-claude-code-ui:palette:v2")]: undefined, values: { ...settings, ...values } };
		return configs().scope.run({ config: state, view: false }, () => {
			const theme = getThemeByName(name)!;
			applyThemePaletteIfNeeded(theme);
			const block = diffBlock({ lines, added: 1, removed: 0, chars: 24 } as any, "typescript", 50, { state: {}, expanded: true } as any);
			return [block.draw(width, 0), diffCard()] as const;
		});
	};
	for (const width of [16, 60, 170, 260]) for (const values of [{ themeAdaptive: false }, { diffTheme: "midnight" }]) {
		const [rows, card] = drawn(values, "light", width);
		assert.match(card, /48;2;/);
		assert.ok(rows.length > 3);
		for (const row of rows) {
			assert.ok(row.startsWith(card));
			// Every end of a background, but the last, is followed by one.
			assert.doesNotMatch(row.replace(/\x1b\[0m\x1b\[49m *$/, ""), /\x1b\[(?:0|49)m(?!\x1b\[(?:48|49))/);
			assert.equal(visibleWidth(row), width);
		}
		assert.equal(drawn(values, "dark", width)[1], "");
	}
	assert.equal(drawn({}, "light", 60)[1], "");

	// The terminal's own colors may be the same behind both themes.
	const state = { ...config, [Symbol.for("pi-claude-code-ui:palette:v2")]: undefined, values: { ...settings, themeAdaptive: false } };
	configs().scope.run({ config: state, view: false }, () => {
		applyThemePaletteIfNeeded(getThemeByName("dark")!);
		const block = diffBlock({ lines, added: 1, removed: 0, chars: 24 } as any, "typescript", 50, { state: {}, expanded: true } as any);
		const before = block.version;
		applyThemePaletteIfNeeded(getThemeByName("light")!);
		assert.notEqual(block.version, before);
	});
});

test("diffTheme names a preset, or a Shiki theme for the code", () => {
	const colors = (diffTheme?: string) => colorsWith({ diffTheme });
	const own = colors(), named = colors("dracula"), preset = colors("midnight");
	assert.equal(typeof own.DIFF_THEME, "object", "the pi theme's own colors");
	assert.deepEqual([named.DIFF_THEME, named.BG_ADD], ["dracula", own.BG_ADD]);
	assert.notEqual(preset.BG_ADD, own.BG_ADD);
	assert.notEqual(preset.DIFF_THEME, "midnight");
});

test("lines have the colors they have in the whole file", async () => {
	await settled(editRow([{ oldText: "let a = 1;", newText: "let a = 2;" }]), 100);
	const { DIFF_THEME: theme } = configs().scope.run({ config, view: false }, palette);
	const highlighter = await getSingletonHighlighter({ themes: [theme as any], langs: ["typescript"] });
	const pieces = ["/* open", "close */", "const a = `text", "${value}`;", "return /x/g;", "", "\tif (a < b) {", "}", "// note", "'it'", "class A<T> {}", "word */ more"];
	let seed = 7;
	const random = (below: number) => ((seed = Math.imul(seed, 1103515245) + 12345) >>> 16) % below;
	// Which visible characters have the same color as the one before.
	const changes = (text: string, ends: number[], values: string[]) => {
		let last: string | undefined, span = 0;
		return [...text].map((char, i) => {
			while (ends[span] <= i) span++;
			if (!/\S/.test(char)) return " ";
			const same = values[span] === last;
			last = values[span];
			return same ? "=" : "!";
		}).join("");
	};
	const check = (side: any, lines: string[], label: string) => {
		const tokens = highlighter.codeToTokensBase(lines.join("\n"), { lang: "typescript", theme: typeof theme === "string" ? theme : (theme as any).name });
		tokens.forEach((line, i) => {
			const expected: number[] = [];
			for (const { content } of line) expected.push((expected.at(-1) ?? 0) + displayed(content).length);
			const { ends, styles } = side.spans[i], text = displayed(lines[i]);
			// Colors that look alike to the theme's reader may be one here, never the other way round.
			const wanted = changes(text, expected, line.map(({ color, fontStyle }) => `${color}${fontStyle}`));
			assert.equal(changes(text, ends, styles.map((style: any) => style.on)), wanted, `${label}, line ${i}: ${text}`);
		});
	};
	let compared = 0;
	for (let round = 0; round < 200; round++) {
		const before = Array.from({ length: 10 + random(30) }, () => pieces[random(pieces.length)]);
		const after = before.flatMap((line) => random(4) ? [line] : random(2) ? [] : [pieces[random(pieces.length)], line]);
		const diff = parseDiff(before.join("\n"), after.join("\n"));
		// Only a diff whose lines all follow each other has the colors of the whole file.
		const side = (type: string) => diff.lines.filter((line) => line.type === "ctx" || line.type === type).map((line) => line.content);
		const old = side("del"), now = side("add");
		if (old.join("\n") !== before.join("\n") || now.join("\n") !== after.join("\n")) continue;
		const both = configs().scope.run({ config, view: false }, () => diffColoring(diff, "typescript", { old: old.length, now: now.length, pairs: [] }, {}, () => {}, true));
		check(both.old, before, `old side of round ${round}`);
		check(both.now, after, `new side of round ${round}`);
		compared += old.length;
	}
	assert.ok(compared > 500);
});

test("code inside of Markdown is colored, also when another language comes in the middle of it", async () => {
	const fence = ["# Title", "```python", 'def f(x): return "text" + str(1)', "```", "more *text*"];
	const text = Array.from({ length: 40 }, () => fence).flat();
	await settled(editRow([{ oldText: "a", newText: fence.join("\n") }], { name: "a.md" }), 100);
	const { DIFF_THEME: theme } = configs().scope.run({ config, view: false }, palette);
	const color = (diff: any, count: number) => configs().scope.run({ config, view: false }, () =>
		diffColoring(diff, "markdown", { old: 0, now: count, pairs: [] }, {}, () => {}, true).now.spans.map(({ ends, styles }: any) => ({ ends, on: styles.map((style: any) => style.on) })));
	const diff = parseDiff("", text.join("\n"));
	const first = color(diff, 28); // Up to the middle of a block of code.
	assert.ok(first[2].on.length > 4, "Python has several colors");
	await getSingletonHighlighter({ themes: [theme as any], langs: ["swift"] });
	const all = color(diff, text.length);
	assert.equal(all.length, text.length);
	assert.deepEqual(all.slice(0, 28), first);
	all.forEach((line: any, i: number) => assert.deepEqual(line, all[i % fence.length], `line ${i}`));
});

test("a fence with a blank before its language is colored without that language being loaded before", async () => {
	const lines = (await settled(editRow([{ oldText: "a", newText: "``` rust\nfn a() -> u8 { 1 }\n```" }], { name: "a.md" }), 100)) as string[];
	const colors = lines.find((line) => line.includes("u8"))!.split("│").at(-1)!.match(/\x1b\[38;[\d;]+m/g);
	assert.ok(new Set(colors).size > 2, "Rust has several colors");
});

test("a diff that two sessions show gets its colors in both", async () => {
	const other = { terminal: {}, requestRender() {} };
	const stopOther = await startToolSession(handlers, other);
	// Too long for one frame.
	const diff = parseDiff("", code(1500, "a").replaceAll("export const", "local"));
	const rows = [ui, other].map((view) => {
		const row = new ToolExecutionComponent("write", `call-${calls++}`, { path: "a.lua", content: "" }, { showImages: false }, rowRenderers("write"), view as any, cwd) as any;
		row.updateResult({ content: [], details: { _type: "diff", diff, language: "lua" }, isError: false });
		return row;
	});
	const first = rows.map((row) => row.render(100).join("\n"));
	// As on a screen: a row is drawn again only when it asks for it.
	let draws = 0;
	for (const row of rows) {
		row.setExpanded(true);
		row.render(100);
		const { invalidate } = row;
		row.invalidate = function () { draws++; invalidate.call(this); this.render(100); };
	}
	for (let turns = 0; configs().coloring!.size && turns < 5000; turns++) await new Promise((done) => setImmediate(done));
	assert.equal(draws, 2);
	const last = rows.map((row) => row.render(100).join("\n"));
	await stopOther();
	first.forEach((frame, i) => assert.ok(last[i].length > frame.length, `row ${i}`));
});

/** Waits for the colors of a diff of `count` lines, and tells when it is told of them. */
const waitFor = (count: number, row: object, told: () => void, mode?: string) => {
	const diff = parseDiff("", code(count, "a"));
	(ui as any).mode = mode;
	configs().scope.run({ config, view: config.view }, () => diffColoring(diff, "typescript", { old: 0, now: count, pairs: [] }, row, told));
	delete (ui as any).mode;
	return () => [...configs().coloring!.keys()].some((coloring: any) => coloring.diff === diff);
};
const turn = () => new Promise((done) => setImmediate(done));

test("in fullscreen mode a diff is told of its colors as soon as it has them, however long it took", async (t) => {
	await settled(editRow([{ oldText: "a", newText: "b" }]), 100);
	// Long after the last colors came, and slow enough for several turns.
	let now = performance.now() + 1000, told = 0;
	t.mock.method(performance, "now", () => now += 2);
	const others = waitFor(3000, {}, () => {}, "fullscreen"), waits = waitFor(200, {}, () => told++, "fullscreen");
	let turns = 0;
	for (; waits(); turns++) await turn();
	assert.ok(turns > 1 && others(), `${turns} turns`);
	assert.equal(told, 1);
	while (others()) await turn();
});

test("who no longer shows a diff is not told of its colors", async () => {
	let told = 0;
	const row = {}, others = waitFor(3000, {}, () => {}), waits = waitFor(300, row, () => told++);
	assert.ok(waits());
	while (waits()) await turn();
	assert.ok(others(), "colors come to all rows at once");
	stopColoring(row);
	while (others()) await turn();
	assert.equal(told, 0);
});

test("a line that just fits its rows is not cut", async () => {
	settings.diffLayout = "unified";
	for (const char of ["x", "漢"]) {
		// Two rows of 121 columns, where a wide character leaves one of them empty.
		const room = char === "x" ? 242 : 240;
		for (const [length, cut] of [[room, false], [room + 2, true]] as const) {
			const text = char.repeat(length / (char === "x" ? 1 : 2));
			const lines = (await settled(editRow([{ oldText: "a", newText: text }]), 134) as string[]).map(plain).filter((line) => line.includes("▌"));
			assert.equal(lines.length, 3);
			assert.equal(lines[2].includes("›"), cut, `${char} ${length}\n${lines.join("\n")}`);
		}
	}
	delete settings.diffLayout;
});

test("changed words are marked where they are", () => {
	const words = (before: string, after: string) => {
		const { words } = diffColoring(parseDiff(before, after), undefined, { old: 1, now: 1, pairs: [[0, 0]] }, {}, () => {}, true);
		const { old, now } = words.get(0)!;
		return [old.map(([a, b]) => before.slice(a, b)), now.map(([a, b]) => after.slice(a, b))];
	};
	assert.deepEqual(words("    let old = 1", "let new = 1"), [["    ", "old"], ["new"]]);
	assert.deepEqual(words("return one two three;", "return four five three;"), [["one two"], ["four five"]]);
	assert.deepEqual(words("let flag = '🇨🇳';", "let flag = '🇨🇦';"), [["🇨🇳"], ["🇨🇦"]]);
	assert.deepEqual(words("say 👩‍👩‍👧 now", "say 👩‍👩‍👦 now"), [["👩‍👩‍👧"], ["👩‍👩‍👦"]]);
});

test("rows are exactly as wide as asked, whatever is in the file", async () => {
	const odd = [
		"\x1b[31mred\x1b[0m \x1b]0;title\x07 bell\x07 back\b", "tab\tand\ttab\r", "\u009b2J c1", "👩‍👩‍👧‍👦 family 🇨🇳 flag 👍🏽",
		"e\u0301 combined \u200b\u200d zero", "中文，全角。한국어 かな", "שלום עולם", "x".repeat(500), "漢".repeat(300), "", "ends\\",
	];
	const oldText = ["const same = 1;", ...odd, "const last = 2;"].join("\n");
	const newText = ["const same = 1;", ...odd.map((line) => `${line}!`), "const last = 2;"].join("\n");
	for (const outputPad of [0, 1]) for (const layout of ["auto", "split", "unified"] as const) {
		settings.diffLayout = layout;
		const row = editRow([{ oldText, newText }], { expanded: true, outputPad });
		for (const width of [1, 2, 3, 5, 8, 13, 19, 20, 21, 24, 30, 40, 61, 80, 120, 180, 239]) {
			for (const line of await settled(row, width) as string[]) {
				assert.ok(visibleWidth(line) <= width, `${layout} ${width}: ${JSON.stringify(line)}`);
				assert.doesNotMatch(plain(line).replace(/\x1b\][^\x07]*\x07/g, ""), /[\x00-\x1f\x7f-\x9f]/, `${layout} ${width}: a control character reaches the terminal`);
			}
		}
	}
	delete settings.diffLayout;
	assert.equal(displayed("\ta\x1b[1mb\r"), "  a␛[1mb");
});

test("line numbers and separators never make a row too wide", async () => {
	const same = "same\n".repeat(10_000);
	for (const [before, after] of [["a\n".repeat(99), `${"x\n".repeat(99)}${"a\n".repeat(99)}`], [`1\n${same}1`, `2\n${same}2`]]) {
		const row = new ToolExecutionComponent("write", `call-${calls++}`, { path: "a.txt", content: "" }, { showImages: false }, rowRenderers("write"), ui as any, cwd) as any;
		row.updateResult({ content: [], details: { _type: "diff", diff: parseDiff(before, after) }, isError: false });
		row.setExpanded(true);
		for (const width of [24, 26, 40, 80, 180]) {
			for (const line of await settled(row, width) as string[]) assert.ok(visibleWidth(line) <= width, `${width}: ${plain(line)}`);
		}
	}
});

test("a saved diff that makes no sense does not end or stop Pi, and none of it is shown", () => {
	const line = { type: "add", oldNum: null, newNum: 1, content: "text" }, diff = { lines: [line, line], added: 2, removed: 0, chars: 8 };
	const wrong: any[] = [null, {}, { ...diff, added: "2\x07" }, { ...diff, omitted: "5\x1b[31m\x07" }];
	for (const part of [{ type: "invalid" }, { content: null }, { newNum: undefined }, { newNum: "1\x07" }, { newNum: 1e15 }, { newNum: -10 }, { type: "sep", newNum: "\x07" }]) {
		wrong.push({ ...diff, lines: [line, { ...line, ...part }] });
	}
	for (const diff of wrong) for (const [name, args, details, shown] of [
		["write", { path: "a.txt", content: "" }, { _type: "diff", diff }, /└ Written$/m],
		["bash", { command: "sed -i.bak s/a/b/ a.txt" }, { fileEdits: [{ path: "a.txt", diff }] }, /└ .*a\.txt \(diff not available\)$/m],
	] as const) {
		const row = new ToolExecutionComponent(name, `call-${calls++}`, args, { showImages: false }, rowRenderers(name), ui as any, cwd) as any;
		row.updateResult({ content: [], details, isError: false });
		for (const width of [40, 200]) {
			const drawn: string[] = row.render(width);
			assert.match(drawn.map((text) => plain(text).trimEnd()).join("\n"), shown);
			assert.ok(drawn.every((text) => visibleWidth(text) === width && !text.includes("\x07")), JSON.stringify(diff));
		}
	}
});

test("an edit is shown without line numbers if those that are saved make no sense", () => {
	const args = { path: "a.txt", edits: [{ oldText: "old", newText: "new" }] };
	const patch = (line: number) => ({ patch: `--- a\n+++ b\n@@ -${line} +${line} @@\n-old\n+new\n` });
	const place = { oldLine: 5, newLine: 5 };
	for (const [details, line] of [
		[{ preview: [place] }, 5], [{ preview: "x" }, undefined], [{ preview: { length: 1 } }, undefined], [{ patch: 5 }, undefined], [patch(200_000), 200_000], [patch(4_000_000_000), undefined], [{ preview: [null] }, undefined],
		...[{ oldLine: "5\x07" }, { newLine: -1 }, { newLine: 4e9 }, { oldText: 1 }].map((part) => [{ preview: [{ ...place, ...part }] }, undefined] as const),
	] as const) {
		const row = new ToolExecutionComponent("edit", `call-${calls++}`, args, { showImages: false }, rowRenderers("edit"), ui as any, cwd) as any;
		row.setArgsComplete();
		row.updateResult({ content: [], details, isError: false });
		const text = row.render(80).map(plain).join("\n");
		assert.match(text, /▌.*-.*old/, JSON.stringify(details));
		assert.match(text, /▌.*\+.*new/);
		assert.equal(text.match(/at line (.*?) *$/m)?.[1], line && `${line}`);
		assert.ok(!text.includes("\x07"));
	}
});

test("a diff that cannot be colored stays as it is", async () => {
	// Not a language of the highlighter, and known only once that is loaded.
	const row = new ToolExecutionComponent("write", `call-${calls++}`, { path: "a.txt", content: "" }, { showImages: false }, rowRenderers("write"), ui as any, cwd) as any;
	row.updateResult({ content: [], details: { _type: "diff", diff: parseDiff("a", "b"), language: "text" }, isError: false });
	const first = row.render(80);
	assert.deepEqual(await settled(row, 80), first);
	assert.equal(first.filter((line: string) => line.includes("▌")).length, 2);
});

test("an open row shares its lines between its diffs and says how to see more", async () => {
	settings.expandedPreviewMaxLines = 100;
	const edits = [{ oldText: "let small = 1;", newText: "let small = 2;" }, ...[1, 2].map((n) => ({ oldText: code(90, `old${n}`), newText: code(90, `new${n}`) }))];
	const row = editRow(edits, { expanded: true });
	const lines = (await settled(row, 100) as string[]).map(plain);
	delete settings.expandedPreviewMaxLines;
	assert.equal(lines.filter((line) => line.includes("▌")).length, 100);
	const more = lines.filter((line) => line.includes("more diff lines"));
	assert.equal(more.length, 2);
	assert.match(more[0], /\(131 more diff lines • \/cc-tools diff to see all • ctrl\+o to collapse\)/);
});

test("a changed header leaves the diff below it alone", () => {
	let draws = 0;
	const source = {};
	const block = { source, version: "1", layout: () => "unified", draw: (width: number) => [`${++draws}`.padEnd(width)], hide() {} };
	const text = new ToolText();
	for (const header of ["a", "a", "b"]) {
		text.setText(`${header}\n${blockMark(0)}`, [{ ...block }]);
		assert.equal(text.render(20)[0].trim(), header);
		text.invalidate();
	}
	assert.equal(draws, 1);
	text.setText(`b\n${blockMark(0)}`, [{ ...block, version: "2" }]);
	text.render(20);
	text.render(30);
	assert.equal(draws, 3, "another version or width is drawn");
});

test("a row outside the terminal, as in an export, has its colors at once", async () => {
	const change = [{ oldText: code(300, "old"), newText: code(300, "new") }];
	const live = await settled(editRow(change, { expanded: true }), 100);
	const exported = (expanded: boolean) => {
		const row = editRow(change, { expanded, view: { terminal: {}, requestRender() {} } });
		row.markExecutionStarted();
		return row.render(100);
	};
	const alone = exported(true);
	assert.equal(configs().coloring!.size, 0);
	const changes = (lines: string[]) => lines.filter((line) => line.includes("▌")).map((line) => line.slice(line.indexOf("▌")).replace(/ *(\x1b\[\d*m| )*$/, ""));
	assert.equal(changes(alone).length, 600);
	assert.deepEqual(changes(alone), changes(live));
	assert.equal(changes(exported(false)).length, 600, "nobody can open it");
});

test("a row that closes no longer waits for the colors of the diffs it does not show", async () => {
	const row = editRow(Array.from({ length: 40 }, (_, n) => ({ oldText: code(30, `old${n}`), newText: code(30, `new${n}`) })), { expanded: true });
	// Takes the time there is for colors in this frame.
	const other = editRow([{ oldText: code(3000, "old"), newText: code(3000, "new") }], { expanded: true });
	other.render(200);
	row.render(200);
	assert.equal(configs().coloring!.size, 41);
	row.setExpanded(false);
	row.render(200);
	assert.equal(configs().coloring!.size, 4, "the three that are still shown, and the other row");
	await settled(row, 200);
});

/** As from an extension that puts its own renderers around those of this one. */
const wrapped = () => {
	const { renderCall, renderResult } = rowRenderers("edit");
	return { renderCall: (...args: any[]) => (renderCall as any)(...args), renderResult: (...args: any[]) => (renderResult as any)(...args) } as any;
};

test("a row that another extension wraps closes and gets its colors as others do", async () => {
	const change = [{ oldText: code(300, "old"), newText: code(300, "new") }];
	config.values = { ...config.values, expandedPreviewMaxLines: 50 };
	for (const expanded of [false, true]) {
		const [own, other] = await Promise.all([undefined, wrapped()].map(async (renderers) => {
			const row = editRow(change, { renderers, expanded });
			row.markExecutionStarted();
			const lines = await settled(row, 200);
			// Pi draws its own frame around the other one.
			return lines.filter((line: string) => line.includes("▌")).map((line: string) => line.slice(line.indexOf("▌")).replace(/ *(\x1b\[\d*m| )*$/, ""));
		}));
		assert.equal(own.length, expanded ? 50 : 32);
		assert.deepEqual(other, own);
	}
	config.values = settings;
});

test("a file is colored by its name, also where an earlier version saved no language", async () => {
	const names = { "a.mts": "typescript", "b.CTS": "typescript", "c.tsx": "tsx", "d.fish": "fish", "e.proto": "protobuf", "src.d/Dockerfile": "dockerfile", "LICENSE": undefined, "f.txt": undefined };
	for (const [name, language] of Object.entries(names)) {
		assert.equal(lang(name), language, name);
		if (language) assert.ok(language in bundledLanguages, language);
	}
	const content = "export const one: number = 1; // first\n", diff = parseDiff("let zero = 0;\n", content);
	const command = `cat > a.mts <<'EOF'\n${content}EOF`;
	for (const [tool, args, details] of [
		["write", { path: "a.mts", content }, { _type: "new", lines: 1, filePath: "a.mts" }],
		["write", { path: "a.mts", content }, { _type: "diff", diff }],
		["bash", { command }, { fileEdits: [{ path: "a.mts", created: false, diff }] }],
	] as const) {
		const row = new ToolExecutionComponent(tool, `call-${calls++}`, args, { showImages: false }, rowRenderers(tool), ui as any, cwd) as any;
		row.updateResult({ content: [], details, isError: false }, false);
		const added = (await settled(row, 120)).find((line: string) => line.includes("export"))!;
		assert.ok(new Set(added.match(/38;[25];[\d;]+/g)).size > 5, `${tool} ${added}`);
	}
});

// Last: it ends the session.
test("nothing is colored for a session that has ended, or rows that wait for the next one", async () => {
	let redraws = 0, told = 0;
	const row = editRow([{ oldText: code(3000, "old"), newText: code(3000, "new") }], { expanded: true });
	const first = row.render(200);
	const change = [{ oldText: code(300, "old"), newText: code(300, "new") }];
	const seen = [undefined, wrapped()].map((renderers) => editRow(change, { renderers }));
	for (const row of seen) {
		row.markExecutionStarted();
		row.render(200);
	}
	const { invalidate } = row;
	row.invalidate = function () { redraws++; return invalidate.call(this); };
	assert.equal(configs().coloring!.size, 3);
	// This one has its colors, but not all rows do yet.
	const waits = waitFor(300, {}, () => told++);
	while (waits()) await turn();
	assert.ok(configs().coloring!.size > 0);
	await stop();
	redraws = 0;
	for (let i = 0; i < 5; i++) await new Promise((done) => setImmediate(done));
	assert.equal(configs().coloring!.size, 0);
	assert.deepEqual([redraws, told], [0, 0]);
	assert.ok(first.length > 3000);

	const changes = (row: any) => row.render(200).filter((line: string) => line.includes("▌"));
	const isPlain = (row: any, name: string) => assert.deepEqual(changes(row), changes(editRow(change, { name, expanded: row.expanded })));
	// On the screen while the extensions reload.
	for (const row of seen) {
		row.invalidate();
		assert.ok(changes(row).length < 40, "not taken for an export");
		isPlain(row, "a.txt");
	}
	// History that is drawn before its session is bound.
	const next = { terminal: {}, requestRender() {} }, history = editRow(change, { expanded: true, view: next });
	isPlain(history, "a.txt");
	const before = changes(history), end = await startToolSession(handlers, next);
	await settled(history, 200);
	assert.notDeepEqual(changes(history), before);
	await end();
});
