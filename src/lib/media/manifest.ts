/**
 * DASH MPD generation. Segments are cut on sync samples, so durations are not
 * uniform: the manifest uses SegmentTemplate + SegmentTimeline, never
 * @duration. Each AdaptationSet has one timeline shared by every
 * Representation, so all rungs have the same boundaries and timescale.
 */

import type { Track } from '$lib/protocol/control';
import {
	SEGMENT_TARGET_SEC,
	type ManifestInput,
	type ManifestSoundtrack,
	type RepresentationInfo,
	type TrackIndex
} from '$lib/media/types';

export const SCHEME = 'syncstream';

/**
 * Root of every segment URI in the manifest. `$lib/media/shaka/scheme.ts`
 * parses these and must change with this module:
 *   syncstream://rep/{repId}/{track}/init
 *   syncstream://rep/{repId}/{track}/seg/{segIdx}
 */
export function segmentUriBase(): string {
	return `${SCHEME}://rep`;
}

export type MpdExtras = {
	/** DASH @frameRate: an integer or a "num/den" ratio. Build it with frameRateAttr(). */
	frameRate?: string;
};

/** NTSC rates are exact rationals. "23.976" is not a valid @frameRate. */
const NTSC_RATES: ReadonlyArray<readonly [number, string]> = [
	[24000 / 1001, '24000/1001'],
	[30000 / 1001, '30000/1001'],
	[60000 / 1001, '60000/1001'],
	[120000 / 1001, '120000/1001']
];

export function frameRateAttr(fps: number): string | null {
	if (!Number.isFinite(fps) || fps <= 0) return null;
	for (const [rate, text] of NTSC_RATES) {
		if (Math.abs(fps - rate) < 0.01) return text;
	}
	if (Math.abs(fps - Math.round(fps)) < 0.001) return String(Math.round(fps));
	return `${Math.round(fps * 1000)}/1000`;
}

/** Rounds to whole milliseconds before decomposing, so 59.9996s renders as PT1M, not PT60S. */
function iso8601Duration(seconds: number): string {
	if (!Number.isFinite(seconds) || seconds <= 0) return 'PT0S';
	const totalMs = Math.round(seconds * 1000);
	const hours = Math.floor(totalMs / 3_600_000);
	const minutes = Math.floor((totalMs % 3_600_000) / 60_000);
	const secs = Math.floor((totalMs % 60_000) / 1000);
	const millis = totalMs % 1000;

	let out = 'PT';
	if (hours > 0) out += `${hours}H`;
	if (minutes > 0) out += `${minutes}M`;
	// The S component is only omitted when a larger one already carried the value.
	if (secs > 0 || millis > 0 || out === 'PT') {
		const frac = millis === 0 ? '' : `.${String(millis).padStart(3, '0').replace(/0+$/, '')}`;
		out += `${secs}${frac}S`;
	}
	return out;
}

