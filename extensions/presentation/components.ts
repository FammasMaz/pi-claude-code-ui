import { AssistantMessageComponent, ToolExecutionComponent } from "@earendil-works/pi-coding-agent";
import { Container, Markdown, Spacer, Text } from "@earendil-works/pi-tui";

import { ownsRow } from "../host/tool-renderers";
import type { ToolGroupComponent } from "./groups";
import type { RowContext } from "./row-state";
import { COMPONENT_PARENT, configs, liveView, TOOL_GROUP, viewConfig } from "../session/config";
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

export function isSpacerComponent(value: unknown): value is InstanceType<typeof Spacer> {
	return value instanceof Spacer || (value as any)?.constructor?.name === "Spacer";
}

export function isTextComponent(value: unknown): value is InstanceType<typeof Text> {
	return value instanceof Text || (value as any)?.constructor?.name === "Text";
}

export function isMarkdownComponent(value: unknown): value is InstanceType<typeof Markdown> {
	return value instanceof Markdown || (value as any)?.constructor?.name === "Markdown";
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
	const config = configs().scope.getStore()?.config;
	return config && liveView(config);
}

export function isAssistantMessageComponent(value: unknown): boolean {
	return value instanceof AssistantMessageComponent || (value as any)?.constructor?.name === "AssistantMessageComponent";
}

export function clearToolRenderCache(value: unknown): void {
	if (!value || typeof value !== "object") return;
	delete (value as any)[TOOL_RENDER_CACHE];
	// If this tool lives inside a ToolGroupComponent, drop the group's memo so
	// settled headers/counts/child lines can't go stale after a child update.
	// Only the parent group is touched — we do NOT cascade invalidate siblings.
	const parent = (value as any)[COMPONENT_PARENT];
	if (isToolGroupComponent(parent)) parent.invalidate();
}

export function requestComponentRender(component: any): void {
	const config = viewConfig(component);
	if (config) liveView(config)?.requestRender?.();
}

// Promises inherit the render scope. Host callbacks (width observers, timers
// and intent watchers) can fire from an unrelated scope and must capture it.
export function redrawFor(ctx: RowContext): () => void {
	const scope = configs().scope.getStore();
	return () => safeInvalidate(ctx, scope);
}

export function safeInvalidate(ctx: RowContext, scope = configs().scope.getStore()): void {
	if (scope?.view && !liveView(scope.config, scope.view)) return;
	try {
		if (typeof ctx?.invalidate === "function") ctx.invalidate();
	} catch {
		// Tool render contexts may outlive their row during reload/session switches.
	}
}

/** In the state Pi keeps for a row: these renderers have drawn some of it, maybe within those of another extension. The state of other rows is not ours. */
export const DRAWN = Symbol.for("pi-claude-code-ui:drawn:v1");
/** In the state of the same rows: it was drawn on the screen. */
export const ON_SCREEN = Symbol.for("pi-claude-code-ui:on-screen:v1");

/**
 * An HTML export draws a call once, as closed, and its readers cannot open it. Rows have no session either before one is
 * bound, as history when it opens, and while the extensions reload. Pi draws those again.
 */
export const isExport = (ctx: RowContext): boolean =>
	!configs().scope.getStore() && ctx?.executionStarted === true && !ctx.state?.[ON_SCREEN];

export const IMAGES_REMOVED = Symbol("pi-claude-style-tools:images-removed");

/** Terminal images outlive the lines they were drawn with, so a closed row must not keep any. */
export function hidesImages(row: any): boolean {
	const name = getToolName(row);
	return row.expanded !== true && (name === "read" || isMcpToolName(name))
		&& (outputMode(name) !== "preview" || isToolGroupComponent(row[COMPONENT_PARENT]));
}

export function removeImageChildren(component: any): void {
	if (!component.imageComponents?.length) return;
	component[IMAGES_REMOVED] = true;
	const children = [
		...(Array.isArray(component.imageComponents) ? component.imageComponents : []),
		...(Array.isArray(component.imageSpacers) ? component.imageSpacers : []),
	];
	for (const child of children) {
		try { component.removeChild?.(child); } catch { /* noop */ }
	}
	component.imageComponents = [];
	// Pi reuses image components by matching imageSources; clear both caches.
	component.imageSources = [];
	component.imageSpacers = [];
}
