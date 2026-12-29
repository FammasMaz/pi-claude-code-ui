import assert from "node:assert/strict";
import { register } from "node:module";
import test from "node:test";
import * as Diff from "diff";

register("./ts-resolve-loader.mjs", import.meta.url);
const { parseDiff, savedDiffBudget, savedDiffs } = await import("../extensions/diff/lines.ts");
const { locateInPatch } = await import("../extensions/diff/locate.ts");

let seed = 11;
const random = (n: number) => (seed = seed * 48271 % 2147483647) % n;
const repeat = (n: number, line: (i: number) => string) => Array.from({ length: n }, (_, i) => line(i));
const text = (lines: string[]) => lines.map((line) => `${line}\n`).join("");

function reference(before: string, after: string) {
	const lines: object[] = [];
	let end = 0;
	for (const hunk of Diff.structuredPatch("", "", before, after, "", "", { context: 3 }).hunks) {
		if (lines.length) lines.push({ type: "sep", oldNum: null, newNum: hunk.oldStart - end, content: "" });
		let old = hunk.oldStart, now = hunk.newStart;
		for (const line of hunk.lines) {
			const content = line.slice(1);
			if (line[0] === "+") lines.push({ type: "add", oldNum: null, newNum: now++, content });
			else if (line[0] === "-") lines.push({ type: "del", oldNum: old++, newNum: null, content });
			else if (line[0] === " ") lines.push({ type: "ctx", oldNum: old++, newNum: now++, content });
		}
		end = old;
	}
	return lines;
}

test("diffs are those of the diff package", () => {
	for (let i = 0; i < 4000; i++) {
		const symbols = 1 + random(8);
		const some = () => repeat(random(45), () => ["a", "b", "c\r", "", "e", "f", "g", "h"][random(symbols)]).join("\n") + (random(2) ? "\n" : "");
		const before = some();
		const after = random(2) ? some() : before.split("\n").filter(() => random(8)).map((line) => random(8) ? line : `z${random(3)}`).join("\n");
		assert.deepEqual(parseDiff(before, after).lines, reference(before, after), JSON.stringify([before, after]));
	}
});

test("large changes are found without much work", () => {
	const line = (i: number) => `const value${i} = ${i * 7};`;
	const cases: Record<string, [string[], string[], number, number]> = {
		"every line": [repeat(20_000, line), repeat(20_000, (i) => `${line(i)} // new`), 20_000, 20_000],
		"a moved half": [repeat(8000, line), [...repeat(4000, (i) => line(i + 4000)), ...repeat(4000, line)], 4000, 4000],
		"reversed": [repeat(8000, line), repeat(8000, line).reverse(), 7999, 7999],
		"both ends of equal lines": [["a", ...repeat(5000, () => "x"), "b"], ["c", ...repeat(5000, () => "x"), "d"], 2, 2],
		"a line moved past equal ones": [["a", ...repeat(5000, () => "x")], [...repeat(5000, () => "x"), "a"], 1, 1],
		"both ends of many equal blocks": [
			repeat(200, (i) => i).flatMap((i) => [`${i}`, `a${i}`, ...repeat(990, () => "x"), `b${i}`]),
			repeat(200, (i) => i).flatMap((i) => [`${i}`, `c${i}`, ...repeat(990, () => "x"), `d${i}`]), 400, 400],
	};
	for (const [name, [before, after, added, removed]] of Object.entries(cases)) {
		const budget = { work: 4_000_000, lines: Infinity, chars: Infinity };
		const diff = parseDiff(text(before), text(after), budget);
		assert.deepEqual([diff.added, diff.removed, diff.approximate], [added, removed, undefined], name);
		assert.ok(budget.work > 0, name);
	}
});