function esc(value: string): string {
	return escText(value).replace(/"/g, '&quot;').replace(/'/g, '&apos;');
}

/** For element text, such as a soundtrack's label: the film's own words. */
function escText(value: string): string {
	return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

/** Timescale units and bandwidths are xs:unsignedInt/Long, so a float is invalid. */
function int(value: number, min = 0): string {
	const rounded = Number.isFinite(value) ? Math.round(value) : min;
	return String(Math.max(min, rounded));
}

function initTemplate(track: Track): string {
	return `${segmentUriBase()}/$RepresentationID$/${track}/init`;
}

function mediaTemplate(track: Track): string {
	return `${segmentUriBase()}/$RepresentationID$/${track}/seg/$Number$`;
}

/**
 * Rounds once, up front: contiguity, run-length compression and the duration
 * must all be computed on the exact integers emitted.
 */
function roundedSegments(index: TrackIndex): { time: number; duration: number }[] {
	return index.segments.map((s) => ({
		time: Math.max(0, Math.round(s.time)),
		duration: Math.max(1, Math.round(s.duration))
	}));
}

/** The timescale as emitted, so callers cannot divide by a different one. */
function emittedTimescale(index: TrackIndex): number {
	return Math.max(1, Math.round(index.timescale));
}

/**
 * Where this track's presentation ends, in seconds, per the <S> elements
 * emitted. S@t values are decode times: B-frames push the end later
 * (`presentationEnd`), and the edit list pulls it earlier (`presentationOffset`
 * at the front, `presentationDurationSec` if it stops the track early).
 */
function timelineEndSec(index: TrackIndex): number {
	const segs = roundedSegments(index);
	if (segs.length === 0) return 0;
	const last = segs[segs.length - 1];
	const shown = Math.max(last.time + last.duration, Math.round(index.presentationEnd));
	const end = (shown - emittedOffset(index)) / emittedTimescale(index);
	return Math.max(0, Math.min(end, index.presentationDurationSec ?? Infinity));
}

function emittedOffset(index: TrackIndex): number {
	return Math.max(0, Math.round(index.presentationOffset));
}

/**
 * <S t= d= r=> with run-length compression. `r` counts additional repeats and
 * may only span segments that are equal in duration and contiguous.
 */
function segmentTimeline(index: TrackIndex, pad: string): string[] {
	const segs = roundedSegments(index);
	const lines: string[] = [];
	let cursor: number | null = null;

	for (let i = 0; i < segs.length;) {
		const first = segs[i];
		let repeat = 0;
		while (i + repeat + 1 < segs.length) {
			const prev = segs[i + repeat];
			const next = segs[i + repeat + 1];
			if (next.duration !== first.duration) break;
			if (next.time !== prev.time + prev.duration) break;
			repeat++;
		}

		const attrs: string[] = [];
		// t is only required on the first S and after a gap.
		if (cursor === null || first.time !== cursor) attrs.push(`t="${first.time}"`);
		attrs.push(`d="${first.duration}"`);
		if (repeat > 0) attrs.push(`r="${repeat}"`);
		lines.push(`${pad}<S ${attrs.join(' ')}/>`);

		cursor = first.time + first.duration * (repeat + 1);
		i += repeat + 1;
	}
	return lines;
}

function segmentTemplate(index: TrackIndex, track: Track, pad: string): string[] {
	// The S values are raw media timestamps in the TrackIndex's timescale.
	// presentationTimeOffset is the media time that plays at zero, from the
	// file's edit list. It is per track: video and audio offsets differ and are
	// in different units.
	const offset = emittedOffset(index);
	const open =
		`${pad}<SegmentTemplate timescale="${emittedTimescale(index)}" startNumber="0"` +
		(offset > 0 ? ` presentationTimeOffset="${offset}"` : '') +
		` initialization="${esc(initTemplate(track))}"` +
		` media="${esc(mediaTemplate(track))}">`;
	return [
		open,
		`${pad}  <SegmentTimeline>`,
		...segmentTimeline(index, `${pad}    `),
		`${pad}  </SegmentTimeline>`,
		`${pad}</SegmentTemplate>`
	];
}

function videoAdaptationSet(index: TrackIndex, reps: RepresentationInfo[], extras: MpdExtras) {
	const pad = '    ';
	const maxWidth = Math.max(...reps.map((r) => r.width ?? 0));
	const maxHeight = Math.max(...reps.map((r) => r.height ?? 0));

	const attrs = [
		'id="0"',
		'contentType="video"',
		`mimeType="${esc(reps[0].mimeType)}"`,
		'segmentAlignment="true"',
		'subsegmentAlignment="true"',
		'startWithSAP="1"',
		'subsegmentStartsWithSAP="1"'
	];
	if (maxWidth > 0) attrs.push(`maxWidth="${int(maxWidth)}"`);
	if (maxHeight > 0) attrs.push(`maxHeight="${int(maxHeight)}"`);
	// The ladder never changes frame rate, so every Representation inherits it.
	if (extras.frameRate) attrs.push(`frameRate="${esc(extras.frameRate)}"`);

	const lines = [`${pad}<AdaptationSet ${attrs.join(' ')}>`];
	lines.push(...segmentTemplate(index, 'video', `${pad}  `));
	for (const rep of reps) {
		const repAttrs = [
			`id="${int(rep.repId)}"`,
			`codecs="${esc(rep.codec)}"`,
			`bandwidth="${int(rep.bandwidth, 1)}"`
		];
		if (rep.width) repAttrs.push(`width="${int(rep.width)}"`);
		if (rep.height) repAttrs.push(`height="${int(rep.height)}"`);
		lines.push(`${pad}  <Representation ${repAttrs.join(' ')}/>`);
	}
	lines.push(`${pad}</AdaptationSet>`);
	return lines;
}

const CHANNEL_CONFIG_SCHEME = 'urn:mpeg:dash:23003:3:audio_channel_configuration:2011';

const ROLE_SCHEME = 'urn:mpeg:dash:role:2011';

/**
 * One soundtrack. Audio is never re-encoded for bitrate, so the
 * set holds one Representation and video rung selection can never reach it.
 * Each soundtrack has a set of its own because each has its own grid: another
 * timescale or frame size cuts at slightly different times.
 *
 * The Label is what a player lists and selects by, so labels are unique
 * (soundtracks.ts). The first soundtrack is the default, and Role main is
 * what tells the player to start on it.
 */
function audioAdaptationSet(s: ManifestSoundtrack, position: number) {
	const pad = '    ';
	const { rep } = s;
	const attrs = [
		`id="${int(position + 1)}"`,
		'contentType="audio"',
		`mimeType="${esc(rep.mimeType)}"`,
		`lang="${esc(s.language)}"`,
		'segmentAlignment="true"',
		'subsegmentAlignment="true"',
		'startWithSAP="1"',
		'subsegmentStartsWithSAP="1"'
	];
	const repAttrs = [
		`id="${int(rep.repId)}"`,
		`codecs="${esc(rep.codec)}"`,
		`bandwidth="${int(rep.bandwidth, 1)}"`
	];
	if (rep.audioSampleRate) repAttrs.push(`audioSamplingRate="${int(rep.audioSampleRate)}"`);
	return [
		`${pad}<AdaptationSet ${attrs.join(' ')}>`,
		`${pad}  <Label>${escText(s.label)}</Label>`,
		`${pad}  <Role schemeIdUri="${ROLE_SCHEME}" value="${position === 0 ? 'main' : 'alternate'}"/>`,
		...segmentTemplate(s.index, 'audio', `${pad}  `),
		`${pad}  <Representation ${repAttrs.join(' ')}>`,
		`${pad}    <AudioChannelConfiguration schemeIdUri="${CHANNEL_CONFIG_SCHEME}"` +
			` value="${int(rep.audioChannels ?? 2, 1)}"/>`,
		`${pad}  </Representation>`,
		`${pad}</AdaptationSet>`
	];
}

/**
 * A static (VOD) MPD over syncstream:// segment URIs. The profile is
 * isoff-live because isoff-on-demand requires a single self-indexed Segment
 * per Representation (SegmentBase + sidx).
 */
export function buildMpd(input: ManifestInput, extras: MpdExtras = {}): string {
	const video =
		input.video && input.video.reps.length > 0 && input.video.index.segments.length > 0
			? input.video
			: null;
	const soundtracks = input.soundtracks.filter((s) => s.index.segments.length > 0);

	// Measured off the emitted timeline, not `input.durationSec`. S@t values are
	// absolute media timestamps while `durationSec` is a span; where the two
	// disagree, Shaka clamps the final segment's end to the stated duration and
	// the tail of the film never plays.
	const timelineEnd = Math.max(
		video ? timelineEndSec(video.index) : 0,
		...soundtracks.map((s) => timelineEndSec(s.index))
	);
	const duration = iso8601Duration(timelineEnd > 0 ? timelineEnd : input.durationSec);
	const lines: string[] = [
		'<?xml version="1.0" encoding="utf-8"?>',
		'<MPD xmlns="urn:mpeg:dash:schema:mpd:2011"',
		'  xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance"',
		'  xsi:schemaLocation="urn:mpeg:dash:schema:mpd:2011 DASH-MPD.xsd"',
		'  type="static"',
		'  profiles="urn:mpeg:dash:profile:isoff-live:2011"',
		`  minBufferTime="${iso8601Duration(SEGMENT_TARGET_SEC)}"`,
		`  mediaPresentationDuration="${duration}">`,
		`  <Period id="0" start="PT0S" duration="${duration}">`
	];

	if (video) lines.push(...videoAdaptationSet(video.index, video.reps, extras));
	soundtracks.forEach((s, i) => lines.push(...audioAdaptationSet(s, i)));

	lines.push('  </Period>', '</MPD>', '');
	return lines.join('\n');
}
