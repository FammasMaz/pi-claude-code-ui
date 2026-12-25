import assert from "node:assert/strict";
import { hostApi, startToolSession } from "./host-api.mjs";
import { register, registerHooks } from "node:module";
import { performance } from "node:perf_hooks";
import { pathToFileURL } from "node:url";
import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";
import { root, tuiRoot } from "./pi-paths.mjs";

// A streaming answer keeps what it has drawn. Every frame must still be what a message drawn for the first time shows.
register("./ts-resolve-loader.mjs", import.meta.url);
registerHooks({ resolve(specifier, context, next) {
	if (specifier === "@earendil-works/pi-coding-agent") specifier = pathToFileURL(`${root}/dist/index.js`).href;
	if (specifier === "@earendil-works/pi-tui") specifier = pathToFileURL(`${tuiRoot}/dist/index.js`).href;
	return next(specifier, context);
} });
const { AssistantMessageComponent } = await import("@earendil-works/pi-coding-agent");
const { Container } = await import("@earendil-works/pi-tui");
const nativeUpdate = AssistantMessageComponent.prototype.updateContent;
const { getMarkdownTheme, initTheme } = await import(`${root}/dist/modes/interactive/theme/theme.js`);
initTheme("dark", false);

const handlers = new Map<string, any[]>();
(await import("../extensions/index.ts")).default({
	...hostApi, registerCommand() {}, registerShortcut() {}, getThinkingLevel: () => "high",
	on(name: string, handler: any) { handlers.set(name, [...(handlers.get(name) ?? []), handler]); },
} as any);
const { assistantViews } = await import("../extensions/presentation/messages.ts");
const { sessionConfig } = await import("../extensions/session/config.ts");
const manager = {};
const ui: any = Object.assign(new Container(), { terminal: {}, requestRender() {} });
const stop = await startToolSession(handlers, ui, manager);

let heading = "\x1b[35m";
const markdownTheme = { ...getMarkdownTheme(), heading: (text: string) => `${heading}${text}\x1b[39m` };
// As Pi's Mermaid does: a picture once the answer is complete.
let source = "(source)";
const transformers = [(text: string, { isStreaming }: any) => text.replace("DIAGRAM", isStreaming ? source : "+---+\n| x |\n+---+")];
type Update = { content: any[]; streaming?: boolean; hide?: boolean };
const message = (content: any[], streaming: boolean) => ({ role: "assistant", content, stopReason: streaming ? "pending" : "stop", timestamp: 1 }) as any;
const create = (hide = false) => {
	const component = new AssistantMessageComponent(undefined, hide, markdownTheme, "Thinking...", 1, transformers) as any;
	ui.addChild(component);
	return component;
};
const fresh = ({ content, streaming = true, hide }: Update, width: number, prepare = (_: any) => {}) => {
	const component = create(hide);
	prepare(component);
	component.updateContent(message(content, streaming), streaming);
	const lines = component.render(width);
	ui.removeChild(component);
	return lines;
};
const follow = (live: any, update: Update, width: number, what: string, prepare?: (component: any) => void) => {
	const { content, streaming = true } = update;
	live.updateContent(message(content, streaming), streaming);
	assert.deepEqual(live.render(width), fresh(update, width, prepare), what);
};

const section = (n: number) => `### Step ${n} ###

Here is **point ${n}** with \`code${n}\`, a [link](https://example.com/${n}) and enough words that this line has to wrap somewhere around here. 第 ${n} 步的说明。

- first ${n}
  - nested ✓ ${n}
1. ordered ${n}

| a | b |
|---|---|
| ${n} | \`${n}\` |

\`\`\`ts
const value${n} = compute(${n}, "${"x".repeat(n * 9 % 130)}");
\`\`\`

\`\`\`
plain ${n}
\`\`\`

$$
x^${n} + \\alpha
$$

> quoted ${n}

`;
const thinking = (text: string) => ({ type: "thinking", thinking: text });
const text = (text: string) => ({ type: "text", text });
const call = { type: "toolCall", id: "1", name: "read", arguments: {} };

const thought = section(1) + section(2), first = `DIAGRAM\n\n${section(3)}${section(4)}`, second = `${section(5)}✓ Wrapped up the task`;
const all = [thinking(thought), text(first), thinking("Again.\n\n" + section(6)), text(second)];
const length = all.reduce((sum, block) => sum + (block.thinking ?? block.text).length, 0);
const upTo = (end: number) => all.flatMap((block) => {
	const body = block.thinking ?? block.text, part = body.slice(0, Math.max(0, end));
	end -= body.length;
	return part ? [block.thinking ? thinking(part) : text(part)] : [];
});