test("a diff that would take too long is still complete, and says that it is approximate", () => {
	const some = () => repeat(20_000, () => `line ${random(3)}`);
	const before = some(), after = some();
	const budget = { work: 4_000_000, lines: Infinity, chars: Infinity };
	const diff = parseDiff(text(before), text(after), budget);
	assert.equal(diff.approximate, true);
	assert.ok(budget.work > -200_000);
	const rebuilt = [...before];
	for (const { type, oldNum } of diff.lines) if (type === "del") delete rebuilt[oldNum - 1];
	const kept = rebuilt.filter((line) => line !== undefined);
	const added = new Map(diff.lines.filter(({ type }) => type === "add").map(({ newNum, content }) => [newNum, content]));
	assert.deepEqual(after.map((_, i) => added.get(i + 1) ?? kept.shift()), after);
	assert.equal(kept.length, 0);
});

test("comparisons share their time, and a small one still works after a large one", () => {
	const budget = savedDiffBudget();
	const lines = repeat(200_000, (i) => i.toString(36));
	const before = text(lines), after = text([...lines].reverse());
	let done = 0;
	while (!parseDiff(before, after, budget).approximate) assert.ok(++done < 5);
	assert.ok(done > 0 && budget.work >= 0);
	const left = budget.work;
	// What both texts begin and end with is still found, at no cost.
	assert.deepEqual(parseDiff(`same\n${before}end\n`, `same\n${after}end\n`, { ...budget, lines: Infinity, chars: Infinity }).added, 200_000);
	assert.equal(budget.work, left);
	const equal = { work: 1000, lines: 10, chars: 10 };
	parseDiff(`a\n${"x\n".repeat(100)}`, `b\n${"x\n".repeat(100)}`, equal);
	assert.ok(equal.work >= 0);
	const small = parseDiff("a\nb\nc\n", "a\nx\nc\n", { ...budget, lines: 10, chars: 10 });
	assert.deepEqual([small.added, small.removed, small.approximate], [1, 1, undefined]);
});

test("saved diffs share one limit and count what they leave out", () => {
	const budget = savedDiffBudget();
	const rewrite = parseDiff(text(repeat(20_000, (i) => `a${i}`)), text(repeat(20_000, (i) => `b${i}`)), budget);
	assert.deepEqual([rewrite.added, rewrite.removed, rewrite.lines.length, rewrite.omitted], [20_000, 20_000, 20_000, 20_000]);
	// The start of both sides, so that neither reads as if there were nothing on the other.
	assert.deepEqual(rewrite.lines.find(({ type }) => type === "add"), { type: "add", oldNum: null, newNum: 1, content: "b0" });
	assert.deepEqual(parseDiff("a\n", "b\n", budget), { lines: [], added: 1, removed: 1, chars: 4, omitted: 2 });

	const large = { before: text(repeat(20_000, (i) => `a${i}`)), after: text(repeat(20_000, (i) => `b${i}`)) };
	const files = savedDiffs([{ before: null, after: "new\n" }, large, { before: "a\n", after: "b\n" }, large]);
	assert.deepEqual(files.map(({ lines, omitted }) => [lines.length, omitted]), [[1, undefined], [6666, 33_334], [2, undefined], [13_331, 26_669]]);

	// Every change is kept, and the last ones do without the lines around them.
	const many = parseDiff("x\n1\n2\n3\n4\n5\n6\n7\n".repeat(3000), "y\n1\n2\n3\n4\n5\n6\n7\n".repeat(3000), savedDiffBudget());
	assert.deepEqual([many.lines.length, many.omitted], [20_000, undefined]);
	assert.match(many.lines.map(({ type }) => type[0]).join(""), /^(daccc?s)(cccdacccs)+c*da/);
});

