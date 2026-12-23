// Pi shallow-copies a partial on each update, but shares its content array.
// The key is only meaningful within one session, not across replayed histories.
export function streamKey(message: { content?: unknown }): object {
	return Array.isArray(message.content) ? message.content : message;
}

export interface WorkedTime {
	duration: number;
	sessionTotal?: number;
	turns?: number;
}

export class MessageTiming {
	readonly revisions = new WeakMap<object, number>();
	readonly worked = new WeakMap<object, WorkedTime>();
	readonly thoughts = new WeakMap<object, number>();
	private runStart?: number;
	private messageStart?: number;
	private thinkingStart?: number;
	private current?: object;
	sessionStart?: number;
	turns = 0;

	seed(messages: readonly { role: string; timestamp?: number }[]): void {
		// A resumed history can predate this process. Compaction must not lower totals.
		let count = 0;
		for (const { role, timestamp } of messages) {
			if (role === "user") count++;
			if (typeof timestamp === "number" && Number.isFinite(timestamp)) {
				this.sessionStart = Math.min(this.sessionStart ?? timestamp, timestamp);
			}
		}
		this.turns = Math.max(this.turns, count);
	}

	begin(): void {
		// Steering and follow-up prompts do not restart the top-level timer.
		this.runStart ??= Date.now();
		this.sessionStart ??= this.runStart;
	}

	startMessage(key: object): void {
		this.current = key;
		this.messageStart = Date.now();
		this.thinkingStart = undefined;
		this.thoughts.delete(key);
	}

	streaming(key: object): boolean {
		return this.current === key;
	}

	thinking(key: object): boolean {
		return this.streaming(key) && this.thinkingStart !== undefined;
	}

	startThinking(key: object): void {
		this.current = key;
		this.thinkingStart = Date.now();
		this.thoughts.delete(key);
	}

	finishThinking(key: object): void {
		if (this.thinkingStart === undefined) return;
		this.thoughts.set(key, Math.max(0, Date.now() - this.thinkingStart));
		this.thinkingStart = undefined;
	}

	finishMessage(message: { content?: unknown; stopReason?: string }, legacyStart?: number): void {
		// Some providers omit thinking_end or replace the partial on completion.
		this.finishThinking(streamKey(message));
		const start = this.runStart ?? legacyStart ?? this.messageStart;
		if (start !== undefined && message.stopReason === "stop") {
			const now = Date.now();
			this.worked.set(message, {
				duration: now - start,
				sessionTotal: this.sessionStart === undefined ? undefined : now - this.sessionStart,
				turns: this.turns || undefined,
			});
		}
		this.current = undefined;
		this.messageStart = undefined;
	}

	end(): void {
		this.current = undefined;
		this.thinkingStart = undefined;
		this.messageStart = undefined;
		this.runStart = undefined;
	}
}
