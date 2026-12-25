// Short purpose labels for bash rows ("Bash npm test — Run the test suite").
//
// Three modes, chosen with the `bashIntent` setting and applied when the extension loads
// (pi start or /reload). Since 1.0.112 the default is "model"; set "bashIntent" to "off"
// (or run /cc-tools intent off) to get the old, unlabeled behavior back.
//   off    no labels
//   model  the model writes the label as an extra `displaySummary` argument of each bash call.
//          This adds a field to the bash tool and a line to the model's instructions.
//   local  Apple's on-device model writes the label on this Mac (macOS 26+, Apple silicon).
//          Nothing the model sees changes: the label lives only in this extension.
//
// Local mode runs a small Swift helper (HELPER_SOURCE below, compiled on first use and cached),
// one per session that shows labels. Labels are requested when a command starts, never for
// commands that are only being redrawn, and are cached on disk so a resumed session shows them
// without asking again. The helper sees the command text and nothing else; the instructions ask
// it not to repeat secrets, which is no guarantee, so the cache is private to the user.

import { execFile, spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir, release } from "node:os";
import { join } from "node:path";

export type BashIntentMode = "off" | "model" | "local";
export const BASH_INTENT_MODES: readonly BashIntentMode[] = ["off", "model", "local"];

/**
 * `true` (the original boolean setting) means "model". Unset and unknown values fall back
 * to the default ("model" since 1.0.112); only an explicit false or "off" turns labels off.
 */
export function normalizeBashIntentMode(value: unknown, defaultMode: BashIntentMode = "model"): BashIntentMode {
	if (value === true || value === "model") return "model";
	if (value === "local") return "local";
	if (value === false || value === "off") return "off";
	return defaultMode;
}

/** Why local labels cannot run here, or undefined when they can. */
export function localIntentUnsupportedReason(): string | undefined {
	if (process.env.PI_CC_UI_INTENT_HELPER) return undefined;
	if (process.platform !== "darwin" || process.arch !== "arm64") return "local labels need a Mac with Apple silicon";
	const darwin = Number.parseInt(release().split(".")[0] ?? "0", 10);
	if (!(darwin >= 25)) return "local labels need macOS 26 or newer";
	return undefined;
}

