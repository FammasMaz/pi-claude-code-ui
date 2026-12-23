process.env.FORCE_COLOR = "3"; // this file asserts truecolor output
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { register } from "node:module";
import test from "node:test";

import "./ts-resolve-loader.mjs";
register("./ts-resolve-loader.mjs", import.meta.url);

const colors = await import("../extensions/presentation/theme-colors.ts");
const terminal = await import("../extensions/host/terminal-theme.ts");

type Rgb = { r: number; g: number; b: number };
const hex = (h: string): Rgb => ({ r: parseInt(h.slice(1, 3), 16), g: parseInt(h.slice(3, 5), 16), b: parseInt(h.slice(5, 7), 16) });

const themes = await import("../node_modules/@earendil-works/pi-coding-agent/dist/modes/interactive/theme/theme.js");
const pi = themes.getThemeByName("dark")! as any;
/** Tokens that are not given have the default color of the terminal, as in pi's `system` theme. */
const themeOf = (values: Record<string, string>) => {
	const tokens = (map: Map<string, string>): any => Object.fromEntries([...map.keys()].map((key) => [key, values[key] ?? ""]));
	return new themes.Theme(tokens(pi.fgAnsi), tokens(pi.bgAnsi), "truecolor", { appearance: "dark" });
};
themes.setTerminalColors({ background: hex("#161616"), foreground: hex("#d6d2cc") });

const charcoal = () => themeOf({
	syntaxKeyword: "#8ba1b5", syntaxString: "#94a57e", syntaxComment: "#a09d99", toolDiffAdded: "#94a57e", toolDiffRemoved: "#de8168",
	userMessageBg: "#282e34", toolSuccessBg: "#2a2f24",
});

test("chrome blend keeps rgb 72's weight on dark themes and the same contrast on light ones", () => {
	const dark = colors.blendForContrast(hex("#161616"), hex("#d6d2cc"), 2.0);
	assert.ok(Math.abs(dark.r - 72) <= 2, `branch on #161616 is ~rgb 72, got ${colors.rgbToHex(dark)}`);
	const light = colors.blendForContrast(hex("#f0f9f6"), hex("#2f4640"), 2.0);
	assert.ok(Math.abs(colors.contrastRatio(hex("#f0f9f6"), light) - 2.0) < 0.01);
	// A terminal whose text cannot reach the target contrast gets its text color.
	assert.deepEqual(colors.blendForContrast(hex("#808080"), hex("#909090"), 2.0), hex("#909090"));
});

test("terminal default colors come from the active theme's \"\" tokens", () => {
	const theme = charcoal();
	assert.deepEqual(colors.terminalDefaultColors(theme), { background: hex("#161616"), foreground: hex("#d6d2cc") });
	const before = colors.themeFingerprint(charcoal());
	assert.equal(colors.themeFingerprint(theme), before, "the same colors in another theme");
	themes.setTerminalColors({ background: hex("#121212"), foreground: hex("#dedede") });
	assert.notEqual(colors.themeFingerprint(theme), before);
	assert.deepEqual(colors.terminalDefaultColors(theme)?.background, hex("#121212"), "follows the terminal's new colors");
	themes.setTerminalColors({ background: hex("#161616"), foreground: hex("#d6d2cc") });
});

test("the same colors are another theme where they are drawn in another way", () => {
	const fg: any = Object.fromEntries([...pi.fgAnsi.keys()].map((key) => [key, "#a1b2c3"])), bg: any = Object.fromEntries([...pi.bgAnsi.keys()].map((key) => [key, "#010203"]));
	const [full, indexed] = (["truecolor", "256color"] as const).map((mode) => colors.themeFingerprint(new themes.Theme(fg, bg, mode)));
	assert.notEqual(full, indexed);
});

test("text and what is behind it stay together when the terminal only reports that it is light now", () => {
	// Pi's `colors` of a theme without any of its own are still those for a dark terminal then.
	const plain = (keys: Iterable<string>): any => Object.fromEntries([...keys].map((key) => [key, ""]));
	const theme = new themes.Theme(plain(pi.fgAnsi.keys()), plain(pi.bgAnsi.keys()), "truecolor");
	themes.setTerminalColors({});
	try {
		themes.setTerminalColorScheme("dark");
		colors.terminalDefaultColors(theme);
		themes.setTerminalColorScheme("light");
		assert.equal(theme.appearance, "light");
		assert.deepEqual(colors.terminalDefaultColors(theme), { background: colors.themeTokenRgb(theme, "userMessageBg"), foreground: colors.themeTokenRgb(theme, "text") });
	} finally {
		themes.setTerminalColorScheme(undefined as any);
		themes.setTerminalColors({ background: hex("#161616"), foreground: hex("#d6d2cc") });
	}
});

