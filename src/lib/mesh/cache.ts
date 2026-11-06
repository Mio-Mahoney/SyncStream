/** ~60s of 8 Mbps video. Synced playheads only ask peers for the last few seconds. */
export const MESH_CACHE_BYTES = 64 * 1024 * 1024;

/** Every cached key is a key in every `have` we send, so the count is capped as well as the bytes. */
export const MESH_CACHE_KEYS = 512;

const FRAGMENT_BOXES = new Set(['moof', 'styp', 'sidx', 'emsg']);

/**
 * Sanity check on bytes a peer returned: rejects empty, truncated and non-fMP4
 * bodies. It cannot catch a well-formed fragment for the wrong segment, since
 * keys carry no digest; requests are stamped with the film id to cover that.
 */
export function looksLikeFragment(bytes: Uint8Array): boolean {
	if (bytes.byteLength < 8) return false;
	const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
	const size = view.getUint32(0);
	// size 1 defers to a 64-bit largesize; 0 means "to the end".
	if (size !== 0 && size !== 1 && (size < 8 || size > bytes.byteLength)) return false;
	let type = '';
	for (let i = 4; i < 8; i++) type += String.fromCharCode(bytes[i]);
	return FRAGMENT_BOXES.has(type);
}

/** Byte- and count-capped LRU. `onChange` fires only when the set of keys changes. */
export class SegmentCache {
	readonly #map = new Map<string, Uint8Array>();
	readonly #cap: number;
	readonly #maxKeys: number;
	readonly #onChange: () => void;
	#bytes = 0;

	constructor(cap: number, maxKeys: number, onChange: () => void) {
		this.#cap = cap;
		this.#maxKeys = maxKeys;
		this.#onChange = onChange;
	}

	get(key: string): Uint8Array | undefined {
		const val = this.#map.get(key);
		if (!val) return undefined;
		// Re-insert: Map iterates in insertion order, so this is the recency list.
		this.#map.delete(key);
		this.#map.set(key, val);
		return val;
	}

	has(key: string): boolean {
		return this.#map.has(key);
	}

	put(key: string, val: Uint8Array): void {
		// A segment larger than the whole cap would evict everything else.
		if (val.byteLength > this.#cap) return;
		const prev = this.#map.get(key);
		if (prev) {
			this.#bytes -= prev.byteLength;
			this.#map.delete(key);
		}
		this.#map.set(key, val);
		this.#bytes += val.byteLength;
		let changed = prev === undefined;
		while (this.#bytes > this.#cap || this.#map.size > this.#maxKeys) {
			const oldest = this.#map.keys().next();
			if (oldest.done || oldest.value === key) break;
			const evicted = this.#map.get(oldest.value);
			this.#map.delete(oldest.value);
			if (evicted) this.#bytes -= evicted.byteLength;
			changed = true;
		}
		if (changed) this.#onChange();
	}

	keys(): string[] {
		return [...this.#map.keys()];
	}

	get size(): number {
		return this.#map.size;
	}

	get bytes(): number {
		return this.#bytes;
	}

	clear(): void {
		this.#map.clear();
		this.#bytes = 0;
	}
}
