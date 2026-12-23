import assert from "node:assert/strict";
import test from "node:test";
import { ToolAnimation } from "../extensions/session/tool-animation.ts";

test("quiet tools keep blinking; elapsed time updates outside the visible five", t => {
	t.mock.timers.enable({ apis: ["setInterval"] });
	let active = true;
	const clock = new ToolAnimation(() => active);
	const rows = Array.from({ length: 6 }, (_, index) => ({
		_bashStartedAtMs: index === 0 ? 100 : undefined, _blinkActive: false, calls: 0,
	}));
	for (const row of rows) clock.track(row, () => row.calls++);
	for (const row of rows) row.calls = 0;
	t.mock.timers.tick(500);
	assert.deepEqual(rows.map(row => row.calls), [0, 1, 1, 1, 1, 1]);
	t.mock.timers.tick(500);
	assert.deepEqual(rows.map(row => row.calls), [1, 2, 2, 2, 2, 2]);
	clock.remove(rows[5]);
	assert.equal(rows[0]._blinkActive, true);
	t.mock.timers.tick(30_000);
	assert.equal(clock.phase, 62);
	active = false;
	t.mock.timers.tick(1_000);
	assert.equal(clock.phase, 62);
	assert.ok(rows.every(row => !row._blinkActive));
});

test("finishing the last row cancels ticks, including after reentrant tracking", t => {
	t.mock.timers.enable({ apis: ["setInterval"] });
	const clock = new ToolAnimation(() => true);
	const row = { _blinkActive: false };
	let calls = 0;
	function refresh() {
		calls++;
		clock.track(row, refresh);
	}
	clock.track(row, refresh);
	assert.equal(calls, 1);
	t.mock.timers.tick(500);
	assert.equal(calls, 2);
	clock.remove(row);
	t.mock.timers.tick(1_000);
	assert.equal(calls, 2);
	assert.equal(clock.phase, 1);
});
