/**
 * A guest holding a segment can answer for it, so the host's uplink is not the
 * only transport. A `SegmentFetcher` wrapping another, below the Shaka scheme.
 *
 * The host is always the fallback: every peer path ends in `fetchFromHost` on
 * timeout, error or garbage. Guests serve each other with the same `segReq` /
 * SegData exchange the host uses.
 */

import type { SegmentFetcher } from '$lib/media/shaka/scheme';
import { INIT_SEGMENT, segKey, type Track } from '$lib/protocol/control';
import type { PeerLink, PeerNetwork } from '$lib/rtc/connection';
import {
	MESH_CACHE_BYTES,
	MESH_CACHE_KEYS,
	SegmentCache,
	looksLikeFragment
} from '$lib/mesh/cache';
import { PeerScores, SourceTable } from '$lib/mesh/peers';
import { Prefetcher } from '$lib/mesh/prefetch';
import { Tracker } from '$lib/mesh/tracker';

export { MESH_CACHE_BYTES, MESH_CACHE_KEYS } from '$lib/mesh/cache';
export {
	EMPTY_SOURCE_TTL_MS,
	MAX_OUTSTANDING_PER_PEER,
	MIN_PEER_BPS,
	OPTIMISTIC_BPS,
	SOURCE_TTL_MS
} from '$lib/mesh/peers';
export { PREFETCH_DEPTH, PREFETCH_MARGIN, PREFETCH_QUIET_MS } from '$lib/mesh/prefetch';

/** At most one `have` per interval, not one per segment. */
export const ANNOUNCE_MIN_MS = 1000;

/** Segments ahead of the current request to ask the tracker about, in one query. */
export const SOURCE_LOOKAHEAD = 8;

export const SOURCES_TIMEOUT_MS = 3000;

/** No bytes at all from a peer for this long means it is not coming. */
export const PEER_PROGRESS_MS = 4000;

/** Ceiling on a peer fetch however slowly it trickles. The host is faster than this. */
export const PEER_DEADLINE_MS = 15_000;

const WATCHDOG_MS = 500;

/**
 * Mesh reqIds take the top half of the u32 space so they cannot collide with
 * the ones the room's own host fetcher mints from zero.
 */
const REQ_BASE = 0x8000_0000;
const REQ_MAX = 0xffff_ffff;

export type MeshStats = {
	cacheBytes: number;
	cacheKeys: number;
	fromPeers: number;
	fromHost: number;
	uploaded: number;
	uploadedTo: Record<string, number>;
	/** Peer fetches that fell back to the host. */
	fallbacks: number;
	prefetched: number;
};

export type MeshOptions = {
	network: PeerNetwork;
	/** null when we are the host. */
	hostPeerId: string | null;
	fetchFromHost: SegmentFetcher;
	/**
	 * `Ready.film`. Stamped on every request and announcement and checked on
	 * every one received, since a segment key only identifies bytes within one
	 * film. A guest builds a mesh per film; the host re-points its one mesh.
	 */
	film: string;
	cacheBytes?: number;
};

export type Mesh = {
	/** The SegmentFetcher the shaka scheme uses. Peer first, host always. */
	fetch: SegmentFetcher;
	/** Answers another guest from our cache. null means "ask the host", as does a film that is not ours. */
	serve(
		peerId: string,
		film: string,
		repId: number,
		track: Track,
		segIdx: number
	): Uint8Array | null;
	/** Publish what we hold to the tracker. Coalesced to at most one send per second. */
	announce(): void;
	/** The host's `meshPlan`, for the prefetcher. Guest-side only; the mesh works without one. */
	setPlan(slot: number, of: number, rungs: number[]): void;
	/** Called from the guest's status tick so the prefetcher re-checks its idle gate. */
	tick(): void;
	noteDuration(durationSec: number, segments?: number | null): void;
	/** Host-side tracker bookkeeping: `keys` is peerId's complete cache, not a delta. */
	handleHave(peerId: string, film: string, keys: string[]): void;
	/** Host-side tracker answer. Only peers that are still connected. */
	sources(film: string, keys: string[]): Record<string, string[]>;
	/** Host-side. The tracker forgets every claim made about the old film. */
	setFilm(film: string): void;
	readonly stats: MeshStats;
	close(): void;
};

