import { nameList } from '$lib/names';

/**
 * The readiness barrier's banner text. `you` is true when the reader is one of
 * the guests being waited on (the host says so; `others` never includes them).
 * Before playback has started nobody has fallen behind, so the wording differs.
 */
export function waitingMessage(others: readonly string[], you: boolean, started: boolean): string {
	const names = you ? ['you', ...others] : others;
	if (names.length === 0) return '';
	if (!started) return `Still loading the film for ${nameList(names)}.`;
	return `Waiting for ${nameList(names)} to catch up.`;
}
