import assert from "node:assert/strict";
import { root, tuiRoot } from "./pi-paths.mjs";
import { rowRenderers } from "./host-api.mjs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
const { version } = (await import(`${tuiRoot}/package.json`, { with: { type: "json" } })).default;
const [major = 0, minor = 0] = version.split(".").map(Number);
if (major === 0 && minor < 85) {
	throw new Error(`Fullscreen mouse test requires Pi TUI 0.85+ (found ${version}); set PI_AGENT_ROOT to a current Pi install`);
}
const extensionPath = resolve(fileURLToPath(new URL("../extensions/index.ts", import.meta.url)));
const { initTheme } = await import(`${root}/dist/modes/interactive/theme/theme.js`);
initTheme("dark", false);
const { createInteractiveTuiReference } = await import(`${root}/dist/modes/interactive/tui-renderer.js`);
const { Container, TuiAltScreen, getCapabilities, setCapabilityOverrides } = await import(`${tuiRoot}/dist/index.js`);
const { renderLayoutFrame } = await import(`${tuiRoot}/dist/layout.js`);
const { dispatchMouseEvent } = await import(`${tuiRoot}/dist/tui.js`);
const {
	AssistantMessageComponent,
	ToolExecutionComponent,
} = await import(`${root}/dist/modes/interactive/components/index.js`);

const { extensions, errors } = await (async () => {
	const loader = await import(`${root}/dist/core/extensions/loader.js`);
	return loader.loadExtensions([
		extensionPath,
	], process.cwd());
})();
if (errors?.length) {
	console.error(errors);
	process.exit(1);
}
const extension = extensions[0];
const renderers = name => rowRenderers(name, undefined, extension.toolRenderers[0]);
const read = renderers("read");

const chat = new Container();
const sessions = [];
const realGroup = await fullscreen(chat);
const ui = realGroup.tui;

const failures = [];
function check(name, ok, detail) {
	if (!ok) failures.push(`${name}: ${detail}`);
	else console.log(`ok ${name}`);
}

const tool = new ToolExecutionComponent("read", "call-1", { path: "extensions/index.ts" }, undefined, read, ui, process.cwd());
chat.addChild(tool);
tool.updateResult({ content: [{ type: "text", text: "line one\nline two\nline three" }], isError: false }, false);
tool.render(80);
tool.render(80);
tool.render(80);
tool.setExpanded(false);

