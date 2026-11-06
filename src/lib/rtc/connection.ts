/**
 * Flattens the rendezvous sessions into one set of peer links and puts our own
 * channels on each peer's RTCPeerConnection. The connection belongs to the
 * session that created it: we never call pc.close().
 */

import type { ControlMessage } from '$lib/protocol/control';
import type { RendezvousSession } from '$lib/rendezvous/transport';
import { type PeerChannels, attachChannels } from '$lib/rtc/channel';
import { type CandidateType, selectedCandidateType } from '$lib/rtc/ice';

export type PeerLink = {
	peerId: string;
	pc: RTCPeerConnection;
	channels: PeerChannels;
	/** Re-read on every ICE transition, so it tracks a mid-session ICE restart. */
	candidateType: CandidateType;
};

export type PeerNetwork = {
	/** Fires once a link's channels are ready. Links already up are replayed synchronously. */
	onPeer(cb: (link: PeerLink) => void): () => void;
	onPeerGone(cb: (peerId: string) => void): () => void;
	/** Announced links only; a peer still negotiating is not one yet. */
	links(): PeerLink[];
	get(peerId: string): PeerLink | undefined;
	broadcastControl(msg: ControlMessage): void;
	/** Failures with no other route out. With no subscriber they go to the console. */
	onError(cb: (err: Error) => void): () => void;
	close(): void;
};

type PeerEntry = {
	link: PeerLink;
	/** The session whose pc this link was built on. Only it may end the link. */
	session: RendezvousSession;
	announced: boolean;
	teardown: () => void;
};

export function createPeerNetwork(sessions: RendezvousSession[]): PeerNetwork {
	/** Keyed by peerId, which is also the dedupe key across sessions. */
	const peers = new Map<string, PeerEntry>();
	const peerCbs = new Set<(link: PeerLink) => void>();
	const goneCbs = new Set<(peerId: string) => void>();
	const errCbs = new Set<(err: Error) => void>();
	let closed = false;

	function raise(err: Error): void {
		if (errCbs.size === 0) {
			console.error('[rtc]', err);
			return;
		}
		for (const cb of [...errCbs]) cb(err);
	}

	function drop(peerId: string): void {
		const entry = peers.get(peerId);
		if (!entry) return;
		// Deleted before teardown, so the close events teardown provokes re-enter
		// as a no-op instead of firing onPeerGone twice.
		peers.delete(peerId);
		entry.teardown();
		if (entry.announced) for (const cb of [...goneCbs]) cb(peerId);
		if (!closed) rejoinElsewhere(peerId, entry.session);
	}

	/**
	 * A dropped peer may still be live on another session. A guest walking the
	 * ladder leaves one relay and joins the next, and those two events reach us
	 * over different relays, unordered. If the join lands first, DEDUPE below
	 * skips it, and onPeerJoin will not fire for it again once the old link
	 * drops. So every drop re-scans the other sessions.
	 */
	function rejoinElsewhere(peerId: string, from: RendezvousSession): void {
		for (const s of sessions) {
			if (s === from) continue;
			if (s.peers().includes(peerId)) {
				void join(s, peerId);
				return;
			}
		}
	}

	async function join(session: RendezvousSession, peerId: string): Promise<void> {
		if (closed) return;
		// DEDUPE: trystero's selfId is per page load and identical across
		// strategies, so one guest can show up on several sessions. First wins.
		if (peers.has(peerId)) return;

		const pc = session.getPeerConnection(peerId);
		if (!pc) {
			raise(
				new Error(
					`rtc: ${session.strategy} exposed no RTCPeerConnection for peer ${peerId}; ` +
						'the media path cannot be built on this session (PLAN.md 10)'
				)
			);
			return;
		}

		let channels: PeerChannels;
		try {
			channels = attachChannels(pc, peerId);
		} catch (err) {
			// createDataChannel throws if ids 100/101 are already taken on this pc.
			raise(
				new Error(
					`rtc: could not attach channels to peer ${peerId} on ${session.strategy}: ${
						err instanceof Error ? err.message : String(err)
					}`
				)
			);
			return;
		}

		const link: PeerLink = {
			peerId,
			pc,
			channels,
			candidateType: 'unknown'
		};

		const readCandidate = (): void => {
			const st = pc.iceConnectionState;
			if (st !== 'connected' && st !== 'completed') return;
			void selectedCandidateType(pc).then((t) => {
				if (peers.get(peerId) === entry) link.candidateType = t;
			});
		};
		const onPcState = (): void => {
			const st = pc.connectionState;
			if (st === 'failed' || st === 'closed') drop(peerId);
		};

		const entry: PeerEntry = {
			link,
			session,
			announced: false,
			teardown: () => {
				pc.removeEventListener('iceconnectionstatechange', readCandidate);
				pc.removeEventListener('connectionstatechange', onPcState);
				channels.close();
			}
		};
		peers.set(peerId, entry);

		pc.addEventListener('iceconnectionstatechange', readCandidate);
		pc.addEventListener('connectionstatechange', onPcState);
		channels.onClose(() => drop(peerId));

		// The entry can be dropped or replaced during this await. Every path out
		// re-checks it, because `drop(peerId)` acts on whatever holds the id now.
		try {
			await channels.ready();
		} catch (err) {
			// A stale entry was already torn down, which is why ready() rejected.
			if (peers.get(peerId) !== entry) return;
			drop(peerId);
			raise(err instanceof Error ? err : new Error(String(err)));
			return;
		}
		// The peer may have left, or the network closed, while we were waiting.
		if (peers.get(peerId) !== entry) return;
		if (closed) {
			drop(peerId);
			return;
		}

		readCandidate();
		entry.announced = true;
		for (const cb of [...peerCbs]) cb(link);
	}

	for (const session of sessions) {
		session.onPeerJoin((peerId) => void join(session, peerId));
		// Only the session the link was built on may end it; the peer can be on
		// others too (see DEDUPE).
		session.onPeerLeave((peerId) => {
			if (peers.get(peerId)?.session === session) drop(peerId);
		});
		// Peers already on the session, in case its onPeerJoin did not replay them.
		for (const peerId of session.peers()) void join(session, peerId);
	}

	return {
		onPeer(cb) {
			peerCbs.add(cb);
			for (const e of peers.values()) if (e.announced) cb(e.link);
			return () => peerCbs.delete(cb);
		},

		onPeerGone(cb) {
			goneCbs.add(cb);
			return () => goneCbs.delete(cb);
		},

		links: () => [...peers.values()].filter((e) => e.announced).map((e) => e.link),

		get(peerId) {
			const e = peers.get(peerId);
			return e?.announced ? e.link : undefined;
		},

		broadcastControl(msg: ControlMessage): void {
			for (const e of peers.values()) if (e.announced) e.link.channels.sendControl(msg);
		},

		onError(cb) {
			errCbs.add(cb);
			return () => errCbs.delete(cb);
		},

		close(): void {
			if (closed) return;
			closed = true;
			// No onPeerGone per peer: the consumer is the one closing.
			for (const entry of [...peers.values()]) {
				peers.delete(entry.link.peerId);
				entry.teardown();
			}
			peerCbs.clear();
			goneCbs.clear();
			errCbs.clear();
			// The sessions were handed to us and are not ours to leave.
		}
	};
}