for (const hide of [false, true]) {
	const live = create(hide);
	follow(live, { content: [thinking(thought)], hide }, 90, "thinking alone");
	assert.match(live.render(90).join("\n"), /first 1/, "it is shown while it streams, also when Pi hides it");
	for (let end = 7; end < length; end += 7) follow(live, { content: upTo(end), hide }, end % 5 ? 90 : 61, `at ${end}, thinking ${hide ? "hidden" : "shown"}`);
	follow(live, { content: [...all, call], hide }, 90, "a tool call follows");
	follow(live, { content: all, hide }, 90, "and is gone");
	// The text before the formula is the same, but no longer streaming.
	follow(live, { content: [...all.slice(0, 3), text(`${second}.`)], hide, streaming: false }, 90, "the end");
	follow(live, { content: all, hide, streaming: false }, 90, "an update after the end");
	ui.removeChild(live);
}

{
	const live = create(), content = all.slice(0, 2), show = (what: string, prepare?: (component: any) => void) => follow(live, { content }, 90, what, prepare);
	show("before");
	for (const change of [() => { heading = "\x1b[36m"; }, () => initTheme("light", false)]) {
		const before = live.render(90);
		change();
		live.invalidate();
		assert.notDeepEqual(live.render(90), before, "the colors change");
		show("after a theme change");
	}
	const { columns } = process.stdout;
	for (const value of [40, columns]) {
		Object.defineProperty(process.stdout, "columns", { value, configurable: true, writable: true });
		assert.deepEqual(live.render(90), fresh({ content }, 90), "a narrower terminal, before more text arrives");
	}
	follow(live, { content: [...content, text("x")] }, 90, "or with it");
	heading = "\x1b[33m";
	(sessionConfig(manager) as any)[Symbol.for("pi-claude-code-ui:palette:v1")].epoch += 1e6;
	show("new colors that Pi does not know of");
	const cached = () => (assistantViews.get(live.contentContainer.children)!.children.at(-1) as any).cache.made;
	for (let n = 0; n < 50; n++) follow(live, { content: [text(`Line ${n}`)] }, 90, `line ${n}`);
	for (const { last, now } of cached().values()) assert.ok(last.size + now.size < 10, "lines no longer drawn are forgotten");
	show("the same again");
	source = "(other source)";
	show("a transformer that changed its mind");
	const over = (y: number) => live.handleMouse({ type: "move", x: 5, y, width: 90, height: 1 });
	const plain = live.render(90);
	over(2);
	assert.notDeepEqual(live.render(90), plain, "thinking lights up under the mouse");
	const lit = live.render(90);
	live.updateContent(message(content, true), true);
	// Pi 1.0.1 makes its Markdown anew, and so do we: there the light returns with the next move.
	assert.deepEqual(live.render(90), process.env.PI_TEST_HOST === "1.0.1" ? plain : lit, "and stays lit while more text arrives");
	over(plain.length - 1);
	assert.deepEqual(live.render(90), plain);
	live.setOutputPad(3);
	show("another padding", (component) => component.setOutputPad(3));
	live.setHideThinkingBlock(true);
	assert.deepEqual(live.render(90), fresh({ content, hide: true }, 90, (component) => component.setOutputPad(3)), "thinking hidden midway");
	live.setHideThinkingBlock(false);
	show("and shown again", (component) => component.setOutputPad(3));
	follow(live, { content: [text("Another answer.")] }, 90, "a retry starts over", (component) => component.setOutputPad(3));
	initTheme("dark", false);
	ui.removeChild(live);
}

{
	const live = create(), content = [thinking("Before."), call, thinking("After.")];
	live.updateContent(message(content, true), true);
	const click = (find: string) => {
		const y = live.render(90).findIndex((line: string) => line.includes(find));
		assert.ok(y >= 0, find);
		live.handleMouse({ type: "click", button: "left", clickCount: 1, x: 5, y, width: 90, height: 1 });
		return live.render(90).join("\n");
	};
	assert.doesNotMatch(click("Before."), /Before\./);
	assert.doesNotMatch(click("After."), /After\./, "each thinking answers its own click, whatever is closed above it");
	ui.removeChild(live);
}

