import assert from "node:assert/strict";
import { register } from "node:module";
import test from "node:test";
import { AgentSession } from "@earendil-works/pi-coding-agent";

register("./ts-resolve-loader.mjs", import.meta.url);
const { observeMerge } = await import("../extensions/host/tool-registry.ts");
const { sessionConfig, startConfig } = await import("../extensions/session/config.ts");

test("capture is read-only, weakly owned and never retries host code", () => {
	const proto = AgentSession.prototype as any;
	const hostFailure = new Error("host failure");
	const options = { includeAllExtensionTools: true, activeToolNames: ["read"] };
	const calls: unknown[] = [];
	const original = proto._refreshToolRegistry = function (arg: unknown) {
		calls.push(arg);
		if (arg === null) throw hostFailure;
		return this._baseToolDefinitions;
	};
	const renderers: any[] = [];
	const api = { registerToolRenderer: (fn: any) => renderers.push(fn) };
	observeMerge(api as any);
	const installed = proto._refreshToolRegistry;
	const session = Object.assign(Object.create(proto), {
		sessionManager: {}, _resourceLoader: { getExtensions: () => ({ extensions: [{ toolRenderers: renderers }] }) },
		_baseToolDefinitions: new Map([["read", Object.freeze({ name: "read" })]]),
		agent: { state: { thinkingLevel: "high" } },
		settingsManager: {
			isProjectTrusted: () => true, getProjectSettings: () => ({ previewLines: 7 }),
			getSettings: () => ({ previewLines: 7, unrelated: "must not be captured" }),
			getShellCommandPrefix() {}, getShellPath() {},
		},
	});
	const run = () => session._refreshToolRegistry(options);
	const table = session._baseToolDefinitions;
	assert.equal(run(), table);
	assert.deepEqual([...table.keys()], ["read"]);
	const config = () => sessionConfig(session.sessionManager);
	assert.deepEqual(config()?.values, { previewLines: 7 });
	assert.equal(config()?.thinkingLevel, "high");
	let nextCalls = 0;
	assert.equal(renderers[0]("read", () => ++nextCalls), 1);
	assert.equal(nextCalls, 1);
	assert.throws(() => session._refreshToolRegistry(null), e => e === hostFailure);
	assert.deepEqual(calls, [options, null]);
	const warnings: string[] = [];
	const ctx = { sessionManager: session.sessionManager, isProjectTrusted: () => false, hasUI: true,
		ui: { notify: (message: string) => warnings.push(message) } } as any;
	startConfig(ctx);
	assert.equal(config()?.values.previewLines, undefined, "changed trust must discard the project snapshot");
	assert.equal(config()?.thinkingLevel, "high");
	session.settingsManager.getSettings = () => { throw Error("broken source"); };
	assert.equal(run(), table);
	assert.equal(config(), undefined);
	startConfig(ctx);
	assert.equal(warnings.length, 1);
	startConfig({ ...ctx, sessionManager: {} });
	assert.equal(warnings.length, 2);
	assert.equal(calls.length, 3);
	// Keep the rejected resolver reachable so this checks synchronous revocation, not GC.
	renderers.length = 0;
	assert.throws(() => observeMerge({ registerToolRenderer(fn: any) { renderers.push(fn); throw Error("reject"); } } as any), /reject/);
	session.sessionManager = {};
	session.settingsManager.getSettings = () => ({ previewLines: 19 });
	run();
	assert.equal(config(), undefined);
	proto._refreshToolRegistry = original;
	observeMerge(api as any);
	assert.equal(proto._refreshToolRegistry, installed);
	run();
	assert.equal(config()?.values.previewLines, 19);
});
