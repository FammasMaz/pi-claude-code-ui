import { AssistantMessageComponent, ToolExecutionComponent } from "@earendil-works/pi-coding-agent";
import { Container, Markdown, Spacer, Text } from "@earendil-works/pi-tui";

import { ownsRow } from "../host/tool-renderers";
import type { ToolGroupComponent } from "./groups";
import type { RowContext } from "./row-state";
import { COMPONENT_PARENT, configs, currentConfig, liveView, TOOL_GROUP, viewConfig } from "../session/config";
import { outputMode } from "../session/scope";
import { getToolName, isMcpToolName } from "../shared/tool-names";

export const TOOL_RENDER_CACHE = Symbol.for("pi-claude-style-tools:tool-render-cache");

/** A tool row this plugin draws, as opposed to one left to its own renderers. */
export function isOwnRow(value: unknown): value is InstanceType<typeof ToolExecutionComponent> {
	return value instanceof ToolExecutionComponent && ownsRow(value);
}

export function isToolGroupComponent(value: unknown): value is ToolGroupComponent {
	return (value as any)?.[TOOL_GROUP] === true;
}

/** Pi and its extensions may each have a copy of Pi's packages. */
const isA = (value: unknown, type: new (...args: any[]) => unknown): boolean =>
	value instanceof type || (value as any)?.constructor?.name === type.name;

export function isSpacerComponent(value: unknown): value is InstanceType<typeof Spacer> {
	return isA(value, Spacer);
}

export function isTextComponent(value: unknown): value is InstanceType<typeof Text> {
	return isA(value, Text);
}

export function isMarkdownComponent(value: unknown): value is InstanceType<typeof Markdown> {
	return isA(value, Markdown);
}

// Pi mounts document/chat containers before loading extensions. Walk only plain
// containers, not the internal component trees of messages or third-party widgets.
export function* mountedContainers(root: any): Generator<any> {
	if (!Array.isArray(root?.children)) return;
	const pending = [root];
	const seen = new Set<object>();
	while (pending.length) {
		const node = pending.pop()!;
		if (seen.has(node)) continue;
		seen.add(node);
		for (const child of node.children) {
			if (child?.constructor === Container) pending.push(child);
		}
		yield node;
	}
}

export function activeView() {
	const config = currentConfig();
	return config && liveView(config);
}

export function isAssistantMessageComponent(value: unknown): boolean {
	return isA(value, AssistantMessageComponent);
}

export function clearToolRenderCache(value: unknown): void {
	if (!value || typeof value !== "object") return;
	delete (value as any)[TOOL_RENDER_CACHE];
	const parent = (value as any)[COMPONENT_PARENT];
	if (isToolGroupComponent(parent)) parent.invalidate();
}

export function requestComponentRender(component: any): void {
	const config = viewConfig(component);
	if (config) liveView(config)?.requestRender?.();
}

/** Draws the row anew when something is ready for it. A timer or a watcher may call this for a session that has ended. */
export function redrawFor(ctx: RowContext): () => void {
	const scope = configs().scope.getStore();
	return () => {
		if (scope?.view && !liveView(scope.config, scope.view)) return;
		try {
			ctx.invalidate?.();
		} catch { /* The row is gone. */ }
	};
}

/** In the state Pi keeps for a row: these renderers have drawn some of it, maybe within those of another extension. The state of other rows is not ours. */
export const DRAWN = Symbol.for("pi-claude-code-ui:drawn:v1");
/** In the state of the same rows: drawn on the screen, not only for an export. */
export const ON_SCREEN = Symbol.for("pi-claude-code-ui:on-screen:v1");

/**
 * An HTML export draws a call once, as closed, and its readers cannot open it. Rows have no session either before one is
 * bound, as history when it opens, and while the extensions reload. Pi draws those again.
 */
export const isExport = (ctx: RowContext): boolean =>
	!configs().scope.getStore() && ctx?.executionStarted === true && !ctx.state?.[ON_SCREEN];

/** Terminal images outlive the lines they were drawn with, so a row that does not show its output must not keep any. */
export function hidesImages(row: any): boolean {
	const name = getToolName(row);
	return (name === "read" || isMcpToolName(name)) && !(row.expanded === true && outputMode(name) === "preview");
}

/** A finished row on its own whose output mode leaves nothing to open. */
export function staysClosed(row: any): boolean {
	if (!row.result || row.isPartial || isToolGroupComponent(row[COMPONENT_PARENT])) return false;
	const name = getToolName(row);
	return outputMode(name) !== "preview" && (isMcpToolName(name) || !row.result.isError);
}

export function removeImageChildren(component: any): void {
	if (!component.imageComponents?.length) return;
	for (const child of [...component.imageComponents, ...component.imageSpacers ?? []]) component.removeChild(child);
	component.imageComponents = [];
	// Pi keeps the images whose sources it finds here.
	component.imageSources = [];
	component.imageSpacers = [];
}
