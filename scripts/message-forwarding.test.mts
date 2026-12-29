import assert from "node:assert/strict";
import { register } from "node:module";
import test from "node:test";
import { CustomMessageComponent, UserMessageComponent } from "@earendil-works/pi-coding-agent";

register("./ts-resolve-loader.mjs", import.meta.url);
const { bindView, COMPONENT_PARENT } = await import("../extensions/session/config.ts");
const { bindMessages } = await import("../extensions/host/message-render.ts");
const copy = await import("../extensions/host/message-render.ts?copy");

const { bindViewMethod } = await import("../extensions/host/view-method.ts");

test("a foreign restore that bypasses the forwarder is not proof that rewrapping is safe", () => {
	const native = () => "native";
	const proto = { render: () => "outer:" + native() };
	const config = { values: {}, trusted: true, projectKeys: new Set<string>() };
	const ui = { terminal: {} };
	const unbind = bindView(ui, config);
	const row = Object.assign(Object.create(proto), { ui });
	const attach = () => bindViewMethod(proto, "render", config, original => function () {
		return "ours:" + original.call(this);
	})!;
	const stop = attach();
	assert.equal(row.render(), "ours:outer:native");
	proto.render = native;
	stop();
	const again = attach();
	assert.equal(proto.render, native);
	assert.equal(row.render(), "native");
	again();
	unbind();
});

const defaults = { assistant: () => [], release() {}, mouse: () => undefined };

test("one prompt trampoline dispatches the live copy, not the first or most recently loaded copy", (t) => {
	const proto = UserMessageComponent.prototype;
	const native = t.mock.method(proto, "render", (width: number) => [`native:${width}`]);
	const a = { terminal: {} }, b = { terminal: {} };
	const config = () => ({ values: {}, trusted: true, projectKeys: new Set<string>() });
	const left = config(), right = config();
	t.after(bindView(a, left));
	t.after(bindView(b, right));
	const prompt = Object.create(proto);
	prompt[COMPONENT_PARENT] = a;
	const retire = bindMessages(left, { ...defaults, user: () => ["old"], custom: () => ["old"] })!;
	const forward = proto.render;
	assert.deepEqual(prompt.render(40), ["old"]);
	const stopRight = bindMessages(right, { ...defaults, user: () => ["right"], custom: () => ["right"] })!;
	const stopLeft = copy.bindMessages(left, { ...defaults, user: () => ["new"], custom: () => ["new"] });
	retire();
	assert.equal(proto.render, forward);
	assert.deepEqual(prompt.render(40), ["new"]);
	prompt[COMPONENT_PARENT] = b;
	assert.deepEqual(prompt.render(40), ["right"]);
	stopRight();
	assert.deepEqual(prompt.render(40), ["native:40"]);
	assert.equal(native.mock.calls[0].this, prompt);
	stopLeft();
	assert.equal(proto.render, native);
});

test("custom forwarding tracks the inherited renderer and preserves an outer wrapper", (t) => {
	const proto = CustomMessageComponent.prototype;
	const ui = { terminal: {} };
	const config = { values: {}, trusted: true, projectKeys: new Set<string>() };
	t.after(bindView(ui, config));
	const notice = Object.create(proto);
	notice[COMPONENT_PARENT] = ui;
	const stop = bindMessages(config, { ...defaults, user: () => [], custom: () => ["first"] });
	const inner = proto.render;
	const outer = proto.render = function (width) { return ["outer", ...inner.call(this, width)]; };
	assert.deepEqual(notice.render(12), ["outer", "first"]);
	stop();
	t.mock.method(Object.getPrototypeOf(proto), "render", () => ["new parent"]);
	assert.deepEqual(notice.render(12), ["outer", "new parent"]);
	const retire = copy.bindMessages(config, { ...defaults, user: () => [], custom: () => ["second"] });
	assert.equal(proto.render, outer);
	assert.deepEqual(notice.render(12), ["outer", "second"]);
	retire();
	Reflect.deleteProperty(proto, "render");
	const release = bindMessages(config, { ...defaults, user: () => [], custom: () => ["third"] });
	assert.deepEqual(notice.render(12), ["third"]);
	release();
	assert.equal(Object.hasOwn(proto, "render"), false);
});
