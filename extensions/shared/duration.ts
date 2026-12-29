const wholeSeconds = (ms: number): number => Number.isFinite(ms) ? Math.max(0, Math.floor(ms / 1000)) : 0;

/** 45s, 12m 30s, 1h 12m 30s. */
export function formatDuration(ms: number): string {
	const seconds = wholeSeconds(ms), minutes = Math.floor(seconds / 60), hours = Math.floor(minutes / 60);
	if (hours > 0) return `${hours}h ${minutes % 60}m ${seconds % 60}s`;
	return minutes > 0 ? `${minutes}m ${seconds % 60}s` : `${seconds}s`;
}

/** How long a call took: <1s, 45s, 12m 05s, 1h 02m. */
export function formatCallDuration(ms: number): string {
	const seconds = wholeSeconds(ms), minutes = Math.floor(seconds / 60), hours = Math.floor(minutes / 60);
	const twoDigits = (value: number) => String(value).padStart(2, "0");
	if (hours > 0) return `${hours}h ${twoDigits(minutes % 60)}m`;
	if (minutes > 0) return `${minutes}m ${twoDigits(seconds % 60)}s`;
	return seconds > 0 ? `${seconds}s` : "<1s";
}

/** How long a turn or an agent worked, rounded from a minute on: 45s, 12m 30s, 2d 1h 12m. */
export function formatWorkedDuration(ms: number): string {
	if (!Number.isFinite(ms) || ms < 60_000) return formatDuration(ms);
	const seconds = Math.round(ms / 1000), minutes = Math.floor(seconds / 60), hours = Math.floor(minutes / 60);
	return hours < 24 ? formatDuration(seconds * 1000) : `${Math.floor(hours / 24)}d ${hours % 24}h ${minutes % 60}m`;
}

/** Short step or subagent duration: 250ms, 1.5s, 2s, 1m 35s. */
export function formatStepDuration(ms: number): string {
	if (!Number.isFinite(ms) || ms < 0) return "0ms";
	if (ms < 1000) return `${Math.round(ms)}ms`;
	if (ms < 60_000) {
		const tenths = Math.round(ms / 100);
		return tenths % 10 === 0 ? `${tenths / 10}s` : `${(tenths / 10).toFixed(1)}s`;
	}
	return formatWorkedDuration(ms);
}

/** Never 0s: there was a thought. */
export function formatThoughtDuration(ms: number): string {
	return ms >= 60_000 ? formatWorkedDuration(ms) : `${Math.max(1, Math.round(Number.isFinite(ms) ? ms / 1000 : 0))}s`;
}
