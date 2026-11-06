import type { PeerLink, PeerNetwork } from '$lib/rtc/connection';

/** How long a tracker answer is worth acting on before we ask again. */
export const SOURCE_TTL_MS = 15_000;

/**
 * How long "nobody has this" is believed. Shorter than SOURCE_TTL_MS because a
 * prefetching peer fills its stripe just ahead of the room's fetches, so a
 * holder often appears between our last ask and our fetch.
 */
export const EMPTY_SOURCE_TTL_MS = 4000;

/** Tracker answers we retain. Well past the lookahead window at any bitrate. */
const SOURCE_TABLE_MAX = 4096;

/** Requests we will stack on one peer before preferring someone else. */
export const MAX_OUTSTANDING_PER_PEER = 3;

/** Below this a peer is not worth the round trip, and the host takes it. */
export const MIN_PEER_BPS = 250_000;

/** Rate credited to a peer that has never delivered, so that it gets picked at all. */
export const OPTIMISTIC_BPS = 2_000_000;

/** Backoff for a peer that timed out or lied, doubling per strike. */
const PENALTY_BASE_MS = 5000;
const PENALTY_MAX_MS = 60_000;

const RATE_ALPHA = 0.3;

type SourceEntry = { peers: string[]; at: number };
type Penalty = { strikes: number; until: number };

/** What the tracker told us: key -> peers that claimed it, with the time we heard it. */
export class SourceTable {
	readonly #table = new Map<string, SourceEntry>();

	/** The claimants for `key`, dropping the entry if it has aged out. */
	get(key: string, now: number): string[] | null {
		const entry = this.#table.get(key);
		if (!entry) return null;
		if (now - entry.at > SOURCE_TTL_MS) {
			this.#table.delete(key);
			return null;
		}
		return entry.peers;
	}

	wantsAsk(key: string, now: number): boolean {
		const entry = this.#table.get(key);
		if (!entry) return true;
		const ttl = entry.peers.length > 0 ? SOURCE_TTL_MS : EMPTY_SOURCE_TTL_MS;
		return now - entry.at >= ttl;
	}

	remember(key: string, peers: string[], now: number): void {
		this.#table.set(key, { peers, at: now });
		while (this.#table.size > SOURCE_TABLE_MAX) {
			const oldest = this.#table.keys().next();
			if (oldest.done || oldest.value === key) break;
			this.#table.delete(oldest.value);
		}
	}

	/** Retracts one peer's claim on one key without touching the rest of the answer. */
	drop(key: string, peerId: string): void {
		const entry = this.#table.get(key);
		if (!entry) return;
		entry.peers = entry.peers.filter((id) => id !== peerId);
	}

	clear(): void {
		this.#table.clear();
	}
}

export class PeerScores {
	/** Bits per second, EWMA over completed fetches. */
	readonly #rates = new Map<string, number>();
	readonly #penalties = new Map<string, Penalty>();

	rateOf(link: PeerLink): number {
		const measured = this.#rates.get(link.peerId);
		if (measured === undefined) return OPTIMISTIC_BPS;
		// stats.throughputBps is BYTES per second over a 2s window. It reads zero
		// on an idle link, so it may raise the estimate but never lower it.
		return Math.max(measured, link.channels.stats.throughputBps * 8);
	}

	recordRate(peerId: string, bytes: number, elapsedMs: number): void {
		const bps = (bytes * 8 * 1000) / Math.max(elapsedMs, 1);
		const prev = this.#rates.get(peerId);
		this.#rates.set(peerId, prev === undefined ? bps : prev * (1 - RATE_ALPHA) + bps * RATE_ALPHA);
	}

	reward(peerId: string): void {
		const p = this.#penalties.get(peerId);
		if (!p) return;
		p.strikes -= 1;
		p.until = 0;
		if (p.strikes <= 0) this.#penalties.delete(peerId);
	}

	penalise(peerId: string, now: number): void {
		const p = this.#penalties.get(peerId) ?? { strikes: 0, until: 0 };
		p.strikes = Math.min(p.strikes + 1, 8);
		p.until = now + Math.min(PENALTY_BASE_MS * 2 ** (p.strikes - 1), PENALTY_MAX_MS);
		this.#penalties.set(peerId, p);
	}

	benched(peerId: string, now: number): boolean {
		const penalty = this.#penalties.get(peerId);
		return penalty !== undefined && now < penalty.until;
	}

	forget(peerId: string): void {
		this.#rates.delete(peerId);
		this.#penalties.delete(peerId);
	}

	clear(): void {
		this.#rates.clear();
		this.#penalties.clear();
	}

	/**
	 * The best of `peers` for a fetch, or null for "ask the host". Rate is divided
	 * by outstanding requests because a peer queues them on one ordered channel.
	 */
	pick(
		peers: readonly string[],
		network: PeerNetwork,
		hostPeerId: string | null,
		outstanding: (peerId: string) => number,
		now: number
	): PeerLink | null {
		let best: PeerLink | null = null;
		let bestScore = 0;
		for (const peerId of peers) {
			if (peerId === hostPeerId) continue; // the host is the fallback, not a mesh peer
			const link = network.get(peerId);
			if (!link) continue;
			if (this.benched(peerId, now)) continue;
			const out = outstanding(peerId);
			if (out >= MAX_OUTSTANDING_PER_PEER) continue;
			const rate = this.rateOf(link);
			if (rate < MIN_PEER_BPS) continue;
			const score = rate / (1 + out);
			if (score > bestScore) {
				bestScore = score;
				best = link;
			}
		}
		return best;
	}
}