const secondTool = new ToolExecutionComponent("read", "call-2", { path: "extensions/spinner.ts" }, undefined, read, ui, process.cwd());
secondTool.updateResult({ content: [{ type: "text", text: "spinner" }], isError: false }, false);
chat.addChild(secondTool);
const group = chat.children.find((child) => Array.isArray(child.tools));
check("tools grouped", !!group, chat.children.map((child) => child.constructor.name).join(","));
if (group) {
	group.setExpanded(true);
	const groupLines = group.render(80);
	group.render(80);
	const plain = groupLines.map((line) => line.replace(/\x1b\[[0-9;]*m/g, ""));
	const y = plain.findIndex((line, i) => i > 1 && line.includes("spinner"));
	assert.ok(y > 1);
	const wheelEvent = dispatchMouseEvent(group, {
		type: "wheel", button: "none", x: 2, y, screenX: 2, screenY: y,
		width: 80, height: group.render(80).length, shift: false, alt: false, ctrl: false, wheelDelta: -3,
	});
	check("grouped wheel stays unhandled", wheelEvent === undefined, `handled=${wheelEvent?.handled}`);
	const drag = dispatchMouseEvent(group, {
		type: "drag", button: "left", x: 2, y, screenX: 2, screenY: y,
		width: 80, height: group.render(80).length, shift: false, alt: false, ctrl: false,
	});
	check("grouped drag stays unhandled", drag === undefined, `handled=${drag?.handled}`);
	const move = dispatchMouseEvent(group, {
		type: "move", button: "none", x: 2, y, screenX: 2, screenY: y,
		width: 80, height: group.render(80).length, shift: false, alt: false, ctrl: false,
	});
	check("grouped move does not recurse", move?.handled === true || move === undefined, `handled=${move?.handled}`);
	group.render(80);
	const cachedMove = dispatchMouseEvent(group, {
		type: "move", button: "none", x: 2, y, screenX: 2, screenY: y,
		width: 80, height: group.render(80).length, shift: false, alt: false, ctrl: false,
	});
	check("cached grouped move does not recurse", cachedMove?.handled === true || cachedMove === undefined, `handled=${cachedMove?.handled}`);
}

// Exercise Pi's fullscreen press/release/click path, not direct click dispatch.
async function fullscreen(component, theme) {
	const terminal = { columns: 80, rows: 20, write() {} };
	const tui = new TuiAltScreen(terminal, false, undefined, { mouse: true });
	const ctx = {
		mode: "tui", hasUI: true, sessionManager: {}, isProjectTrusted: () => false, ui: {
			theme, notify() {}, getEditorComponent: () => () => ({ render: () => [] }),
			setEditorComponent: factory => factory(createInteractiveTuiReference(() => tui), {}, {}),
		},
	};
	for (const start of extension.handlers.get("session_start")) await start({ reason: "startup" }, ctx);
	sessions.push(ctx);
	tui.addChild(component);
	tui.setLayoutRoot(component);
	const frame = () => { tui.currentLayout = renderLayoutFrame(component, 80, 20, () => {}); };
	const event = (button, y, release = false) => tui.handleMouseEvent({ button, x: 2, y, release });
	frame();
	return { tui, frame, event };
}

realGroup.frame();
group.setExpanded(false);
realGroup.frame();
const headerRow = group.render(80).findIndex(line => line.includes("Read 2 files"));
assert.ok(headerRow >= 0);
realGroup.event(0, headerRow);
check("fullscreen group leaves press for selection", realGroup.tui.selectionPressActive && !realGroup.tui.mousePressTarget, "group stole selection press");
realGroup.event(0, headerRow, true);
check("fullscreen header opens all tools", group.tools.every((tool) => tool.expanded), JSON.stringify(group.tools.map((tool) => tool.expanded)));
realGroup.frame();
const secondRow = group.render(80).findIndex(line => line.includes("spinner"));
assert.ok(secondRow > headerRow);
realGroup.event(35, 19);
const unhovered = group.render(80);
realGroup.event(35, secondRow);
const hovered = group.render(80);
check("hover over a child brightens only the group sentence", hovered[headerRow] !== unhovered[headerRow] && hovered.every((line, i) => i === headerRow || line === unhovered[i]), JSON.stringify({ before: unhovered.slice(1, 4), after: hovered.slice(1, 4) }));
realGroup.event(35, 2);
const firstHovered = group.render(80);
assert.deepEqual(firstHovered, hovered, "sibling rows share one hover target");
realGroup.event(35, 19);
check("hover leaves through blank viewport", group.render(80).every((line, i) => line === unhovered[i]), "hover persisted after moving away");
realGroup.event(0, secondRow);
realGroup.event(32, secondRow - 2);
check("drag remains transcript selection", realGroup.tui.selectionDragged && !realGroup.tui.mousePressTarget, "drag captured by group");
realGroup.event(0, secondRow - 2, true);

realGroup.event(0, headerRow);
realGroup.event(0, headerRow, true);
check("fullscreen header collapses all tools", group.tools.every((tool) => !tool.expanded), JSON.stringify(group.tools.map((tool) => tool.expanded)));

const adjacent = new Container();
ui.addChild(adjacent);
for (const id of ["left", "right"]) {
	adjacent.addChild(new ToolExecutionComponent("read", id, { path: id }, undefined, read, ui, process.cwd()));
}
adjacent.children[0].handleMouse({ type: "move", x: 2, y: 19 });
realGroup.frame();
realGroup.event(35, headerRow);
let redraws = 0;
const request = ui.requestRender;
ui.requestRender = () => redraws++;
assert.equal(adjacent.children[0].handleMouse({ type: "move", x: 2, y: 19 }), undefined);
ui.requestRender = request;
assert.ok(redraws > 0, "leaving the first group must redraw even when the second has no target");

const repeatedChat = new Container();
const repeatedTui = await fullscreen(repeatedChat);
const repeated = ["repeat-1", "repeat-2"].map((id) => {
	const item = new ToolExecutionComponent("read", id, { path: "extensions/index.ts" }, undefined, read, repeatedTui.tui, process.cwd());
	item.updateResult({ content: [{ type: "text", text: id }], isError: false }, false);
	repeatedChat.addChild(item);
	return item;
});
const repeatedGroup = repeatedChat.children.find((child) => Array.isArray(child.tools));
repeatedTui.frame();
check("repeated reads collapse to one row", repeatedGroup.render(80).length === 1, String(repeatedGroup.render(80).length));
repeatedTui.event(0, 0);
repeatedTui.event(0, 0, true);
check("repeated row opens all members", repeated.every((tool) => tool.expanded), JSON.stringify(repeated.map((tool) => tool.expanded)));
repeatedTui.frame();
repeatedTui.event(0, 1);
repeatedTui.event(0, 1, true);
check("repeated header closes all members", repeated.every((tool) => !tool.expanded), JSON.stringify(repeated.map((tool) => tool.expanded)));

const mixedChat = new Container();
const mixedTui = await fullscreen(mixedChat);
for (const [name, id, args] of [
	["read", "mixed-read", { path: "extensions/index.ts" }],
	["grep", "mixed-grep", { pattern: "mouse", path: "extensions/index.ts" }],
]) {
	const item = new ToolExecutionComponent(name, id, args, undefined, renderers(name), mixedTui.tui, process.cwd());
	item.updateResult({ content: [{ type: "text", text: id }], isError: false }, false);
	mixedChat.addChild(item);
}
const mixedGroup = mixedChat.children.find((child) => Array.isArray(child.tools));
mixedTui.frame();
const mixedHeader = mixedGroup.render(80).findIndex(line => line.includes("searched 1 pattern"));
assert.ok(mixedHeader >= 0);
mixedTui.event(0, mixedHeader);
mixedTui.event(0, mixedHeader, true);
mixedTui.frame();
assert.ok(mixedGroup.tools.every(tool => tool.expanded));
const mixedLines = mixedGroup.render(80).map((line) => line.replace(/\x1b\[[0-9;]*m/g, ""));
const grepY = mixedLines.findIndex((line) => line.includes("mouse"));
assert.ok(grepY > mixedHeader, JSON.stringify(mixedLines));
mixedTui.event(0, grepY);
mixedTui.event(0, grepY, true);
check("clicking grep closes the entire mixed group", mixedGroup.tools.every(tool => !tool.expanded), JSON.stringify(mixedGroup.tools.map((tool) => tool.expanded)));

const soloChat = new Container();
const soloTui = await fullscreen(soloChat);
const soloTool = new ToolExecutionComponent("read", "solo", { path: "extensions/index.ts" }, undefined, read, soloTui.tui, process.cwd());
soloTool.updateResult({ content: [{ type: "text", text: "solo output" }], isError: false }, false);
soloChat.addChild(soloTool);
soloTui.frame();
const soloRows = soloChat.render(80).map((line) => line.replace(/\x1b\[[0-9;]*m/g, ""));
const soloY = soloRows.findIndex((line) => line.includes("extensions/index.ts"));
soloTui.event(0, soloY);
check("fullscreen solo tool leaves press for selection", soloTui.tui.selectionPressActive && !soloTui.tui.mousePressTarget, "solo tool stole selection press");
soloTui.event(0, soloY, true);
check("fullscreen solo tool expands", soloTool.expanded === true, String(soloTool.expanded));
soloTui.frame();
soloTui.event(35, 19);
const soloBeforeHover = soloTool.render(80);
soloTui.event(35, soloY);
const soloHovered = soloTool.render(80);
realGroup.tui.handleViewportInput("\x1b[O");
assert.deepEqual(soloTool.render(80), soloHovered, "blur of another TUI must not clear this hover");
check("solo hover changes just title", soloHovered[soloY] !== soloBeforeHover[soloY] && soloHovered.every((line, i) => i === soloY || line === soloBeforeHover[i]), "solo hover altered output rows");
soloTui.event(35, 19);
check("solo hover clears on exit", soloTool.render(80).every((line, i) => line === soloBeforeHover[i]), "solo hover persisted");
soloTui.event(35, soloY);
soloTui.tui.handleViewportInput("\x1b[O");
check("solo hover clears on terminal blur", soloTool.render(80).every((line, i) => line === soloBeforeHover[i]), "hover persisted after focus-out");

const assistant = new AssistantMessageComponent({
	role: "assistant", content: [{ type: "thinking", thinking: "Need to inspect the mouse layout before changing the renderer." }],
	stopReason: "stop",
}, true);
assistant.updateContent(assistant.lastMessage, false);
const realThinking = await fullscreen(assistant, { appearance: "light", getFgAnsi: () => "", getBgAnsi: () => "" });
const follow = {
	scrollTop: 4, isFollowingEnd: true,
	scrollTo(top, options) { this.isFollowingEnd = !options?.disableFollow; },
	scrollToEnd() { this.isFollowingEnd = true; },
};
realThinking.tui.getPrimaryScrollView = () => follow;
const summaryY = assistant.render(80).findIndex((line) => line.includes("Thought for"));
realThinking.event(35, summaryY);
realThinking.event(35, summaryY);
const highlight = assistant.render(80)[summaryY];
check("hover respects light view", highlight.includes("38;2;123;123;123m"), JSON.stringify(highlight));
realThinking.event(0, summaryY);
check("fullscreen thinking leaves press for selection", realThinking.tui.selectionPressActive && !realThinking.tui.mousePressTarget, "thinking stole selection press");
realThinking.event(0, summaryY, true);
check("expanding anchors thinking", !follow.isFollowingEnd, "jumped to bottom");
follow.scrollToEnd();
check("fullscreen thinking expands", assistant.render(80).some((line) => line.includes("inspect the mouse")), "thinking stayed collapsed");
realThinking.frame();
const expandedY = assistant.render(80).findIndex((line) => line.includes("inspect the mouse"));
realThinking.event(0, expandedY);
realThinking.event(0, expandedY, true);
check("collapsing keeps follow", follow.isFollowingEnd, "lost follow");
check("fullscreen thinking collapses again", !assistant.render(80).some((line) => line.includes("inspect the mouse")), "thinking stayed expanded");

const liveThinking = new AssistantMessageComponent({
	role: "assistant", content: [{ type: "thinking", thinking: "Streaming thought" }],
	stopReason: "pending",
}, true);
liveThinking.updateContent(liveThinking.lastMessage, true);
const liveTui = await fullscreen(liveThinking);
const liveY = liveThinking.render(80).findIndex((line) => line.includes("Streaming thought"));
check("live thinking starts expanded in custom style", liveY >= 0 && !liveThinking.render(80)[liveY].includes("\x1b[3m"), String(liveY));
liveTui.event(0, liveY);
liveTui.event(0, liveY, true);
const collapsedLive = liveThinking.render(80).join("\n");
check("live collapse retains custom nonitalic row", collapsedLive.includes("Thinking…") && !collapsedLive.includes("\x1b[3m") && !collapsedLive.includes("Streaming thought"), collapsedLive);
liveThinking.updateContent(liveThinking.lastMessage, true);
check("live stream update keeps collapse", !liveThinking.render(80).join("\n").includes("Streaming thought"), "stream reopened thinking");
liveTui.frame();
const collapsedY = liveThinking.render(80).findIndex((line) => line.includes("Thinking…"));
liveTui.event(0, collapsedY);
liveTui.event(0, collapsedY, true);
check("live thinking reopens in custom style", liveThinking.render(80).join("\n").includes("Streaming thought") && !liveThinking.render(80).join("\n").includes("\x1b[3m"), "live thought did not reopen");
liveTui.frame();
liveTui.event(0, liveY);
liveTui.event(0, liveY, true);
liveThinking.lastMessage.stopReason = "stop";
liveThinking.updateContent(liveThinking.lastMessage, false);
const completedLive = liveThinking.render(80).join("\n");
check("completed live collapse keeps custom duration", completedLive.includes("Thought for") && !completedLive.includes("\x1b[3m"), completedLive);

const staleMessage = {
	role: "assistant", content: [{ type: "thinking", thinking: "A short thought" }],
	stopReason: "stop", _piClaudeStyleThinkingDurationMs: Date.now(),
};
const staleComponent = new AssistantMessageComponent(staleMessage, true);
await fullscreen(staleComponent);
check("impossible historical duration repaired", !staleComponent.render(80).join("").includes("20719d") && !staleComponent.render(80).join("").includes("d "), staleComponent.render(80).join(""));
const handlers = extension.handlers;
const update = (event) => Promise.all((handlers.get("message_update") ?? []).map((handler) => handler(event, { ui: { invalidate() {}, requestRender() {} } })));
const orphan = { role: "assistant", content: [{ type: "thinking", thinking: "Brief" }], stopReason: "stop" };
await update({ message: orphan, assistantMessageEvent: { type: "thinking_end" } });
check("unmatched thinking_end cannot stamp epoch duration", !(orphan._piClaudeStyleThinkingDurationMs > 86_400_000), String(orphan._piClaudeStyleThinkingDurationMs));

// Pi reuses images by matching imageSources; collapsing must clear both caches.
const previousImageProtocol = getCapabilities().images;
setCapabilityOverrides({ images: "kitty" });
try {
	const imageChat = new Container();
	const { tui: imageUi } = await fullscreen(imageChat);
	const imageTool = new ToolExecutionComponent("read", "image-read", { path: "image.png" }, undefined, read, imageUi, process.cwd());
	imageTool.updateResult({
		content: [{ type: "image", mimeType: "image/png", data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a5XcAAAAASUVORK5CYII=" }],
		isError: false,
	}, false);
	imageTool.setExpanded(true);
	assert.doesNotThrow(() => imageTool.render(80), "standalone image read must render after expansion");
	assert.equal(imageTool.imageComponents.length, 1);
	assert.ok(imageTool.imageComponents[0]);

	imageChat.addChild(imageTool);
	const textTool = new ToolExecutionComponent("read", "image-neighbor", { path: "text.txt" }, undefined, read, imageUi, process.cwd());
	textTool.updateResult({ content: [{ type: "text", text: "neighbor" }], isError: false }, false);
	imageChat.addChild(textTool);
	const imageGroup = imageChat.children.find((child) => Array.isArray(child.tools));
	assert.ok(imageGroup, "image read must join the neighboring tool group");
	for (let cycle = 0; cycle < 10; cycle++) {
		for (const expanded of [false, true]) {
			imageGroup.setExpanded(expanded);
			for (const width of [20, 80, 140]) {
				assert.doesNotThrow(() => imageChat.render(width), "image group must render after toggling expansion");
			}
			assert.equal(imageTool.imageComponents.length, expanded ? 1 : 0);
			if (expanded) assert.ok(imageTool.imageComponents[0]);
		}
	}
	console.log("ok image read recreates components across standalone and grouped expansion");
} finally {
	setCapabilityOverrides({ images: previousImageProtocol });
}

for (const ctx of sessions.reverse()) {
	for (const stop of extension.handlers.get("session_shutdown")) await stop({ reason: "quit" }, ctx);
}
if (failures.length) {
	console.error(failures.join("\n"));
	process.exit(1);
}
console.log("all mouse checks passed");
