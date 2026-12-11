/**
 * The guest half of a room. A guest sends intent and status, never state, and
 * takes state from nobody but the host.
 */

import {
	bandwidthEstimate,
	chooseSoundtrack,
	configurePlayer,
	createPlayer,
	currentRung,
	describePlaybackError,
	onSoundtracksChanged,
	playerAtEnd,
	playerBufferAhead,
	soundtrackChoices,
	type SoundtrackChoice
} from '$lib/media/shaka/config';
import {
	registerSyncStreamScheme,
	rememberFailuresWhile,
	unregisterSyncStreamScheme
} from '$lib/media/shaka/scheme';
import { fallbackName, remoteName } from '$lib/identity';
import { createMesh, type Mesh } from '$lib/mesh/mesh';
import {
	isFault,
	unpackMpd,
	type ControlMessage,
	type Fault,
	type Track
} from '$lib/protocol/control';
import { joinRoomByCode, UnreachableError } from '$lib/rendezvous/room';
import type { StrategyName } from '$lib/rendezvous/transport';
import { createPeerNetwork, type PeerLink, type PeerNetwork } from '$lib/rtc/connection';
import {
	markFirstFrame,
	markTtffStart,
	noteStall,
	removePeer,
	stats,
	updatePeer
} from '$lib/stats.svelte';
import { ClockSync } from '$lib/sync/clock';
import { BARRIER_LOW_SEC, GuestSync } from '$lib/sync/state';
import type shaka from 'shaka-player/dist/shaka-player.compiled.js';

export type GuestRoom = {
	close(): void;
	/** Ask the host to play, pause, or seek. The host drops a seek unless it lets guests skip. */
	sendIntent(action: 'play' | 'pause' | 'seek', mediaTime: number): void;
	setName(name: string): void;
	/** Switch our own soundtrack, by the label `onSoundtracks` gave it. */
	selectSoundtrack(label: string): void;
};

export type GuestRoomOptions = {
	video: HTMLMediaElement;
	code: string;
	/** The room's key, off the invite link (codes.ts). */
	secret: string;
	name: string;
	preferred?: StrategyName;
	onReady: (film: { duration: number; title: string }) => void;
	/** The host has said hello, the first proof it is there. Fires again when it renames itself. */
	onHostName: (name: string) => void;
	/** The room as the host states it, never including us. Our own peer list undercounts it. */
	onCompany: (room: { host: string; guests: string[] }) => void;
	onUnplayable: (fault: Fault) => void;
	/** The host could not put on another film; the one playing stays on. */
	onSwitchFailed: (title: string, fault: Fault) => void;
	/** The link the host reads this film from stopped giving bytes, or (null) recovered. */
	onSourceFault: (fault: Fault | null) => void;
	/** Peers were found, but no host said hello within `HOST_HELLO_MS`. The search carries on. */
	onNoHost: () => void;
	/** `on` names the other guests the barrier is waiting for; `you` says this guest is one too. */
	onWaiting: (on: string[], you: boolean) => void;
	/** Who paused, and whether that was us. `by` is null once nothing deliberate holds the film. */
	onPaused: (by: string | null, you: boolean) => void;
	/** The room's rules as the host sets them: whether guests may skip through the film. */
	onRules: (rules: { guestsSeek: boolean }) => void;
	/** The soundtracks this browser can play, and which is on. Empty with no film. */
	onSoundtracks: (choices: SoundtrackChoice[]) => void;
	onError: (err: Error) => void;
	onHostGone: () => void;
	signal?: AbortSignal;
};

const STATUS_MS = 1000;

/** How long after rendezvous to wait for a host's hello before `onNoHost`. */
export const HOST_HELLO_MS = 10_000;