/** Tidy a label from either source: no control characters, one line, at most 96 characters. */
export function cleanIntentLabel(raw: unknown): string {
	if (typeof raw !== "string") return "";
	let label = raw
		.replace(/\x1b(?:\[[0-?]*[ -/]*[@-~]|\][\s\S]*?(?:\x07|\x1b\\)|[()][ -~]|[78=>])/g, "")
		.replace(/\x9b[0-?]*[ -/]*[@-~]|\x9d[\s\S]*?(?:\x07|\x9c)/g, "")
		.replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]/g, "")
		.replace(/\s+/g, " ")
		.trim()
		.replace(/^["'`“”‘’]+|["'`“”‘’]+$/g, "")
		.replace(/\.$/, "")
		.trim();
	const codePoints = [...label];
	if (codePoints.length > 96) label = `${codePoints.slice(0, 95).join("")}…`;
	return label;
}

// ---------------------------------------------------------------------------
// Local labels
// ---------------------------------------------------------------------------

// The helper's Swift source, kept here so it ships inside this file and is compiled as is.
const HELPER_SOURCE = String.raw`// Labels shell commands with Apple's on-device model (FoundationModels, macOS 26+ on Apple
// silicon) for pi-claude-code-ui's "bashIntent": "local" mode. The extension compiles this
// file on first use and keeps one helper per pi session; macOS loads the model when a label
// is requested and unloads it on its own after about a minute without requests.
//
// Protocol, one JSON object per line:
//   stdin:  {"id": 1, "command": "npm test"}
//   stdout: {"ready": true} once at start, or {"unavailable": "<reason>"} and exit,
//           then {"id": 1, "summary": "Run the test suite"} or {"id": 1, "error": "<reason>"}.
// The helper exits when stdin closes.

import Foundation
import FoundationModels

struct LabelRequest: Decodable {
	let id: Int
	let command: String
}

func emit(_ object: [String: Any]) {
	guard let data = try? JSONSerialization.data(withJSONObject: object) else { return }
	FileHandle.standardOutput.write(data + Data("\n".utf8))
}

let instructions = """
	You label shell commands for a terminal UI. Reply with only what the command does, \
	in at most eight words, starting with an imperative verb such as Run, Show, List, Find or Build. \
	No quotes, no command syntax, no final period. Never repeat passwords, tokens, keys or other secrets.
	"""

@main
struct BashIntentHelper {
	static func main() async {
		let model = SystemLanguageModel.default
		guard case .available = model.availability else {
			emit(["unavailable": String(describing: model.availability)])
			return
		}
		emit(["ready": true])
		let decoder = JSONDecoder()
		while let line = readLine(strippingNewline: true) {
			guard let request = try? decoder.decode(LabelRequest.self, from: Data(line.utf8)) else { continue }
			// A fresh session per command, so earlier labels never leak into the next one.
			let session = LanguageModelSession(model: model, instructions: instructions)
			do {
				let options = GenerationOptions(sampling: .greedy, maximumResponseTokens: 24)
				let response = try await session.respond(to: "Command: \(request.command.prefix(2000))", options: options)
				emit(["id": request.id, "summary": response.content])
			} catch {
				emit(["id": request.id, "error": String(describing: error)])
			}
		}
	}
}
`;
const MAX_CACHE_ENTRIES = 2000;
const MAX_PENDING = 20;
const MAX_WATCHED = 200;
// macOS unloads the model after about a minute without requests; the helper goes with it.
const IDLE_MS = 60_000;

class UnsafeCacheError extends Error {}

/** The cache holds a program we run and text about the user's commands, so nobody else may write there. */
function cacheDir(): string {
	const dir = process.env.PI_CC_UI_CACHE_DIR || join(homedir(), "Library", "Caches", "pi-claude-code-ui");
	mkdirSync(dir, { recursive: true, mode: 0o700 });
	const { uid, mode } = statSync(dir);
	if (process.getuid && uid !== process.getuid()) throw new UnsafeCacheError(`${dir} belongs to another user`);
	if (process.getuid && mode & 0o022) throw new UnsafeCacheError(`${dir} is writable by other users; run chmod go-w "${dir}"`);
	return dir;
}

const commandKey = (command: string) => createHash("sha256").update(command).digest("hex").slice(0, 24);

// command key → label, least recently used first. The key is the command itself, so sessions can share it.
let labels: Map<string, string> | undefined;
let saveTimer: ReturnType<typeof setTimeout> | undefined;

function readLabels(): Map<string, string> {
	const found = new Map<string, string>();
	try {
		const raw = JSON.parse(readFileSync(join(cacheDir(), "bash-intents.json"), "utf8"));
		if (raw?.version === 1 && raw.labels && typeof raw.labels === "object") {
			for (const [key, label] of Object.entries(raw.labels)) {
				if (typeof label === "string") found.set(key, label);
			}
		}
	} catch { /* no cache yet */ }
	return found;
}

function storeLabel(into: Map<string, string>, key: string, label: string): void {
	into.delete(key);
	into.set(key, label);
	while (into.size > MAX_CACHE_ENTRIES) into.delete(into.keys().next().value!);
}

function saveLabels(): void {
	clearTimeout(saveTimer);
	saveTimer = undefined;
	try {
		// Another pi may have added labels since we read the file.
		const merged = readLabels();
		for (const [key, label] of labels ?? []) storeLabel(merged, key, label);
		const file = join(cacheDir(), "bash-intents.json");
		const tmp = `${file}.${randomUUID()}.tmp`;
		writeFileSync(tmp, JSON.stringify({ version: 1, labels: Object.fromEntries(merged) }), { mode: 0o600 });
		renameSync(tmp, file);
	} catch { /* the cache is only an optimization */ }
}

/** The label for a command, if one is known (this session or an earlier one). */
export function localIntentFor(command: string): string | undefined {
	return command ? (labels ??= readLabels()).get(commandKey(command)) : undefined;
}

async function helperPath(signal: AbortSignal): Promise<string> {
	const override = process.env.PI_CC_UI_INTENT_HELPER;
	if (override) return override;
	const hash = createHash("sha256").update(HELPER_SOURCE).update(process.arch).digest("hex").slice(0, 12);
	const dir = cacheDir();
	const binary = join(dir, `bash-intent-helper-${hash}`);
	if (existsSync(binary)) return binary;
	// Two sessions may build at once; the rename decides, and both results are the same program.
	const build = mkdtempSync(join(dir, "build-"));
	try {
		const source = join(build, "helper.swift");
		const output = join(build, "helper");
		writeFileSync(source, HELPER_SOURCE);
		await new Promise<void>((resolve, reject) => {
			execFile(
				"xcrun",
				["swiftc", "-O", "-parse-as-library", "-suppress-warnings", "-target", "arm64-apple-macos26.0", source, "-o", output],
				{ timeout: 180_000, signal },
				(error, _stdout, stderr) => (error ? reject(new Error(String(stderr || error.message).trim().split("\n").slice(-3).join(" "))) : resolve()),
			);
		});
		renameSync(output, binary);
	} finally {
		rmSync(build, { recursive: true, force: true });
	}
	return binary;
}

/** One session's label requests: its own helper process, queue and redraw callbacks. */
export class LocalIntents {
	private status: "idle" | "starting" | "ready" | "closed" = "idle";
	private child?: ChildProcessWithoutNullStreams;
	private buffer = "";
	private nextId = 1;
	/** id → command, for requests the helper has not answered yet. */
	private readonly inFlight = new Map<number, string>();
	/** Commands waiting for the helper to start. */
	private queue: string[] = [];
	/** command → redraw callbacks of rows that show it. */
	private readonly watchers = new Map<string, Set<() => void>>();
	private crashes = 0;
	private idleTimer?: ReturnType<typeof setTimeout>;
	private readonly build = new AbortController();
	private readonly onProblem: (message: string) => void;

	constructor(onProblem: (message: string) => void) {
		this.onProblem = onProblem;
	}

	/** Redraw a row when its command's label arrives. */
	watch(command: string, redraw: () => void): void {
		if (this.status === "closed" || !command) return;
		let callbacks = this.watchers.get(command);
		if (!callbacks) {
			if (this.watchers.size >= MAX_WATCHED) this.watchers.delete(this.watchers.keys().next().value!);
			callbacks = new Set();
			this.watchers.set(command, callbacks);
		}
		callbacks.add(redraw);
	}

	/** Ask for a label for a command that is starting now. Does nothing if one is cached. */
	request(command: string): void {
		if (this.status === "closed" || !command.trim()) return;
		if (localIntentFor(command) !== undefined) return;
		if ([...this.inFlight.values()].includes(command)) return;
		if (this.status === "ready") {
			this.send(command);
			return;
		}
		// A helper that died before it was ready leaves its queue for the next start.
		if (!this.queue.includes(command)) this.queue.push(command);
		if (this.queue.length > MAX_PENDING) this.queue.shift();
		if (this.status === "idle") void this.start();
	}

	/** Nothing is drawn, reported or restarted after this. */
	close(): void {
		if (this.status === "closed") return;
		this.status = "closed";
		this.build.abort();
		this.stopHelper();
		this.queue = [];
		this.watchers.clear();
		if (saveTimer) saveLabels();
	}

	private fail(message: string): void {
		if (this.status === "closed") return;
		this.close();
		this.onProblem(message);
	}

	private stopHelper(): void {
		clearTimeout(this.idleTimer);
		this.inFlight.clear();
		const child = this.child;
		this.child = undefined;
		try {
			child?.stdin.end();
			child?.kill();
		} catch { /* already gone */ }
	}

	private send(command: string): void {
		clearTimeout(this.idleTimer);
		const id = this.nextId++;
		this.inFlight.set(id, command);
		this.child?.stdin.write(`${JSON.stringify({ id, command })}\n`);
	}

	private deliver(command: string, label: string): void {
		storeLabel(labels ??= readLabels(), commandKey(command), label);
		if (!saveTimer) {
			saveTimer = setTimeout(saveLabels, 1500);
			saveTimer.unref?.();
		}
		const callbacks = this.watchers.get(command);
		this.watchers.delete(command);
		for (const redraw of callbacks ?? []) {
			try {
				redraw();
			} catch { /* row is gone */ }
		}
	}

	private onLine(line: string): void {
		let message: any;
		try {
			message = JSON.parse(line);
		} catch {
			return;
		}
		if (message?.ready === true) {
			this.status = "ready";
			const queued = this.queue;
			this.queue = [];
			for (const command of queued) this.send(command);
			return;
		}
		if (typeof message?.unavailable === "string") {
			this.fail(`Local bash labels are off: Apple's on-device model is not available (${message.unavailable}). Turn on Apple Intelligence, or use /cc-tools intent model|off.`);
			return;
		}
		const command = this.inFlight.get(message?.id);
		if (command === undefined) return;
		this.inFlight.delete(message.id);
		if (!this.inFlight.size) {
			this.idleTimer = setTimeout(() => {
				this.status = "idle";
				this.stopHelper();
			}, IDLE_MS);
			this.idleTimer.unref?.();
		}
		const label = cleanIntentLabel(message.summary);
		if (label) this.deliver(command, label);
		else this.watchers.delete(command);
	}

	private async start(): Promise<void> {
		this.status = "starting";
		let path: string;
		try {
			path = await helperPath(this.build.signal);
		} catch (error) {
			const { message } = error as Error;
			this.fail(error instanceof UnsafeCacheError
				? `Local bash labels are off: ${message}.`
				: `Local bash labels are off: building the helper needs the Xcode command line tools (xcode-select --install). ${message}`.trim());
			return;
		}
		if (this.status !== "starting") return;
		try {
			this.launch(path);
		} catch (error) {
			// Out of file handles, for example: Node then returns a child without pipes.
			this.fail(`Local bash labels are off: the helper did not start (${(error as Error).message}).`);
		}
	}

	private launch(path: string): void {
		const child = spawn(path, [], { stdio: ["pipe", "pipe", "pipe"] });
		child.on("error", (error) => {
			if (this.child === child) this.fail(`Local bash labels are off: the helper failed (${error.message}).`);
		});
		this.child = child;
		this.buffer = "";
		child.stdout.setEncoding("utf8");
		child.stdout.on("data", (chunk: string) => {
			this.buffer += chunk;
			let newline = this.buffer.indexOf("\n");
			while (newline !== -1 && this.child === child) {
				const line = this.buffer.slice(0, newline);
				this.buffer = this.buffer.slice(newline + 1);
				if (line.trim()) this.onLine(line);
				newline = this.buffer.indexOf("\n");
			}
		});
		child.stderr.resume();
		// A write to a helper that just died; its exit is handled below.
		child.stdin.on("error", () => {});
		child.on("exit", (code, signal) => {
			if (this.child !== child) return;
			this.stopHelper();
			// An unexpected exit: start again on the next command, and give up after the second.
			this.crashes++;
			if (this.crashes >= 2) this.fail(`Local bash labels are off: the helper stopped (${signal ?? `exit ${code}`}).`);
			else this.status = "idle";
		});
		// Never keep pi alive just for the helper.
		child.unref();
		(child.stdin as any).unref?.();
		(child.stdout as any).unref?.();
		(child.stderr as any).unref?.();
	}
}
