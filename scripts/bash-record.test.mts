import "./host-api.mjs";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { register } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createBashToolDefinition, createWriteToolDefinition, SettingsManager } from "@earendil-works/pi-coding-agent";

register("./ts-resolve-loader.mjs", import.meta.url);
const { recordBash } = await import("../extensions/execution/bash-record.ts");
const { plainShell } = await import("../extensions/host/tool-registry.ts");
const { changesNamedFiles, detectBashFileEdit } = await import("../extensions/shared/bash-file-edit.ts");

const cwd = mkdtempSync(join(tmpdir(), "bash-record-"));
test.after(() => rmSync(cwd, { recursive: true, force: true }));
const options = { purpose: true, plain: () => true, onRun() {}, describe: (changes: any[]) => changes };
const run = (tool: any, command: string, signal?: AbortSignal, extra = {}) => tool.execute("id", { command, ...extra }, signal, undefined, undefined);

test("only Pi's own definition is enhanced, and a purpose field of its own is left to it", async () => {
	assert.throws(() => recordBash(createWriteToolDefinition(cwd), cwd, options), /not Pi's bash/);
	const native = createBashToolDefinition(cwd);
	const { properties } = native.parameters as any;
	const seen: any[] = [];
	const spy = { ...native, async execute(_: string, params: any) { seen.push(params); return { content: [], details: undefined }; } } as any;
	await run(recordBash(spy, cwd, options), "true", undefined, { displaySummary: "Ours" });
	await run(recordBash(spy, cwd, { ...options, purpose: false }), "true", undefined, { displaySummary: "Theirs" });
	properties.displaySummary = { type: "string" };
	try {
		const tool = recordBash(spy, cwd, options);
		assert.equal(tool.parameters, native.parameters);
		assert.equal(tool.promptGuidelines, native.promptGuidelines);
		await run(tool, "true", undefined, { displaySummary: "Theirs" });
	} finally {
		delete properties.displaySummary;
	}
	assert.deepEqual(seen, [{ command: "true" }, { command: "true", displaySummary: "Theirs" }, { command: "true", displaySummary: "Theirs" }]);
});

test("a failure to look never repeats or fails the command", async () => {
	const file = join(cwd, "once.txt");
	for (const broken of [{ onRun() { throw new Error("label"); } }, { describe() { throw new Error("diff"); } }]) {
		writeFileSync(file, "");
		const result = await run(recordBash(createBashToolDefinition(cwd), cwd, { ...options, ...broken }), "echo x >> once.txt");
		assert.equal(readFileSync(file, "utf8"), "x\n");
		assert.ok(!result.isError);
	}
});

test("a name keeps the characters that are blanks only elsewhere", { skip: process.platform === "win32" }, async () => {
	const tool = recordBash(createBashToolDefinition(cwd), cwd, options);
	writeFileSync(join(cwd, "report"), "old\n");
	for (const [end, name] of [["\r\n", "report\r"], ["\u3000", "report\u3000"], ["\\ ", "report "], [" \n\t", "report"]]) {
		const { details } = await run(tool, `\n echo hi > report${end}`);
		assert.deepEqual(details.fileEdits.map(({ path, after }: any) => [path, after]), [[name, "hi\n"]]);
	}
});

test("a command that changes very many files keeps only some of their texts", { skip: process.platform === "win32" }, async () => {
	const names = Array.from({ length: 14 }, (_, i) => `many${i}`);
	for (const name of names) writeFileSync(join(cwd, name), `foo\n${"x".repeat(900_000)}\n`);
	const { details } = await run(recordBash(createBashToolDefinition(cwd), cwd, options), `perl -pi -e 's/foo/bar/' ${names.join(" ")}`);
	assert.deepEqual(details.fileEdits.map(({ path }: any) => path), names.slice(0, 11));
	assert.deepEqual(details.fileEditsUnknown, names.slice(11));
	assert.match(readFileSync(join(cwd, "many13"), "utf8"), /^bar\n/);

	for (const name of names) writeFileSync(join(cwd, name), "foo\n");
	const grown = await run(recordBash(createBashToolDefinition(cwd), cwd, options), `perl -pi -e '$_ .= "x" x 900_000' ${names.join(" ")}`);
	assert.deepEqual(grown.details.fileEdits.map(({ path }: any) => path), names.slice(0, 11));
	assert.deepEqual(grown.details.fileEditsUnknown, names.slice(11));

	// Files that another command is changing are not read, so the limit is there for the others.
	const busy = names.slice(0, 10);
	for (const name of busy) writeFileSync(join(cwd, name), `foo\n${"x".repeat(999_996)}`);
	writeFileSync(join(cwd, "tail"), "foo\n");
	const native = createBashToolDefinition(cwd);
	let go = () => {};
	const wait = new Promise<void>((resolve) => { go = resolve; });
	const first = run(recordBash({ ...native, execute: async (...args) => { await wait; return native.execute(...args); } }, cwd, options), `perl -pi -e 's/^foo/one/' ${busy.join(" ")}`);
	const second = await run(recordBash(native, cwd, options), `perl -pi -e 's/^foo/two/' ${busy.join(" ")} tail`);
	go();
	await first;
	assert.deepEqual(second.details.fileEdits.map(({ path }: any) => path), ["tail"]);
	assert.deepEqual(second.details.fileEditsUnknown, busy);
});

test("a file named in two ways is shown once, and one behind a link is not missed", { skip: process.platform === "win32" }, async () => {
	mkdirSync(join(cwd, "away/sub"), { recursive: true });
	symlinkSync("away/sub", join(cwd, "door"));
	for (const name of ["twice.txt", "away/twice.txt"]) writeFileSync(join(cwd, name), "foo\n");
	const tool = recordBash(createBashToolDefinition(cwd), cwd, options);
	const { details } = await run(tool, `perl -pi -e 's/foo/bar/' twice.txt ./twice.txt '${join(cwd, "twice.txt")}'`);
	assert.deepEqual(details.fileEdits.map(({ path }: any) => path), ["twice.txt"]);
	assert.equal((await run(tool, "perl -pi -e 's/foo/bar/' twice.txt door/../twice.txt")).details.fileEdits, false);
	assert.equal(readFileSync(join(cwd, "away/twice.txt"), "utf8"), "bar\n");
});

test("a cancelled command leaves no claim on its files", async () => {
	const tool = recordBash(createBashToolDefinition(cwd), cwd, options);
	const controller = new AbortController();
	const cancelled = run(tool, "echo a > contested.txt", controller.signal);
	controller.abort();
	await assert.rejects(cancelled, /abort/);
	const { details } = await run(tool, "echo b > contested.txt");
	assert.equal(details.fileEditsUnknown, undefined);
	assert.equal(details.fileEdits[0].after, "b\n");
	// Two sessions, one file: neither says what it changed.
	const other = recordBash(createBashToolDefinition(cwd), cwd, options);
	for (const result of await Promise.all([run(tool, "echo c > contested.txt"), run(other, `echo d > '${join(cwd, "contested.txt")}'`)])) {
		assert.deepEqual(result.details.fileEdits, []);
		assert.equal(result.details.fileEditsUnknown.length, 1);
	}
});

test("after a cd that fails, the command is not taken to change the files it names", async () => {
	const { content, details } = await run(recordBash(createBashToolDefinition(cwd), cwd, options), "cd missing\necho x > report.txt");
	assert.equal(readFileSync(join(cwd, "report.txt"), "utf8"), "x\n");
	assert.match(content[0].text, /missing/);
	mkdirSync(join(cwd, "here"));
	writeFileSync(join(cwd, "file"), "");
	for (const to of ["missing/../here", "file/../here"]) {
		const { details } = await run(recordBash(createBashToolDefinition(cwd), cwd, options), `cd ${to}\necho x > report.txt`);
		assert.equal(details.fileEdits, false, to);
	}
	// `..` leaves a link, not the folder it leads to, unless that is the only one with such a neighbour.
	mkdirSync(join(cwd, "other/sub"), { recursive: true });
	symlinkSync("other/sub", join(cwd, "link"));
	const linked = async () => (await run(recordBash(createBashToolDefinition(cwd), cwd, options), "cd link/../here && echo y > linked.txt")).details.fileEdits;
	assert.equal((await linked()).length, 1);
	assert.equal(readFileSync(join(cwd, "here/linked.txt"), "utf8"), "y\n");
	rmSync(join(cwd, "here"), { recursive: true });
	mkdirSync(join(cwd, "other/here"));
	assert.equal(await linked(), false);
	assert.equal(readFileSync(join(cwd, "other/here/linked.txt"), "utf8"), "y\n");
	assert.equal(details.fileEdits, false);
});

test("a command is read only where it does what it says", { skip: process.platform === "win32" }, () => {
	const plain = (settings: object) => plainShell(SettingsManager.inMemory(settings))();
	assert.equal(plain({ shellPath: "/bin/bash" }), true);
	assert.equal(plain({ shellPath: "/bin/sh" }), false);
	assert.equal(plain({ shellPath: "/missing/bash" }), false);
	assert.equal(plain({ shellPath: "/bin/bash", shellCommandPrefix: "export X=1" }), false);
	const inDir = detectBashFileEdit("cd sub && echo ok > out")!, here = detectBashFileEdit("echo ok > out")!;
	const under = (env: Record<string, string>, edit: typeof here) => {
		Object.assign(process.env, env);
		try { return changesNamedFiles(edit); } finally { for (const key of Object.keys(env)) delete process.env[key]; }
	};
	assert.equal(under({}, inDir), true);
	assert.equal(under({ CDPATH: "other" }, inDir), false);
	assert.equal(under({ CDPATH: "other" }, here), true);
	assert.equal(under({ BASH_ENV: "startup.sh" }, here), false);
	assert.equal(under({ "BASH_FUNC_echo%%": "() { :; }" }, here), false);
	assert.equal(under({ "BASH_FUNC_module%%": "() { :; }" }, here), true);
});
