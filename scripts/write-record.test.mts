import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { register } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import "./ts-resolve-loader.mjs";
register("./ts-resolve-loader.mjs", import.meta.url);
const { createWriteToolDefinition } = await import("@earendil-works/pi-coding-agent");
const { readTextSnapshot, recordWrites } = await import("../extensions/execution/write-record.ts");
const { enhanceBaseTools } = await import("../extensions/host/base-tools.ts");

const dir = mkdtempSync(join(tmpdir(), "write-record-"));
test.after(() => rmSync(dir, { recursive: true, force: true }));
const file = (name: string) => join(dir, name);

test("only a missing file is new; anything we cannot compare is unknown", async () => {
	writeFileSync(file("text"), "\uFEFFa\r\n");
	writeFileSync(file("empty"), "");
	writeFileSync(file("latin1"), Buffer.from([0x63, 0x61, 0x66, 0xe9]));
	writeFileSync(file("nul"), "a\0b");
	writeFileSync(file("big"), "12345");
	mkdirSync(file("folder"));
	symlinkSync(file("text"), file("link"));
	symlinkSync(file("absent"), file("dangling"));
	symlinkSync(file("loop"), file("loop"));
	assert.equal(await readTextSnapshot(file("text")), "\uFEFFa\r\n");
	assert.equal(await readTextSnapshot(file("link")), "\uFEFFa\r\n");
	assert.equal(await readTextSnapshot(file("empty")), "");
	for (const name of ["absent", "dangling"]) assert.equal(await readTextSnapshot(file(name)), null, name);
	for (const name of ["latin1", "nul", "folder", "loop"]) assert.equal(await readTextSnapshot(file(name)), undefined, name);
	assert.equal(await readTextSnapshot(file("big"), 4), undefined);
	if (process.platform !== "win32") {
		execFileSync("mkfifo", [file("pipe")]);
		assert.equal(await readTextSnapshot(file("pipe")), undefined, "must not wait for a writer");
	}
});

test("what waits in a pipe is left for its reader", { skip: process.platform === "win32" }, async () => {
	execFileSync("mkfifo", [file("sent")]);
	const writer = spawn("bash", ["-c", 'printf data > "$0"', file("sent")]);
	const done = once(writer, "exit");
	await new Promise((resolve) => setTimeout(resolve, 100));
	assert.equal(await readTextSnapshot(file("sent")), undefined);
	const reader = spawn("cat", [file("sent")]);
	const timer = setTimeout(() => { reader.kill(); writer.kill(); }, 5_000);
	let got = "";
	reader.stdout.on("data", (data) => { got += data; });
	await Promise.all([done, once(reader, "close")]);
	clearTimeout(timer);
	assert.equal(got, "data");
});

test("a cancelled write leaves the file alone, a failed description leaves the result alone", async () => {
	const native = createWriteToolDefinition(dir);
	writeFileSync(file("kept"), "old");
	const write = recordWrites(native, dir, () => { throw new Error("description"); });
	// Pi looks before and after creating the folder; the third look is ours, after reading the old text.
	let looks = 0;
	const signal = { get aborted() { return ++looks > 2; } } as AbortSignal;
	await assert.rejects(write.execute("1", { path: "kept", content: "new" }, signal, undefined, undefined as any), /aborted/);
	assert.equal(looks, 3);
	assert.equal(readFileSync(file("kept"), "utf8"), "old");
	// Nothing is written yet when creating the file turns out to be impossible.
	symlinkSync(file("unmade"), file("nowhere"));
	looks = -1;
	await assert.rejects(write.execute("3", { path: "nowhere", content: "new" }, signal, undefined, undefined as any), /aborted/);
	assert.equal(looks, 3);
	assert.throws(() => readFileSync(file("unmade")), { code: "ENOENT" });
	const result = await write.execute("2", { path: "kept", content: "final" }, undefined, undefined, undefined as any);
	assert.deepEqual(result, { content: [{ type: "text", text: "Successfully wrote to kept" }], details: undefined });
	assert.equal(readFileSync(file("kept"), "utf8"), "final");
	assert.throws(() => recordWrites({ ...native, parameters: { ...native.parameters } }, dir, () => undefined), /not Pi's write/);
	const wrapped = { ...native, async execute() { throw new Error("locked"); } };
	assert.throws(() => recordWrites(wrapped, dir, () => undefined), /not Pi's write/, "someone else's, which must run");
});

test("of two writes that reach one new file by different paths, only one claims to have made it", async () => {
	mkdirSync(file("real"));
	symlinkSync(file("real"), file("also"));
	// Of equal length: Pi lets such writes overlap, and a longer text could keep its end.
	for (let i = 0; i < 20; i++) {
		const made: string[] = [];
		const write = recordWrites(createWriteToolDefinition(dir), dir, ({ path, before }) => { if (before === null) made.push(path); return undefined; });
		await Promise.all(["real", "also"].map((name) => write.execute(name, { path: `${name}/${i}`, content: name }, undefined, undefined, undefined as any)));
		assert.equal(made.length, 1);
		assert.match(readFileSync(file(`real/${i}`), "utf8"), /^(real|also)$/);
	}
});

test("a host that keeps its tools elsewhere is reported, not changed", () => {
	const write = createWriteToolDefinition(dir) as any;
	const mark = (definition: any) => ({ ...definition, marked: true });
	assert.equal(enhanceBaseTools({} as any, { write: mark }), "_baseToolsOverride");
	assert.equal(enhanceBaseTools({ _baseToolsOverride: undefined } as any, { write: mark }), "_baseToolDefinitions");
	const base = new Map([["write", write], ["bash", write]]);
	const override = { _baseToolsOverride: { write }, _baseToolDefinitions: base } as any;
	assert.equal(enhanceBaseTools(override, { write: mark }), undefined);
	assert.equal(override._baseToolDefinitions, base);

	const session = { _baseToolsOverride: undefined, _baseToolDefinitions: base } as any;
	assert.equal(enhanceBaseTools(session, { write: mark, bash() { throw new Error("shape"); }, absent: mark }), "bash");
	assert.equal(base.get("write").marked, undefined, "Pi's own table is not modified");
	assert.equal(session._baseToolDefinitions.get("write").marked, true);
	assert.equal(session._baseToolDefinitions.get("bash"), write);
	const once = session._baseToolDefinitions;
	assert.equal(enhanceBaseTools(session, { write: mark }), undefined);
	assert.equal(session._baseToolDefinitions, once);
});
