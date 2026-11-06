/** The roster sentences, shared so every screen words the same fact the same way. */
import { nameList } from '$lib/names';

/** The host's view of who has joined. */
export function presence(names: readonly string[]): string {
	if (names.length === 0) return 'No one has joined yet.';
	return `${nameList(names)} ${names.length === 1 ? 'is' : 'are'} here.`;
}

/** A guest's view during the film. `names` includes the host; empty gives ''. */
export function watching(names: readonly string[]): string {
	if (names.length === 0) return '';
	return `Watching with ${nameList(names)}.`;
}

/** A guest's view before the film: the other guests, without the host. Empty gives ''. */
export function alsoHere(names: readonly string[]): string {
	if (names.length === 0) return '';
	return `${nameList(names)} ${names.length === 1 ? 'is' : 'are'} waiting too.`;
}
