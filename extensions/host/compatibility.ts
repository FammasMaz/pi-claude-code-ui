import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

const warned = Symbol.for("pi-claude-code-ui:unsupported-host");

export function supportsHost(pi: ExtensionAPI): boolean {
	if (typeof pi.registerToolRenderer === "function" && typeof pi.getSettings === "function") return true;
	const shared = globalThis as typeof globalThis & { [warned]?: boolean };
	if (!shared[warned]) {
		shared[warned] = true;
		console.error("pi-claude-code-ui requires Pi 1.0.1 or newer; extension disabled.");
	}
	return false;
}
