import assert from "node:assert/strict";
import { chmodSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { register } from "node:module";
import { join } from "node:path";
import test from "node:test";
import { SettingsManager } from "@earendil-works/pi-coding-agent";
import { lockSync } from "proper-lockfile";
import { hostApi } from "./host-api.mjs";

register("./ts-resolve-loader.mjs", import.meta.url);
const { updateUserSettings } = await import("../extensions/settings/storage.ts");
const dir = process.env.PI_CODING_AGENT_DIR!;
assert.match(dir, /pi-cc-unit-/);
const path = join(dir, "settings.json");
const read = () => JSON.parse(readFileSync(path, "utf8"));

test.beforeEach(() => {
	rmSync(dir, { recursive: true, force: true });
	mkdirSync(dir, { recursive: true });
});

test("parallel updates create the file once and preserve unrelated keys", async () => {
	await Promise.all([
		updateUserSettings({ groupToolCalls: false }),
		updateUserSettings({ spinnerStatusColor: "accent" }),
	]);
	assert.deepEqual(read(), { groupToolCalls: false, spinnerStatusColor: "accent" });
	assert.deepEqual(readdirSync(dir), ["settings.json"]);
});

test("a concurrent Pi writer wins the lock; reset re-reads its changes", async () => {
	writeFileSync(path, "{}");
	const unlock = lockSync(path, { realpath: false });
	const reset = updateUserSettings({ spinnerStatusColor: undefined, spinnerVerbColor: undefined });
	try {
		await new Promise(resolve => setTimeout(resolve, 30));
		writeFileSync(path, '\uFEFF{"spinnerVerbColor":"ok","spinnerStatusColor":"ok","showTruncationHints":true,"other":{"x":1}}');
	} finally { unlock(); }
	await reset;
	assert.deepEqual(read(), { showTruncationHints: true, other: { x: 1 } });
});

test("Pi can save a setting of its own at any moment of an update", async () => {
	for (let turns = 0; turns < 12; turns++) {
		writeFileSync(path, "{}");
		const pi = SettingsManager.create(dir, dir);
		const update = updateUserSettings({ groupToolCalls: false });
		for (let i = 0; i < turns; i++) await (i % 2 ? new Promise(setImmediate) : undefined);
		pi.setTheme("dark");
		await Promise.all([update, pi.flush()]);
		assert.deepEqual(pi.drainErrors(), []);
		assert.deepEqual(read(), { groupToolCalls: false, theme: "dark" });
	}
});

test("failed theme switch only rolls back the keys it still owns", async () => {
	writeFileSync(path, JSON.stringify({ terminalTheme: false, other: 1 }));
	const change = { terminalTheme: true, terminalThemePrevious: "dark" };
	const previous = await updateUserSettings(change);
	assert.deepEqual(previous, { terminalTheme: false, terminalThemePrevious: undefined });
	await updateUserSettings({ terminalThemePrevious: "light" });
	await assert.rejects(updateUserSettings(previous, change), /changed/);
	assert.deepEqual(read(), { terminalTheme: true, terminalThemePrevious: "light", other: 1 });
});

test("unchanged values do not rewrite user files or create empty ones", async () => {
	await updateUserSettings({ spinnerVerbColor: undefined });
	assert.deepEqual(readdirSync(dir), []);
	const raw = '{ "terminalThemePrevious": "dark" }';
	writeFileSync(path, raw);
	await updateUserSettings({ terminalThemePrevious: "dark" });
	assert.equal(readFileSync(path, "utf8"), raw);
});

test("atomic replacement preserves a symlink and the target mode", { skip: process.platform === "win32" }, async () => {
	const target = join(dir, "actual.json");
	writeFileSync(target, "{}");
	chmodSync(target, 0o640);
	symlinkSync(target, path);
	await updateUserSettings({ themeAdaptive: false });
	assert.equal(read().themeAdaptive, false);
	assert.equal(statSync(target).ino, statSync(path).ino);
	assert.equal(statSync(path).mode & 0o777, 0o640);
});

test("malformed or non-object user data never becomes an empty settings file", async () => {
	for (const raw of ["", "{", "null", "[]", "42"]) {
		writeFileSync(path, raw);
		await assert.rejects(updateUserSettings({ themeAdaptive: true }), /settings.json/);
		assert.equal(readFileSync(path, "utf8"), raw);
	}
	rmSync(path);
	mkdirSync(path);
	await assert.rejects(updateUserSettings({ terminalTheme: true }), /regular file/);
});

test("failed commands and shortcut report errors without changing state", async () => {
	writeFileSync(path, "{broken");
	const handlers = new Map();
	const notes: string[] = [];
	const ctx = { hasUI: true, ui: { notify: (_: string, type: string) => notes.push(type) } };
	const registerCommand = (name: string, command: any) => handlers.set(name, command.handler);
	(await import("../extensions/index.ts")).default({ ...hostApi, registerCommand, registerShortcut: registerCommand, registerTool() {}, on() {} } as any);
	for (const [name, arg] of [["cc-tools", "outlines"], ["cc-tools", "intent off"], ["cc-theme", "off"], ["cc-spinner", "reset"]]) {
		await handlers.get(name)(arg, ctx);
	}
	await handlers.get("ctrl+shift+o")(ctx);
	assert.deepEqual(notes, Array(5).fill("error"));
	await assert.rejects(handlers.get("cc-tools")("intent model", { hasUI: false }), /Invalid settings.json/);
	assert.equal(readFileSync(path, "utf8"), "{broken");
});
