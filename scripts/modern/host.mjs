import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const fixture = fileURLToPath(new URL("./node_modules/@earendil-works/", import.meta.url));
export const root = `${fixture}pi-coding-agent`;
export const tui = `${fixture}pi-tui`;
const require = createRequire(import.meta.url);
// PI_TEST_VERSION lets the daily job run the same suites against the newest pi.
const expected = process.env.PI_TEST_VERSION || require("./package.json").dependencies["@earendil-works/pi-coding-agent"];
for (const path of [root, tui]) assert.equal(require(`${path}/package.json`).version, expected);
assert.equal(createRequire(`${root}/package.json`).resolve("@earendil-works/pi-tui"), `${tui}/dist/index.js`);
export const extensionPath = fileURLToPath(new URL("../../extensions/index.ts", import.meta.url));
const { ExtensionRunner } = await import(`${root}/dist/core/extensions/runner.js`);
export function rendererFor(extensions, name, base = () => undefined) {
	return new ExtensionRunner(extensions, {}, process.cwd()).resolveToolRenderers(name, base);
}
