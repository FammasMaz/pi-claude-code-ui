/** One thing to do later, that never keeps the process alive. Starting it again replaces what it was to do. */
export class Timer {
	private handle?: ReturnType<typeof setTimeout>;

	get isRunning(): boolean {
		return this.handle !== undefined;
	}

	start(ms: number, run: () => void): void {
		this.stop();
		this.handle = setTimeout(() => {
			this.handle = undefined;
			run();
		}, ms);
		this.handle.unref?.();
	}

	stop(): void {
		clearTimeout(this.handle);
		this.handle = undefined;
	}
}
