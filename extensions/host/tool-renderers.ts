import type { ToolRendererResolver, ToolRenderers } from "@earendil-works/pi-coding-agent";

// Reloads and separate loaders evaluate this module again; rows keep the functions they were built with.
const key = Symbol.for("pi-claude-code-ui:renderers:v1");
const shared = globalThis as typeof globalThis & { [key]?: WeakSet<object> };
const own = shared[key] ??= new WeakSet();

type Drawn = Required<Pick<ToolRenderers, "renderCall" | "renderResult">>;

export function claimRenderers(renderers: Drawn): Drawn {
	own.add(renderers.renderCall);
	own.add(renderers.renderResult);
	return renderers;
}

/** Whether this plugin draws the whole row. Delegated and mixed rows keep their own look, mouse and caches. */
export function ownsRow(row: any): boolean {
	const drawn = row?.toolDefinition;
	return !!drawn && own.has(drawn.renderCall) && own.has(drawn.renderResult) && drawn.renderShell !== "self";
}

/**
 * Who draws a tool does not depend on who runs it. Only a tool we know nothing about keeps its
 * own look, and only when it draws the call, the result and the frame itself.
 */
export function createResolver(known: ReadonlyMap<string, Drawn>, special: (name: string) => boolean, generic: (name: string) => Drawn): ToolRendererResolver {
	const others = new Map<string, Drawn>();
	return (name, next) => {
		if (!name) return next();
		const ready = known.get(name);
		if (ready) return ready;
		if (!special(name)) {
			const given = next();
			if (given?.renderShell === "self" && given.renderCall && given.renderResult) return given;
		}
		let drawn = others.get(name);
		if (!drawn) others.set(name, drawn = generic(name));
		return drawn;
	};
}
