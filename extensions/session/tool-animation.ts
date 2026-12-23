const MAX_BLINKING_TOOLS = 5;
const BLINK_INTERVAL_MS = 500;

export interface AnimatedRow {
	_blinkActive?: boolean;
	_bashStartedAtMs?: number;
}

/** One clock per live TUI run. A silent command stays live until agent_end, not turn_end. */
export class ToolAnimation {
	readonly run = Symbol();
	private readonly rows = new Map<AnimatedRow, () => void>();
	private timer?: ReturnType<typeof setInterval>;
	phase = 0;

	private readonly active: () => boolean;

	constructor(active: () => boolean) {
		this.active = active;
	}

	track(row: AnimatedRow, invalidate: () => void): void {
		const known = this.rows.has(row);
		this.rows.set(row, invalidate);
		if (known) return;
		if (!this.timer) {
			this.timer = setInterval(() => this.tick(), BLINK_INTERVAL_MS);
			this.timer.unref?.();
		}
		this.updateVisible();
	}

	remove(row: AnimatedRow): void {
		if (!this.rows.delete(row)) return;
		row._blinkActive = false;
		if (!this.rows.size) this.stop();
		else this.updateVisible();
	}

	stop(): void {
		clearInterval(this.timer);
		this.timer = undefined;
		for (const row of this.rows.keys()) row._blinkActive = false;
		this.rows.clear();
	}

	private updateVisible(): void {
		let remaining = this.rows.size;
		for (const [row, invalidate] of this.rows) {
			const visible = remaining-- <= MAX_BLINKING_TOOLS;
			if (row._blinkActive === visible) continue;
			row._blinkActive = visible;
			invalidate();
		}
	}

	private tick(): void {
		if (!this.active()) return this.stop();
		this.phase++;
		for (const [row, invalidate] of this.rows) {
			// Bash elapsed time still advances outside the five blinking rows.
			if (row._blinkActive || (row._bashStartedAtMs !== undefined && this.phase % 2 === 0)) invalidate();
		}
	}
}
