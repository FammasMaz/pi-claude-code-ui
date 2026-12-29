import { hostApi, rowRenderers, startToolSession } from "./host-api.mjs";
import { settled } from "./settled.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { register } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";

import "./ts-resolve-loader.mjs";
register("./ts-resolve-loader.mjs", import.meta.url);

// On /theme or a light/dark switch Pi swaps the global theme and calls ui.invalidate().
// Rows drawn before the switch must repaint exactly as rows drawn after it.
process.env.COLORTERM = "truecolor";
const { AssistantMessageComponent, ToolExecutionComponent, UserMessageComponent } = await import("@earendil-works/pi-coding-agent");
const { colorToHex, Container, resetCapabilitiesCache, setCapabilities, TuiMainScreen } = await import("@earendil-works/pi-tui");
const themes = await import("../node_modules/@earendil-works/pi-coding-agent/dist/modes/interactive/theme/theme.js");
themes.initTheme("dark", false);

const handlers = new Map<string, any[]>();
const tools = new Map<string, any>();
const fakePi = { ...hostApi, registerTool: (tool: any) => tools.set(tool.name, tool), registerCommand() {}, registerShortcut() {}, on(name: string, callback: any) { handlers.set(name, [...(handlers.get(name) ?? []), callback]); }, getThinkingLevel: () => "off", getAllTools: () => [...tools.values()] };
(await import("../extensions/index.ts")).default(fakePi as any);
const { configs } = await import("../extensions/session/config.ts");
const { applyThinkingModeToChats } = await import("../extensions/presentation/transcript.ts");

const cwd = mkdtempSync(join(tmpdir(), "theme-switch-"));
const ui = Object.assign(new TuiMainScreen({} as any), { requestRender() {} }) as any;
test.after(await startToolSession(handlers, ui));
test.beforeEach(() => {
	ui.clear();
	themes.setTheme("dark", false);
	ui.invalidate();
});
test.after(() => {
	themes.setTheme("dark", false);
	rmSync(cwd, { recursive: true, force: true });
});

const settle = async (component: any, width = 120): Promise<string> => (await settled(component, width)).join("\n");

function editRow(path: string) {
	const row = new ToolExecutionComponent("edit", `edit-${Math.random()}`, { path, edits: [{ oldText: "const r10 = 10;", newText: "const r10 = 1000;" }] }, { showImages: false }, rowRenderers("edit"), ui, cwd) as any;
	row.setArgsComplete();
	ui.addChild(row);
	return row;
}

function groupedRows(expanded: boolean) {
	const chat = new Container();
	ui.addChild(chat);
	for (const [name, args, text] of [["grep", { pattern: "foo" }, "a.ts:1: foo"], ["read", { path: "b.ts" }, "line1\nline2"]] as const) {
		const row = new ToolExecutionComponent(name, `${name}-${Math.random()}`, args, { showImages: false }, rowRenderers(name), ui, cwd) as any;
		row.setArgsComplete();
		row.updateResult({ content: [{ type: "text", text }], isError: false }, false);
		chat.addChild(row);
	}
	const [group] = chat.children as any[];
	assert.ok(Array.isArray(group?.tools), "rows are grouped");
	if (expanded) group.setExpanded(true);
	return chat;
}

test("an edit diff drawn before a theme switch repaints with the new diff palette", async () => {
	themes.setTheme("dark", false);
	const path = join(cwd, "a.ts");
	writeFileSync(path, `${Array.from({ length: 30 }, (_, i) => `const r${i} = ${i};`).join("\n")}\n`);
	const row = editRow(path);
	const dark = await settle(row);
	themes.setTheme("light", false);
	ui.invalidate();
	const repainted = await settle(row);
	assert.notEqual(repainted, dark, "the light palette differs");
	assert.equal(repainted, await settle(editRow(path)));
});

for (const expanded of [false, true]) {
	test(`grouped rows repaint after a theme switch (${expanded ? "expanded" : "collapsed"})`, () => {
		themes.setTheme("dark", false);
		const chat = groupedRows(expanded);
		const dark = chat.render(100).join("\n");
		themes.setTheme("light", false);
		ui.invalidate();
		const repainted = chat.render(100).join("\n");
		assert.notEqual(repainted, dark, "the light palette differs");
		assert.equal(repainted, groupedRows(expanded).render(100).join("\n"));
	});
}

const NEW_COLOR = "\x1b[38;2;1;2;3m";
/** The dark theme, as its file is after one color in it was changed. */
function darkWith(token: string) {
	const dark = themes.getThemeByName("dark")! as any;
	const values = (tokens: Map<string, string>): any => Object.fromEntries([...tokens.keys()].map((key) => [key, key === token ? "#010203" : colorToHex(dark.colors[key])]));
	return new themes.Theme(values(dark.fgAnsi), values(dark.bgAnsi), dark.getColorMode(), { name: dark.name, appearance: dark.appearance });
}

