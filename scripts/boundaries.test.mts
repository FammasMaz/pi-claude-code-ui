import assert from "node:assert/strict";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join, normalize } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import ts from "typescript";

// Which modules load which: ours by path without extension, packages by name. Transpiling drops what only the types need.
const root = fileURLToPath(new URL("../extensions/", import.meta.url));
const imports = new Map<string, string[]>();
for (const file of readdirSync(root, { recursive: true, encoding: "utf8" })) {
	if (!file.endsWith(".ts")) continue;
	const { outputText } = ts.transpileModule(readFileSync(join(root, file), "utf8"), { compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 } });
	const id = file.replaceAll("\\", "/").slice(0, -3);
	imports.set(id, ts.preProcessFile(outputText, true, true).importedFiles
		.map(({ fileName }) => {
			if (!fileName.startsWith(".")) return fileName;
			const path = normalize(join(id, "..", fileName)).replaceAll("\\", "/").replace(/\.[jt]s$/, "");
			assert.ok(existsSync(join(root, `${path}.ts`)), `${id} loads ${fileName}: name the file itself`);
			return path;
		}));
}

/** Everything a module loads, itself only if it is part of a cycle. */
function loads(id: string, seen = new Set<string>()): Set<string> {
	for (const next of imports.get(id) ?? []) {
		if (seen.has(next)) continue;
		seen.add(next);
		loads(next, seen);
	}
	return seen;
}

function assertApart(from: RegExp, to: RegExp) {
	for (const id of imports.keys()) {
		if (from.test(id)) assert.deepEqual([...loads(id)].filter((other) => to.test(other)), [], id);
	}
}

test("modules load without cycles", () => {
	for (const id of imports.keys()) assert.ok(!loads(id).has(id), id);
});

test("recording and drawing do not load each other", () => {
	assertApart(/^(execution|diff|shared|session|settings|host)\//, /^presentation\//);
	assertApart(/^(presentation|host|session|settings|shared|diff)\//, /^execution\//);
	assertApart(/^(execution|diff|shared)\//, /^(@earendil-works\/pi-tui|@?shiki)/);
});

test("only the entry point loads what draws into Pi's components", () => {
	assertApart(/^(?!index$)/, /^presentation\/bind$/);
});

test("the spinner has its own module copies, so it loads none that only index uses", () => {
	assertApart(/^spinner$/, /^(presentation\/|execution\/|session\/scope$|bash-intent$)/);
});