export async function startGuestRoom(opts: GuestRoomOptions): Promise<GuestRoom> {
	stats.role = 'guest';
	stats.room = opts.code;
	const session = await joinRoomByCode(opts.code, opts.secret, opts.preferred, {
		signal: opts.signal
	}).catch((err: unknown) => {
		// Only an observed ICE failure is recorded; a deadline that ran out says
		// nothing about why.
		if (err instanceof UnreachableError && err.cause === 'ice-failed') stats.iceState = 'failed';
		throw err;
	});
	stats.strategy = session.strategy;

	const net: PeerNetwork = createPeerNetwork([session]);

	/** The host peer, once it says so. Authoritative messages are applied from this link only. */
	let hostLink: PeerLink | null = null;
	/**
	 * Connected peers that have claimed to be the host, oldest claim first. A
	 * claim cannot be checked, so the first claimant stays host while it is
	 * connected. Later ones are kept, not obeyed: a second host probing a taken
	 * code says hello before it backs off, and so does a host that reloaded.
	 */
	const hostClaims = new Map<string, { link: PeerLink; name: string }>();
	/** The last host we followed, to tell that host coming back from a new one. */
	let lastHostId: string | null = null;
	let name = opts.name;
	let player: shaka.Player | null = null;
	let mesh: Mesh | null = null;
	/** `close()` has run. Checked after every await that could outlive it. */
	let closed = false;
	/** The host's latest `meshPlan`, re-applied to each mesh since a mesh is rebuilt per film. */
	let meshPlan: { slot: number; of: number; rungs: number[] } | null = null;
	/** The film in play (`Ready.film`), or null. A repeated `ready` for it must not restart it. */
	let loadedFilmId: string | null = null;
	/** A film this player refused. A later `ready` for the same id is not retried. */
	let refusedFilmId: string | null = null;
	/** What `onReady` was given for that film, to repeat if its host comes back. */
	let loadedFilm: { duration: number; title: string } | null = null;

	/** Names off the wire go through `remoteName`; a rejected one keeps what the peer was called. */
	const nameFrom = (peerId: string, raw: unknown, role: 'host' | 'guest'): string => {
		const known = stats.peers.find((p) => p.peerId === peerId)?.name;
		// `updatePeer` seeds a peer's name with its id, which is not a name.
		const prev = known && known !== peerId ? known : '';
		return remoteName(raw, prev || fallbackName(role));
	};

	const clock = new ClockSync((msg) => hostLink?.channels.sendControl(msg));
	const sync = new GuestSync(opts.video, clock);

	/**
	 * A lost segReq or reply would hang the fetch forever, and `player.load()`
	 * awaits the init segment with no timeout, so reject and let Shaka retry.
	 * Liveness is by progress, not a flat deadline: on a shared uplink a ~5MB
	 * segment can take 20-30s. Any bytes on the host link reset the stall clock.
	 */
	const HOST_FETCH_STALL_MS = 15_000;
	const HOST_FETCH_DEADLINE_MS = 60_000;
	const HOST_FETCH_SWEEP_MS = 500;

	/** reqId -> resolver, for segments in flight to the host. */
	let nextReqId = 1;
	const pending = new Map<
		number,
		{ resolve: (b: Uint8Array) => void; reject: (e: Error) => void; cleanup: () => void }
	>();

	const fetchFromHost = (repId: number, track: Track, segIdx: number, signal: AbortSignal) =>
		new Promise<Uint8Array>((resolve, reject) => {
			const link = hostLink;
			if (!link) return reject(new Error('guest: no host connected'));

			const reqId = nextReqId++;
			const filmId = loadedFilmId ?? '';
			const finish = (err: () => Error) => {
				const p = pending.get(reqId);
				if (!p) return;
				pending.delete(reqId);
				stats.segmentQueue = pending.size;
				p.cleanup();
				// The host stops producing, and we drop the partial reassembly.
				link.channels.sendControl({ t: 'segCancel', reqId });
				link.channels.cancelInbound(reqId);
				reject(err());
			};
			const onAbort = () => finish(() => new DOMException('segment request aborted', 'AbortError'));
			signal.addEventListener('abort', onAbort, { once: true });

			const startedAt = performance.now();
			let lastBytes = link.channels.stats.bytesRecv;
			let lastProgressAt = startedAt;
			const timer = setInterval(() => {
				const now = performance.now();
				const recv = link.channels.stats.bytesRecv;
				if (recv > lastBytes) {
					lastBytes = recv;
					lastProgressAt = now;
				}
				if (now - startedAt >= HOST_FETCH_DEADLINE_MS) {
					finish(
						() =>
							new Error(
								`guest: segment ${repId}/${track}/${segIdx} not complete after ${HOST_FETCH_DEADLINE_MS}ms`
							)
					);
				} else if (now - lastProgressAt >= HOST_FETCH_STALL_MS) {
					finish(
						() =>
							new Error(
								`guest: nothing from the host for ${HOST_FETCH_STALL_MS}ms on segment ${repId}/${track}/${segIdx}`
							)
					);
				}
			}, HOST_FETCH_SWEEP_MS);

			pending.set(reqId, {
				resolve: (bytes) => {
					if (stats.fetchTrace.length < FETCH_TRACE_MAX) {
						stats.fetchTrace.push(
							`${repId}/${track}/${segIdx} ${(bytes.byteLength / 1e6).toFixed(2)}MB ${Math.round(performance.now() - startedAt)}ms @+${Math.round(startedAt - (loadedAt ?? filmStartedAt))}`
						);
					}
					resolve(bytes);
				},
				reject,
				cleanup: () => {
					signal.removeEventListener('abort', onAbort);
					clearInterval(timer);
				}
			});
			stats.segmentQueue = pending.size;
			// Admit the reply before asking for it (channel.ts expectInbound).
			link.channels.expectInbound(reqId);
			link.channels.sendControl({ t: 'segReq', reqId, repId, track, segIdx, film: filmId });
		});

	const settle = (reqId: number, fn: (p: NonNullable<ReturnType<typeof pending.get>>) => void) => {
		const p = pending.get(reqId);
		if (!p) return;
		pending.delete(reqId);
		stats.segmentQueue = pending.size;
		p.cleanup();
		fn(p);
	};

	/**
	 * Take down the current film, leaving the room up. The mesh goes too: its
	 * cache keys (repId/track/segIdx) name different bytes in the next film.
	 */
	const stopPlayback = async () => {
		if (loadedFilmId === null) return;
		loadedFilmId = null;
		loadedFilm = null;
		sync.stop();
		opts.video.pause();

		// The player goes before the mesh, so Shaka's aborts settle their
		// requests through the transport that issued them.
		const old = player;
		player = null;
		await old?.destroy();
		stats.soundtrack = null;
		opts.onSoundtracks([]);

		for (const reqId of [...pending.keys()])
			settle(reqId, (p) => p.reject(new Error('guest: the host changed the video')));

		mesh?.close();
		mesh = null;
	};

	/** Null with no host to build the mesh around. */
	const buildMesh = (filmId: string): Mesh | null => {
		if (!hostLink) return null;
		const m = createMesh({
			network: net,
			hostPeerId: hostLink.peerId,
			fetchFromHost,
			film: filmId
		});
		if (meshPlan) m.setPlan(meshPlan.slot, meshPlan.of, meshPlan.rungs);
		return m;
	};

	const startPlayback = async (
		filmId: string,
		mpdGz: string,
		duration: number,
		/** As the host states it, or null from a host that does not. */
		segments: number | null,
		title: string,
		readyAt: number
	) => {
		if (loadedFilmId === filmId || refusedFilmId === filmId) return;
		const mpd = await unpackMpd(mpdGz);
		await stopPlayback();
		if (closed) return;

		// The host can leave during a film change. That is not an error.
		mesh = buildMesh(filmId);
		if (!mesh) return;

		loadedFilmId = filmId;
		refusedFilmId = null;
		mesh.noteDuration(duration, segments);
		markTtffStart();
		filmStartedAt = performance.now();
		loadedAt = null;
		stats.fetchTrace = [];
		stats.timings.readyToLoadMs = Math.round(performance.now() - readyAt);

		/** This browser cannot play the film: tell the host, so the barrier releases us, and throw. */
		const refuse = async (err: unknown): Promise<never> => {
			const fault: Fault = {
				code: 'unsupported-here',
				detail: describePlaybackError(err),
				remedy:
					'Try a different browser on this device - a current Chrome or Edge plays the most formats.'
			};
			refusedFilmId = filmId;
			// With no player the status tick is silent. An empty-buffer status
			// would have the barrier hold the room for us.
			loadedFilmId = null;
			const failed = player;
			player = null;
			unregisterSyncStreamScheme();
			mesh?.close();
			mesh = null;
			await failed?.destroy().catch(() => {});
			stats.soundtrack = null;
			opts.onSoundtracks([]);
			hostLink?.channels.sendControl({ t: 'cannotPlay', film: filmId, fault });
			throw Object.assign(new Error(fault.detail), { fault });
		};

		const createStarted = performance.now();
		try {
			player = await createPlayer(opts.video);
		} catch (err) {
			await refuse(err);
		}
		if (!player) return;
		stats.timings.createPlayerMs = Math.round(performance.now() - createStarted);
		if (closed || loadedFilmId !== filmId) {
			await player.destroy();
			player = null;
			return;
		}
		// A segment that fails while the host's link is down is already reported
		// as `sourceFault`. Judged when the fetch fails (see rememberFailuresWhile).
		const fetches = rememberFailuresWhile(mesh.fetch, () => sourceFaulted);
		player.addEventListener('error', (e) => {
			const detail = (e as unknown as { detail?: unknown }).detail;
			if (fetches.caused(detail)) return;
			opts.onError(new Error(describePlaybackError(detail)));
		});

		// Fetches go through the mesh, which may answer from a peer.
		registerSyncStreamScheme(fetches.fetch);

		const own = player;
		onSoundtracksChanged(own, () => {
			if (player !== own) return;
			const choices = soundtrackChoices(own);
			stats.soundtrack = choices.find((c) => c.active)?.repId ?? null;
			opts.onSoundtracks(choices);
		});

		// throughputBps is bytes/sec; Shaka's defaultBandwidthEstimate is bits/sec.
		const measuredBps = (hostLink?.channels.stats.throughputBps ?? 0) * 8;
		// The rung window goes on before load: Shaka picks its first variant during load.
		configurePlayer(player, {
			...(measuredBps > 0 ? { bandwidthEstimate: measuredBps } : {}),
			availableRungs: stats.availableRungs,
			mpd
		});

		// Load at the host's position, so the first segments fetched are the ones watched.
		const start = startPosition();

		const blob = URL.createObjectURL(new Blob([mpd], { type: 'application/dash+xml' }));
		const loadStarted = performance.now();
		try {
			await player.load(blob, start);
		} catch (err) {
			await refuse(err);
		} finally {
			URL.revokeObjectURL(blob);
		}
		stats.timings.loadMs = Math.round(performance.now() - loadStarted);
		const loaded = performance.now();
		opts.video.addEventListener(
			'loadeddata',
			() => (stats.timings.loadToDataMs = Math.round(performance.now() - loaded)),
			{ once: true }
		);
		if (closed || loadedFilmId !== filmId) return;

		// Re-applied against the loaded variants; the manifest only predicted them.
		configurePlayer(player, { availableRungs: stats.availableRungs });

		// `loadeddata` fires on HAVE_CURRENT_DATA, before any paint.
		markOnFirstPaint(opts.video);
		opts.video.addEventListener('waiting', onStall);
		clock.start();
		sync.start();
		loadedFilm = { duration, title };
		opts.onReady(loadedFilm);
	};

	/**
	 * The host's position in stream seconds, or undefined before any `state` has
	 * arrived. A playing host is advanced by the clock only once it has samples.
	 */
	const startPosition = (): number | undefined => {
		const s = sync.lastState;
		if (!s) return undefined;
		const elapsedSec =
			s.playing && clock.samples > 0 ? (clock.hostNow() - s.atHostClock) / 1000 : 0;
		const t = s.mediaTime + Math.max(0, elapsedSec);
		return Number.isFinite(t) && t > 0 ? t : undefined;
	};

	const onStall = () => {
		if (!opts.video.seeking) noteStall();
	};

	/** When the current film's `load()` resolved, for the first-frame breakdown. */
	let loadedAt: number | null = null;
	let filmStartedAt = 0;
	const FETCH_TRACE_MAX = 10;

	const markOnFirstPaint = (video: HTMLMediaElement): void => {
		loadedAt = performance.now();
		const v = video as HTMLVideoElement & {
			requestVideoFrameCallback?: (cb: () => void) => number;
		};
		if (typeof v.requestVideoFrameCallback === 'function') {
			v.requestVideoFrameCallback(() => {
				stats.timings.loadToFrameMs = Math.round(
					performance.now() - (loadedAt ?? performance.now())
				);
				markFirstFrame();
			});
		} else {
			video.addEventListener('loadeddata', () => markFirstFrame(), { once: true });
		}
	};

	/** Films load one at a time, in order: `ready` arrives in a handler that cannot await. */
	let playback: Promise<void> = Promise.resolve();
	/** The film the host last announced. `loadedFilmId` lags it by a `load()`. */
	let announcedFilmId: string | null = null;
	/** The host has said that film's link is failing. */
	let sourceFaulted = false;
	const queuePlayback = (
		filmId: string,
		mpdGz: string,
		duration: number,
		segments: number | null,
		title: string
	) => {
		const readyAt = performance.now();
		playback = playback
			.then(() => startPlayback(filmId, mpdGz, duration, segments, title, readyAt))
			.catch((err: Error) => {
				if (!closed) opts.onError(err);
			});
	};

	/** Peers whose hello has arrived, so it is answered once per link. */
	const helloSeen = new Set<string>();

	/**
	 * Only called with no host live. Sync state and the clock offset are reset
	 * even for the same page reconnecting: a new page restarts `seq` at 1, so the
	 * last state applied would outrank its messages.
	 */
	const adoptHost = (link: PeerLink, hostName: string) => {
		const samePage = lastHostId === link.peerId;
		const replaced = lastHostId !== null && !samePage;
		hostLink = link;
		lastHostId = link.peerId;
		sync.reset();
		clock.reset();
		// The plan is one host's assignment, so a different host's is waited for.
		if (replaced) meshPlan = null;

		if (replaced && loadedFilmId !== null) {
			// A different page is a different origin with no film yet. Queued, so
			// it lands ahead of any `ready` that follows.
			playback = playback.then(stopPlayback).catch((err: Error) => opts.onError(err));
		}

		stats.candidateType = link.candidateType;
		opts.onHostName(hostName);

		// The same page on a new connection, with its film still loaded: resume
		// here, since its `ready` will be recognised as a repeat and do nothing.
		if (samePage && loadedFilm) {
			sync.start();
			opts.onReady(loadedFilm);
		}
	};

	const onControl = (link: PeerLink, msg: ControlMessage) => {
		// Authoritative messages are applied from the host and nobody else.
		const fromHost = hostLink !== null && link.peerId === hostLink.peerId;

		switch (msg.t) {
			case 'hello': {
				// Answer the first hello with ours: the one sent from onPeer is
				// dropped if the peer attaches its channels later (see host.ts).
				const first = !helloSeen.has(link.peerId);
				helloSeen.add(link.peerId);
				if (first) link.channels.sendControl({ t: 'hello', role: 'guest', name });
				const peerName = nameFrom(link.peerId, msg.name, msg.role === 'host' ? 'host' : 'guest');
				updatePeer(link.peerId, { name: peerName, role: msg.role === 'host' ? 'host' : 'guest' });
				if (msg.role === 'host') {
					hostClaims.set(link.peerId, { link, name: peerName });
					if (hostLink === null) adoptHost(link, peerName);
					// Our own host repeating its hello. Anyone else's is only a claim.
					else if (hostLink === link) opts.onHostName(peerName);
				}
				break;
			}

			// Only the host's name is rendered from here; other guests' come through its roster.
			case 'rename': {
				const peerName = nameFrom(link.peerId, msg.name, fromHost ? 'host' : 'guest');
				updatePeer(link.peerId, { name: peerName });
				const claim = hostClaims.get(link.peerId);
				if (claim) claim.name = peerName;
				if (fromHost) opts.onHostName(peerName);
				break;
			}

			case 'ready':
				if (!fromHost) break;
				if (typeof msg.film !== 'string' || typeof msg.mpdGz !== 'string') break;
				// A new film has a new source. Cleared here and not once playback is
				// up: the host sends a current `sourceFault` straight after `ready`,
				// before `load()` finishes.
				if (announcedFilmId !== msg.film && sourceFaulted) {
					sourceFaulted = false;
					opts.onSourceFault(null);
				}
				announcedFilmId = msg.film;
				// Before the load this starts, so the first pick is windowed.
				stats.availableRungs = cleanRungs(msg.rungs);
				queuePlayback(
					msg.film,
					msg.mpdGz,
					Number.isFinite(msg.duration) ? msg.duration : 0,
					Number.isInteger(msg.segments) && msg.segments > 0 ? msg.segments : null,
					remoteTitle(msg.title)
				);
				break;

			case 'unplayable':
				if (fromHost && isFault(msg.fault)) opts.onUnplayable(msg.fault);
				break;

			case 'switchFailed':
				if (fromHost && isFault(msg.fault)) opts.onSwitchFailed(remoteTitle(msg.title), msg.fault);
				break;

			case 'sourceFault':
				if (!fromHost || msg.film !== announcedFilmId) break;
				if (msg.fault !== null && !isFault(msg.fault)) break;
				sourceFaulted = msg.fault !== null;
				opts.onSourceFault(msg.fault);
				// A failed request ends a VOD stream in Shaka until it is told to retry.
				if (msg.fault === null) player?.retryStreaming();
				break;

			case 'state':
				if (fromHost) sync.apply(msg);
				break;

			case 'rungs': {
				if (!fromHost) break;
				const available = cleanRungs(msg.available);
				stats.availableRungs = available;
				if (player && loadedFilmId) configurePlayer(player, { availableRungs: available });
				break;
			}

			case 'waiting':
				if (fromHost) opts.onWaiting(nameArray(msg.on), msg.you === true);
				break;

			case 'roster':
				if (fromHost)
					opts.onCompany({
						host: nameFrom(link.peerId, msg.host, 'host'),
						guests: nameArray(msg.guests)
					});
				break;

			case 'rules':
				if (fromHost) opts.onRules({ guestsSeek: msg.guestsSeek === true });
				break;

			case 'paused':
				if (fromHost)
					opts.onPaused(msg.by === null ? null : remoteName(msg.by, ''), msg.you === true);
				break;

			case 'pong':
				if (fromHost) clock.onPong(msg);
				break;

			case 'segErr':
				// `pending` holds requests made to the host, so only the host can fail one.
				if (!fromHost) break;
				settle(msg.reqId, (p) => {
					link.channels.cancelInbound(msg.reqId);
					p.reject(new Error(msg.reason));
				});
				break;

			case 'sourcesRes':
			case 'have':
				// Handled in mesh.ts. A guest is a tracker for nobody, so `have` is ignored.
				break;

			case 'meshPlan':
				// mesh.setPlan validates the numbers; only the sender is checked here.
				if (!fromHost) break;
				meshPlan = { slot: msg.slot, of: msg.of, rungs: msg.rungs };
				mesh?.setPlan(msg.slot, msg.of, msg.rungs);
				break;

			case 'segReq': {
				// Another guest pulling from our mesh cache.
				const bytes = mesh?.serve(link.peerId, msg.film, msg.repId, msg.track, msg.segIdx) ?? null;
				// A failed send has nobody to report to: the peer cancelled or the link died.
				if (bytes) link.channels.sendSegment(msg.reqId, bytes).catch(() => {});
				else
					link.channels.sendControl({
						t: 'segErr',
						reqId: msg.reqId,
						reason: 'not cached here'
					});
				break;
			}

			case 'segCancel':
				link.channels.cancelOutbound(msg.reqId);
				break;

			default:
				break;
		}
	};

	net.onPeer((link) => {
		updatePeer(link.peerId, { candidateType: link.candidateType });
		link.channels.onControl((msg) => onControl(link, msg));
		// Bytes for a request made to the host are taken only from the host: any
		// peer in the room can put a frame on this channel under any reqId.
		link.channels.onSegment((reqId, payload) => {
			if (link.peerId === hostLink?.peerId) settle(reqId, (p) => p.resolve(payload));
		});
		link.channels.sendControl({ t: 'hello', role: 'guest', name });
	});

	net.onPeerGone((peerId) => {
		helloSeen.delete(peerId);
		hostClaims.delete(peerId);
		removePeer(peerId);
		if (hostLink?.peerId === peerId) {
			// The room exists only while the host is connected.
			hostLink = null;
			// GuestSync re-asserts the host's last state every tick, so without
			// this the buffered film would keep playing.
			sync.stop();
			opts.video.pause();
			opts.onHostGone();
			// A peer that has already claimed to host takes over: a host that reloaded.
			const next = hostClaims.values().next().value;
			if (next) {
				adoptHost(next.link, next.name);
				// What it sent while we followed another host was dropped. A hello
				// makes a host state the room again, `ready` included.
				next.link.channels.sendControl({ t: 'hello', role: 'guest', name });
			}
		}
	});

	net.onError((err) => opts.onError(err));

	const hostHelloTimer = setTimeout(() => {
		if (!closed && hostLink === null) opts.onNoHost();
	}, HOST_HELLO_MS);

	const statusTimer = setInterval(() => {
		if (!hostLink || !player || loadedFilmId === null) return;
		const bufferedAhead = playerBufferAhead(player, opts.video);
		const rung = currentRung(player);
		stats.bufferedAhead = bufferedAhead;
		stats.rung = rung;
		stats.bandwidthEstimate = bandwidthEstimate(player);
		stats.rtt = clock.rtt;
		stats.clockOffset = clock.offset;
		stats.drift = sync.drift;
		stats.throughputBps = hostLink.channels.stats.throughputBps;
		stats.iceState = hostLink.pc.iceConnectionState;
		stats.candidateType = hostLink.candidateType;
		stats.mesh = mesh ? mesh.stats : null;
		hostLink.channels.sendControl({
			t: 'status',
			bufferedAhead,
			atEnd: playerAtEnd(player, opts.video, BARRIER_LOW_SEC),
			rung,
			throughput: hostLink.channels.stats.throughputBps,
			name
		});
		mesh?.tick();
		mesh?.announce();
	}, STATUS_MS);

	return {
		sendIntent: (action, mediaTime) =>
			hostLink?.channels.sendControl({ t: 'intent', action, mediaTime }),
		// To the host alone, which re-states the roster to everyone.
		setName: (n: string) => {
			name = n;
			hostLink?.channels.sendControl({ t: 'rename', name: n });
		},
		/** Ours alone: sound has no bearing on sync, so the host is not told. */
		selectSoundtrack: (label: string) => {
			if (player && loadedFilmId !== null) chooseSoundtrack(player, label);
		},
		close: () => {
			closed = true;
			clearInterval(statusTimer);
			clearTimeout(hostHelloTimer);
			opts.video.removeEventListener('waiting', onStall);
			sync.stop();
			clock.stop();
			unregisterSyncStreamScheme();
			mesh?.close();
			mesh = null;
			void player?.destroy();
			player = null;
			net.close();
			void session.leave();
			// Through `settle`, so each request's watchdog interval is cleared.
			for (const reqId of [...pending.keys()])
				settle(reqId, (p) => p.reject(new Error('room closed')));
		}
	};
}

/** A rung list off the wire: integers, non-negative, or nothing. */
function cleanRungs(raw: unknown): number[] {
	return Array.isArray(raw) ? raw.filter((r): r is number => Number.isInteger(r) && r >= 0) : [];
}

/** A film title off the wire, bounded like a name is (film.ts TITLE_MAX is the sender's bound). */
function remoteTitle(raw: unknown): string {
	return typeof raw === 'string' ? raw.replace(/\s+/g, ' ').trim().slice(0, 120) : '';
}

/** A list of names off the wire: only strings, each through `remoteName`, none empty. */
function nameArray(raw: unknown): string[] {
	if (!Array.isArray(raw)) return [];
	return raw.map((n) => remoteName(n, '')).filter((n) => n !== '');
}
