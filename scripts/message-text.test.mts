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
