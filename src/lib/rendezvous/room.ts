/** Room-level rendezvous: the host announces on every strategy, a guest walks the ladder. */

import { generateRoomCode, isValidRoomCode, ROOM_PARAM } from '$lib/rendezvous/codes';
import {
	isStrategyName,
	type RendezvousSession,
	type StrategyName
} from '$lib/rendezvous/transport';
import { strategyLadder } from '$lib/rendezvous/trystero';

/** After one strategy confirms, the rest get this long before the host goes ahead without them. */
export const HOST_GRACE_MS = 2500;

/** Per-strategy budget for a guest: the relay connecting and the first peer appearing. */
export const GUEST_STRATEGY_BUDGET_MS = 10_000;

/**
 * Window for the occupancy probe that callers of `hostRoomChecked` run. It must
 * outlast trystero's warm-up announces (233/533/1333ms) plus relay latency;
 * after those trystero announces every 5.3s. Detection is best-effort.
 */
export const OCCUPANCY_PROBE_MS = 1500;

/**
 * How long a connection gets to open, counted from discovering the peer. It
 * has to be a deadline because without TURN, a NAT that STUN cannot traverse
 * often leaves ICE in `checking` instead of reporting `failed`.
 */
export const PEER_CONNECT_DEADLINE_MS = 15_000;

export const STRATEGY_PARAM = 's';

export class RendezvousError extends Error {
	readonly attempts: readonly string[];

	constructor(message: string, attempts: readonly string[] = []) {
		super(attempts.length > 0 ? `${message} (${attempts.join('; ')})` : message);
		this.name = 'RendezvousError';
		this.attempts = attempts;
	}
}

/** The room was found over the relay, but no direct connection to it opened. */
export class UnreachableError extends RendezvousError {
	readonly cause: UnreachableCause;

	constructor(message: string, cause: UnreachableCause, attempts: readonly string[] = []) {
		super(message, attempts);
		this.name = 'UnreachableError';
		this.cause = cause;
	}
}

/**
 * - `ice-failed`: the connection reported failure. ICE tried every candidate
 *   pair and none worked, which is what a NAT that STUN cannot traverse looks
 *   like. This is the only case to count as "would have needed TURN".
 * - `timeout`: nothing opened inside the deadline. Usually the same thing (a
 *   strict NAT can leave ICE in `checking` forever), but also what a host that
 *   closed its tab after its offer went out looks like.
 */
export type UnreachableCause = 'ice-failed' | 'timeout';

class PeerUnreachable extends Error {
	readonly cause: UnreachableCause;
	constructor(message: string, cause: UnreachableCause) {
		super(message);
		this.cause = cause;
	}
}

export type HostRendezvous = {
	/** Every strategy that confirmed, in priority order. */
	sessions: RendezvousSession[];
	/** The highest-priority strategy that confirmed; the share link carries it. */
	primary: StrategyName;
	code: string;
	leave(): Promise<void>;
};

function errMessage(err: unknown): string {
	return err instanceof Error ? err.message : String(err);
}

/**
 * Leaves a session on a path that has already failed. trystero's `room.leave()`
 * can reject when a peer disconnected underneath it, and that rejection must
 * not replace the real error or stop the ladder.
 */
async function discard(session: RendezvousSession): Promise<void> {
	try {
		await session.leave();
	} catch {
		// Ignored, see above.
	}
}

/** Forwards a caller's abort into `controller`. Returns the unlink. */
function link(controller: AbortController, signal: AbortSignal | undefined): () => void {
	if (!signal) return () => {};
	const onAbort = () => controller.abort(signal.reason);
	if (signal.aborted) onAbort();
	else signal.addEventListener('abort', onAbort, { once: true });
	return () => signal.removeEventListener('abort', onAbort);
}

/**
 * Announces a room on every configured strategy at once and resolves once at
 * least one confirms. `opts.strategy` reorders the ladder; 'local' restricts
 * the announce to the localhost relay (see `strategyLadder`).
 */
