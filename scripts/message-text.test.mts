import { hostApi, startToolSession } from "./host-api.mjs";
import assert from "node:assert/strict";
import { register } from "node:module";
import test from "node:test";

import "./ts-resolve-loader.mjs";
register("./ts-resolve-loader.mjs", import.meta.url);

// The text of assistant messages: what Pi's Markdown settings say must also hold for the plugin's own paragraphs.
process.env.COLORTERM = "truecolor";
const { AssistantMessageComponent } = await import("@earendil-works/pi-coding-agent");
const { Container, resetCapabilitiesCache, setCapabilities } = await import("@earendil-works/pi-tui");
const themes = await import("../node_modules/@earendil-works/pi-coding-agent/dist/modes/interactive/theme/theme.js");
themes.initTheme("dark", false);
const handlers = new Map<string, any[]>();
(await import("../extensions/index.ts")).default({
	...hostApi, registerCommand() {}, registerShortcut() {}, getThinkingLevel: () => "off",
	on(name: string, callback: any) { handlers.set(name, [...(handlers.get(name) ?? []), callback]); },
} as any);
const ui = Object.assign(new Container(), { terminal: {}, requestRender() {} });
test.after(await startToolSession(handlers, ui, {}));

const answer = (content: any[], stopReason = "stop") => ({ role: "assistant", content, stopReason, timestamp: 1 }) as any;
const thinking = (text: string) => ({ type: "thinking", thinking: text });
const text = (text: string) => ({ type: "text", text });

const drawnAt = (content: any[], width: number) => {
	const row = new AssistantMessageComponent(answer(content), false, themes.getMarkdownTheme());
	ui.addChild(row);
	return row.render(width);
};
const plain = (lines: string[]) => lines.join("\n").replace(/\x1b\[[0-9;]*m|\x1b\][^\x07]*\x07/g, "");

test("what a model writes gives no orders to the terminal", () => {
	const order = "\x1b]52;c;SGk=\x07\x1b[2J";
	for (const block of [text(`one ${order} two`), text(`$$\none ${order} two\n$$`), thinking(`one ${order} two`)]) {
		const drawn = drawnAt([block], 80).join("\n");
		assert.match(plain([drawn]), /one\s+two/);
		assert.doesNotMatch(drawn, /\]52;|\x1b\[2J/);
	}
});

test("no Magic Context tag shows in an answer or in thinking, wherever a model puts it", () => {
	const source = "§1§ one §2§ two\n\n- §3§ three\n\n## §4§ four\n\n**§5§ five**\n\n| a |\n|---|\n| §6§ six |\n\nseven §7§\n\nin § 8 and `§x§`";
	for (const block of [text(source), thinking(source)]) {
		const drawn = plain(drawnAt([block], 60));
		assert.doesNotMatch(drawn, /§\d+§/, block.type);
		assert.match(drawn, /one two[^]*three[^]*four[^]*five[^]*six[^]*seven[^]*in § 8 and `?§x§/, block.type);
		assert.equal(block.type === "text" ? (block as any).text : (block as any).thinking, source, "only the drawn copy changes");
	}
});

test("code in a box and a formula keep every character at any width", () => {
	const code = "const total = first + second;", squash = (value: string) => value.replace(/[\s│╭╮╰╯·●]/g, "");
	for (let width = 12; width < 44; width++) {
		const drawn = plain(drawnAt([text(`\`\`\`typescript\n${code}\n\`\`\``)], width));
		assert.ok(squash(drawn).endsWith(squash(code)), `${width}: ${drawn}`);
		assert.equal(drawn.match(/╭/g)?.length, drawn.match(/╮/g)?.length, `${width}`);
		assert.equal(squash(plain(drawnAt([text("$$\nabcdefghijkl\n$$")], width))), "abcdefghijkl", `${width}`);
	}
	// Pi broke the code for a room four columns wider; a long word keeps its indent, on its own row.
	const body = (lines: string[], width = 80) => plain(drawnAt([text(`\`\`\`python\n${lines.join("\n")}\n\`\`\``)], width)).split("\n")
		.filter((line) => line.includes("│")).map((line) => line.slice(line.indexOf("│") + 1, line.lastIndexOf("│")).trimEnd());
	const deep = `    print("${"x".repeat(59)}")`;
	assert.deepEqual(body(["if ok:", deep]), ["   if ok:", `   ${deep}`.slice(0, 74), `       ${deep.slice(71)}`]);
	assert.deepEqual(body(["if ready:", "    if live:", "        if ok:", "            print(x)"], 27).map((line) => line.search(/\S/) - 3), [0, 4, 8, 12, 12]);
	for (let length = 60; length < 76; length++) assert.ok(body(["y".repeat(length)]).every((line) => /^ {3}y/.test(line)), `${length}`);
	const last = "a".repeat(71) + "WXYZ";
	assert.match(squash(plain(drawnAt([text(`\`\`\`ts\n${last}\n\`\`\``)], 80))), /WXYZ$/);
});

