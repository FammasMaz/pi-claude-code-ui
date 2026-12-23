/** What a component shows once the colors of its diffs are there. */
export async function settled(component, width) {
	for (const end = Date.now() + 10_000; Date.now() < end; await new Promise(done => setTimeout(done, 2))) {
		const lines = component.render(width);
		if (!globalThis[Symbol.for("pi-claude-code-ui:config:v3")]?.coloring?.size) return lines;
	}
	throw new Error("the colors never came");
}