// A preview: the last lines of what is shown without one, until the user opens or closes it.
{
	const { values } = sessionConfig(manager)! as any;
	const bare = (lines: string[]) => lines.map((line) => line.replace(/\x1b\[[0-9;]*m|\x1b\][^\x07]*\x07/g, "").replace("∴", " ").trimEnd());
	const one = [thinking(thought)], both = [thinking(thought), text("Then."), thinking(section(9))];
	const whole = bare(fresh({ content: one, hide: true }, 90)), wide = whole.length - 1;
	const live = create(true), show = (content: any[], streaming = true) => { live.updateContent(message(content, streaming), streaming); return live.render(90); };
	const click = (y: number) => { live.handleMouse({ type: "click", button: "left", clickCount: 1, x: 5, y, width: 90, height: 1 }); return bare(live.render(90)); };
	values.thinkingFoldPreviewLines = 4;
	for (let end = 5; end <= thought.length; end += 5) follow(live, { content: upTo(end), hide: true }, end % 3 ? 90 : 61, `a preview at ${end}`);
	assert.deepEqual(bare(show(one)).slice(-4), whole.slice(-4), "the last lines");
	assert.equal(show(one).filter((line: string) => line.includes("∴")).length, 1);
	assert.equal(show(one).length, whole.length - wide + 4);
	assert.equal(bare(fresh({ content: one }, 90)).length, whole.length, "thinking that Pi shows stays whole");
	assert.match(bare(fresh({ content: one, hide: true, streaming: false }, 90)).join("\n"), /^\s*Thought for/);
	const paragraph = assistantViews.get(live.contentContainer.children)!.children.at(-1);
	values.thinkingFoldPreviewLines = 2;
	live.updateContent(message(one, true), true);
	assert.equal(live.render(90).length, whole.length - wide + 2, "another number applies while it streams");
	assert.equal(assistantViews.get(live.contentContainer.children)!.children.at(-1), paragraph);

	assert.deepEqual(click(1), whole, "a click shows all of it");
	assert.equal(click(1).join("").trim(), "Thinking…", "the next closes it");
	assert.deepEqual(click(1), whole);
	assert.deepEqual(bare(show(one, false)), bare(fresh({ content: one, streaming: false }, 90)), "what the user opened stays open");
	live.setHideThinkingBlock(true);
	assert.match(bare(live.render(90)).join(""), /Thought for/);
	ui.removeChild(live);

	const two = create(true), at = (find: RegExp) => bare(two.render(90)).findIndex((line) => find.test(line));
	const press = (y: number) => { two.handleMouse({ type: "click", button: "left", clickCount: 1, x: 5, y, width: 90, height: 1 }); two.render(90); };
	two.updateContent(message(both, true), true);
	assert.deepEqual(bare(two.render(90)).map((line) => line.trim()).filter(Boolean), ["│ quoted 2", "● Then.", "│ quoted 9"], "two previews around the text");
	for (let n = 0; n < 2; n++) press(1);
	for (let n = 0; n < 2; n++) press(at(/Then/) + 2);
	assert.equal(two.render(90).filter((line: string) => line.includes("Thinking…")).length, 2, "each closed one keeps its row");
	press(at(/Then/) + 1);
	assert.ok(at(/Step 9/) > 0);
	assert.ok(at(/quoted 2/) < 0, "and opens alone");
	ui.removeChild(two);

	const short = create(true);
	short.updateContent(message([thinking("Just this.")], true), true);
	assert.match(short.render(90).join(""), /Just this/);
	short.handleMouse({ type: "click", button: "left", clickCount: 1, x: 5, y: 1, width: 90, height: 1 });
	assert.doesNotMatch(short.render(90).join(""), /Just this/, "nothing was left out: the first click closes it");
	ui.removeChild(short);
	delete values.thinkingFoldPreviewLines;
}

// Drawn again or not, and under the mouse or not: a complete message keeps nothing of its stream.
setFlagsFromString("--expose-gc");
const collect = runInNewContext("gc") as () => void;
for (const [what, hovered, bypassed] of [["not drawn again", false, false], ["under the mouse", true, false], ["ended behind our back", false, true]] as const) {
	const live = create();
	live.updateContent(message([thinking(thought)], true), true);
	live.render(90);
	const lines = new WeakRef((assistantViews.get(live.contentContainer.children)!.children.at(-1) as any).cache);
	assert.ok(lines.deref());
	if (hovered) live.handleMouse({ type: "move", x: 5, y: 2, width: 90, height: 1 });
	if (bypassed) {
		nativeUpdate.call(live, message([thinking(thought)], false), false);
		live.render(90);
	} else live.updateContent(message([thinking(thought)], false), false);
	await new Promise((done) => setTimeout(done));
	collect();
	assert.equal(lines.deref(), undefined, what);
	ui.removeChild(live);
}

console.log("Every streamed frame matches a message drawn for the first time");

for (const [name, block] of [["answer", text], ["thinking", thinking]] as const) {
	const body = Array.from({ length: 24 }, (_, n) => section(n)).join(""), live = create(), times: number[] = [];
	let lines = 0;
	for (let end = body.length - 800; end < body.length; end += 4) {
		const start = performance.now();
		live.updateContent(message([block(body.slice(0, end))], true), true);
		lines = live.render(120).length;
		times.push(performance.now() - start);
	}
	console.log(`${name}: ${lines} lines, median ${times.sort((a, b) => a - b)[100].toFixed(2)} ms a frame`);
	ui.removeChild(live);
}
await stop();
