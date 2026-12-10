/**
 * The host half of a room.
 *
 * The host is the origin for its own file, the authority for playback state,
 * and the tracker for the Phase 5 mesh. It is also a participant, which is the
 * constraint that shapes everything here: nothing on this path may jank the
 * host's own playback (PLAN.md 4.5).
 */

import { resolve } from '$app/paths';
import { filmTitle } from '$lib/film';
import { fallbackName, remoteName } from '$lib/identity';
import { fileBytes } from '$lib/media/bytes';
import { fileFeed, type Feed } from '$lib/media/feed';
import { hlsFeed } from '$lib/media/hls-source';
import { createOrigin } from '$lib/media/origin';
import { openRemote, type Link, type RemoteSource } from '$lib/media/remote';
import {
	chooseSoundtrack,
	configureHostPlayer,
	createPlayer,
	describePlaybackError,
	onSoundtracksChanged,
	soundtrackChoices,
	type SoundtrackChoice
} from '$lib/media/shaka/config';
import {
	registerSyncStreamScheme,
	rememberFailuresWhile,
	unregisterSyncStreamScheme
} from '$lib/media/shaka/scheme';
import { probeFault, type Origin, type ProbeResult } from '$lib/media/types';
import { createMesh, type Mesh } from '$lib/mesh/mesh';
import {
	FaultError,
	INIT_SEGMENT,
	faultOf,
	isFault,
	packMpd,
	type ControlMessage,
	type Fault,
	type Intent,
	type Track
} from '$lib/protocol/control';
import { roomHash } from '$lib/rendezvous/codes';
import { hostRoomChecked, shareLinkQuery, type HostRendezvous } from '$lib/rendezvous/room';
import type { StrategyName } from '$lib/rendezvous/transport';
import { createPeerNetwork, type PeerLink, type PeerNetwork } from '$lib/rtc/connection';
import { removePeer, stats, updatePeer } from '$lib/stats.svelte';
import { nowMs } from '$lib/sync/clock';
import { HostState, ReadinessBarrier, type BlockedPeer } from '$lib/sync/state';
import { OCCUPANCY_PROBE_MS } from '$lib/rendezvous/room';
import type shaka from 'shaka-player/dist/shaka-player.compiled.js';

export type HostRoom = {
	readonly code: string;
	readonly shareUrl: string;
	/**
	 * Put a film on. Rejects with a `FaultError` when the file cannot be served,
	 * and in that case changes nothing: a film already playing keeps playing, on
	 * every screen, and every screen is told why the switch did not happen.
	 */
	setFile(file: File): Promise<ProbeResult>;
	/**
	 * Put a film on from a link (media/remote.ts), relayed: we read it, the room
	 * is served by us, and no guest is ever given the address. The same promise
	 * as `setFile`, and the same refusal - a link that cannot be read changes
	 * nothing and every screen is told why.
	 */
	setLink(link: Link): Promise<ProbeResult>;
	/** Switch our own soundtrack, by the label `onSoundtracks` gave it. */
	selectSoundtrack(label: string): void;
	/**
	 * Say who is hosting. `name` was only ever a fallback ("Host"), and the room
	 * is where it gets replaced - see identity.ts for why it is not asked for on
	 * the way in.
	 */
	setName(name: string): void;
	/**
	 * Our own play/pause/seek. Through here rather than straight into `state`,
	 * because a room that stops has to be able to say who stopped it - and this
	 * is the same funnel a guest's `intent` lands in, so both answers come out
	 * the same way.
	 */
	intent(action: Intent['action'], mediaTime: number): void;
	readonly state: HostState;
	readonly barrier: ReadinessBarrier;
	close(): void;
};

export type HostRoomOptions = {
	video: HTMLMediaElement;
	/** What to call ourselves until `setName` says otherwise. */
	name: string;
	origin: string;
	/**
	 * The code already in the room URL. We announce exactly this, so the code on
	 * screen is the code guests can join. If it collides with a live room we
	 * regenerate, and `HostRoom.code` is then the truth -- the caller must
	 * follow it.
	 */
	code: string;
	/** The room's key (codes.ts), which only the invite link carries. */
	secret: string;
	/**
	 * The `?s=` strategy from the room URL, if it carried one. 'local' pins the
	 * announce to the localhost relay (the hermetic test path); anything else
	 * just reorders the public ladder.
	 */
	strategy?: StrategyName;
	/**
	 * A film is on, and `video` has been pointed at it: off disk when the file
	 * plays as it is, through our own origin when it has to be converted.
	 */
	onSource: (o: { title: string }) => void;
	onError: (err: Error) => void;
	/**
	 * A second film could not be built, and the first is still on. The host's
	 * own picker shows the fault; this is so the page can also note it beside
	 * the film that stayed.
	 */
	onSwitchFailed: (title: string, fault: Fault) => void;
	/**
	 * The link the film on is being read through has stopped giving us bytes,
	 * or (null) has started again. The room has been told; this is our own copy.
	 */
	onSourceFault: (fault: Fault | null) => void;
	/**
	 * A guest's player could not load the film at all (`CannotPlay`), by name,
	 * with what its browser said - or null once that guest is playing again.
	 * The barrier has already let go of them; this is so the host can see why
	 * one friend is not watching.
	 */
	onCannotPlay: (guest: { peerId: string; name: string }, fault: Fault | null) => void;
	onGuests: (guests: { peerId: string; name: string }[]) => void;
	onWaiting: (on: string[]) => void;
	/** Who stopped the film, by name, and whether that was us. Null once it runs again. */
	onPaused: (by: string | null, you: boolean) => void;
	/**
	 * The soundtracks we can switch between, and which is on. Empty while a
	 * film plays straight off disk, which only happens with one to play.
	 */
	onSoundtracks: (choices: SoundtrackChoice[]) => void;
	signal?: AbortSignal;
};