test("diff highlighting uses the pi theme's syntax colors", async () => {
	const theme = colors.shikiThemeFromPiTheme(charcoal());
	assert.ok(theme);
	assert.equal(theme.type, "dark");
	assert.equal(theme.fg, "#d6d2cc", "plain code uses the terminal's text color");
	assert.equal(theme.bg, "#161616");
	assert.equal(colors.shikiThemeFromPiTheme(charcoal())?.name, theme.name, "same colors, same theme name");
	const other = themeOf({ syntaxKeyword: "#ff0000" });
	assert.notEqual(colors.shikiThemeFromPiTheme(other)?.name, theme.name, "new colors get a new name (Shiki caches by name)");

	const { codeToTokensBase } = await import("shiki");
	const tokens = (await codeToTokensBase("def f():\n    return 'x'  # done\n", { lang: "python", theme: theme as any })).flat();
	const colorOf = (text: string) => tokens.find(({ content }) => content.trim() === text)?.color?.toLowerCase();
	assert.equal(colorOf("def"), "#8ba1b5", "keyword in syntaxKeyword");
	assert.equal(colorOf("x"), "#94a57e", "string in syntaxString");
	assert.equal(colorOf("# done"), "#a09d99", "comment in syntaxComment");
});

test("focus-in asks the terminal for its color scheme, and focus events never reach the editor", () => {
	const input = new EventEmitter();
	const writes: string[] = [];
	let listener: ((data: string) => unknown) | undefined;
	let enabled = true;
	const ui = { onTerminalInput: (fn: (data: string) => unknown) => { listener = fn; return () => { listener = undefined; }; } };

	const io = { input, write: (d: string) => { writes.push(d); } };
	const first = terminal.startFocusResync(ui, () => enabled, io);
	assert.deepEqual(writes, ["\x1b[?1004h"], "turns on focus reporting");

	input.emit("data", "\x1b[I");
	assert.deepEqual(writes.slice(1), ["\x1b[?996n"], "focus-in requests a color scheme report");
	input.emit("data", Buffer.from("\x1b[I"));
	assert.equal(writes.length, 2, "bursts are throttled");

	assert.deepEqual(listener?.("\x1b[I"), { consume: true });
	assert.deepEqual(listener?.("\x1b[O"), { consume: true });
	assert.equal(listener?.("a"), undefined, "ordinary input passes through");

	// Re-registering (session switch, /reload) keeps a single stdin listener.
	first?.dispose();
	const stop = terminal.startFocusResync(ui, () => enabled, io);
	assert.equal(input.listenerCount("data"), 1);

	enabled = false;
	const before = writes.length;
	input.emit("data", "\x1b[I");
	assert.equal(writes.length, before, "nothing is requested while the option is off");
	stop?.dispose();
	assert.equal(listener, undefined);
	assert.equal(input.listenerCount("data"), 0);
});

test("focus subscriptions coexist and only the last owner releases terminal input", () => {
	const input = new EventEmitter();
	const writes: string[] = [];
	const io = { input, write: (data: string) => writes.push(data) };
	const listeners = new Set<Function>();
	const ui = { onTerminalInput(fn: Function) { listeners.add(fn); return () => listeners.delete(fn); } };
	const stopA = terminal.startFocusResync(ui, () => true, io);
	const stopB = terminal.startFocusResync(ui, () => false, io);
	assert.equal(listeners.size, 2);
	assert.equal(input.listenerCount("data"), 1);
	input.emit("data", "\x1b[I");
	assert.deepEqual(writes, ["\x1b[?1004h", "\x1b[?996n"]);
	stopB?.dispose();
	stopB?.dispose();
	assert.equal(listeners.size, 1);
	assert.equal(input.listenerCount("data"), 1);
	stopA?.dispose();
	assert.equal(listeners.size, 0);
	assert.equal(input.listenerCount("data"), 0);
	assert.equal(writes.at(-1), "\x1b[?1004l");
});

test("fullscreen mouse owns focus reporting; release must not disable it", () => {
	const input = new EventEmitter();
	const writes: string[] = [];
	const io = { input, write: (data: string) => writes.push(data) };
	const stop = terminal.startFocusResync({}, () => true, io, true);
	input.emit("data", "\x1b[I");
	stop?.dispose();
	assert.deepEqual(writes, ["\x1b[?996n"]);
	assert.equal(input.listenerCount("data"), 0);
});

test("retired sessions cannot run deferred UI work", async () => {
	const { SessionRuntime } = await import("../extensions/session/runtime.ts");
	const runtime = new SessionRuntime({ hasUI: true } as any, data => data);
	const calls: string[] = [];
	runtime.defer(() => calls.push("old"), 0);
	runtime.dispose();
	runtime.defer(() => calls.push("after shutdown"), 0);
	const next = new SessionRuntime({ hasUI: true } as any, data => data);
	await new Promise<void>(resolve => {
		next.defer(() => calls.push("new"), 0);
		setTimeout(resolve, 5);
	});
	next.dispose();
	assert.deepEqual(calls, ["new"]);
});

test("without a TTY (pi --mode rpc) stdin is left paused so pi's reader gets the first request", async () => {
	const { spawnSync } = await import("node:child_process");
	const moduleUrl = new URL("../extensions/host/terminal-theme.ts", import.meta.url).href;
	const script = `
		const t = await import(${JSON.stringify(moduleUrl)});
		t.startFocusResync({ onTerminalInput: () => () => {} }, () => true);
		console.log(JSON.stringify({ listeners: process.stdin.listenerCount("data"), flowing: process.stdin.readableFlowing }));
	`;
	const child = spawnSync(process.execPath, ["--experimental-strip-types", "--input-type=module", "-e", script], {
		input: '{"id":"1","type":"get_state"}\n',
		encoding: "utf8",
	});
	assert.equal(child.status, 0, child.stderr);
	assert.deepEqual(JSON.parse(child.stdout.trim().split("\n").pop()!), { listeners: 0, flowing: null });
});
