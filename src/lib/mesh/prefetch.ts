/**
 * Synced guests all want the same segment at the same instant, so no cache is
 * ever a useful answer for another. The host deals each guest a stripe
 * (`meshPlan`), and each guest pulls the segments it owns from a window ahead
 * of its live fetches, so they are held and announced before the room asks.
 *
 * Gated on our own live demand being quiet (PREFETCH_QUIET_MS). Prefetches use
 * the ordinary fetch path, so a bad plan costs duplicate host fetches at worst.
 */

import { NATIVE_REP, SEGMENT_TARGET_SEC } from '$lib/media/types';
import { segKey, type Track } from '$lib/protocol/control';
import { MESH_CACHE_KEYS } from '$lib/mesh/cache';

/**
 * Segments between our live fetch edge and the window. Covers announce and
 * tracker latency: a consumer's last tracker ask lands up to EMPTY_SOURCE_TTL_MS
 * before its fetch, and the owner must have announced by then.
 */
export const PREFETCH_MARGIN = 3;

/**
 * Window depth in segments (~32s of media). Short enough that the LRU does not
 * evict a pull before the room consumes it.
 */
export const PREFETCH_DEPTH = 8;

/**
 * Quiet time on our own live demand before a prefetch may go out. Live demand
 * is the gate, not buffer depth: a full buffer says nothing about what the link
 * can still afford. Re-checked from the guest's 1s status tick via `kick`.
 */
export const PREFETCH_QUIET_MS = 500;

/**
 * An attempted key is not attempted again for this long, even once evicted:
 * `cache.has` alone would re-pull whatever the LRU drops, in a loop against the
 * host. Longer than a key's transit through the window.
 */
const PREFETCH_TRIED_TTL_MS = 120_000;

export type PrefetchTarget = { repId: number; track: Track; segIdx: number };

export type PrefetcherOptions = {
	has(key: string): boolean;
	/** The ordinary fetch path: peer first, host always. */
	fetch(repId: number, track: Track, segIdx: number, signal: AbortSignal): Promise<Uint8Array>;
	onPrefetched(bytes: number): void;
};

export class Prefetcher {
	readonly #opts: PrefetcherOptions;
	#plan: { slot: number; of: number; rungs: number[] } | null = null;
	/** segIdx of the most recent live video fetch, i.e. where Shaka is. */
	#liveEdge = -1;
	#liveRep: number | null = null;
	/** The soundtrack live audio fetches ask for, learned from live traffic. Null until one. */
	#liveAudioRep: number | null = null;
	#liveInFlight = 0;
	#lastLiveSettledAt = Number.NEGATIVE_INFINITY;
	#maxSegIdx = Number.POSITIVE_INFINITY;
	#busy = false;
	#closed = false;
	readonly #abort = new AbortController();
	/** key -> when it was attempted. */
	readonly #tried = new Map<string, number>();
	readonly #inFlight = new Map<string, Promise<Uint8Array>>();
	#prefetched = 0;

	constructor(opts: PrefetcherOptions) {
		this.#opts = opts;
	}

	get prefetched(): number {
		return this.#prefetched;
	}

	/** A prefetch already downloading `key`, for a live fetch to ride instead of racing. */
	inFlight(key: string): Promise<Uint8Array> | undefined {
		return this.#inFlight.get(key);
	}

