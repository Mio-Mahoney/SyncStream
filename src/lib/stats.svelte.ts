/**
 * Instrumentation. One rune object that every layer writes into, read by the
 * `?debug` overlay and by the e2e suite through `window.__syncstream`.
 * Importing it has no side effects: `window` is touched only inside functions.
 */

import type { CandidateType } from '$lib/rtc/ice';
import type { MeshStats } from '$lib/mesh/mesh';
import { setUplinkCap } from '$lib/rtc/channel';

/** One peer link as this machine sees it. Host: one per guest. Guest: the host, plus any mesh peers. */
export type PeerStat = {
	peerId: string;
	name: string;
	/** The remote's role, not ours. */
	role: 'host' | 'guest';
	/** Bytes/sec, matching ChannelStats.throughputBps and its 2s window. */
	throughputBps: number;
	/** Seconds of media buffered past the playhead, as the peer reports it. */
	bufferedAhead: number;
	/** End-ready peers need no extra buffer beyond the film's duration. */
	atEnd: boolean;
	rung: number | null;
	candidateType: CandidateType;
	/** This guest's player refused the film (`CannotPlay`), so it is not waited on. */
	cannotPlay: boolean;
};

export type SyncStreamStats = {
	role: 'host' | 'guest' | null;
	/** Room code, not the URL. */
	room: string | null;
	/** The rendezvous strategy that carried the connection. */
	strategy: string | null;
	/** RTCPeerConnection.iceConnectionState of the primary link. */
	iceState: string;
	/**
	 * `relay` marks a connection that needed TURN. With the STUN-only RTC_CONFIG a
	 * relay candidate is never gathered, so that case shows as `iceState === 'failed'`.
	 */
	candidateType: CandidateType;
	/** Bytes/sec across our links. */
	throughputBps: number;
	/** Seconds of media buffered past our own playhead. */
	bufferedAhead: number;
	/** Milliseconds to the host. */
	rtt: number;
	/** Milliseconds to add to our clock to get the host's. Host-side: 0. */
	clockOffset: number;
	/** Seconds, signed; positive means we are behind the host (GuestSync.drift). */
	drift: number;
	/** Rung currently being played, null before the first variant is chosen. */
	rung: number | null;
	/** Soundtrack (audio rep id) being played through Shaka, null when there is none. */
	soundtrack: number | null;
	/** Bits/sec, Shaka's own ABR estimate. The rung is chosen from this alone. */
	bandwidthEstimate: number;
	/** Rungs the origin is willing to advertise right now. */
	availableRungs: number[];
	/**
	 * Segment requests outstanding. On the host, the ones it is reading, encoding
	 * or sending right now; on a guest, the ones still waiting on the host.
	 */
	segmentQueue: number;
	playing: boolean;
	/** Seconds. The media element's currentTime. */
	mediaTime: number;
	/** Probe tier of the host's file: 'direct' | 'transcode' | 'reject'. */
	tier: string | null;
	/** Names the readiness barrier is blocked on. */
	waitingOn: string[];
	peers: PeerStat[];
	/**
	 * Milliseconds to first frame, null until it happens. Measured from the last
	 * `markTtffStart()`/`resetStats()`, or from page navigation if neither was called.
	 */
	ttff: number | null;
	/** `waiting` events outside a seek since the current film started. */
	stalls: number;
	/**
	 * Where the time before first frame went, in milliseconds. Host: `probeMs`
	 * (reading the moov, asking the browser about codecs) and `originMs` (indexing
	 * the file, fixing the ladder's encoder configs). Guest: `readyToLoadMs`
	 * (teardown queued ahead of this film) and `loadMs` (Shaka's load: manifest,
	 * init segments, first media segment).
	 */
	timings: Record<string, number>;
	/**
	 * The guest's first few segment fetches of the current film, one line each:
	 * `rep/track/idx size time @+offset`. The offset is from `load()` resolving,
	 * or from the film's start before that.
	 */
	fetchTrace: string[];
	/**
	 * Mesh accounting, refreshed on the guest's status tick. Null on the host and
	 * before a guest's host link is up.
	 */
	mesh: MeshStats | null;
};

