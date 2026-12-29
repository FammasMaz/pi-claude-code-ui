import { CustomEditor, ToolExecutionComponent } from "@earendil-works/pi-coding-agent";
import * as PiTui from "@earendil-works/pi-tui";
import { Container, TuiMainScreen } from "@earendil-works/pi-tui";

import { bindMessages } from "../host/message-render";
import { bindTerminal } from "../host/terminal";
import { ownsRow } from "../host/tool-renderers";
import { bindViewMethod, type BindMethod, type BindToolMethod } from "../host/view-method";
import { restyleAgentWidgetLines } from "./agents";
import { sanitizeToolResultForDisplay, TRANSPARENT_RESET } from "./ansi";
import { clearToolRenderCache, DRAWN, hidesImages, mountedContainers, ON_SCREEN, removeImageChildren } from "./components";
import { closeDiffWindow } from "./diff-window";
import { ejectToolFromGroup } from "./groups";
import { assistantMouse, bindFullscreen, bindFullscreenCopy, bindScrollReveal, bindToolMouse, rowClicks, toggleToolRowByClick } from "./interaction";
import { markUserPromptLine, releaseAssistantMessage, renderAssistantMessage, renderCustomMessage, renderUserMessage, USER_MESSAGE_PAD } from "./messages";
import { applyThemePaletteIfNeeded, palette } from "./palette";
import type { RowState } from "./row-state";
import { collectNonEmptyLines, getShellOutput, getTextContent, syncToolCallStatus } from "./tool-row";
import { resultFailed } from "./tools/packages";
import { parseRtkNotice, rememberRewrite } from "./tools/rtk";
import { isBashFileEditTool } from "./tools/shell";
import { codemodeWallTime } from "./tools/tool-output";
import { attachTree, bindContainer, bindContainerRender, ungroupActiveToolGroups } from "./transcript";
import { COMPONENT_PARENT, configs, liveView, viewConfig, type SessionConfig } from "../session/config";
import type { SessionRuntime } from "../session/runtime";
import { inView, scopedView } from "../session/scope";

const TOOL_UPDATE_DISPLAY_ACTIVE = Symbol("pi-claude-style-tools:update-display-active");
const TOOL_UPDATE_DISPLAY_RERUN = Symbol("pi-claude-style-tools:update-display-rerun");

// The input line gets the same ❯ as past prompts. Wraps whatever editor is active
// (pi's default, or one set by another extension) instead of replacing it.
const PROMPT_EDITOR_FLAG = Symbol.for("pi-claude-style-tools:prompt-marker-editor");

export function installPromptMarkerEditor(ctx: any, runtime: SessionRuntime): void {
	const ui = ctx?.ui;
	if (typeof ui?.setEditorComponent !== "function" || typeof ui?.getEditorComponent !== "function") return;
	let previous = ui.getEditorComponent();
	// SDK hosts may retain our retired editor factory across reloads.
	const marker = previous?.[PROMPT_EDITOR_FLAG];
	if (marker) {
		if (marker.version !== 1 || marker.runtime?.active !== false) return;
		previous = marker.previous;
	}
	const factory: any = (tui: any, theme: any, keybindings: any) => {
		const editor: any = previous?.(tui, theme, keybindings) ?? new CustomEditor(tui, theme, keybindings);
		if (!runtime.active) return editor;
		const attached = runtime.attach(tui, bindTerminal, config => bindComponents(config, ui));
		const owner = viewConfig(tui);
		const view = owner?.view;
		if (!view || owner?.runtime?.deref() !== runtime) return editor;
		if (attached) inView(owner, () => attachTree(tui));
		if (typeof editor?.render !== "function") return editor;
		const descriptor = Object.getOwnPropertyDescriptor(editor, "render");
		if (descriptor ? !descriptor.writable : !Object.isExtensible(editor)) return editor;
		const render = editor.render[PROMPT_EDITOR_FLAG]?.original ?? editor.render.bind(editor);
		editor.render = (width: number) => {
			const config = configs().views.get(tui);
			if (!config || !liveView(config, view)) return render(width);
			runtime.syncFocusReporting();
			return inView(config, () => {
				// Every render: pi re-applies the editorPaddingX setting after creation.
				if (editor.paddingX < USER_MESSAGE_PAD && Object.getOwnPropertyDescriptor(editor, "paddingX")?.writable) {
					editor.paddingX = USER_MESSAGE_PAD;
				}
				const lines: readonly string[] = render(width);
				if (lines.length < 2) return lines;
				const marked = lines.slice();
				marked[1] = markUserPromptLine(lines[1]);
				return marked;
			});
		};
		editor.render[PROMPT_EDITOR_FLAG] = { original: render };
		return editor;
	};
	factory[PROMPT_EDITOR_FLAG] = { version: 1, previous, runtime };
	try {
		ui.setEditorComponent(factory);
	} catch { runtime.dispose(); }
}

