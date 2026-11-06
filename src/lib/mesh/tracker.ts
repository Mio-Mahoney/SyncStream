/**
 * Host-side record of which guest holds which segment. Claims are scoped to the
 * current film, because segment keys name different bytes under each film.
 */

import { parseSegKey } from '$lib/protocol/control';

/** Bound on an untrusted peer's `have` and on a `sourcesReq` we will answer. */
export const HAVE_MAX_KEYS = 1024;

export class Tracker {
	/** Both directions, so a peer leaving is a cheap removal. */
	readonly #byKey = new Map<string, Set<string>>();
	readonly #byPeer = new Map<string, Set<string>>();
	#film: string;

	constructor(film: string) {
		this.#film = film;
	}

	setFilm(film: string): void {
		if (film === this.#film) return;
		this.#film = film;
		this.#byKey.clear();
		this.#byPeer.clear();
	}

	/** `keys` is peerId's complete cache, not a delta. Peer input: malformed entries are skipped. */
	handleHave(peerId: string, film: string, keys: unknown): void {
		if (!Array.isArray(keys)) return;
		if (film !== this.#film) return;
		const next = new Set<string>();
		for (const key of keys) {
			if (next.size >= HAVE_MAX_KEYS) break;
			if (typeof key === 'string' && parseSegKey(key)) next.add(key);
		}

		const prev = this.#byPeer.get(peerId);
		if (prev) {
			for (const key of prev) {
				if (next.has(key)) continue;
				this.#unclaim(key, peerId);
			}
		}
		for (const key of next) {
			let set = this.#byKey.get(key);
			if (!set) {
				set = new Set();
				this.#byKey.set(key, set);
			}
			set.add(peerId);
		}
		if (next.size === 0) this.#byPeer.delete(peerId);
		else this.#byPeer.set(peerId, next);
	}

	/** Who holds each of `keys`, among peers `isLive` still vouches for. */
	sources(
		film: string,
		keys: unknown,
		isLive: (peerId: string) => boolean
	): Record<string, string[]> {
		const out: Record<string, string[]> = {};
		if (film !== this.#film || !Array.isArray(keys)) return out;
		for (const key of keys.slice(0, HAVE_MAX_KEYS)) {
			if (typeof key !== 'string') continue;
			const set = this.#byKey.get(key);
			if (!set || set.size === 0) continue;
			const live = [...set].filter(isLive);
			if (live.length > 0) out[key] = live;
		}
		return out;
	}

	forget(peerId: string): void {
		const keys = this.#byPeer.get(peerId);
		if (!keys) return;
		for (const key of keys) this.#unclaim(key, peerId);
		this.#byPeer.delete(peerId);
	}

	clear(): void {
		this.#byKey.clear();
		this.#byPeer.clear();
	}

	#unclaim(key: string, peerId: string): void {
		const set = this.#byKey.get(key);
		if (!set) return;
		set.delete(peerId);
		if (set.size === 0) this.#byKey.delete(key);
	}
}
