import assert from "node:assert/strict";
import test from "node:test";
import { root, extensionPath, rendererFor } from "./host.mjs";

process.env.COLORTERM = "truecolor";
const { loadExtensions } = await import(`${root}/dist/core/extensions/loader.js`);
const { initTheme } = await import(`${root}/dist/modes/interactive/theme/theme.js`);
const { ToolExecutionComponent } = await import(`${root}/dist/modes/interactive/components/index.js`);
initTheme("dark", false);
const { extensions, errors } = await loadExtensions([extensionPath], process.cwd());
assert.deepEqual(errors, []);

const strip = (text: string) => text.replace(/\x1b\[[0-9;]*m|\x1b\][^\x07]*\x07/g, "").replace(/[\uE000-\uE0FF]/g, "");
/** The color in effect at the first `needle`, and whether it is bold. */
function styleAt(line: string, needle: string) {
	let color = "", bold = false;
	for (const [, codes] of line.slice(0, line.indexOf(needle)).matchAll(/\x1b\[([0-9;]*)m/g)) {
		if (codes === "" || codes === "0") { color = ""; bold = false; }
		else if (codes === "1") bold = true;
		else if (codes === "22") bold = false;
		else if (codes === "39") color = "";
		else if (codes.startsWith("38;")) color = codes;
	}
	return { color, bold };
}
async function draw(name: string, args: any, result: any, expanded = false) {
	const row = new ToolExecutionComponent(name, name, args, undefined, rendererFor(extensions, name), { requestRender() {} }, process.cwd());
	row.setArgsComplete();
	row.updateResult({ isError: false, ...result }, false);
	row.setExpanded(expanded);
	await new Promise((done) => setTimeout(done, 5));
	return row.render(120).filter((line: string) => strip(line).trim());
}

test("a failed subagent turns the row's own dot red", async () => {
	const child = (agent: string, exitCode: number) => ({ agent, exitCode, error: exitCode ? "timed out" : undefined });
	const run = (codes: number[]) => draw("subagent", { tasks: [{ agent: "a" }, { agent: "b" }] }, { content: [], details: { results: codes.map((code, i) => child("ab"[i], code)) } });
	const ok = await run([0, 0]);
	const failed = await run([0, 1]);
	assert.equal(styleAt(failed[0], "●").color, styleAt(failed[2], "●").color, "header matches the failed agent");
	assert.equal(styleAt(ok[0], "●").color, styleAt(failed[1], "●").color, "header matches a finished agent");
	assert.notEqual(styleAt(ok[0], "●").color, styleAt(failed[0], "●").color);
});

test("a status dot does not make the rest of its line bold", async () => {
	const calls = [{ name: "read", args: '{"path":"src/a.ts"}', status: "ok", durationMs: 412 }];
	const script = await draw("codemode", { code: "run();" }, { content: [{ type: "text", text: "Script completed\nWall time 1.2 seconds\nOutput:\n" }, { type: "text", text: "done" }], details: { calls } }, true);
	const line = script.find((text: string) => strip(text).includes("src/a.ts"))!;
	assert.equal(strip(line).trim(), "├ ● Read src/a.ts · 412ms");
	assert.equal(styleAt(line, "src/a.ts").bold, false);
	assert.equal(strip(script.at(-1)!).trim(), "└ done");
});

test("an expanded error shows its first line once", async () => {
	for (const name of ["my_tool", "mcp__server__tool"]) {
		const rows = (await draw(name, { query: "x" }, { isError: true, content: [{ type: "text", text: "Unknown agent: nobody\nTry another" }] }, true)).map(strip);
		assert.equal(rows.filter((line: string) => line.includes("Unknown agent")).length, 1, rows.join("\n"));
		assert.ok(rows.some((line: string) => line.includes("Try another")));
	}
});