function bindComponents(config: SessionConfig, ui: any) {
	const releases = [bindUi(ui, config), bindMessages(config, {
		user: renderUserMessage, custom: renderCustomMessage, assistant: renderAssistantMessage, release: releaseAssistantMessage, mouse: assistantMouse,
	})];
	const on = (proto: any): BindMethod => (name, wrap, resolve) => {
		if (!proto) return;
		const release = bindViewMethod(proto, name, config, wrap, resolve);
		if (release) releases.push(release);
	};
	// Pi has the whole screen drawn anew for another theme. What is kept from the last time depends on the colors.
	// The base of both screens, regular and fullscreen, which Pi does not export.
	on(Object.getPrototypeOf(TuiMainScreen.prototype))("invalidate", original => scopedView(function (this: any) {
		applyThemePaletteIfNeeded(ui.theme);
		original.call(this);
	}));
	const container = on(Container.prototype);
	bindContainer(container);
	bindContainerRender(container);
	const row = on(ToolExecutionComponent.prototype);
	const tool: BindToolMethod = (name, look, base = original => original) => row(name, original => {
		const each = base(original), handler = look(each), others = scopedView(each);
		return function (...args) {
			if (this.rendererState?.[DRAWN]) this.rendererState[ON_SCREEN] = true;
			return (ownsRow(this) ? handler : others).apply(this, args);
		};
	});
	bindToolMutations(tool);
	bindToolMouse(tool);
	const screen = on((PiTui as any).TuiAltScreen?.prototype);
	bindFullscreen(screen);
	bindFullscreenCopy(screen);
	bindScrollReveal(on((PiTui as any).ScrollView?.prototype));
	return () => {
		const root = config.view?.deref();
		closeDiffWindow(config);
		for (const release of releases.reverse()) release();
		if (root && configs().views.get(root) === config) {
			ungroupActiveToolGroups(root);
			// While the plugin is absent removeChild/clear cannot unlink old history.
			for (const node of mountedContainers(root)) {
				for (const child of node.children) {
					if (child?.[COMPONENT_PARENT] === node) delete child[COMPONENT_PARENT];
				}
			}
		}
	};
}

// One object, so that rows can tell that nothing changed.
const NO_DETAILS = Object.freeze({});

function syncLiveToolRenderState(component: any): void {
	// updateDisplay paints call header BEFORE result. Pre-seed status + live line
	// count so the header's blinking ● and `(N lines)` trail stay in sync with
	// the partial result that is about to render underneath.
	const state: RowState | undefined = component?.rendererState;
	if (!state?.[DRAWN]) return;
	const ctxLike = {
		state,
		isPartial: component?.isPartial === true,
		executionStarted: component?.executionStarted === true,
		isError: component?.result?.isError === true,
	};
	state._failed = !ctxLike.isPartial && resultFailed(component.toolName, component.result);
	syncToolCallStatus(ctxLike);
	if (component?.isPartial === true && component?.result) {
		// Blink and duration ticks invalidate the row without changing its output; pi hands the
		// row a new result object for every partial update, so count again only for a new one.
		if (state._liveLineCountSource !== component.result || typeof state._liveLineCount !== "number") {
			// The same text as the row draws, or the header would show another number at first.
			const read = component.toolName === "bash" || component.toolName === "powershell" ? getShellOutput : getTextContent;
			state._liveLineCount = collectNonEmptyLines(read(sanitizeToolResultForDisplay(component.result)), 0).total;
			state._liveLineCountSource = component.result;
		}
	} else if (component?.isPartial !== true) {
		delete state._liveLineCount;
		delete state._liveLineCountSource;
		// renderCall never sees the result, so hand a finished edit's details over: its diff is redrawn from them, not from
		// the file. A call aborted while streaming ends with a bare error instead of a toolResult; it never drew a diff.
		if (component?.result && (!ctxLike.isError || component.argsComplete || component.result.role === "toolResult")) {
			const details = component.result.details ?? NO_DETAILS;
			if (component.toolName === "bash") state._bashResult = details;
			if (component.toolName === "write") state._writeResult = details;
			if (component.toolName === "edit" || component.toolName === "apply_patch") state._editResult = details;
			if (component.toolName === "codemode") state._wallTimeMs = codemodeWallTime(component.result.content);
		}
	}
}

