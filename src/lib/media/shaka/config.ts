/** Shaka Player configuration and reads of its state. The ABR estimator is left untuned. */

import shaka from 'shaka-player/dist/shaka-player.compiled.js';
import { manifestRungs, rungWindow, type RungCandidate } from '$lib/media/shaka/rungs';

/** Deep, since this is VOD over one host uplink. Gives the readiness barrier room to act. */
const BUFFERING_GOAL_SEC = 30;
const BUFFER_BEHIND_SEC = 30;

/** Not left to the MPD's minBufferTime: the barrier's thresholds are calibrated against this. */
const REBUFFERING_GOAL_SEC = 2;

/** A gap this small is float noise around a range edge, not a real stall. */
const RANGE_EPSILON_SEC = 0.1;

export async function createPlayer(video: HTMLMediaElement): Promise<shaka.Player> {
	// Must precede construction. Also covers the ManagedMediaSource path iOS guests take.
	shaka.polyfill.installAll();
	if (!shaka.Player.isBrowserSupported()) {
		throw new Error('This browser cannot play video: Media Source Extensions are unavailable.');
	}
	// Passing the element to the constructor is deprecated and swallows attach failures.
	const player = new shaka.Player();
	try {
		await player.attach(video);
	} catch (e) {
		// Only destroy() releases the global listener and timers the constructor registered.
		await player.destroy().catch(() => {});
		throw e;
	}
	return player;
}

export function configurePlayer(
	player: shaka.Player,
	opts: {
		bandwidthEstimate?: number;
		availableRungs?: number[];
		/**
		 * The manifest about to be loaded. Lets the rung window be set before
		 * `load()`, which is the only way to steer the first variant Shaka picks.
		 */
		mpd?: string;
	}
): void {
	player.configure({
		streaming: {
			bufferingGoal: BUFFERING_GOAL_SEC,
			rebufferingGoal: REBUFFERING_GOAL_SEC,
			bufferBehind: BUFFER_BEHIND_SEC
		},
		// `cacheLoadThreshold` stays at its 5ms default: lowering it would count
		// the mesh's local cache hits as bandwidth samples of tens of Gbps.
		abr: { enabled: true }
	});

	// The transport has already measured this link.
	if (opts.bandwidthEstimate !== undefined && Number.isFinite(opts.bandwidthEstimate)) {
		if (opts.bandwidthEstimate > 0) {
			player.configure('abr.defaultBandwidthEstimate', opts.bandwidthEstimate);
		}
	}

	if (opts.availableRungs !== undefined) {
		applyRungRestrictions(player, opts.availableRungs, opts.mpd);
	}
}

/**
 * The host playing its own tier-2 file back through its own origin. ABR is
 * off: segments come out of the ladder in the same tab, so the estimator would
 * time the encoder, not a link. The opening estimate is past any rung's
 * bandwidth so the one choice Shaka still makes (the first) lands on rep 0.
 */
export function configureHostPlayer(player: shaka.Player): void {
	configurePlayer(player, {});
	player.configure({ abr: { enabled: false, defaultBandwidthEstimate: Number.MAX_SAFE_INTEGER } });
}

/**
 * Restricts ABR to rungs the host has warm (`rungWindow`), so encode latency
 * is never read by the estimator as network congestion. Candidates come from
 * the variants Shaka kept, or from the manifest text before load.
 */
function applyRungRestrictions(player: shaka.Player, rungs: number[], mpd?: string): void {
	let candidates: RungCandidate[] = player.getVariantTracks().flatMap((track) => {
		const rep = repIdOf(track);
		return rep === null || track.height === null
			? []
			: [{ repId: rep, height: track.height, playable: true }];
	});
	if (candidates.length === 0 && mpd !== undefined) {
		const supported = (type: string): boolean =>
			typeof MediaSource !== 'undefined' && MediaSource.isTypeSupported(type);
		candidates = manifestRungs(mpd, supported);
	}
	// Nothing loaded and no manifest (the host's next rung change reapplies
	// this), or an audio-only film.
	if (candidates.length === 0) return;

	const window = rungWindow(candidates, rungs);
	// A null window clears the restriction; locking playback out would be worse.
	player.configure('abr.restrictions', window ?? { minHeight: 0, maxHeight: Infinity });
}

/** Seconds buffered ahead of the playhead, read off Shaka's own buffer state. */
export function playerBufferAhead(player: shaka.Player, video: HTMLMediaElement): number {
	const now = video.currentTime;
	// `total` is the intersection across source buffers, not video alone.
	for (const range of player.getBufferedInfo().total) {
		if (now >= range.start - RANGE_EPSILON_SEC && now < range.end) {
			return Math.max(0, range.end - now);
		}
	}
	// The playhead sits in a gap.
	return 0;
}

/**
 * Whether the buffered range at the playhead reaches within `endToleranceSec`
 * of the duration. A buffered ending cannot refill, so the readiness barrier
 * must not wait on it. The tolerance also covers the gap between the MPD's
 * longest track and the playable intersection's shortest.
 */