function initial(): SyncStreamStats {
	return {
		role: null,
		room: null,
		strategy: null,
		iceState: 'new',
		candidateType: 'unknown',
		throughputBps: 0,
		bufferedAhead: 0,
		rtt: 0,
		clockOffset: 0,
		drift: 0,
		rung: null,
		soundtrack: null,
		bandwidthEstimate: 0,
		availableRungs: [],
		segmentQueue: 0,
		playing: false,
		mediaTime: 0,
		tier: null,
		waitingOn: [],
		peers: [],
		ttff: null,
		stalls: 0,
		timings: {},
		fetchTrace: [],
		mesh: null
	};
}

/** Deeply reactive. Mutated in place: a rune module cannot export a reassigned binding. */
export const stats: SyncStreamStats = $state(initial());

/** `performance.now()` at the start of the current attempt. Zero means page navigation. */
let ttffOrigin = 0;

/**
 * Starts the TTFF clock when the user asks for video (host file select, guest
 * join), so time spent on the landing page is not counted.
 */
export function markTtffStart(): void {
	ttffOrigin = performance.now();
	stats.ttff = null;
	stats.stalls = 0;
}

export function noteStall(): void {
	stats.stalls++;
}

/** Idempotent: only the first call records. */
export function markFirstFrame(): void {
	if (stats.ttff !== null) return;
	stats.ttff = performance.now() - ttffOrigin;
}

/** Also restarts the TTFF clock. */
export function resetStats(): void {
	Object.assign(stats, initial());
	ttffOrigin = performance.now();
}

const PEER_DEFAULTS: Omit<PeerStat, 'peerId'> = {
	name: '',
	role: 'guest',
	throughputBps: 0,
	bufferedAhead: 0,
	atEnd: false,
	rung: null,
	candidateType: 'unknown',
	cannotPlay: false
};

/** Upsert by peerId. `role` defaults to 'guest'; pass it on the first upsert for a link where that is not true. */
export function updatePeer(peerId: string, patch: Partial<Omit<PeerStat, 'peerId'>>): void {
	const existing = stats.peers.find((p) => p.peerId === peerId);
	if (existing) {
		Object.assign(existing, patch);
		return;
	}
	stats.peers.push({ ...PEER_DEFAULTS, peerId, name: peerId, ...patch });
}

export function removePeer(peerId: string): void {
	const i = stats.peers.findIndex((p) => p.peerId === peerId);
	if (i !== -1) stats.peers.splice(i, 1);
}

/**
 * `stats` is a Proxy, and `structuredClone` (how Playwright's `page.evaluate`
 * returns a value) throws DataCloneError on one. `$state.snapshot` rebuilds
 * plain objects and arrays.
 */
function snapshotStats(): SyncStreamStats {
	return $state.snapshot(stats);
}

export type SyncStreamOracle = {
	/** The live rune object. Read it in-page; do not return it from page.evaluate. */
	readonly stats: SyncStreamStats;
	/** Plain data, safe to return from page.evaluate. */
	snapshot(): SyncStreamStats;
	/**
	 * Caps this page's outbound segment bytes, in BITS/sec; null removes the cap.
	 * CDP `Network.emulateNetworkConditions` leaves WebRTC untouched, so tests
	 * shape the sender instead.
	 */
	throttle(bitsPerSec: number | null): void;
};

declare global {
	interface Window {
		__syncstream?: SyncStreamOracle;
	}
}

/** Installs `window.__syncstream`. Not gated on `?debug`, so tests assert against the build a user runs. */
export function exposeTestOracle(): void {
	if (typeof window === 'undefined') return;
	window.__syncstream = {
		get stats() {
			return stats;
		},
		snapshot: snapshotStats,
		throttle: (bitsPerSec) => setUplinkCap(bitsPerSec === null ? null : bitsPerSec / 8)
	};
}

/** `?debug=0` and `?debug=false` read as off. */
export function isDebug(): boolean {
	if (typeof window === 'undefined') return false;
	// Read once and dropped; the flag cannot change without a navigation.
	// eslint-disable-next-line svelte/prefer-svelte-reactivity
	const v = new URLSearchParams(window.location.search).get('debug');
	if (v === null) return false;
	return v !== '0' && v !== 'false';
}
