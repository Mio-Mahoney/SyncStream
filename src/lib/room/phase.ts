/**
 * - `searching`, `found`, `rejected`: a guest's waits, in the order they arrive.
 * - `hostless`: rendezvous found people, none of them the host. The search carries on.
 * - `failed`, `unreachable`: the ladder ended with nobody, or with someone it
 *   could not connect to.
 * - `ended`: the host left.
 * - `invalid`, `nokey`, `insecure`: nothing was ever attempted.
 * - `opening`, `unopened`: the host's own wait, and its failure.
 */
export type Phase =
	| 'searching'
	| 'found'
	| 'failed'
	| 'unreachable'
	| 'hostless'
	| 'ended'
	| 'invalid'
	| 'nokey'
	| 'insecure'
	| 'rejected'
	| 'opening'
	| 'unopened';

export type RoomSignals = {
	isHost: boolean;
	badCode: boolean;
	/** Not a secure context: the browser withholds the crypto rendezvous needs. */
	insecure: boolean;
	noKey: boolean;
	/** The host's room is announced. */
	opened: boolean;
	/** A hard error has its own banner, so it gets no phase. */
	error: boolean;
	rendezvous: 'pending' | 'failed' | 'unreachable';
	roomOver: boolean;
	/** A film is loaded on this page. */
	ready: boolean;
	/** The host's file was rejected and no film has superseded it. */
	rejected: boolean;
	hostFound: boolean;
	hostless: boolean;
};

/** Which wait a room page is in, or null. The order of the checks is the precedence. */
export function roomPhase(s: RoomSignals): Phase | null {
	// Dead ends for either role: nothing was attempted and nothing can be retried.
	if (s.badCode) return 'invalid';
	if (s.insecure) return 'insecure';
	if (s.noKey) return 'nokey';
	// A failed announce, ahead of the error and host checks.
	if (s.isHost && s.rendezvous !== 'pending') return 'unopened';
	if (s.error) return null;
	// The host's remaining waits are the invite panel's and the picker's.
	if (s.isHost) return s.opened ? null : 'opening';
	if (s.rendezvous === 'unreachable') return 'unreachable';
	if (s.rendezvous === 'failed') return 'failed';
	// Outranks `ready`, since the host can also leave mid-film.
	if (s.roomOver) return 'ended';
	if (s.ready) return null;
	// Below `ready`: a rejection must never replace a film that is playing.
	if (s.rejected) return 'rejected';
	if (s.hostFound) return 'found';
	return s.hostless ? 'hostless' : 'searching';
}