export function playerAtEnd(
	player: shaka.Player,
	video: HTMLMediaElement,
	endToleranceSec: number
): boolean {
	if (video.ended) return true;
	const { currentTime, duration } = video;
	if (!Number.isFinite(duration) || duration <= 0) return false;
	return player
		.getBufferedInfo()
		.total.some(
			(range) =>
				currentTime >= range.start - RANGE_EPSILON_SEC &&
				currentTime <= range.end + RANGE_EPSILON_SEC &&
				range.end >= duration - endToleranceSec
		);
}

/**
 * A Shaka failure as a sentence: `shaka.util.Error.message` is only
 * "Shaka Error 4032". The numeric code stays on the end for bug reports.
 */
export function describePlaybackError(err: unknown): string {
	const code = (err as { code?: unknown } | null)?.code;
	if (typeof code !== 'number') {
		return err instanceof Error ? err.message : 'Playback failed for an unknown reason.';
	}
	const { Code } = shaka.util.Error;
	let what: string;
	switch (code) {
		case Code.CONTENT_UNSUPPORTED_BY_BROWSER:
			what = "This browser can't play the format this video is in.";
			break;
		case Code.BAD_HTTP_STATUS:
		case Code.HTTP_ERROR:
		case Code.TIMEOUT:
			what = "Part of the video didn't arrive from the host. The connection may have dropped.";
			break;
		case Code.VIDEO_ERROR:
		case Code.MEDIA_SOURCE_OPERATION_FAILED:
		case Code.MEDIA_SOURCE_OPERATION_THREW:
			what = 'This browser hit an error decoding the video.';
			break;
		default:
			what = 'Playback failed.';
	}
	return `${what} (Shaka error ${code})`;
}

/** Shaka's current ABR bandwidth estimate, in bits per second. */
export function bandwidthEstimate(player: shaka.Player): number {
	const est = player.getStats().estimatedBandwidth;
	return Number.isFinite(est) ? est : 0;
}

/** A soundtrack as a viewer picks it: its audio rep id and the manifest's label for it. */
export type SoundtrackChoice = { repId: number; label: string; active: boolean };

/**
 * How much of the old soundtrack is kept playing while the new one arrives.
 * Clearing the buffer outright would drop this viewer's buffer to nothing,
 * which the readiness barrier would read as a stall and pause the room for.
 */
const SOUNDTRACK_SWITCH_MARGIN_SEC = 3;

/**
 * The soundtracks this player can play, in the manifest's order (the default
 * first). Read off the variants, which carry the rep id and are already
 * filtered to what this browser decodes, so a soundtrack the host can play
 * and this guest cannot is simply not offered here.
 */
export function soundtrackChoices(player: shaka.Player): SoundtrackChoice[] {
	const byRep = new Map<number, SoundtrackChoice>();
	for (const track of player.getVariantTracks()) {
		const repId = audioRepIdOf(track);
		if (repId === null) continue;
		const known = byRep.get(repId);
		if (known) {
			known.active ||= track.active;
			continue;
		}
		byRep.set(repId, { repId, label: track.label ?? track.language, active: track.active });
	}
	return [...byRep.values()].sort((a, b) => a.repId - b.repId);
}

/** Switch to the soundtrack the manifest labels `label`. False when there is none. */
export function chooseSoundtrack(player: shaka.Player, label: string): boolean {
	const track = player.getAudioTracks().find((t) => t.label === label);
	if (!track) return false;
	player.selectAudioTrack(track, SOUNDTRACK_SWITCH_MARGIN_SEC);
	return true;
}

/** Calls `cb` whenever the list or the choice may have changed. Returns the unsubscribe. */
export function onSoundtracksChanged(player: shaka.Player, cb: () => void): () => void {
	const events = ['trackschanged', 'variantchanged', 'adaptation'];
	for (const e of events) player.addEventListener(e, cb);
	return () => {
		for (const e of events) player.removeEventListener(e, cb);
	};
}

/** The active variant's soundtrack, i.e. its audio RepresentationID. */
export function currentSoundtrack(player: shaka.Player): number | null {
	const active = player.getVariantTracks().find((track) => track.active);
	return active === undefined ? null : audioRepIdOf(active);
}

function audioRepIdOf(track: shaka.extern.Track): number | null {
	const id = track.originalAudioId;
	if (id === null || !/^\d+$/.test(id)) return null;
	return Number(id);
}

/** The active variant's rung, i.e. its MPD RepresentationID. */
export function currentRung(player: shaka.Player): number | null {
	const active = player.getVariantTracks().find((track) => track.active);
	return active === undefined ? null : repIdOf(active);
}

function repIdOf(track: shaka.extern.Track): number | null {
	const id = track.originalVideoId;
	// Number('') is 0, and rep 0 is a real rung.
	if (id === null || !/^\d+$/.test(id)) return null;
	return Number(id);
}
