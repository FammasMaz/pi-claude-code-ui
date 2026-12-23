import type { AgentSession, ToolDefinition } from "@earendil-works/pi-coding-agent";

/** Returns the definition to use instead; throws when the given one is not what it expects. */
export type Enhance = (definition: ToolDefinition<any, any>, session: AgentSession) => ToolDefinition<any, any>;

// Another copy of this plugin may already have handled the same table.
const key = Symbol.for("pi-claude-code-ui:enhanced-tools:v1");
const shared = globalThis as typeof globalThis & { [key]?: WeakSet<object> };

/**
 * Change Pi's own tools before it merges in those of extensions and SDK callers, so whoever
 * replaces or disables a tool still does. Returns what did not fit, if anything.
 */
export function enhanceBaseTools(session: AgentSession, enhancers: Record<string, Enhance>): string | undefined {
	const host = session as unknown as { _baseToolsOverride?: unknown; _baseToolDefinitions?: unknown };
	if (!Object.hasOwn(host, "_baseToolsOverride")) return "_baseToolsOverride";
	// An SDK caller supplied the base tools: they need not run on this machine.
	if (host._baseToolsOverride) return undefined;
	const base = host._baseToolDefinitions;
	if (!(base instanceof Map)) return "_baseToolDefinitions";
	const seen = shared[key] ??= new WeakSet();
	if (seen.has(base)) return undefined;
	const next = new Map(base);
	const failed: string[] = [];
	for (const [name, enhance] of Object.entries(enhancers)) {
		const definition = next.get(name);
		if (!definition) continue;
		try {
			next.set(name, enhance(definition, session));
		} catch {
			failed.push(name);
		}
	}
	host._baseToolDefinitions = next;
	seen.add(base).add(next);
	return failed.length > 0 ? failed.join(", ") : undefined;
}

/** What the model asked for, before any extension changed it. Nested calls have no message of their own. */
export function requestedArguments(ctx: any, toolCallId: string): Record<string, unknown> | undefined {
	const manager = ctx?.sessionManager;
	let entry = manager?.getLeafEntry?.();
	while (entry) {
		if (entry.type === "message" && entry.message.role === "assistant") {
			return entry.message.content.find((block: any) => block.type === "toolCall" && block.id === toolCallId)?.arguments;
		}
		entry = entry.parentId ? manager.getEntry(entry.parentId) : undefined;
	}
	return undefined;
}
