import assert from "node:assert/strict";
import test from "node:test";
import { ProcessTerminal } from "@earendil-works/pi-tui";
import { bindTerminal } from "../extensions/host/terminal.ts";

const proto = ProcessTerminal.prototype;
const key = Symbol.for("pi-claude-code-ui:terminal-forwarder");

test("a foreign protocol is not overwritten", () => {
	const before = proto.write;
	Object.defineProperty(proto, key, { value: { version: 2 }, configurable: true });
	try {
		assert.equal(bindTerminal(new ProcessTerminal(), data => data), undefined);
		assert.equal(proto.write, before);
	} finally {
		Reflect.deleteProperty(proto, key);
	}
});

test("third-party wrappers survive shutdown and restoration without stacking", async (t) => {
	const a = new ProcessTerminal(), b = new ProcessTerminal();
	const writes: string[] = [];
	const inner = t.mock.method(proto, "write", (data: string) => { writes.push(data); });
	const release = bindTerminal(a, data => `old:${data}`)!;
	const forward = proto.write;
	const outer = proto.write = function (data) { forward.call(this, `outer:${data}`); };
	a.write("1");
	release();
	assert.equal(proto.write, outer);
	a.write("2");
	const copy = await import("../extensions/host/terminal.ts?copy");
	const releaseA = copy.bindTerminal(a, (data: string) => `new:${data}`);
	assert.equal(proto.write, outer);
	a.write("3");
	proto.write = inner;
	const releaseB = bindTerminal(b, data => `b:${data}`)!;
	assert.equal(proto.write, forward);
	a.write("4");
	b.write("5");
	releaseA();
	releaseB();
	assert.equal(proto.write, inner);
	assert.ok(!(key in proto));
	// A third party installed after full teardown must become the new inner method.
	const replacement = proto.write = function (data) { inner.call(this, `inner:${data}`); };
	const stop = bindTerminal(a, data => `latest:${data}`)!;
	a.write("6");
	stop();
	assert.equal(proto.write, replacement);
	assert.deepEqual(writes, ["old:outer:1", "outer:2", "new:outer:3", "new:4", "b:5", "inner:latest:6"]);
});