test("changes are saved before the lines around them, and the first of both sides before the rest", () => {
	const saved = (before: string, after: string, budget = savedDiffBudget()) => {
		const { lines, omitted } = parseDiff(before, after, budget);
		return [lines.map(({ type, content }) => [type, content.length]), omitted];
	};
	const long = (length: number) => "x".repeat(length);
	assert.deepEqual(saved("", long(2_000_000)), [[["add", 2_000_000]], undefined]);
	assert.deepEqual(saved(`${long(2_000_001)}\nx\n`, `${long(2_000_001)}\ny\n`), [[["del", 1], ["add", 1]], undefined]);
	assert.deepEqual(saved(`${long(1_200_000)}\n`, `y\n${long(1_300_000)}\n`), [[["del", 1_200_000], ["add", 1]], 1]);
	assert.deepEqual(saved("", `${long(1_500_000)}\n${long(1_500_000)}\nz\n`), [[["add", 1_500_000]], 2]);
	assert.deepEqual(saved("a\nb", long(1_999_999)), [[["del", 1], ["add", 1_999_999]], 1]);
	assert.deepEqual(saved("a", long(2_000_001)), [[["del", 1]], 1]);
	assert.deepEqual(saved(`${long(1_999_998)}\na\nm\nb`, `${long(1_999_998)}\nA\nm\nB`), [["del", "add", "ctx", "del", "add"].map((type) => [type, 1]), undefined]);
	assert.deepEqual(saved("a\nm\nb", "A\nm\nB", { work: 100, lines: 5, chars: 100 }), [["del", "add", "ctx", "del", "add"].map((type) => [type, 1]), undefined]);
});

test("an edit is found in its patch whatever the order of the hunks, and without trying every place among equal lines", () => {
	const hunks = ["@@ -3 +3 @@\n-early\n+EARLY\n", "@@ -20 +20 @@\n-early\n+OTHER\n"];
	const edit = [{ oldText: "prior\nearly", newText: "prior\nEARLY" }];
	for (const order of [hunks, [...hunks].reverse()]) assert.equal(locateInPatch(`--- a\n+++ b\n${order.join("")}`, edit), null);

	const at = (line: number) => locateInPatch(`--- a\n+++ b\n@@ -${line} +${line} @@\n-early\n+EARLY\n`, [{ oldText: "early", newText: "EARLY" }]);
	assert.deepEqual(at(99_998), [{ oldLine: 99_998, newLine: 99_998 }]);
	assert.equal(at(100_000), null);
	// Its place is as good as lost, but the patch itself is there to show.
	assert.equal(at(4_000_000_000), null);

	// Edits that leave some of the patch out are not what made it.
	const kept = { oldLine: 1, newLine: 1 };
	for (const saved of [undefined, [kept]]) assert.equal(locateInPatch("--- a\n+++ b\n@@ -1,2 +1,1 @@\n-a\n-z\n+b\n", [{ oldText: "a", newText: "b" }], saved), null);

	const start = performance.now();
	assert.equal(locateInPatch("--- a\n+++ b\n@@ -1 +900000000 @@\n-early\n+EARLY\n", [{ oldText: "early", newText: "EARLY" }], [kept]), null);
	const [names, long] = [repeat(500, (i) => `const v${i} =`), "const x = 0;".repeat(75_000)];
	assert.equal(locateInPatch(`--- a\n+++ b\n@@ -1 +1 @@\n-${long}${names.join("")}\n+${long}${names.join("").replaceAll("const", "let")}\n`,
		names.map((name) => ({ oldText: name, newText: name.replace("const", "let") }))), null);
	assert.ok(performance.now() - start < 300, "nor is there time to look for all of them");

	let compared = 0;
	const equal = "x\n".repeat(16_000);
	const added = `--- a\n+++ b\n@@ -1 +1,50000 @@\n-${repeat(100, (i) => `[${i}]`).join("")}\n${"+x\n".repeat(50_000)}`;
	const patch = `--- a\n+++ b\n@@ -1,16001 +0,0 @@\n${"-x\n".repeat(16_000)}-y\n`;
	const { max } = Math;
	Math.max = (...args) => { compared++; return max(...args); };
	try {
		assert.equal(locateInPatch(added, repeat(100, (i) => ({ oldText: `[${i}]`, newText: i ? "" : "x\n".repeat(49_999) + "x" })))?.length, 100);
	} finally {
		Math.max = max;
	}
	assert.ok(compared < 1000);
	const { every } = Array.prototype;
	Array.prototype.every = function (this: unknown[], test: any) { return every.call(this, (...args: any) => { compared++; return test(...args); }); } as any;
	try {
		assert.equal(locateInPatch(patch, [{ oldText: `${equal}y\n`, newText: "" }]), null);
	} finally {
		Array.prototype.every = every;
	}
	assert.ok(compared < 2_000_000);
});
