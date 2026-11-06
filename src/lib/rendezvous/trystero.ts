/**
 * The trystero strategies and the ladder over them. trystero is rendezvous
 * only: a session hands back the raw `RTCPeerConnection` and `$lib/rtc` owns
 * everything above it.
 *
 * `password` on every join is the room key (codes.ts). trystero encrypts every
 * offer, answer and candidate under a key derived from it, so a peer with only
 * the code can publish on the room's topic and decrypt nothing. This relies on
 * a page being in exactly one room: trystero shares a connection between rooms
 * of the same appId, and its handshake authenticates only the responder.
 */

import {
	STRATEGY_ORDER,
	type JoinOptions,
	type NegotiationEvent,
	type RendezvousSession,
	type SignalingTransport,
	type StrategyName
} from '$lib/rendezvous/transport';
import { RTC_CONFIG } from '$lib/rtc/ice';
import type { Room } from '@trystero-p2p/mqtt';

/** Namespaces our rooms on the shared public relays. */
const APP_ID = 'syncstream';

/** Set only by the e2e web server's build. Unset, 'local' is unconfigured and never loaded. */
const LOCAL_RELAY_URL: string | undefined = import.meta.env.VITE_LOCAL_RELAY;

/** How long a strategy's relays get to connect before the ladder gives up on it. */
const CONNECT_TIMEOUT_MS = 8000;

const RELAY_POLL_MS = 50;

/** The trystero packages export `getRelaySockets` as `any`: live sockets keyed by relay URL. */
type RelaySockets = () => Record<string, WebSocket | undefined>;

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
	return new Promise((resolve, reject) => {
		if (signal?.aborted) {
			reject(signal.reason);
			return;
		}
		const onAbort = () => {
			clearTimeout(timer);
			reject(signal?.reason);
		};
		const timer = setTimeout(() => {
			signal?.removeEventListener('abort', onAbort);
			resolve();
		}, ms);
		signal?.addEventListener('abort', onAbort, { once: true });
	});
}

/**
 * Resolves once one relay socket is open. trystero's `joinRoom` never reports
 * that a relay came up and `onJoinError` covers only peer-level failures, so
 * the sockets are polled.
 *
 * For mqtt this proves less: the WebSocket opens before the broker's CONNACK,
 * and the package exposes no handle on the client. A broker that never accepts
 * the session passes here and costs its guests one strategy budget.
 */
async function awaitOpenRelay(
	getSockets: RelaySockets,
	strategy: StrategyName,
	signal?: AbortSignal
): Promise<void> {
	const deadline = Date.now() + CONNECT_TIMEOUT_MS;
	for (;;) {
		signal?.throwIfAborted();
		const sockets = Object.values(getSockets());
		if (sockets.some((s) => s?.readyState === WebSocket.OPEN)) return;
		if (Date.now() >= deadline) {
			throw new Error(`${strategy} relays did not connect within ${CONNECT_TIMEOUT_MS}ms`);
		}
		await sleep(RELAY_POLL_MS, signal);
	}
}

const negotiationCbs = new Set<(e: NegotiationEvent) => void>();

/**
 * Events since the current join began, replayed to each subscriber: a peer
 * already in the room can answer before the join resolves.
 */
let negotiationLog: NegotiationEvent[] = [];

function reportNegotiation(e: NegotiationEvent): void {
	negotiationLog.push(e);
	for (const cb of [...negotiationCbs]) cb(e);
}

/** A page is in one room at a time, so a new join starts a new log. */
function beginNegotiationLog(): void {
	negotiationLog = [];
}

let watched: typeof RTCPeerConnection | null = null;

/**
 * RTCPeerConnection subclass handed to trystero through `rtcPolyfill`, to see
 * a peer that was found but whose connection failed. trystero's `onJoinError`
 * reports that only after a 23s timer, longer than a guest's strategy budget.
 *
 * A remote description counts as discovery: it can only have come from another
 * peer through the relay, so the offers in trystero's pool stay silent. Built
 * on first use because RTCPeerConnection does not exist during prerender.
 */
function watchedPeerConnection(): typeof RTCPeerConnection {
	watched ??= class extends RTCPeerConnection {
		constructor(config?: RTCConfiguration) {
			super(config);
			let discovered = false;
			let settled = false;
			this.addEventListener('signalingstatechange', () => {
				if (discovered || !this.remoteDescription) return;
				discovered = true;
				reportNegotiation('discovered');
			});
			this.addEventListener('connectionstatechange', () => {
				if (!discovered || settled) return;
				const st = this.connectionState;
				if (st !== 'connected' && st !== 'failed') return;
				settled = true;
				reportNegotiation(st);
			});
		}
	};
	return watched;
}