test("only the marks of a heading are left out, not a ### in the text or in code", () => {
	const lines = (source: string) => plain(drawnAt([text(source)], 60)).split("\n").map((line) => line.replace(/^ ● /, "").trim()).filter(Boolean);
	assert.deepEqual(lines("### One ###\n\n###### Two `###` x\n\nabc###def and `###`"), ["One", "Two ### x", "abc###def and ###"]);
	assert.deepEqual(lines("```\n### one\n#### two\n```\n\n### Three"), ["### one", "#### two", "Three"]);
	assert.match(plain(drawnAt([thinking("### One\n\nabc###def")], 60)), /Thinking: One[^]*abc###def/);
});

test("a block of code may show other blocks of code", () => {
	const drawn = plain(drawnAt([text("````md\n```js\nx\n```\ny\n````\n\nafter")], 40)).split("\n").map((line) => line.replace(/^ [● ] /, "").trimEnd());
	assert.deepEqual(drawn.filter((line) => line.startsWith("│")).map((line) => line.slice(1, -1).trim()), ["```js", "x", "```", "y"]);
	assert.equal(drawn.at(-1), "after");
	const listed = plain(drawnAt([text("- ```js\n  x\n  ```\n\nnormal\n\n```ts\nabc\n```")], 40));
	assert.match(listed, /```js *\n +x *\n +``` *\n[^]*normal *\n[^]*╭· ts ·+ ╮\n *│ +abc +│\n/, "a block that starts a list item leaves the next one its box");
	assert.match(plain(drawnAt([text("> ```js\n> x\n> ```")], 40)), /│ ```js\s+│ {3}x\s+│ ```/, "a quote keeps its bars");
});

test("a code block may have more lines than a call has room for arguments", () => {
	for (const language of ["txt", "zzz"]) assert.ok(drawnAt([text(`\`\`\`${language}\n${"x\n".repeat(135_000)}\`\`\``)], 80).length > 135_000);
});

test("links in thinking and in the answer lead where Pi's theme says", () => {
	setCapabilities({ images: null, trueColor: true, hyperlinks: true });
	test.after(resetCapabilitiesCache);
	const link = "See [the file](./a.ts) and [no file](./b.ts).";
	const theme = { ...themes.getMarkdownTheme(), resolveLink: (href: string) => href === "./a.ts" ? "file:///work/a.ts" : undefined, showLinkUrls: true };
	for (const block of [thinking(link), text(link)]) {
		const row = new AssistantMessageComponent(answer([block]), false, theme);
		ui.addChild(row);
		const drawn = row.render(100).join("\n");
		assert.match(drawn, block.type === "text" ? /●/ : /Thinking: /, "drawn by the plugin");
		assert.match(drawn, /\]8;;file:\/\/\/work\/a\.ts/, block.type);
		assert.doesNotMatch(drawn, /\]8;;\.\/b\.ts/, block.type);
		assert.match(drawn, /\(\.\/a\.ts\)/, `${block.type}: the target is printed`);
	}
});
