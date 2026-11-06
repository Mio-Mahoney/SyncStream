/**
 * The rendezvous interface. Everything above it consumes a `RendezvousSession`
 * and knows nothing about trystero or the relays behind it.
 */

export type StrategyName = 'nostr' | 'mqtt' | 'local';

/**
 * Ladder priority. 'local' is absent on purpose: it is the localhost relay for
 * tests (local.ts), used only on an explicit `?s=local`.
 */
export const STRATEGY_ORDER: readonly StrategyName[] = ['nostr', 'mqtt'];

const STRATEGY_NAMES: readonly StrategyName[] = [...STRATEGY_ORDER, 'local'];

export function isStrategyName(x: unknown): x is StrategyName {
	return typeof x === 'string' && (STRATEGY_NAMES as readonly string[]).includes(x);
}

/**
 * How far the connection to one peer has got. `discovered` means the peer's
 * SDP reached us over the relay, whether or not a connection ever opens.
 * `onPeerJoin` cannot show that: it fires only once the connection is up, so a
 * peer that was found and could not be reached looks like an empty room.
 */
export type NegotiationEvent = 'discovered' | 'connected' | 'failed';

export type RendezvousSession = {
	readonly strategy: StrategyName;

	/** The raw connection. `$lib/rtc` puts its own data channels on it. */
	getPeerConnection(peerId: string): RTCPeerConnection | undefined;

	peers(): string[];
	/** Replays peers already connected, so `cb` can fire synchronously during registration. */
	onPeerJoin(cb: (peerId: string) => void): void;
	onPeerLeave(cb: (peerId: string) => void): void;
	/** Returns the unsubscribe. */
	onNegotiation(cb: (e: NegotiationEvent) => void): () => void;
	leave(): Promise<void>;
};

export type JoinOptions = {
	/** Aborts a join that is taking too long, so the ladder can fall through. */
	signal?: AbortSignal;
	/** The room key (codes.ts). Every offer and answer is encrypted under it. */
	secret: string;
};

export type SignalingTransport = {
	readonly name: StrategyName;
	/** False when the strategy lacks configuration it needs; the ladder then skips it. */
	isConfigured(): boolean;
	join(roomId: string, opts?: JoinOptions): Promise<RendezvousSession>;
};