async function hostRoom(opts: {
	signal?: AbortSignal;
	code?: string;
	secret: string;
	strategy?: StrategyName;
}): Promise<HostRendezvous> {
	const ladder = strategyLadder(opts.strategy);
	if (ladder.length === 0) {
		throw new RendezvousError('rendezvous: no signaling strategy is configured');
	}

	const code = opts.code ?? generateRoomCode();
	const stragglers = new AbortController();
	const unlink = link(stragglers, opts?.signal);

	let graceTimer: ReturnType<typeof setTimeout> | null = null;
	const startGrace = () => {
		graceTimer ??= setTimeout(
			() => stragglers.abort(new Error(`slower than ${HOST_GRACE_MS}ms after the first strategy`)),
			HOST_GRACE_MS
		);
	};

	let results: PromiseSettledResult<RendezvousSession>[];
	try {
		results = await Promise.allSettled(
			ladder.map((t) =>
				t.join(code, { signal: stragglers.signal, secret: opts.secret }).then((session) => {
					startGrace();
					return session;
				})
			)
		);
	} finally {
		unlink();
		if (graceTimer !== null) clearTimeout(graceTimer);
	}

	// `ladder` is already in priority order, so `sessions` is too.
	const sessions: RendezvousSession[] = [];
	const attempts: string[] = [];
	results.forEach((r, i) => {
		if (r.status === 'fulfilled') sessions.push(r.value);
		else attempts.push(`${ladder[i]!.name}: ${errMessage(r.reason)}`);
	});

	// A caller's abort: leave whatever connected, then rethrow it as itself.
	if (opts.signal?.aborted) {
		await Promise.allSettled(sessions.map((s) => s.leave()));
		opts.signal.throwIfAborted();
	}

	if (sessions.length === 0) {
		throw new RendezvousError(
			`rendezvous: could not announce room ${code} on any strategy`,
			attempts
		);
	}

	const primary = sessions[0]!.strategy;

	return {
		sessions,
		primary,
		code,
		leave: async () => {
			await Promise.allSettled(sessions.map((s) => s.leave()));
		}
	};
}

/**
 * `hostRoom` plus an occupancy check. No server can detect a code collision,
 * so the caller's `isOccupied` answers whether a peer in the live room announced
 * itself as host (the hello handshake is the caller's). True leaves the room and
 * retries with a fresh code; a throw leaves the room and propagates unchanged.
 */
export async function hostRoomChecked(
	isOccupied: (r: HostRendezvous) => Promise<boolean>,
	maxAttempts = 3,
	opts: { signal?: AbortSignal; code?: string; secret: string; strategy?: StrategyName }
): Promise<HostRendezvous> {
	const tried: string[] = [];

	for (let attempt = 0; attempt < maxAttempts; attempt++) {
		opts.signal?.throwIfAborted();
		// Only the first attempt uses the caller's code; after a collision it is
		// known to be taken. The strategy and key carry over.
		const rendezvous = await hostRoom(
			attempt === 0 ? opts : { signal: opts.signal, secret: opts.secret, strategy: opts.strategy }
		);

		let occupied: boolean;
		try {
			occupied = await isOccupied(rendezvous);
		} catch (err) {
			await rendezvous.leave();
			throw err;
		}

		if (!occupied) return rendezvous;
		tried.push(rendezvous.code);
		await rendezvous.leave();
	}

	throw new RendezvousError(
		`rendezvous: ${maxAttempts} generated room codes were all already occupied`,
		tried
	);
}

/**
 * Resolves once `session` has a connected peer. Rejects with a plain Error
 * when nobody answers within `ms` (the ladder moves on) and with
 * `PeerUnreachable` when a peer answered and could not be connected to.
 */
function awaitFirstPeer(
	session: RendezvousSession,
	ms: number,
	signal?: AbortSignal
): Promise<void> {
	return new Promise((resolve, reject) => {
		let settled = false;
		// Connections to found peers that have neither opened nor failed yet.
		let negotiating = 0;
		// Connections that opened and are waiting on the handshake above ICE.
		let opened = 0;
		let found = false;
		// Assigned below: subscribing replays past events, which can settle the
		// promise before the subscription returns.
		let offNegotiation: () => void = () => {};
		const finish = (f: () => void) => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			signal?.removeEventListener('abort', onAbort);
			offNegotiation();
			f();
		};
		const onAbort = () => finish(() => reject(signal?.reason));
		let timer = setTimeout(
			() => finish(() => reject(new Error(`no host answered within ${ms}ms`))),
			ms
		);

		if (signal?.aborted) {
			finish(() => reject(signal.reason));
			return;
		}
		signal?.addEventListener('abort', onAbort, { once: true });
		// Replays peers already present. Must be subscribed before onNegotiation:
		// a peer that is connected outranks one that could not be.
		session.onPeerJoin(() => finish(resolve));

		const off = session.onNegotiation((e) => {
			if (e === 'discovered') {
				negotiating++;
				if (found) return;
				found = true;
				// Someone is there: the connect deadline replaces the budget.
				clearTimeout(timer);
				timer = setTimeout(
					() =>
						finish(() =>
							reject(
								new PeerUnreachable(
									`found the room, but no connection opened within ${PEER_CONNECT_DEADLINE_MS}ms`,
									'timeout'
								)
							)
						),
					PEER_CONNECT_DEADLINE_MS
				);
				return;
			}
			negotiating--;
			if (e === 'connected') opened++;
			// Only once every connection in progress has failed and none opened:
			// one unreachable guest says nothing about the other peers.
			if (e === 'failed' && negotiating <= 0 && opened === 0) {
				finish(() =>
					reject(
						new PeerUnreachable('found the room, but the connection to it failed', 'ice-failed')
					)
				);
			}
		});
		if (settled) off();
		else offNegotiation = off;
	});
}