/** Resolves after `ms`, or rejects at once if `signal` fires first. */
const sleep = (ms: number, signal?: AbortSignal) =>
	new Promise<void>((resolve, reject) => {
		if (signal?.aborted) return reject(signal.reason);
		const timer = setTimeout(() => {
			signal?.removeEventListener('abort', onAbort);
			resolve();
		}, ms);
		const onAbort = () => {
			clearTimeout(timer);
			reject(signal?.reason);
		};
		signal?.addEventListener('abort', onAbort, { once: true });
	});

/**
 * Segment requests one guest may have open at once before the rest are
 * refused. Shaka keeps a handful in flight (video and audio, plus a retry) and
 * the prefetcher adds one, so an honest guest never reaches this; a page
 * holding the invite link and firing requests without awaiting replies would
 * otherwise have the host read, encode and hold a send buffer for every one.
 */
const MAX_IN_FLIGHT_PER_GUEST = 8;

/**
 * One link as the occupancy probe left it: the listener it is still holding,
 * and everything that listener heard.
 */
type ProbedLink = { off: () => void; held: ControlMessage[] };

/** A peer cannot make the probe buffer without bound; channel.ts caps its own the same way. */
const PROBE_HELD_MAX = 64;

export async function startHostRoom(opts: HostRoomOptions): Promise<HostRoom> {
	let network: PeerNetwork | null = null;
	/**
	 * What the probe heard on the network it handed over, for the room to hear
	 * again. A guest that connects inside the probe's window says its one hello
	 * to the probe's listener, and channel.ts only replays early messages to a
	 * link's *first* subscriber - so a probe that simply let go would leave that
	 * guest connected and unknown: absent from the roster, from presence, and
	 * from the host's own screen, until someone else happened to join.
	 *
	 * The probe's listeners stay attached until the room's own are (see
	 * `net.onPeer` below), because the gap between the two is asynchronous and a
	 * link with no listener at all drops what it receives.
	 */
	let probed = new Map<string, ProbedLink>();
	let offProbe: () => void = () => {};

	/**
	 * Mutable, and read at send time rather than captured: every guest already in
	 * the room when the host names themselves has to learn the new name, and the
	 * ones who arrive after it must be told the new one on their hello.
	 */
	let name = opts.name;

	/**
	 * PLAN.md 4.7's occupancy check. Codes are client-generated with no server
	 * to check collisions, so the only honest test is to knock: announce as a
	 * host and see whether a rival host answers. Rendezvous owns the retry
	 * policy; the hello handshake is ours, which is why it is a predicate.
	 */
	const rendezvous: HostRendezvous = await hostRoomChecked(
		async (r) => {
			const probe = createPeerNetwork(r.sessions);
			const seen = new Map<string, ProbedLink>();
			let occupied = false;
			const off = probe.onPeer((link) => {
				const held: ControlMessage[] = [];
				const offControl = link.channels.onControl((msg) => {
					if (msg.t === 'hello' && msg.role === 'host') occupied = true;
					if (held.length < PROBE_HELD_MAX) held.push(msg);
				});
				seen.set(link.peerId, { off: offControl, held });
				link.channels.sendControl({ t: 'hello', role: 'host', name });
			});
			// Abort-aware, and re-checked after: the page unmounting during this
			// window used to leave a fully built, announcing room behind with no
			// handle anyone could close it with.
			try {
				await sleep(OCCUPANCY_PROBE_MS, opts.signal);
			} catch (err) {
				probe.close();
				throw err;
			}
			if (occupied) {
				probe.close();
				return true;
			}
			network = probe;
			probed = seen;
			offProbe = off;
			return false;
		},
		3,
		{ signal: opts.signal, code: opts.code, secret: opts.secret, strategy: opts.strategy }
	);

	const net = network as unknown as PeerNetwork;
	stats.role = 'host';
	stats.room = rendezvous.code;
	stats.strategy = rendezvous.primary;

	let origin: Origin | null = null;
	/** The link the film on is read through. Null for a file off our own disk. */
	let remote: RemoteSource | null = null;
	/**
	 * Why that link is not giving us bytes right now, or null. Kept so a guest
	 * who walks in on a film that has run dry is told what everyone else was.
	 */
	let sourceFault: Fault | null = null;
	let objectUrl: string | null = null;
	/** Our own player for a tier-2 film. Null while a file plays straight off disk. */
	let player: shaka.Player | null = null;
	/** The origin's manifest as `ready` carries it (`packMpd`), made with the origin. */
	let mpdGz = '';
	let closed = false;
	/**
	 * The film's name, kept beside the origin it belongs to and read at send time
	 * so a guest who arrives mid-film is told what it is, exactly like one who was
	 * here when it went on. See film.ts.
	 */
	let title = '';
	/** The film's id (`Ready.film`). Empty until the first file is on. */
	let film = '';
	/** When the current film went on, for the serve trace's offsets. */
	let filmStartedAt = 0;
	const guestNames = new Map<string, string>();
	/** Guests whose player refused the current film, so a status from them is news. */
	const cannotPlay = new Set<string>();
	/** Latest rung per guest, off `status` - what meshPlan's `rungs` is built from. */
	const guestRungs = new Map<string, number | null>();

	const mesh: Mesh = createMesh({
		network: net,
		// We are the origin. There is no upstream to fall back to.
		hostPeerId: null,
		film,
		fetchFromHost: async (repId, track, segIdx) => {
			if (!origin) throw new Error('host: no file selected yet');
			return segIdx === INIT_SEGMENT
				? origin.getInit(repId, track)
				: origin.getSegment(repId, track, segIdx);
		}
	});

	const state = new HostState(opts.video, (s) => net.broadcastControl(s));

	/**
	 * Per link, not broadcast. The barrier's whole purpose is to make a stalling
	 * guest visible, and the guest it names is the one person the broadcast
	 * cannot reach: they are never told which "Guest 412" is them, so the room's
	 * one explanation for why their film froze reads as news about a stranger.
	 * Each guest is told about the others by name, and about itself as "you".
	 */
	const sendWaiting = (link: PeerLink, blocked: readonly BlockedPeer[]) => {
		link.channels.sendControl({
			t: 'waiting',
			on: blocked.filter((b) => b.peerId !== link.peerId).map((b) => b.name),
			you: blocked.some((b) => b.peerId === link.peerId)
		});
	};

	const announceWaiting = (blocked: readonly BlockedPeer[]) => {
		for (const link of net.links()) sendWaiting(link, blocked);
		// The host is not a guest, so nothing here is ever about them.
		opts.onWaiting(blocked.map((b) => b.name));
	};

	const barrier = new ReadinessBarrier({
		onPause: (blocked) => {
			state.pause();
			announceWaiting(blocked);
		},
		onResume: () => {
			state.resume();
			announceWaiting([]);
		}
	});

	/**
	 * Whoever last paused the film on purpose. `peerId: null` means us, and no box
	 * at all means nothing deliberate stopped it.
	 *
	 * Both identities, for the reason `BlockedPeer` carries both: the id is what
	 * decides who to say the sentence to, and it is also what keeps the name fresh
	 * - names change (`rename`), and a room still saying "Guest 412 paused the
	 * film" about someone who has since introduced themselves as Bob is naming a
	 * stranger. `name` is the reading at the moment they paused, which is what the
	 * lookup falls back to once they leave: the film is still stopped, they are
	 * still why, and dropping the sentence when its subject walks out would put
	 * the room back where it started - halted, with no account of it anywhere.
	 */
	let pausedBy: { peerId: string | null; name: string } | null = null;

	const pauserName = (): string | null =>
		pausedBy === null
			? null
			: pausedBy.peerId === null
				? name
				: (guestNames.get(pausedBy.peerId) ?? pausedBy.name);

	/**
	 * Per link, like `waiting` and for the same reason: the person who cannot be
	 * told "Bob paused the film" is Bob. They pressed pause a moment ago and know
	 * exactly why the film stopped; the sentence is for everyone else.
	 */
	const announcePause = () => {
		const by = pauserName();
		for (const link of net.links()) {
			link.channels.sendControl({
				t: 'paused',
				by,
				you: pausedBy !== null && pausedBy.peerId === link.peerId
			});
		}
		opts.onPaused(by, pausedBy !== null && pausedBy.peerId === null);
	};

	/**
	 * Every deliberate play, pause and seek in the room, ours included, so there
	 * is one place that knows who asked. The barrier's brake deliberately does not
	 * come through here: it has its own banner, and it is not a person.
	 */
	const applyIntentFrom = (peerId: string | null, i: Intent) => {
		if (i.action === 'pause')
			pausedBy = { peerId, name: peerId === null ? name : (guestNames.get(peerId) ?? '') };
		else if (i.action === 'play') {
			pausedBy = null;
			// Somebody chose to play through the barrier's hold. The film is about
			// to run, so "Waiting for Sam to catch up" has stopped being true, and
			// the barrier will not say so itself: it only speaks when the list of
			// who is behind changes, and nobody caught up.
			if (barrier.override()) announceWaiting([]);
		}
		// A seek leaves it alone: it does not stop or start the film, so whoever
		// stopped it still stopped it. It does end a played-through barrier hold.
		else barrier.rearm();
		state.applyIntent(i);
		if (i.action !== 'seek') announcePause();
	};

	const announceGuests = () => {
		opts.onGuests([...guestNames].map(([peerId, name]) => ({ peerId, name })));
		announceRoster();
		// A rename changes the answer to "who paused this", and the roster is
		// exactly when the room re-states who its people are.
		announcePause();
		announceMeshPlan();
	};

	/**
	 * Deal each guest its prefetch stripe (`meshPlan` in protocol/control): the
	 * fetch diversity that escapes PLAN.md 11's 720p equilibrium. Slots follow
	 * guestNames' insertion order - join order, which renames do not disturb -
	 * so a join or leave reshuffles as few stripes as possible. Re-dealt
	 * wholesale on every roster change and rung change rather than delta'd: it
	 * is a few bytes per guest, an idempotent restatement cannot drift from the
	 * truth, and the signature check keeps the steady state silent.
	 */
	let meshPlanSig = '';
	const announceMeshPlan = () => {
		const order = [...guestNames.keys()];
		const rungs = [
			...new Set([...guestRungs.values()].filter((r): r is number => r !== null))
		].sort((a, b) => a - b);
		const sig = `${order.join(' ')}|${rungs.join(' ')}`;
		if (sig === meshPlanSig) return;
		meshPlanSig = sig;
		for (const link of net.links()) {
			const slot = order.indexOf(link.peerId);
			if (slot < 0) continue; // no hello yet: not a guest until it says so
			link.channels.sendControl({ t: 'meshPlan', slot, of: order.length, rungs });
		}
	};

	/**
	 * Tell each guest who they are watching with. Ours is the only complete view
	 * of the room - a guest sees only the peers the mesh happened to link it to -
	 * so this cannot be left for them to work out (see `Roster` in
	 * protocol/control).
	 *
	 * Tailored per link: the recipient is dropped from their own copy, since a
	 * guest is never told which display name is theirs and would read it as one
	 * more stranger in the room.
	 */
	const announceRoster = () => {
		for (const link of net.links()) {
			link.channels.sendControl({
				t: 'roster',
				host: name,
				guests: [...guestNames].filter(([id]) => id !== link.peerId).map(([, n]) => n)
			});
		}
	};

	const sendReady = (link: PeerLink) => {
		if (!origin) return;
		link.channels.sendControl({
			t: 'ready',
			mpdGz,
			duration: origin.durationSec,
			title,
			film,
			segments: origin.segments,
			rungs: origin.availableRungs()
		});
		if (sourceFault) link.channels.sendControl({ t: 'sourceFault', film, fault: sourceFault });
		link.channels.sendControl(state.snapshot());
		// The state above may well be a paused one. A guest who arrives to a film
		// that is stopped needs the reason as much as the people who watched it
		// stop - more, since they never saw it running.
		link.channels.sendControl({
			t: 'paused',
			by: pauserName(),
			you: pausedBy !== null && pausedBy.peerId === link.peerId
		});
		// And the other reason a film sits still. The barrier only ever speaks on
		// a transition, and an arrival is not one: it re-fires when the blocked
		// list changes, and a healthy guest joining does not change who is behind.
		// Without this a guest walking into a stalled room reads nothing at all -
		// the one screen with no account of a frozen film is the newest one, which
		// has the least idea why.
		sendWaiting(link, barrier.waitingOn);
	};

	/** Requests being read, encoded or sent right now, across every link. */
	let serving = 0;
	/**
	 * What each link has in flight, by its reqId, so a `segCancel` or a
	 * departure can release the encode job behind it and the per-guest cap
	 * has something to count.
	 */
	const inFlight = new Map<string, Map<number, { repId: number; track: Track; segIdx: number }>>();

	const inFlightOf = (peerId: string) => {
		let m = inFlight.get(peerId);
		if (!m) {
			m = new Map();
			inFlight.set(peerId, m);
		}
		return m;
	};

	/**
	 * Whether a request names a segment this origin has. Everything in it came
	 * off a peer's wire untrusted: `focus` and the lookahead would otherwise
	 * queue encodes for a segIdx past the film, and a `track` that is not one
	 * would throw inside the origin.
	 */
	const validRequest = (o: Origin, repId: number, track: Track, segIdx: number): boolean => {
		if (track !== 'video' && track !== 'audio') return false;
		if (!Number.isInteger(repId) || !Number.isInteger(segIdx)) return false;
		const count = o.segmentCount(repId, track);
		if (segIdx === INIT_SEGMENT) return count > 0;
		return segIdx >= 0 && segIdx < count;
	};

	const serveSegment = async (link: PeerLink, msg: Extract<ControlMessage, { t: 'segReq' }>) => {
		const { reqId, repId, track, segIdx } = msg;
		const refuse = (reason: string) => link.channels.sendControl({ t: 'segErr', reqId, reason });
		const o = origin;
		if (!o) return refuse('the host has not picked a file yet');
		// A request for a film that is no longer on. Its key names the new
		// film's bytes now, and answering would hand this guest the wrong ones.
		if (msg.film !== film) return refuse('that film is no longer playing');
		if (!validRequest(o, repId, track, segIdx)) return refuse('no such segment');
		const mine = inFlightOf(link.peerId);
		if (mine.size >= MAX_IN_FLIGHT_PER_GUEST) return refuse('too many requests in flight');

		mine.set(reqId, { repId, track, segIdx });
		stats.segmentQueue = ++serving;
		const started = performance.now();
		try {
			const bytes =
				segIdx === INIT_SEGMENT
					? await o.getInit(repId, track)
					: await o.getSegment(repId, track, segIdx);
			const produced = performance.now();
			await link.channels.sendSegment(reqId, bytes);
			// The first few segments served for a film, as a trace: what, how big,
			// how long to produce and how long to send. The host's share of a
			// guest's first frame, when it needs explaining.
			if (stats.fetchTrace.length < 10) {
				stats.fetchTrace.push(
					`${repId}/${track}/${segIdx} ${(bytes.byteLength / 1e6).toFixed(2)}MB produce ${Math.round(produced - started)}ms send ${Math.round(performance.now() - produced)}ms @+${Math.round(started - filmStartedAt)}`
				);
			}
		} catch (err) {
			// The guest cancelled it (a seek away). It is no longer waiting on a
			// reply, so there is nobody to send an error to.
			if ((err as Error).name === 'AbortError') return;
			refuse((err as Error).message);
		} finally {
			stats.segmentQueue = --serving;
			if (mine.delete(reqId) && segIdx !== INIT_SEGMENT) o.release(repId, track, segIdx);
		}
	};

	/** The guest no longer wants `reqId`: stop the send and let go of the encode. */
	const releaseRequest = (link: PeerLink, reqId: number) => {
		link.channels.cancelOutbound(reqId);
		const mine = inFlight.get(link.peerId);
		const req = mine?.get(reqId);
		if (!mine || !req) return;
		mine.delete(reqId);
		if (req.segIdx !== INIT_SEGMENT) origin?.release(req.repId, req.track, req.segIdx);
	};

	/**
	 * Every name a guest tells us about itself, through one gate, because all
	 * three ways it can arrive land somewhere the whole room reads. `remoteName`
	 * says why the wire cannot be taken at its word; the fallback here is what
	 * makes rejecting a name safe - the guest keeps the name they already had,
	 * and a guest whose very first word is junk still gets one.
	 */
	const nameFrom = (peerId: string, raw: unknown): string =>
		remoteName(raw, guestNames.get(peerId) ?? fallbackName('guest'));

	/**
	 * Peers whose hello has reached us, so the answer below happens once per
	 * link. Not `guestNames`, which a later `status` also writes: this set is
	 * about the handshake, and it must stay true to it.
	 */
	const helloSeen = new Set<string>();

	const onControl = (link: PeerLink, msg: ControlMessage) => {
		switch (msg.t) {
			case 'hello': {
				// The first hello from a peer is answered with ours. The channels
				// are negotiated (channel.ts): they open the moment SCTP is up,
				// whether or not the remote has created its half, and anything
				// sent into that gap is silently discarded -- so the hello sent
				// from onPeer can be lost to a guest that attached a beat later,
				// leaving that guest connected, receiving every broadcast, and
				// discarding all of it for want of knowing which link is the
				// host's. Both directions cannot lose the hello (each side sends
				// only after attaching its own channels), so answering the one
				// that survived repairs every case. Guarded to the first, so the
				// two answers terminate instead of ping-ponging.
				const first = !helloSeen.has(link.peerId);
				helloSeen.add(link.peerId);
				if (first) link.channels.sendControl({ t: 'hello', role: 'host', name });
				const guestName = nameFrom(link.peerId, msg.name);
				guestNames.set(link.peerId, guestName);
				updatePeer(link.peerId, { name: guestName, role: msg.role });
				announceGuests();
				sendReady(link);
				break;
			}

			// A guest has said who it is, replacing the fallback it arrived under.
			// Every name in the room is ours to hold and ours to state, so this
			// lands in the same place its hello did and re-states the roster from
			// there - which is what carries the new name to the other guests.
			case 'rename': {
				const guestName = nameFrom(link.peerId, msg.name);
				guestNames.set(link.peerId, guestName);
				updatePeer(link.peerId, { name: guestName });
				// The pause box holds a name as well as an id, and it is the name
				// that outlives the peer: `pauserName` falls back to it the moment
				// they leave. Renaming without refreshing it here is what leaves the
				// room announcing a pause under a name its subject never used - the
				// exact staleness the id is carried to prevent.
				if (pausedBy?.peerId === link.peerId) pausedBy.name = guestName;
				announceGuests();
				break;
			}

			case 'segReq':
				void serveSegment(link, msg);
				break;

			case 'segCancel':
				// A seek abandons everything in flight (PLAN.md Phase 2). Our uplink
				// is the room's one constrained resource, and finishing those sends
				// would spend it ahead of the segment the guest is now waiting on -
				// and so would the encoder, on a rung segment nobody will play.
				releaseRequest(link, msg.reqId);
				break;

			case 'ping':
				// nowMs(), like every other timestamp on the wire (clock.ts): the
				// guest applies this offset to `atHostClock`, which is minted from
				// the same clock, and a wall-clock reading here would fold the
				// host's wall-minus-monotonic drift into every guest's playhead.
				link.channels.sendControl({ t: 'pong', t0: msg.t0, t1: nowMs() });
				break;

			case 'intent':
				// PLAN.md 4.9: guests send intent, the host decides and broadcasts.
				applyIntentFrom(link.peerId, msg);
				break;

			case 'status': {
				/** Missing or malformed flags must not exempt a guest from readiness. */
				const atEnd = msg.atEnd === true;
				// Through the same gate as the other two: this name reaches the
				// barrier, and "Waiting for X to catch up" is the one sentence in the
				// room that a stalled guest's own status message gets to write.
				const guestName = nameFrom(link.peerId, msg.name);
				guestNames.set(link.peerId, guestName);
				// A guest whose player had refused the film is reporting a buffer
				// again: it loaded after all (a later film, a retry), and the note
				// about it comes down.
				if (cannotPlay.delete(link.peerId)) {
					updatePeer(link.peerId, { cannotPlay: false });
					opts.onCannotPlay({ peerId: link.peerId, name: guestName }, null);
				}
				updatePeer(link.peerId, {
					bufferedAhead: msg.bufferedAhead,
					atEnd,
					rung: msg.rung,
					throughputBps: msg.throughput,
					// Re-read each tick: the type is resolved asynchronously after the
					// link is announced (connection.ts), so the value copied at
					// announcement is usually still 'unknown'.
					candidateType: link.candidateType
				});
				barrier.report(link.peerId, guestName, msg.bufferedAhead, atEnd);
				// A rung change changes what the mesh plan asks owners to cover.
				// Unconditional: announceMeshPlan's signature check makes the
				// steady state free.
				guestRungs.set(link.peerId, typeof msg.rung === 'number' ? msg.rung : null);
				announceMeshPlan();
				break;
			}

			case 'have':
				mesh.handleHave(link.peerId, msg.film, msg.keys);
				break;

			case 'sourcesReq':
				link.channels.sendControl({
					t: 'sourcesRes',
					reqId: msg.reqId,
					sources: mesh.sources(msg.film, msg.keys)
				});
				break;

			case 'cannotPlay': {
				// This guest's player refused the film. It will send no status, so
				// the barrier must let go of it now rather than hold the room for a
				// buffer that will never fill - and the host is told what its browser
				// said, by name, because "Waiting for Sam" was the only account of it.
				if (msg.film !== film || !isFault(msg.fault)) break;
				cannotPlay.add(link.peerId);
				barrier.remove(link.peerId);
				updatePeer(link.peerId, { cannotPlay: true, bufferedAhead: 0, rung: null });
				opts.onCannotPlay(
					{ peerId: link.peerId, name: guestNames.get(link.peerId) ?? fallbackName('guest') },
					msg.fault
				);
				break;
			}

			default:
				// A guest sending us `state` would be a guest trying to command the
				// room. PLAN.md 4.9 says that never happens; ignoring it is what
				// makes that true rather than aspirational.
				break;
		}
	};

	net.onPeer((link) => {
		updatePeer(link.peerId, { role: 'guest', candidateType: link.candidateType });
		link.channels.onControl((msg) => onControl(link, msg));
		// Ours is attached, so the probe's can go without the link ever being
		// unheard. What it held is replayed last, behind our own hello, exactly
		// as if the guest had said it a moment later than it did.
		const early = probed.get(link.peerId);
		probed.delete(link.peerId);
		early?.off();
		link.channels.sendControl({ t: 'hello', role: 'host', name });
		sendReady(link);
		for (const msg of early?.held ?? []) onControl(link, msg);
	});
	// Registering above replayed every link the probe met, synchronously, so
	// from here the probe has nothing left to hand over.
	offProbe();
	probed.clear();

	net.onPeerGone((peerId) => {
		helloSeen.delete(peerId);
		guestNames.delete(peerId);
		guestRungs.delete(peerId);
		cannotPlay.delete(peerId);
		barrier.remove(peerId);
		removePeer(peerId);
		// Whatever it was waiting on, nobody is now.
		const mine = inFlight.get(peerId);
		if (mine) {
			for (const req of mine.values()) {
				if (req.segIdx !== INIT_SEGMENT) origin?.release(req.repId, req.track, req.segIdx);
			}
			inFlight.delete(peerId);
		}
		announceGuests();
	});

	net.onError((err) => opts.onError(err));

	/** Take our own playback off the element, whichever way it was being fed. */
	const stopOwnPlayback = async () => {
		const old = player;
		player = null;
		if (old) {
			unregisterSyncStreamScheme();
			await old.destroy();
			stats.soundtrack = null;
			opts.onSoundtracks([]);
		}
		if (objectUrl) {
			URL.revokeObjectURL(objectUrl);
			objectUrl = null;
			opts.video.removeAttribute('src');
			opts.video.load();
		}
	};

	/**
	 * Play a tier-2 film the only way it can be played: the element cannot decode
	 * the file, so the host watches what its guests watch, pulled from the same
	 * origin by the same player. The one difference is the transport, which is a
	 * function call - there is no link between us and ourselves to send it over.
	 *
	 * That is also why this fetcher carries no deadline, where scheme.ts says a
	 * fetcher must: the deadline exists for a reply that can go missing in
	 * transit, and the origin either produces the segment or throws.
	 */
	const playThroughOrigin = async (o: Origin) => {
		const own = await createPlayer(opts.video);
		// Attaching is asynchronous, and the room can close or the film can change
		// underneath it. Either has already torn down everything it could see,
		// which did not include a player that had not been handed back yet.
		if (closed || origin !== o) {
			await own.destroy();
			return;
		}
		player = own;
		// A segment we could not give ourselves because the link would not give
		// it to us. The room has that by name already (`sourceFault`), and "part
		// of the video didn't arrive" beside it is the same event reported as a
		// second, vaguer fault. Judged when the fetch fails, not when the player
		// gets round to saying so (see rememberFailuresWhile).
		const fetches = rememberFailuresWhile(
			(repId, track, segIdx) =>
				segIdx === INIT_SEGMENT ? o.getInit(repId, track) : o.getSegment(repId, track, segIdx),
			() => sourceFault !== null
		);
		own.addEventListener('error', (e) => {
			const detail = (e as unknown as { detail?: unknown }).detail;
			if (fetches.caused(detail)) return;
			opts.onError(new Error(describePlaybackError(detail)));
		});
		registerSyncStreamScheme(fetches.fetch);
		configureHostPlayer(own);
		onSoundtracksChanged(own, () => {
			if (player !== own) return;
			const choices = soundtrackChoices(own);
			stats.soundtrack = choices.find((c) => c.active)?.repId ?? null;
			opts.onSoundtracks(choices);
		});

		const blob = URL.createObjectURL(new Blob([o.mpd], { type: 'application/dash+xml' }));
		try {
			await own.load(blob);
		} catch (err) {
			throw new Error(describePlaybackError(err));
		} finally {
			URL.revokeObjectURL(blob);
		}
	};

	/**
	 * The room's account of a film that could not be put on, as the error to
	 * throw. A guest mid-film has a player on screen, and the rejection of a
	 * second film must not read as that film failing; with no film on, it is the
	 * room's whole state and goes out as such.
	 */
	const refused = (nextTitle: string, fault: Fault): FaultError => {
		if (origin) {
			net.broadcastControl({ t: 'switchFailed', title: nextTitle, fault });
			opts.onSwitchFailed(nextTitle, fault);
		} else {
			net.broadcastControl({ t: 'unplayable', fault });
		}
		return new FaultError(fault);
	};

	/**
	 * `feed` is the film as offered (feed.ts). `local` is the file when its
	 * bytes are on our own disk, and `link` is what they are being read through
	 * when they are not. Exactly one of those two is set.
	 */
	const putOn = async (
		feed: Feed,
		local: File | null,
		link: RemoteSource | null
	): Promise<ProbeResult> => {
		const nextTitle = filmTitle(feed.name);

		const probeStarted = performance.now();
		let probe: ProbeResult;
		try {
			probe = await feed.probe();
		} catch (err) {
			// A link that stopped answering between being opened and being read,
			// or a stream in a shape that leaves nothing to probe. A local read
			// failing here is left as it always was: thrown, and the picker's to
			// show.
			if (!link) throw err;
			link.close();
			throw refused(nextTitle, faultOf(err, 'unreachable'));
		}
		stats.timings.probeMs = Math.round(performance.now() - probeStarted);
		// The verdict on the file just offered, whatever becomes of it: a rejection
		// is a tier too, and the oracle reads it.
		stats.tier = probe.tier;

		if (probe.tier === 'reject') {
			link?.close();
			throw refused(nextTitle, probeFault(probe));
		}

		let next: Origin;
		let nextMpdGz: string;
		const originStarted = performance.now();
		try {
			next = await createOrigin(await feed.open(probe));
			stats.timings.originMs = Math.round(performance.now() - originStarted);
		} catch (err) {
			link?.close();
			throw refused(nextTitle, faultOf(err, 'encoder'));
		}
		try {
			nextMpdGz = await packMpd(next.mpd);
		} catch (err) {
			next.close();
			link?.close();
			throw refused(nextTitle, faultOf(err));
		}
		if (closed) {
			next.close();
			link?.close();
			throw new FaultError({ code: 'unknown', detail: 'The room was closed.' });
		}

		// From here the new film is on. Everything that named the old one
		// changes together, which is also why `pausedBy` goes: an attribution
		// carried over would explain the new film's stillness with a decision
		// somebody made about the old one.
		const old = origin;
		const oldRemote = remote;
		origin = next;
		mpdGz = nextMpdGz;
		remote = link;
		sourceFault = null;
		title = nextTitle;
		film = crypto.randomUUID();
		filmStartedAt = performance.now();
		stats.fetchTrace = [];
		pausedBy = null;
		cannotPlay.clear();
		// The tracker's every claim names the old film's bytes.
		mesh.setFilm(film);
		for (const [peerId, mine] of inFlight) {
			// Nobody is served the old film again; their fetches fail over to
			// requests stamped with the new one.
			for (const reqId of mine.keys()) net.get(peerId)?.channels.cancelOutbound(reqId);
			mine.clear();
		}
		old?.close();
		oldRemote?.close();
		await stopOwnPlayback();

		next.onRungsChanged((available) => {
			if (origin !== next) return; // a film that has since been replaced
			stats.availableRungs = available;
			net.broadcastControl({ t: 'rungs', available });
		});
		stats.availableRungs = next.availableRungs();

		// A link can stop answering in the middle of a film, which a file cannot.
		// The room is told as it happens, and told again when it mends.
		link?.onHealth((fault) => {
			if (origin !== next) return;
			sourceFault = fault;
			net.broadcastControl({ t: 'sourceFault', film, fault });
			opts.onSourceFault(fault);
			// Our own player stopped asking when its segments were refused: a
			// failed request ends a VOD stream until it is told to try again. A
			// no-op if it never got that far.
			if (!fault) player?.retryStreaming();
		});

		// A directly-playable file needs no MSE on the host: it has the file on
		// disk, so it plays it. Segmenting for our own playback would cost the
		// host CPU to arrive at a worse copy of what it already has.
		//
		// A link is not on disk. Pointing the element at the address would have
		// the browser download the film a second time, beside the reads that
		// serve the room and out of sight of them, so we watch what our guests
		// watch: one reader, one cache, and one place a dead link shows up.
		//
		// Nor a file with more than one audio track, which an element plays by
		// its own rule (the first enabled one, whether it can decode it or not)
		// and gives no way to switch in most browsers. Through the origin the
		// host has the same choice of soundtrack as everyone else.
		const audioTracks = probe.soundtracks.length + probe.refusedSoundtracks.length;
		const offDisk = probe.tier === 'direct' && local !== null && audioTracks <= 1;
		if (offDisk) {
			objectUrl = URL.createObjectURL(local);
			opts.video.src = objectUrl;
		}
		// Off disk we are on the file's timeline and the room is on the stream's;
		// through our own origin we are on the stream's like everyone else.
		state.setLeadIn(offDisk ? next.leadInSec : 0);

		opts.onSource({ title });
		for (const peer of net.links()) sendReady(peer);
		state.start();

		// Everything else has no such shortcut. After the guests have been told,
		// not before: our own first frame waits on the encoder or the link, and
		// nobody else's should wait on ours. A failure here is ours alone too -
		// the origin is up and the room is being served - so it is reported, not
		// thrown as a rejection of a film that was accepted.
		if (!offDisk) {
			try {
				await playThroughOrigin(next);
			} catch (err) {
				opts.onError(err as Error);
			}
		}
		return probe;
	};

	/**
	 * Put a film on, or refuse to, and never anything in between.
	 *
	 * The order is the whole of the fix for the way this used to fail. It once
	 * closed the old origin and took its own playback down *before* building
	 * the new one, so a second file that probed fine and then failed inside
	 * `createOrigin` (an fMP4, a 4K HEVC with no encoder for it) left the room
	 * with the first film's origin closed, every guest's player erroring out
	 * on it, the host's element with no source, and a late joiner handed the
	 * dead origin's manifest under the new file's title. Now the new origin is
	 * built first; a throw leaves `origin`, `title`, `pausedBy` and our own
	 * playback exactly as they were, and the room is told the switch did not
	 * happen. Only once the new origin exists does the old one go.
	 */
	const setFile = (file: File): Promise<ProbeResult> =>
		putOn(fileFeed(fileBytes(file), false), file, null);

	/**
	 * The same, for a film behind a link. Opening it is the first thing that
	 * can fail and the most likely to: a server that will not share with other
	 * sites, or cannot send part of a file, is refused here by name, before
	 * anything is probed. Opening is also what says whether the link is one
	 * file or a stream's playlist, which the address alone does not.
	 */
	const setLink = async (link: Link): Promise<ProbeResult> => {
		let opened: RemoteSource;
		try {
			opened = await openRemote(link);
		} catch (err) {
			throw refused(filmTitle(link.name), faultOf(err, 'unreachable'));
		}
		const feed =
			opened.kind === 'playlist' ? hlsFeed(opened, link.name) : fileFeed(opened.bytes, true);
		return putOn(feed, null, opened);
	};

	return {
		code: rendezvous.code,
		// Built through resolve() rather than by hand, so it carries the app's base
		// path. Hand-writing `/room/...` produced a link that is correct only on a
		// root domain and 404s everywhere else -- and this string is the entire
		// product: it is what the host sends to the person they want to watch with.
		// The key goes last, in the fragment: it is what lets the holder in, and
		// a fragment is the one part of a URL a browser never sends anywhere.
		shareUrl: `${opts.origin}${resolve('/room/[id]', { id: rendezvous.code })}${shareLinkQuery(rendezvous.primary)}${roomHash(opts.secret)}`,
		setFile,
		setLink,
		/** Sound has no bearing on sync, so nobody else hears about it. */
		selectSoundtrack: (label: string) => {
			if (player) chooseSoundtrack(player, label);
		},
		/**
		 * Broadcast, not left to the roster. A guest still waiting for a file knows
		 * us only by the name on our hello - the roster is not sent until there is a
		 * room to report - so without this the people most likely to be reading
		 * "Connected to Host" are the last to learn it is not called that.
		 */
		setName: (n: string) => {
			name = n;
			net.broadcastControl({ t: 'rename', name: n });
			announceRoster();
			// Our own name is one of the answers to "who paused this".
			announcePause();
		},
		// `null` is us: we have no peer id of our own to compare a link against,
		// and every link that is not the pauser is being told about someone else.
		// Our own controls read our own element, so the time they hand us is on
		// its timeline; an intent carries the room's (`HostState.setLeadIn`).
		intent: (action, mediaTime) =>
			applyIntentFrom(null, { t: 'intent', action, mediaTime: mediaTime + state.leadInSec }),
		state,
		barrier,
		close: () => {
			closed = true;
			state.stop();
			barrier.stop();
			mesh.close();
			net.close();
			void rendezvous.leave();
			origin?.close();
			remote?.close();
			void stopOwnPlayback();
		}
	};
}