	/** The host's `meshPlan`. Peer input: an invalid plan is ignored. */
	setPlan(slot: number, of: number, rungs: number[]): void {
		if (this.#closed) return;
		if (!Number.isInteger(slot) || !Number.isInteger(of) || of < 1 || slot < 0 || slot >= of)
			return;
		if (!Array.isArray(rungs)) return;
		const cleaned = [...new Set(rungs.filter((r) => Number.isInteger(r) && r >= 0))].sort(
			(a, b) => a - b
		);
		this.#plan = { slot, of, rungs: cleaned };
		this.kick();
	}

	/** Where the window stops. `segments` is the host's exact count of the grid. */
	noteDuration(durationSec: number, segments?: number | null): void {
		if (segments && Number.isInteger(segments) && segments > 0) {
			this.#maxSegIdx = segments - 1;
			return;
		}
		if (!Number.isFinite(durationSec) || durationSec <= 0) return;
		// Without a count, a soft bound that only holds for a target-length grid.
		this.#maxSegIdx = Math.max(0, Math.ceil(durationSec / SEGMENT_TARGET_SEC) - 1);
	}

	/** Shaka asked for a segment. Assignment, not max: a seek moves the edge in either direction. */
	noteLive(repId: number, track: Track, segIdx: number): void {
		if (track === 'video') {
			this.#liveEdge = segIdx;
			this.#liveRep = repId;
		} else {
			this.#liveAudioRep = repId;
		}
	}

	/** Counts demand, not transfers, init segments included. */
	liveStarted(): void {
		this.#liveInFlight++;
	}

	liveSettled(): void {
		this.#liveInFlight--;
		this.#lastLiveSettledAt = performance.now();
	}

	#linkIsIdle(): boolean {
		if (this.#liveInFlight > 0) return false;
		return performance.now() - this.#lastLiveSettledAt >= PREFETCH_QUIET_MS;
	}

	/**
	 * The next owned, missing segment in the window. Rung-major, nearest-first
	 * within a rung: every video rung the room is playing (cheapest first), then
	 * audio, then rep 0. Native goes last because one large native segment would
	 * block the cheap pulls that free the host's uplink.
	 */
	next(): PrefetchTarget | null {
		const plan = this.#plan;
		if (!plan || this.#liveEdge < 0) return null;
		// Alone in the room there is nobody to serve and nothing to dedupe.
		if (plan.of < 2) return null;
		// Higher id = lower bitrate. Our own rung is merged in because the plan lags ~1s.
		const videoRungs = new Set(plan.rungs);
		if (this.#liveRep !== null) videoRungs.add(this.#liveRep);
		videoRungs.delete(NATIVE_REP);
		const reps: { repId: number; track: Track }[] = [...videoRungs]
			.sort((a, b) => b - a)
			.map((repId) => ({ repId, track: 'video' as const }));
		if (this.#liveAudioRep !== null) reps.push({ repId: this.#liveAudioRep, track: 'audio' });
		reps.push({ repId: NATIVE_REP, track: 'video' });

		const now = performance.now();
		const start = this.#liveEdge + PREFETCH_MARGIN;
		for (const rep of reps) {
			for (let i = 0; i < PREFETCH_DEPTH; i++) {
				const segIdx = start + i;
				if (segIdx > this.#maxSegIdx) break;
				if (segIdx % plan.of !== plan.slot) continue;
				const key = segKey(rep.repId, rep.track, segIdx);
				if (this.#opts.has(key)) continue;
				const triedAt = this.#tried.get(key);
				if (triedAt !== undefined && now - triedAt < PREFETCH_TRIED_TTL_MS) continue;
				this.#tried.delete(key);
				return { ...rep, segIdx };
			}
		}
		return null;
	}

	/** One prefetch at a time: more would queue ahead of live traffic on the one ordered channel. */
	kick(): void {
		if (this.#closed || this.#busy) return;
		if (!this.#linkIsIdle()) return;
		const want = this.next();
		if (!want) return;
		this.#busy = true;
		const key = segKey(want.repId, want.track, want.segIdx);
		// Marked at the attempt, not the outcome. Insertion order is time order.
		this.#tried.set(key, performance.now());
		while (this.#tried.size > MESH_CACHE_KEYS) {
			const oldest = this.#tried.keys().next();
			if (oldest.done) break;
			this.#tried.delete(oldest.value);
		}
		const run = this.#opts.fetch(want.repId, want.track, want.segIdx, this.#abort.signal);
		this.#inFlight.set(key, run);
		run
			.then((bytes) => {
				this.#prefetched += bytes.byteLength;
				this.#opts.onPrefetched(bytes.byteLength);
			})
			.catch(() => {
				// The live path fetches it for real; `#tried` keeps this from repeating.
			})
			.finally(() => {
				this.#inFlight.delete(key);
				this.#busy = false;
				this.kick();
			});
	}

	close(): void {
		if (this.#closed) return;
		this.#closed = true;
		// An in-flight prefetch must reject as an abort, not fall back to the host.
		this.#abort.abort();
		this.#plan = null;
		this.#tried.clear();
		this.#inFlight.clear();
	}
}
