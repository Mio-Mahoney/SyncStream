/**
 * The host's store of rep 0 segments, shared by every kind of source: cut from
 * a file (source.ts) or passed through from a stream (hls-source.ts).
 */

/** LRU with byte accounting (PLAN.md 7, Phase 2: 200MB cap, regenerate on miss). */
export class SegmentCache {
	#map = new Map<string, Uint8Array>();
	#bytes = 0;
	#cap: number;

	constructor(cap: number) {
		this.#cap = cap;
	}

	get(key: string): Uint8Array | undefined {
		const val = this.#map.get(key);
		if (!val) return undefined;
		// Re-insert: Map iterates in insertion order, so this is the recency list.
		this.#map.delete(key);
		this.#map.set(key, val);
		return val;
	}

	put(key: string, val: Uint8Array): void {
		const prev = this.#map.get(key);
		if (prev) {
			this.#bytes -= prev.byteLength;
			this.#map.delete(key);
		}
		// A segment bigger than the whole cap would evict everything else and
		// then sit there alone. Sparse-keyframe files can produce one.
		if (val.byteLength > this.#cap) return;
		this.#map.set(key, val);
		this.#bytes += val.byteLength;
		while (this.#bytes > this.#cap) {
			const oldest = this.#map.keys().next();
			if (oldest.done) break;
			const evicted = this.#map.get(oldest.value);
			this.#map.delete(oldest.value);
			if (evicted) this.#bytes -= evicted.byteLength;
		}
	}

	get bytes(): number {
		return this.#bytes;
	}

	clear(): void {
		this.#map.clear();
		this.#bytes = 0;
	}
}
