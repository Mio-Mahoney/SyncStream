/**
 * The name the room calls you. A room always opens under a fallback name; the
 * name is set from inside the room and remembered in localStorage. A guest who
 * has never named themselves is asked once on the way in (NamePrompt), without
 * holding up the room: the answer arrives as a rename.
 */

const KEY = 'syncstream:name';
/** Set once a guest has answered the prompt, either way, so it never nags. */
const ASKED_KEY = 'syncstream:name-asked';

/** Short enough to fit the sentences and roster lines a name is rendered in. */
export const NAME_MAX = 24;

/** Collapses whitespace and trims, so a name cannot be blank-but-truthy. */
export function normalizeName(raw: string): string {
	return raw.replace(/\s+/g, ' ').trim().slice(0, NAME_MAX);
}

/**
 * A name from the wire: peer input, bounded here because `decodeControl` does
 * not validate it. `fallback` replaces a non-string or a name that normalises
 * to nothing.
 */
export function remoteName(raw: unknown, fallback: string): string {
	if (typeof raw !== 'string') return fallback;
	return normalizeName(raw) || fallback;
}

/** The remembered name, or '' if there is none. localStorage throws in some privacy modes. */
export function readName(): string {
	try {
		return normalizeName(localStorage.getItem(KEY) ?? '');
	} catch {
		return '';
	}
}

export function saveName(name: string): void {
	try {
		const n = normalizeName(name);
		if (n) localStorage.setItem(KEY, n);
		else localStorage.removeItem(KEY);
	} catch {
		// See readName. The name still applies to this room; it is just not remembered.
	}
}

/**
 * Whether to ask a guest their name: no name, never asked. A storage that
 * throws reads as asked, or the prompt would return on every visit.
 */
export function shouldAskName(): boolean {
	try {
		return !readName() && localStorage.getItem(ASKED_KEY) === null;
	} catch {
		return false;
	}
}

/** Records that the prompt was answered, by a name or by a skip. */
export function markNameAsked(): void {
	try {
		localStorage.setItem(ASKED_KEY, '1');
	} catch {
		// See shouldAskName.
	}
}

/** The guest's number keeps unnamed guests apart; a room has only one host. */
export function fallbackName(role: 'host' | 'guest'): string {
	return role === 'host' ? 'Host' : `Guest ${Math.floor(Math.random() * 900 + 100)}`;
}
