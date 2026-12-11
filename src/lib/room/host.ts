/**
 * The host half of a room: origin for its own film, authority for playback
 * state, and tracker for the mesh. Nothing here may jank the host's own playback.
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
	guestMayAsk,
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
	/** Rejects with a `FaultError` and changes nothing: a film already on stays on. */
	setFile(file: File): Promise<ProbeResult>;
	/** Like `setFile`. The host reads the link and relays; guests never get the address. */
	setLink(link: Link): Promise<ProbeResult>;
	/** Switch our own soundtrack, by the label `onSoundtracks` gave it. */
	selectSoundtrack(label: string): void;
	setName(name: string): void;
	/** The host's own play/pause/seek. `mediaTime` is on the video element's timeline. */
	intent(action: Intent['action'], mediaTime: number): void;
	/** Let guests skip through the film, or take that back. Told to every guest. */
	setGuestsSeek(on: boolean): void;
	readonly state: HostState;
	readonly barrier: ReadinessBarrier;
	close(): void;
};

export type HostRoomOptions = {
	video: HTMLMediaElement;
	name: string;
	origin: string;
	/** The code in the room URL. On a collision a new one is generated; follow `HostRoom.code`. */
	code: string;
	/** The room's key (codes.ts), which only the invite link carries. */
	secret: string;
	/** From the URL's `?s=`. 'local' pins the localhost relay; anything else reorders the ladder. */
	strategy?: StrategyName;
	onSource: (o: { title: string }) => void;
	onError: (err: Error) => void;
	/** A second film could not be built; the first is still on. */
	onSwitchFailed: (title: string, fault: Fault) => void;
	/** The link the current film is read through stopped giving bytes, or (null) recovered. */
	onSourceFault: (fault: Fault | null) => void;
	/** A guest's player could not load the film. Null once that guest is playing again. */
	onCannotPlay: (guest: { peerId: string; name: string }, fault: Fault | null) => void;
	onGuests: (guests: { peerId: string; name: string }[]) => void;
	onWaiting: (on: string[]) => void;
	/** Who paused the film, by name, and whether that was us. Null once it runs again. */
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

/** Open segment requests per guest before the rest are refused. An honest guest stays under it. */
const MAX_IN_FLIGHT_PER_GUEST = 8;

/** What the occupancy probe holds for one link: its listener and the messages it heard. */
type ProbedLink = { off: () => void; held: ControlMessage[] };

/** Bounds what a peer can make the probe buffer. */
const PROBE_HELD_MAX = 64;

export async function startHostRoom(opts: HostRoomOptions): Promise<HostRoom> {
	let network: PeerNetwork | null = null;
	/**
	 * What the occupancy probe heard, replayed to the room's own listeners:
	 * channel.ts replays early messages only to a link's first subscriber.
	 */
	let probed = new Map<string, ProbedLink>();
	let offProbe: () => void = () => {};

	let name = opts.name;

	// Occupancy check: no server can detect a code collision, so announce as a
	// host and see whether another host answers.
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
			// Abort-aware, so an unmount mid-probe does not leave an announcing room behind.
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
	/** The link the current film is read through. Null for a file off our own disk. */
	let remote: RemoteSource | null = null;
	/** Why that link is failing right now, or null. Kept so a guest who joins mid-fault is told. */
	let sourceFault: Fault | null = null;
	let objectUrl: string | null = null;
	/** Our own Shaka player. Null while a file plays straight off disk. */
	let player: shaka.Player | null = null;
	/** The origin's manifest as `ready` carries it (`packMpd`), made with the origin. */
	let mpdGz = '';
	let closed = false;
	let title = '';
	/** The film's id (`Ready.film`). Empty until the first film is on. */
	let film = '';
	let filmStartedAt = 0;
	const guestNames = new Map<string, string>();
	const cannotPlay = new Set<string>();
	const guestRungs = new Map<string, number | null>();

	const mesh: Mesh = createMesh({
		network: net,
		// We are the origin: there is no upstream.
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

	/** Per link: a guest is never told which display name is its own, so it is told `you`. */
	const sendWaiting = (link: PeerLink, blocked: readonly BlockedPeer[]) => {
		link.channels.sendControl({
			t: 'waiting',
			on: blocked.filter((b) => b.peerId !== link.peerId).map((b) => b.name),
			you: blocked.some((b) => b.peerId === link.peerId)
		});
	};

	const announceWaiting = (blocked: readonly BlockedPeer[]) => {
		for (const link of net.links()) sendWaiting(link, blocked);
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
	 * Who last paused on purpose (`peerId: null` is the host), or null. `name` is
	 * the name they had when they paused, used once the peer has left.
	 */
	let pausedBy: { peerId: string | null; name: string } | null = null;

	const pauserName = (): string | null =>
		pausedBy === null
			? null
			: pausedBy.peerId === null
				? name
				: (guestNames.get(pausedBy.peerId) ?? pausedBy.name);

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

	/** Every deliberate play, pause and seek in the room. `peerId` null is the host. */
	const applyIntentFrom = (peerId: string | null, i: Intent) => {
		if (i.action === 'pause')
			pausedBy = { peerId, name: peerId === null ? name : (guestNames.get(peerId) ?? '') };
		else if (i.action === 'play') {
			pausedBy = null;
			// The barrier only announces when the blocked list changes, so a play
			// through its hold clears the banner here.
			if (barrier.override()) announceWaiting([]);
		}
		// A seek leaves `pausedBy` alone. It does end a played-through barrier hold.
		else barrier.rearm();
		state.applyIntent(i);
		if (i.action !== 'seek') announcePause();
	};

	const announceGuests = () => {
		opts.onGuests([...guestNames].map(([peerId, name]) => ({ peerId, name })));
		announceRoster();
		announceRules();
		// A rename can change the pauser's name.
		announcePause();
		announceMeshPlan();
	};

	/**
	 * Deal each guest its prefetch stripe (`meshPlan` in protocol/control). Slots
	 * follow join order, so a join or leave moves as few stripes as possible.
	 * Re-sent whole on any change; the signature keeps the steady state silent.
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
			if (slot < 0) continue; // no hello yet
			link.channels.sendControl({ t: 'meshPlan', slot, of: order.length, rungs });
		}
	};

	/** Only the host sees the whole room. Each guest's copy leaves out the guest itself. */
	/** The host lets guests skip through the film. Off by default. */
	let guestsSeek = false;
	const announceRules = () => {
		for (const link of net.links()) link.channels.sendControl({ t: 'rules', guestsSeek });
	};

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
		// Neither the pause nor the barrier's hold is re-announced on a join, so
		// a guest who arrives to a stopped film is told both here.
		link.channels.sendControl({
			t: 'paused',
			by: pauserName(),
			you: pausedBy !== null && pausedBy.peerId === link.peerId
		});
		sendWaiting(link, barrier.waitingOn);
	};

	let serving = 0;
	/** Each link's open requests by reqId, so a cancel or departure can release the encode job. */
	const inFlight = new Map<string, Map<number, { repId: number; track: Track; segIdx: number }>>();

	const inFlightOf = (peerId: string) => {
		let m = inFlight.get(peerId);
		if (!m) {
			m = new Map();
			inFlight.set(peerId, m);
		}
		return m;
	};

	/** Whether a request names a segment this origin has. Peer input, validated here. */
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
		// Segment keys are scoped to a film; the same key names other bytes in the next.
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
			if (stats.fetchTrace.length < 10) {
				stats.fetchTrace.push(
					`${repId}/${track}/${segIdx} ${(bytes.byteLength / 1e6).toFixed(2)}MB produce ${Math.round(produced - started)}ms send ${Math.round(performance.now() - produced)}ms @+${Math.round(started - filmStartedAt)}`
				);
			}
		} catch (err) {
			// Cancelled by the guest, which is no longer waiting on a reply.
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

	/** Every name a guest sends goes through `remoteName`; a rejected one keeps the name it had. */
	const nameFrom = (peerId: string, raw: unknown): string =>
		remoteName(raw, guestNames.get(peerId) ?? fallbackName('guest'));

	/** Peers whose hello has arrived, so it is answered once per link. */
	const helloSeen = new Set<string>();

	const onControl = (link: PeerLink, msg: ControlMessage) => {
		switch (msg.t) {
			case 'hello': {
				// Answer the first hello with ours. Negotiated channels (channel.ts)
				// open as soon as SCTP is up, so the hello sent from onPeer is
				// dropped if the guest attaches its half later. Each side sends
				// only after attaching, so one direction always survives.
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

			// The re-stated roster carries the new name to the other guests.
			case 'rename': {
				const guestName = nameFrom(link.peerId, msg.name);
				guestNames.set(link.peerId, guestName);
				updatePeer(link.peerId, { name: guestName });
				// `pauserName` falls back to this name once the peer has left.
				if (pausedBy?.peerId === link.peerId) pausedBy.name = guestName;
				announceGuests();
				break;
			}

			case 'segReq':
				void serveSegment(link, msg);
				break;

			case 'segCancel':
				// A seek abandons its requests in flight; this frees the uplink and
				// the encoder for the segment the guest now wants.
				releaseRequest(link, msg.reqId);
				break;

			case 'ping':
				// nowMs(), not wall time: `atHostClock` is minted from the same clock.
				link.channels.sendControl({ t: 'pong', t0: msg.t0, t1: nowMs() });
				break;

			case 'intent':
				// Guests send intent; the host decides and broadcasts. Only the host
				// scrubs, and the refusal lives here, not in the guest's page.
				if (!guestMayAsk(msg, guestsSeek)) break;
				applyIntentFrom(link.peerId, msg);
				break;

			case 'status': {
				// A missing or malformed flag must not exempt a guest from readiness.
				const atEnd = msg.atEnd === true;
				const guestName = nameFrom(link.peerId, msg.name);
				guestNames.set(link.peerId, guestName);
				// It is reporting a buffer, so the film loaded after all.
				if (cannotPlay.delete(link.peerId)) {
					updatePeer(link.peerId, { cannotPlay: false });
					opts.onCannotPlay({ peerId: link.peerId, name: guestName }, null);
				}
				updatePeer(link.peerId, {
					bufferedAhead: msg.bufferedAhead,
					atEnd,
					rung: msg.rung,
					throughputBps: msg.throughput,
					// Re-read each tick: it resolves after the link is announced.
					candidateType: link.candidateType
				});
				barrier.report(link.peerId, guestName, msg.bufferedAhead, atEnd);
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
				// This guest will send no status, so the barrier releases it now.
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
				// Includes `state` from a guest: only the host commands the room.
				break;
		}
	};

	net.onPeer((link) => {
		updatePeer(link.peerId, { role: 'guest', candidateType: link.candidateType });
		link.channels.onControl((msg) => onControl(link, msg));
		// The probe's listener goes only once ours is attached: a link with no
		// listener drops what it receives. What it held is replayed after our hello.
		const early = probed.get(link.peerId);
		probed.delete(link.peerId);
		early?.off();
		link.channels.sendControl({ t: 'hello', role: 'host', name });
		sendReady(link);
		for (const msg of early?.held ?? []) onControl(link, msg);
	});
	// onPeer replayed every link the probe met, synchronously.
	offProbe();
	probed.clear();

	net.onPeerGone((peerId) => {
		helloSeen.delete(peerId);
		guestNames.delete(peerId);
		guestRungs.delete(peerId);
		cannotPlay.delete(peerId);
		barrier.remove(peerId);
		removePeer(peerId);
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
	 * Watch what the guests watch, from the same origin through the same player.
	 * The fetcher needs no deadline (scheme.ts): no reply can be lost in transit.
	 */
	const playThroughOrigin = async (o: Origin) => {
		const own = await createPlayer(opts.video);
		// The room can close or the film change while the player attaches.
		if (closed || origin !== o) {
			await own.destroy();
			return;
		}
		player = own;
		// A segment that fails while the link is down is already reported as
		// `sourceFault`. Judged when the fetch fails (see rememberFailuresWhile).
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

	/** Tell the room a film could not be put on, and return the error to throw. */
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
	 * `local` is the file when its bytes are on our own disk, `link` what they are
	 * read through when they are not; exactly one is set. The new origin is built
	 * before anything of the old film is torn down, so a failure changes nothing.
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
			// A local read failure is thrown as is, for the picker to show.
			if (!link) throw err;
			link.close();
			throw refused(nextTitle, faultOf(err, 'unreachable'));
		}
		stats.timings.probeMs = Math.round(performance.now() - probeStarted);
		// A rejection is a tier too.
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

		// From here the new film is on. Everything that named the old one changes together.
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
		mesh.setFilm(film);
		for (const [peerId, mine] of inFlight) {
			// Guests' fetches fail over to requests stamped with the new film id.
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

		link?.onHealth((fault) => {
			if (origin !== next) return;
			sourceFault = fault;
			net.broadcastControl({ t: 'sourceFault', film, fault });
			opts.onSourceFault(fault);
			// A failed request ends a VOD stream in Shaka until it is told to retry.
			if (!fault) player?.retryStreaming();
		});

		// A direct-tier local MP4 plays straight off disk. A link goes through
		// our own origin: pointing the element at it would download the film twice.
		// So does a file with several audio tracks: an element plays the first
		// enabled one, decodable or not, and most browsers can't switch it. And
		// so does Matroska: Firefox and Safari play none, and Chromium applies
		// its CodecDelay its own way, off the guests' timeline.
		const audioTracks = probe.soundtracks.length + probe.refusedSoundtracks.length;
		const offDisk =
			probe.tier === 'direct' && probe.container === 'mp4' && local !== null && audioTracks <= 1;
		if (offDisk) {
			objectUrl = URL.createObjectURL(local);
			opts.video.src = objectUrl;
		}
		// Off disk we are on the file's timeline and the room is on the stream's.
		state.setLeadIn(offDisk ? next.leadInSec : 0);

		opts.onSource({ title });
		for (const peer of net.links()) sendReady(peer);
		state.start();

		// After the guests have been told, so their first frame does not wait on
		// ours. A failure here is ours alone, so it is reported, not thrown.
		if (!offDisk) {
			try {
				await playThroughOrigin(next);
			} catch (err) {
				opts.onError(err as Error);
			}
		}
		return probe;
	};

	const setFile = (file: File): Promise<ProbeResult> =>
		putOn(fileFeed(fileBytes(file), false), file, null);

	/** Opening the link is what tells one file from a stream's playlist. */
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
		// The app's root with the code in the query (hooks.ts serves the room
		// there), through resolve() for the base path. The key goes in the
		// fragment, the one part of a URL a browser never sends anywhere.
		shareUrl: `${opts.origin}${resolve('/')}${shareLinkQuery(rendezvous.code, rendezvous.primary)}${roomHash(opts.secret)}`,
		setFile,
		setLink,
		/** Sound has no bearing on sync, so nobody else hears about it. */
		selectSoundtrack: (label: string) => {
			if (player) chooseSoundtrack(player, label);
		},
		// `rename` as well as the roster: a guest still waiting for a film knows
		// the host only by the name on its hello.
		setName: (n: string) => {
			name = n;
			net.broadcastControl({ t: 'rename', name: n });
			announceRoster();
			announcePause();
		},
		// `null` is the host, which has no peer id. The element's time is on its
		// own timeline; an intent carries the room's (`HostState.setLeadIn`).
		intent: (action, mediaTime) =>
			applyIntentFrom(null, { t: 'intent', action, mediaTime: mediaTime + state.leadInSec }),
		setGuestsSeek: (on) => {
			guestsSeek = on;
			announceRules();
		},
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