function bindToolMutations(on: BindToolMethod): void {
	const methods = [
		"updateDisplay",
		"updateArgs",
		"markExecutionStarted",
		"setArgsComplete",
		"updateResult",
		"setExpanded",
		"setShowImages",
		"setImageWidthCells",
		"invalidate",
	];

	for (const method of methods) on(method, original => {
		const look = function patchedToolMutation(this: any, ...args: any[]) {
			const click = method === "setExpanded" && rowClicks.get(this);
			if (click) {
				rowClicks.delete(this);
				toggleToolRowByClick(this, click);
				return;
			}
			clearToolRenderCache(this);
			const result = original.apply(this, args);
			if ((method === "markExecutionStarted" || method === "setArgsComplete" || (method === "updateResult" && !this.isPartial)) && isBashFileEditTool(this)) ejectToolFromGroup(this);
			if (method === "updateDisplay" && hidesImages(this)) removeImageChildren(this);
			clearToolRenderCache(this);
			return result;
		};
		return scopedView(look);
	}, method === "updateDisplay" ? drawnWhole : undefined);
}

/**
 * Draws a row once more if the first time could not be right.
 *
 * Another extension may call our renderers only now, when there is a result. They are told of it before a drawing, but only
 * those that have drawn the row.
 *
 * A renderer can invalidate its own row while updateDisplay is building it (the first pending blink registration does).
 * Pi's updateDisplay clears the content box and re-adds regions, so a nested pass leaves the call/result regions twice
 * in the box until the next redraw. Defer it to one rerun.
 */
function drawnWhole(original: (this: any, ...args: any[]) => any) {
	// Pi draws the call before the result, and tells a call nothing about its result.
	const draw = (row: any, args: any[]) => {
		syncLiveToolRenderState(row);
		return original.apply(row, args);
	};
	return function patchedToolUpdateDisplay(this: any, ...args: any[]) {
		if (this[TOOL_UPDATE_DISPLAY_ACTIVE]) {
			this[TOOL_UPDATE_DISPLAY_RERUN] = true;
			return undefined;
		}
		this[TOOL_UPDATE_DISPLAY_ACTIVE] = true;
		try {
			const isKnown = this.rendererState?.[DRAWN];
			let result = draw(this, args);
			if (this[TOOL_UPDATE_DISPLAY_RERUN] || (!isKnown && this.result && this.rendererState?.[DRAWN])) {
				this[TOOL_UPDATE_DISPLAY_RERUN] = false;
				result = draw(this, args);
			}
			return result;
		} finally {
			this[TOOL_UPDATE_DISPLAY_ACTIVE] = false;
			this[TOOL_UPDATE_DISPLAY_RERUN] = false;
		}
	};
}

function bindUi(ui: any, config: SessionConfig) {
	const { views } = configs();
	views.set(ui, config);
	// Pi copies these methods into the UI of a child session run on this one, and the child
	// may outlive it. Resolve by receiver, so that a copy neither acts for nor keeps this session.
	const notify = bindViewMethod(ui, "notify", config, original => function (message, type) {
		if (typeof message === "string") {
			const rewrite = parseRtkNotice(message);
			if (rewrite) return rememberRewrite(config, rewrite);
			if (message === "💾 Memory auto-reviewed and updated") {
				message = configs().scope.run({ config, view: false }, () => `${palette().BORDER_COLOR}✻ Memory auto-reviewed and updated${TRANSPARENT_RESET}`);
			}
		}
		return original.call(this, message, type);
	});
	// A child can remove the widget unseen, so only the widget itself keeps its binding.
	let widget: WeakRef<object> | undefined;
	const restyled = new WeakMap<object, (() => void) | undefined>();
	const releaseWidget = () => {
		const component = widget?.deref();
		widget = undefined;
		if (!component) return;
		restyled.get(component)?.();
		if (views.get(component) === config) views.delete(component);
	};
	const setWidget = bindViewMethod(ui, "setWidget", config, original => function (key, content, options) {
		if (key !== "agents") return original.call(this, key, content, options);
		releaseWidget();
		if (typeof content === "function") {
			const factory = content;
			const view = config.view;
			content = (tui: any, theme: any) => {
				const component = factory(tui, theme);
				if (!component || !liveView(config, view) || viewConfig(tui) !== config) return component;
				views.set(component, config);
				restyled.set(component, bindViewMethod(component, "render", config, render => function (width) {
					return inView(config, () => restyleAgentWidgetLines(render.call(this, width), width));
				}));
				widget = new WeakRef(component);
				return component;
			};
		}
		return original.call(this, key, content, options);
	});
	return () => {
		releaseWidget();
		setWidget?.();
		notify?.();
		if (views.get(ui) === config) views.delete(ui);
	};
}