test("messages repaint too, without a tool row beside them, whichever color changes", () => {
	const messages = () => [new UserMessageComponent("# One\n`two` three"), new AssistantMessageComponent({ role: "assistant", content: [{ type: "text", text: "# One\n`two` three" }] } as any)];
	const drawn = messages();
	for (const message of drawn) ui.addChild(message);
	const all = (rows: any[]) => rows.map((row) => row.render(60).join("\n"));
	for (const theme of [darkWith("userMessageText"), darkWith("mdHeading"), darkWith("mdCode"), themes.getThemeByName("light")!]) {
		const before = all(drawn);
		themes.setThemeInstance(theme);
		ui.invalidate();
		assert.notDeepEqual(all(drawn), before);
		assert.deepEqual(all(drawn), all(messages().map((message) => (ui.addChild(message), message))));
	}
});

test("a group that was not drawn yet when the theme changes has its new colors", () => {
	const chat = groupedRows(true);
	themes.setTheme("light", false);
	ui.invalidate();
	assert.equal(chat.render(100).join("\n"), groupedRows(true).render(100).join("\n"));
});

test("rows repaint when a theme file changes under its name, whichever color it is", () => {
	try {
		for (const token of ["toolTitle", "accent", "dim"]) {
			themes.setTheme("dark", false);
			const chat = groupedRows(true);
			assert.ok(!chat.render(100).join("\n").includes(NEW_COLOR));
			themes.setThemeInstance(darkWith(token));
			ui.invalidate();
			assert.ok(chat.render(100).join("\n").includes(NEW_COLOR), token);
		}
	} finally {
		themes.setTheme("dark", false);
	}
});

for (const themeAdaptive of [true, false]) {
	test(`the first row drawn after a theme change has the new colors in its summary too (themeAdaptive: ${themeAdaptive})`, () => {
		const { values } = configs().views.get(ui)!;
		values.themeAdaptive = themeAdaptive;
		try {
			themes.setTheme("dark", false);
			const row = new ToolExecutionComponent("read", "ranged", { path: "b.ts", offset: 2, limit: 9 }, { showImages: false }, rowRenderers("read"), ui, cwd) as any;
			row.setArgsComplete();
			ui.addChild(row);
			row.render(100);
			themes.setThemeInstance(darkWith("muted"));
			ui.invalidate();
			assert.ok(row.render(100).join("\n").includes(`${NEW_COLOR}(offset=2`));
		} finally {
			delete values.themeAdaptive;
			themes.setTheme("dark", false);
		}
	});
}

for (const regrouped of [false, true]) test(`grouped rows lose their links in fullscreen mode, where a click opens one instead of the row${regrouped ? ", also after a command has made the group anew" : ""}`, () => {
	setCapabilities({ images: null, trueColor: true, hyperlinks: true });
	try {
		const chat = groupedRows(true);
		const links = () => /\]8;;file:/.test(chat.render(100).join("\n"));
		assert.equal(links(), true);
		if (regrouped) {
			chat.addChild(new AssistantMessageComponent({ role: "assistant", content: [{ type: "text", text: "x" }] } as any));
			const [group] = chat.children;
			configs().scope.run({ config: configs().views.get(ui)!, view: false }, applyThinkingModeToChats);
			assert.notEqual(chat.children[0], group);
		}
		for (const mode of ["fullscreen", undefined]) {
			ui.mode = mode;
			ui.invalidate();
			assert.equal(links(), !mode);
		}
	} finally {
		delete ui.mode;
		resetCapabilitiesCache();
	}
});

test("light Pi theme with themeAdaptive:false and a light diffTheme uses light diff backgrounds and no dark card", async () => {
	const { diffCard, palette, resetPalette } = await import("../extensions/presentation/palette.ts");
	const config = configs().views.get(ui)!;
	const prev = { ...config.values };
	try {
		themes.setTheme("light", false);
		for (const diffTheme of ["github-light", "horizon-bright"]) {
			config.values = { ...prev, themeAdaptive: false, diffTheme };
			configs().scope.run({ config, view: new WeakRef(ui) }, () => {
				resetPalette(themes.theme);
				assert.equal(diffCard(), "", diffTheme);
				assert.equal(palette().onLightBg, true, diffTheme);
				assert.notEqual(palette().BG_ADD, "\x1b[48;2;49;75;62m", `${diffTheme} should not keep dark BG_ADD`);
			});
		}
		config.values = { ...prev, themeAdaptive: false, diffTheme: "github-dark" };
		configs().scope.run({ config, view: new WeakRef(ui) }, () => {
			resetPalette(themes.theme);
			assert.notEqual(diffCard(), "");
			assert.equal(palette().onLightBg, false);
		});
	} finally {
		config.values = prev;
		themes.setTheme("dark", false);
		configs().scope.run({ config, view: new WeakRef(ui) }, () => resetPalette(themes.theme));
	}
});