function makeSession(strategy: StrategyName, room: Room): RendezvousSession {
	const joinCbs = new Set<(peerId: string) => void>();
	const leaveCbs = new Set<(peerId: string) => void>();
	const offNegotiation = new Set<() => void>();

	// trystero's onPeerJoin/onPeerLeave are single assignable slots, not an
	// emitter. A second `room.onPeerJoin = ...` anywhere would evict this one.
	room.onPeerJoin = (peerId) => {
		for (const cb of joinCbs) cb(peerId);
	};
	room.onPeerLeave = (peerId) => {
		for (const cb of leaveCbs) cb(peerId);
	};

	let left = false;

	return {
		strategy,
		getPeerConnection: (peerId) => room.getPeers()[peerId],
		peers: () => Object.keys(room.getPeers()),

		onPeerJoin(cb) {
			joinCbs.add(cb);
			// Replay peers that connected before the caller could listen.
			// `getPeers()` holds connected peers only.
			for (const peerId of Object.keys(room.getPeers())) cb(peerId);
		},

		onPeerLeave(cb) {
			leaveCbs.add(cb);
		},

		onNegotiation(cb) {
			for (const e of [...negotiationLog]) cb(e);
			negotiationCbs.add(cb);
			const off = () => {
				negotiationCbs.delete(cb);
				offNegotiation.delete(off);
			};
			offNegotiation.add(off);
			return off;
		},

		async leave() {
			// trystero keeps its room registration until a grace timer inside
			// leave() fires, and re-joining the same id before then returns the
			// stale room. Leaving only once keeps that window from reopening.
			if (left) return;
			left = true;
			joinCbs.clear();
			leaveCbs.clear();
			for (const off of [...offNegotiation]) off();
			await room.leave();
		}
	};
}

/** Leaves a room whose relay never confirmed. */
async function abandon(room: Room): Promise<void> {
	try {
		await room.leave();
	} catch {
		// The attempt already failed; a failed cleanup changes nothing.
	}
}

const nostr: SignalingTransport = {
	name: 'nostr',
	// Public relays, no account, no quota: always available.
	isConfigured: () => true,

	async join(roomId, opts?: JoinOptions) {
		// In trystero 0.25 the root export is the nostr strategy.
		const { joinRoom, getRelaySockets } = await import('trystero');
		opts?.signal?.throwIfAborted();
		beginNegotiationLog();

		const room = joinRoom(
			{
				appId: APP_ID,
				password: opts?.secret,
				rtcConfig: RTC_CONFIG,
				rtcPolyfill: watchedPeerConnection()
			},
			roomId
		);
		try {
			await awaitOpenRelay(getRelaySockets as RelaySockets, 'nostr', opts?.signal);
		} catch (err) {
			await abandon(room);
			throw err;
		}
		return makeSession('nostr', room);
	}
};

const mqtt: SignalingTransport = {
	name: 'mqtt',
	isConfigured: () => true,

	async join(roomId, opts?: JoinOptions) {
		// `trystero/mqtt` is a deprecation stub that throws on import. Loaded
		// dynamically so mqtt's dependencies stay out of the main bundle.
		const { joinRoom, getRelaySockets } = await import('@trystero-p2p/mqtt');
		opts?.signal?.throwIfAborted();
		beginNegotiationLog();

		const room = joinRoom(
			{
				appId: APP_ID,
				password: opts?.secret,
				rtcConfig: RTC_CONFIG,
				rtcPolyfill: watchedPeerConnection()
			},
			roomId
		);
		try {
			await awaitOpenRelay(getRelaySockets as RelaySockets, 'mqtt', opts?.signal);
		} catch (err) {
			await abandon(room);
			throw err;
		}
		return makeSession('mqtt', room);
	}
};

/** The localhost strategy (local.ts). `isConfigured` keeps it from loading outside a test build. */
const local: SignalingTransport = {
	name: 'local',
	isConfigured: () => Boolean(LOCAL_RELAY_URL),

	async join(roomId, opts?: JoinOptions) {
		const { joinLocalRoom, getLocalRelaySockets } = await import('$lib/rendezvous/local');
		opts?.signal?.throwIfAborted();
		beginNegotiationLog();

		const room = joinLocalRoom(
			{
				appId: APP_ID,
				password: opts?.secret,
				rtcConfig: RTC_CONFIG,
				rtcPolyfill: watchedPeerConnection(),
				relayConfig: { urls: [LOCAL_RELAY_URL!] }
			},
			roomId
		);
		try {
			await awaitOpenRelay(getLocalRelaySockets, 'local', opts?.signal);
		} catch (err) {
			await abandon(room);
			throw err;
		}
		return makeSession('local', room);
	}
};

export const transports: Record<StrategyName, SignalingTransport> = { nostr, mqtt, local };

/**
 * The configured strategies in the order to try them: `preferred` (the link's
 * strategy) first, then STRATEGY_ORDER. 'local' asked for by name is exclusive,
 * so a test run never touches the public relays; where it is not configured, a
 * `?s=local` link falls back to the public ladder.
 */
export function strategyLadder(preferred?: StrategyName): SignalingTransport[] {
	if (preferred === 'local' && local.isConfigured()) return [local];
	const order = preferred
		? [preferred, ...STRATEGY_ORDER.filter((n) => n !== preferred)]
		: [...STRATEGY_ORDER];
	return order.map((n) => transports[n]).filter((t) => t.isConfigured());
}