/**
 * Joins an existing room: `preferred` (the link's strategy) first, then down
 * the ladder. A strategy succeeds only once a peer is visible on it. Relay
 * liveness alone would always succeed on the first strategy and never fall
 * through to the one the host is on.
 *
 * Throws `UnreachableError` when a strategy finds the room and cannot connect
 * to it, and plain `RendezvousError` when no strategy finds anyone.
 */
export async function joinRoomByCode(
	code: string,
	secret: string,
	preferred?: StrategyName,
	opts?: { signal?: AbortSignal }
): Promise<RendezvousSession> {
	if (!isValidRoomCode(code)) {
		throw new RendezvousError(`rendezvous: "${code}" is not a valid room code`);
	}

	const ladder = strategyLadder(preferred);
	if (ladder.length === 0) {
		throw new RendezvousError('rendezvous: no signaling strategy is configured');
	}

	const attempts: string[] = [];

	for (const transport of ladder) {
		opts?.signal?.throwIfAborted();

		// One budget per strategy: the relay connect, then the rest for the host.
		const deadline = Date.now() + GUEST_STRATEGY_BUDGET_MS;
		const budget = new AbortController();
		const unlink = link(budget, opts?.signal);
		const timer = setTimeout(
			() => budget.abort(new Error(`relay did not connect within ${GUEST_STRATEGY_BUDGET_MS}ms`)),
			GUEST_STRATEGY_BUDGET_MS
		);

		let session: RendezvousSession | null = null;
		try {
			session = await transport.join(code, { signal: budget.signal, secret });
			clearTimeout(timer);
			await awaitFirstPeer(session, Math.max(0, deadline - Date.now()), opts?.signal);
			return session;
		} catch (err) {
			if (session) await discard(session);
			// A caller's abort stops the ladder.
			opts?.signal?.throwIfAborted();
			attempts.push(`${transport.name}: ${errMessage(err)}`);
			// So does an unreachable peer: that path is the same on every relay.
			if (err instanceof PeerUnreachable) {
				throw new UnreachableError(
					`rendezvous: room ${code} was found but could not be connected to`,
					err.cause,
					attempts
				);
			}
		} finally {
			clearTimeout(timer);
			unlink();
		}
	}

	throw new RendezvousError(
		`rendezvous: room ${code} was not reachable on any strategy tried`,
		attempts
	);
}

/** Marks an address as the host's own. Never part of a link that is shared. */
export const CREATE_PARAM = 'create';

/**
 * The query that makes the app's root a room's address: `/?room=ABC123&s=nostr`,
 * with `create=1` on the host's. Every address the app mints goes through this,
 * so a room has one address shape, the one a static host answers with a 200.
 * The key is never here: it rides in the fragment (`roomHash`).
 */
export function roomQuery(
	code: string,
	opts: { strategy?: StrategyName; create?: boolean } = {}
): string {
	const params = new URLSearchParams({ [ROOM_PARAM]: code });
	if (opts.create) params.set(CREATE_PARAM, '1');
	if (opts.strategy) params.set(STRATEGY_PARAM, opts.strategy);
	return `?${params.toString()}`;
}

/** The share link's query, e.g. `?room=K7M4PQ&s=nostr`. */
export function shareLinkQuery(code: string, primary: StrategyName): string {
	return roomQuery(code, { strategy: primary });
}

export function strategyFromParams(params: URLSearchParams): StrategyName | undefined {
	const s = params.get(STRATEGY_PARAM);
	return isStrategyName(s) ? s : undefined;
}

/**
 * The strategy a pasted invite link names. Pasting the link into the join box
 * is a second way of opening it, so it has to try the host's strategy first the
 * way opening it does, rather than walk the whole ladder.
 */
export function strategyFromLink(link: string): StrategyName | undefined {
	const query = /\?([^#]*)/.exec(link)?.[1];
	return query ? strategyFromParams(new URLSearchParams(query)) : undefined;
}
