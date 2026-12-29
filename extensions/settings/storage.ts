import { randomUUID } from "node:crypto";
import {
	accessSync, closeSync, constants, fchmodSync, lstatSync, mkdirSync, openSync, readFileSync, realpathSync,
	renameSync, statSync, unlinkSync, writeFileSync,
} from "node:fs";
import { dirname } from "node:path";
import { getUserSettingsPath } from "./settings-path";
import type { SettingsFile } from "./settings";

function parse(text: string): Record<string, unknown> {
	let value: unknown;
	try {
		value = JSON.parse(text.replace(/^\uFEFF/, ""));
	} catch {
		throw new Error("Invalid settings.json; fix the JSON before saving");
	}
	if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Expected an object in settings.json");
	return value as Record<string, unknown>;
}

/** Only for the pre-bind definition and explicit user-file operations, never project settings. */
export function readUserSettings(): SettingsFile & { theme?: string } {
	try {
		return parse(readFileSync(getUserSettingsPath(), "utf8"));
	} catch {
		return {};
	}
}

// A failed theme switch can restore this snapshot only if no other writer changed those keys.
export async function updateUserSettings(patch: SettingsFile, expected?: SettingsFile): Promise<SettingsFile> {
	// Match Pi's lock path, but lock before checking existence even on first creation.
	const { lockSync } = await import("proper-lockfile");
	const path = getUserSettingsPath();
	mkdirSync(dirname(path), { recursive: true });
	// Nothing may be awaited while it is held: Pi, in the same process, blocks for this lock and then drops its own change.
	let release: (() => void) | undefined;
	for (let wait = 10; !release; wait *= 2) {
		try {
			release = lockSync(path, { realpath: false });
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "ELOCKED" || wait > 160) throw error;
			await new Promise((done) => setTimeout(done, wait));
		}
	}
	try {
		const entry = lstatSync(path, { throwIfNoEntry: false });
		const target = entry?.isSymbolicLink() ? realpathSync(path) : path;
		const file = entry && statSync(target);
		if (file && !file.isFile()) throw new Error("settings.json is not a regular file");
		const settings = file ? parse(readFileSync(target, "utf8")) : {};
		if (expected && Object.entries(expected).some(([key, value]) => settings[key] !== value)) {
			throw new Error("Theme settings changed during the switch; not overwriting them");
		}
		const previous = Object.fromEntries(Object.keys(patch).map(key => [key, settings[key]]));
		if (Object.entries(patch).every(([key, value]) => settings[key] === value)) return previous;
		if (file) accessSync(target, constants.W_OK);
		for (const [key, value] of Object.entries(patch)) {
			if (value === undefined) delete settings[key];
			else settings[key] = value;
		}
		const tmp = `${target}.${randomUUID()}.tmp`;
		const fd = openSync(tmp, "wx", 0o600);
		try {
			try {
				writeFileSync(fd, JSON.stringify(settings, null, 2) + "\n");
				if (file) fchmodSync(fd, file.mode & 0o777);
			} finally {
				closeSync(fd);
			}
			renameSync(tmp, target);
		} catch (error) {
			try { unlinkSync(tmp); } catch { /* Preserve the write failure. */ }
			throw error;
		}
		return previous;
	} finally {
		release();
	}
}