type PeerReq = {
	peerId: string;
	deadline: number;
	/** The link's bytesRecv at the last observed progress. */
	lastBytes: number;
	lastProgressAt: number;
	settle(err: Error | null, bytes?: Uint8Array): void;
};

function abortError(): DOMException {
	return new DOMException('mesh: peer fetch aborted', 'AbortError');
}

/** The peer answered `segErr`: it evicted the segment. The claim is dropped, the peer not penalised. */
class PeerMiss extends Error {}

export function createMesh(opts: MeshOptions): Mesh {
	const { network, hostPeerId } = opts;
	const isHost = hostPeerId === null;
	let film = opts.film;

	const cache = new SegmentCache(opts.cacheBytes ?? MESH_CACHE_BYTES, MESH_CACHE_KEYS, () =>
		scheduleAnnounce()
	);
	const tracker = new Tracker(film);
	const sourceTable = new SourceTable();
	const scores = new PeerScores();

	/** Keys with a sourcesReq in flight, so a burst of fetches asks once. */
	const asking = new Set<string>();
	const pendingSources = new Map<
		number,
		{ keys: string[]; timer: ReturnType<typeof setTimeout> }
	>();
	const pendingSeg = new Map<number, PeerReq>();
	const uploadedTo = new Map<string, number>();
	const unsubs = new Map<string, () => void>();

	let reqSeq = REQ_BASE;
	let watchdog: ReturnType<typeof setInterval> | null = null;
	let announceTimer: ReturnType<typeof setTimeout> | null = null;
	let lastAnnounceAt = Number.NEGATIVE_INFINITY;
	let announcedSig: string | null = null;
	let fromPeers = 0;
	let fromHost = 0;
	let uploaded = 0;
	let fallbacks = 0;
	let closed = false;

	const prefetcher = new Prefetcher({
		has: (key) => cache.has(key),
		fetch: (repId, track, segIdx, signal) => fetch(repId, track, segIdx, signal),
		onPrefetched: () => {}
	});

	function nextReqId(): number {
		if (reqSeq >= REQ_MAX) reqSeq = REQ_BASE;
		return reqSeq++;
	}

	// ---- announce (guest -> tracker) ----------------------------------------

	/** Sends the whole key set, not a delta, so an eviction retracts by omission. */
	function flushAnnounce(): void {
		announceTimer = null;
		if (closed || isHost) return;
		lastAnnounceAt = performance.now();

		const keys = cache.keys();
		const sig = keys.join(' ');
		if (sig === announcedSig) return;

		const link = network.get(hostPeerId);
		if (!link) {
			// No link to the tracker yet. lastAnnounceAt just moved, so the retry waits.
			scheduleAnnounce();
			return;
		}
		link.channels.sendControl({ t: 'have', film, keys });
		announcedSig = sig;
	}

	function scheduleAnnounce(): void {
		if (closed || isHost || announceTimer !== null) return;
		const wait = Math.max(0, ANNOUNCE_MIN_MS - (performance.now() - lastAnnounceAt));
		announceTimer = setTimeout(flushAnnounce, wait);
	}

	// ---- peer selection -----------------------------------------------------

	function outstanding(peerId: string): number {
		let n = 0;
		for (const req of pendingSeg.values()) if (req.peerId === peerId) n++;
		return n;
	}

	/** null means "ask the host". */
	function pick(key: string): PeerLink | null {
		const now = performance.now();
		const peers = sourceTable.get(key, now);
		if (!peers) return null;
		return scores.pick(peers, network, hostPeerId, outstanding, now);
	}

	// ---- tracker queries (guest -> host) ------------------------------------

	/**
	 * Asks the tracker about this segment and the ones just after it, so the next
	 * fetch has an answer before it needs one. Nearest-first, not rarest-first:
	 * playback is linear. Fire and forget; unanswered keys come from the host.
	 */
	function refreshSources(repId: number, track: Track, segIdx: number): void {
		if (closed || isHost) return;
		const now = performance.now();
		const want: string[] = [];
		for (let i = 0; i < SOURCE_LOOKAHEAD; i++) {
			const key = segKey(repId, track, segIdx + i);
			if (cache.has(key) || asking.has(key)) continue;
			if (!sourceTable.wantsAsk(key, now)) continue;
			want.push(key);
		}
		if (want.length === 0) return;

		const link = network.get(hostPeerId);
		if (!link) return;

		const reqId = nextReqId();
		for (const key of want) asking.add(key);
		const timer = setTimeout(() => {
			pendingSources.delete(reqId);
			for (const key of want) asking.delete(key);
		}, SOURCES_TIMEOUT_MS);
		pendingSources.set(reqId, { keys: want, timer });
		link.channels.sendControl({ t: 'sourcesReq', reqId, film, keys: want });
	}

	/** `sources` is peer input: decodeControl types it, it does not check it. */
	function onSourcesRes(reqId: number, sources: unknown): void {
		const pending = pendingSources.get(reqId);
		if (!pending) return;
		pendingSources.delete(reqId);
		clearTimeout(pending.timer);

		const now = performance.now();
		const answer = (typeof sources === 'object' && sources !== null ? sources : {}) as Record<
			string,
			unknown
		>;
		for (const key of pending.keys) {
			asking.delete(key);
			const peers = answer[key];
			// An empty answer is remembered too, so we do not re-ask on every fetch.
			sourceTable.remember(
				key,
				Array.isArray(peers) ? peers.filter((p): p is string => typeof p === 'string') : [],
				now
			);
		}
	}

	// ---- peer fetch ---------------------------------------------------------

	function startWatchdog(): void {
		if (watchdog !== null || closed) return;
		watchdog = setInterval(sweep, WATCHDOG_MS);
	}

	function stopWatchdogIfIdle(): void {
		if (watchdog !== null && pendingSeg.size === 0) {
			clearInterval(watchdog);
			watchdog = null;
		}
	}

	/**
	 * Liveness is progress on the link's `bytesRecv`, not a flat deadline. Per
	 * link rather than per request: a peer answers in order over one ordered
	 * channel, so progress on any request means the rest are queued, not lost.
	 */
	function sweep(): void {
		const now = performance.now();
		for (const [reqId, req] of [...pendingSeg]) {
			const link = network.get(req.peerId);
			if (!link) {
				req.settle(new Error(`mesh: peer ${req.peerId} left mid-transfer`));
				continue;
			}
			const recv = link.channels.stats.bytesRecv;
			if (recv > req.lastBytes) {
				req.lastBytes = recv;
				req.lastProgressAt = now;
			}
			if (now >= req.deadline) {
				req.settle(
					new Error(`mesh: peer ${req.peerId} exceeded ${PEER_DEADLINE_MS}ms on ${reqId}`)
				);
			} else if (now - req.lastProgressAt > PEER_PROGRESS_MS) {
				req.settle(new Error(`mesh: peer ${req.peerId} sent nothing for ${PEER_PROGRESS_MS}ms`));
			}
		}
		stopWatchdogIfIdle();
	}

	function requestFromPeer(
		link: PeerLink,
		repId: number,
		track: Track,
		segIdx: number,
		signal: AbortSignal
	): Promise<Uint8Array> {
		return new Promise<Uint8Array>((resolve, reject) => {
			if (signal.aborted) {
				reject(abortError());
				return;
			}
			const reqId = nextReqId();
			const now = performance.now();
			const onAbort = (): void => req.settle(abortError());

			const req: PeerReq = {
				peerId: link.peerId,
				deadline: now + PEER_DEADLINE_MS,
				lastBytes: link.channels.stats.bytesRecv,
				lastProgressAt: now,
				settle(err, bytes) {
					// First of the reply, the sweep, the abort or a close wins.
					if (!pendingSeg.delete(reqId)) return;
					signal.removeEventListener('abort', onAbort);
					if (err) {
						link.channels.sendControl({ t: 'segCancel', reqId });
						link.channels.cancelInbound(reqId);
						reject(err);
					} else {
						resolve(bytes!);
					}
					stopWatchdogIfIdle();
				}
			};

			signal.addEventListener('abort', onAbort, { once: true });
			pendingSeg.set(reqId, req);
			startWatchdog();
			// Admit the reply before asking for it (channel.ts expectInbound).
			link.channels.expectInbound(reqId);
			link.channels.sendControl({ t: 'segReq', reqId, repId, track, segIdx, film });
		});
	}

	// ---- link wiring --------------------------------------------------------

	/** The room's host fetcher listens to the same events; the peerId check keeps the replies apart. */
	function wire(link: PeerLink): void {
		if (unsubs.has(link.peerId)) return;
		const offSeg = link.channels.onSegment((reqId, payload) => {
			const req = pendingSeg.get(reqId);
			if (!req || req.peerId !== link.peerId) return;
			req.settle(null, payload);
		});
		const offCtl = link.channels.onControl((msg) => {
			if (msg.t === 'segErr') {
				const req = pendingSeg.get(msg.reqId);
				if (!req || req.peerId !== link.peerId) return;
				req.settle(new PeerMiss(`mesh: peer ${link.peerId} has no ${msg.reqId}: ${msg.reason}`));
			} else if (msg.t === 'sourcesRes' && link.peerId === hostPeerId) {
				onSourcesRes(msg.reqId, msg.sources);
			}
		});
		unsubs.set(link.peerId, () => {
			offSeg();
			offCtl();
		});
	}

	function forget(peerId: string): void {
		unsubs.get(peerId)?.();
		unsubs.delete(peerId);
		scores.forget(peerId);

		for (const req of [...pendingSeg.values()]) {
			if (req.peerId === peerId) req.settle(new Error(`mesh: peer ${peerId} left`));
		}

		tracker.forget(peerId);
	}

	const offPeer = network.onPeer(wire);
	const offGone = network.onPeerGone(forget);

	// ---- the fetcher --------------------------------------------------------

	function admit(segIdx: number, key: string, bytes: Uint8Array): void {
		if (isHost || closed) return;
		// Init segments are never asked of a peer, so there is no point announcing one.
		if (segIdx === INIT_SEGMENT) return;
		cache.put(key, bytes);
	}

	async function fetch(
		repId: number,
		track: Track,
		segIdx: number,
		signal: AbortSignal
	): Promise<Uint8Array> {
		if (closed) throw new Error('mesh: closed');
		if (isHost) return opts.fetchFromHost(repId, track, segIdx, signal);

		const key = segKey(repId, track, segIdx);
		const hit = cache.get(key);
		if (hit) return hit;

		// Ride a prefetch already downloading these bytes. scheme.ts still honours
		// this caller's abort by racing the signal over us.
		const riding = prefetcher.inFlight(key);
		if (riding) return riding;

		// Init segments always come from the host: they are tiny and gate playback start.
		if (segIdx !== INIT_SEGMENT) {
			refreshSources(repId, track, segIdx);
			const link = pick(key);
			if (link) {
				const startedAt = performance.now();
				try {
					const bytes = await requestFromPeer(link, repId, track, segIdx, signal);
					if (!looksLikeFragment(bytes)) {
						throw new Error(
							`mesh: peer ${link.peerId} answered ${key} with ${bytes.byteLength} bytes that are not a fragment`
						);
					}
					scores.recordRate(link.peerId, bytes.byteLength, performance.now() - startedAt);
					scores.reward(link.peerId);
					fromPeers += bytes.byteLength;
					admit(segIdx, key, bytes);
					return bytes;
				} catch (err) {
					// A seek away from this range is Shaka's abort, not the peer's fault.
					signal.throwIfAborted();
					if (closed) throw err;
					fallbacks++;
					// A miss costs the peer this key; a timeout or a bad answer benches it.
					if (err instanceof PeerMiss) sourceTable.drop(key, link.peerId);
					else scores.penalise(link.peerId, performance.now());
					// One peer, then the host: a second peer could stack a second timeout.
				}
			}
		}

		const bytes = await opts.fetchFromHost(repId, track, segIdx, signal);
		fromHost += bytes.byteLength;
		admit(segIdx, key, bytes);
		return bytes;
	}

	/**
	 * What the Shaka scheme calls. Tells the prefetcher where the player is and
	 * that the link is busy; the prefetcher itself uses plain `fetch` above.
	 */
	function liveFetch(
		repId: number,
		track: Track,
		segIdx: number,
		signal: AbortSignal
	): Promise<Uint8Array> {
		if (isHost) return fetch(repId, track, segIdx, signal);

		if (segIdx !== INIT_SEGMENT) prefetcher.noteLive(repId, track, segIdx);
		prefetcher.liveStarted();
		return fetch(repId, track, segIdx, signal).then(
			(bytes) => {
				prefetcher.liveSettled();
				return bytes;
			},
			(err) => {
				prefetcher.liveSettled();
				throw err;
			}
		);
	}

	return {
		fetch: liveFetch,

		serve(
			peerId: string,
			forFilm: string,
			repId: number,
			track: Track,
			segIdx: number
		): Uint8Array | null {
			if (closed || forFilm !== film) return null;
			const bytes = cache.get(segKey(repId, track, segIdx));
			if (!bytes) return null;
			uploaded += bytes.byteLength;
			uploadedTo.set(peerId, (uploadedTo.get(peerId) ?? 0) + bytes.byteLength);
			return bytes;
		},

		announce: scheduleAnnounce,

		setPlan(slot: number, of: number, rungs: number[]): void {
			if (closed || isHost) return;
			prefetcher.setPlan(slot, of, rungs);
		},

		tick(): void {
			if (closed || isHost) return;
			prefetcher.kick();
		},

		noteDuration(durationSec: number, segments?: number | null): void {
			prefetcher.noteDuration(durationSec, segments);
		},

		handleHave(peerId: string, forFilm: string, keys: string[]): void {
			if (closed) return;
			tracker.handleHave(peerId, forFilm, keys);
		},

		sources(forFilm: string, keys: string[]): Record<string, string[]> {
			if (closed) return {};
			return tracker.sources(forFilm, keys, (id) => network.get(id) !== undefined);
		},

		setFilm(next: string): void {
			if (next === film) return;
			film = next;
			tracker.setFilm(next);
		},

		get stats(): MeshStats {
			return {
				cacheBytes: cache.bytes,
				cacheKeys: cache.size,
				fromPeers,
				fromHost,
				uploaded,
				uploadedTo: Object.fromEntries(uploadedTo),
				fallbacks,
				prefetched: prefetcher.prefetched
			};
		},

		close(): void {
			if (closed) return;
			closed = true;
			// First, so an in-flight prefetch rejects as an abort instead of falling back.
			prefetcher.close();
			offPeer();
			offGone();
			for (const off of unsubs.values()) off();
			unsubs.clear();

			if (announceTimer !== null) clearTimeout(announceTimer);
			announceTimer = null;
			if (watchdog !== null) clearInterval(watchdog);
			watchdog = null;

			for (const pending of pendingSources.values()) clearTimeout(pending.timer);
			pendingSources.clear();
			asking.clear();

			// Settle, not drop: an in-flight fetch() then finds `closed` and rethrows.
			for (const req of [...pendingSeg.values()]) req.settle(new Error('mesh: closed'));
			pendingSeg.clear();

			cache.clear();
			sourceTable.clear();
			tracker.clear();
			scores.clear();
			uploadedTo.clear();
		}
	};
}
