/**
 * HLS playlist parsing (RFC 8216), and why a stream cannot be relayed
 * (`mediaFault`). Pure text in, plain data out; hls-source.ts does the fetching.
 */

import type { Fault } from '$lib/protocol/control';
import { FaultError } from '$lib/protocol/control';
import type { ByteRange } from '$lib/media/remote';

/** A whole address, or a byte range of one. */
export type Piece = { readonly url: string; readonly range: ByteRange | null };

export type Segment = Piece & {
	/** From EXTINF. */
	readonly durationSec: number;
};

export type MediaPlaylist = {
	readonly kind: 'media';
	readonly segments: readonly Segment[];
	/** EXT-X-MAP: the init segment. Null when the pieces are not MP4 fragments. */
	readonly map: Piece | null;
	/** EXT-X-ENDLIST. Without it the stream is live. */
	readonly ended: boolean;
	/** EXT-X-KEY's METHOD, when the pieces are encrypted. */
	readonly encryption: string | null;
	/** An EXT-X-DISCONTINUITY or a second init segment part-way through: the timeline restarts. */
	readonly spliced: boolean;
	/** Tags found that change what the playlist means and are not handled here. */
	readonly unread: readonly string[];
};

/** EXT-X-STREAM-INF. */
export type Variant = {
	readonly url: string;
	/** BANDWIDTH: peak bits per second. */
	readonly bandwidth: number;
	readonly averageBandwidth: number | null;
	readonly width: number | null;
	readonly height: number | null;
	/** CODECS, split. Null when the playlist does not say. */
	readonly codecs: readonly string[] | null;
	/** AUDIO: the GROUP-ID of the EXT-X-MEDIA renditions carrying this variant's sound. */
	readonly audioGroup: string | null;
};

/** EXT-X-MEDIA TYPE=AUDIO. */
export type Rendition = {
	readonly groupId: string;
	readonly name: string;
	readonly language: string | null;
	readonly isDefault: boolean;
	readonly autoselect: boolean;
	/** Null when the sound is inside the variant's own pieces. */
	readonly url: string | null;
};

export type MasterPlaylist = {
	readonly kind: 'master';
	readonly variants: readonly Variant[];
	readonly audio: readonly Rendition[];
};

export type Playlist = MasterPlaylist | MediaPlaylist;

/**
 * The tallest variant taken as rep 0. Every lower rung is made by decoding
 * rep 0 on the host, so a larger one costs the host downlink and CPU. A stream
 * with nothing at or under this is taken at its smallest.
 */
export const MAX_REP0_HEIGHT = 1080;

export const SAVE_REMEDY =
	'Save it as one file first and pick that: ffmpeg -i "the link" -c copy film.mp4';

/** Ignoring these would be wrong: each changes which bytes are the film. */
const UNREAD_TAGS = ['EXT-X-GAP', 'EXT-X-DEFINE'];

const broken = (detail: string): FaultError => new FaultError({ code: 'damaged', detail });

/** Parses an attribute list: `KEY=value,KEY="quoted, with commas"`. Quotes are stripped. */
function attributes(list: string): Map<string, string> {
	const out = new Map<string, string>();
	for (const m of list.matchAll(/([A-Z0-9-]+)=("[^"]*"|[^",]*)/g)) {
		out.set(m[1], m[2].startsWith('"') ? m[2].slice(1, -1) : m[2]);
	}
	return out;
}

function resolved(uri: string, base: string): string {
	try {
		return new URL(uri, base).href;
	} catch {
		throw broken(`The playlist names an address that is not one: "${uri.slice(0, 80)}".`);
	}
}

/** A whole number of at least `min`, or null. */
function whole(text: string | undefined, min = 0): number | null {
	if (text === undefined || !/^\d+$/.test(text)) return null;
	const n = Number(text);
	return Number.isSafeInteger(n) && n >= min ? n : null;
}

/**
 * `n[@o]`: n bytes starting at o, or at `after` (where the previous range of
 * the same address ended) when o is left out.
 */
function byteRange(text: string, after: number | undefined): ByteRange {
	const [n, o] = text.trim().split('@');
	const length = whole(n, 1);
	const start = o === undefined ? (after ?? 0) : whole(o);
	if (length === null || start === null) {
		throw broken(`The playlist gives a byte range that cannot be read: "${text.slice(0, 40)}".`);
	}
	return { start, end: start + length };
}

const samePiece = (a: Piece, b: Piece): boolean =>
	a.url === b.url && a.range?.start === b.range?.start && a.range?.end === b.range?.end;

function parseMaster(lines: string[], base: string): MasterPlaylist {
	const variants: Variant[] = [];
	const audio: Rendition[] = [];
	let pending: Map<string, string> | null = null;

	for (const line of lines) {
		if (line.startsWith('#EXT-X-STREAM-INF:')) {
			pending = attributes(line.slice(line.indexOf(':') + 1));
		} else if (line.startsWith('#EXT-X-MEDIA:')) {
			const a = attributes(line.slice(line.indexOf(':') + 1));
			const groupId = a.get('GROUP-ID');
			if (a.get('TYPE') !== 'AUDIO' || !groupId) continue;
			const uri = a.get('URI');
			audio.push({
				groupId,
				name: a.get('NAME') ?? '',
				language: a.get('LANGUAGE') ?? null,
				isDefault: a.get('DEFAULT') === 'YES',
				autoselect: a.get('AUTOSELECT') === 'YES',
				url: uri ? resolved(uri, base) : null
			});
		} else if (!line.startsWith('#') && pending) {
			const size = /^(\d+)x(\d+)$/.exec(pending.get('RESOLUTION') ?? '');
			const codecs = pending.get('CODECS');
			variants.push({
				url: resolved(line, base),
				bandwidth: whole(pending.get('BANDWIDTH')) ?? 0,
				averageBandwidth: whole(pending.get('AVERAGE-BANDWIDTH'), 1),
				width: size ? Number(size[1]) : null,
				height: size ? Number(size[2]) : null,
				codecs: codecs
					? codecs
							.split(',')
							.map((c) => c.trim())
							.filter(Boolean)
					: null,
				audioGroup: pending.get('AUDIO') ?? null
			});
			pending = null;
		}
	}
	return { kind: 'master', variants, audio };
}

function parseMedia(lines: string[], base: string): MediaPlaylist {
	const segments: Segment[] = [];
	const unread = new Set<string>();
	// Where the last range of each address ended, for a range that gives no offset.
	const rangeEnds = new Map<string, number>();
	let map: Piece | null = null;
	let ended = false;
	let encryption: string | null = null;
	let spliced = false;
	let duration: number | null = null;
	let range: string | null = null;

	for (const line of lines) {
		if (line.startsWith('#EXTINF:')) {
			const sec = Number.parseFloat(line.slice('#EXTINF:'.length));
			duration = Number.isFinite(sec) && sec >= 0 ? sec : 0;
		} else if (line.startsWith('#EXT-X-BYTERANGE:')) {
			range = line.slice(line.indexOf(':') + 1);
		} else if (line.startsWith('#EXT-X-MAP:')) {
			const a = attributes(line.slice(line.indexOf(':') + 1));
			const uri = a.get('URI');
			if (!uri) throw broken('The playlist has an init segment with no address.');
			const mapRange = a.get('BYTERANGE');
			const next: Piece = {
				url: resolved(uri, base),
				range: mapRange ? byteRange(mapRange, 0) : null
			};
			// A different init segment, or one that arrives after pieces it does
			// not cover, starts a second recording.
			if (map ? !samePiece(map, next) : segments.length > 0) spliced = true;
			map ??= next;
		} else if (line.startsWith('#EXT-X-KEY:')) {
			const method = attributes(line.slice(line.indexOf(':') + 1)).get('METHOD');
			if (method && method !== 'NONE') encryption ??= method;
		} else if (line === '#EXT-X-DISCONTINUITY') {
			// Before the first piece it separates nothing.
			if (segments.length > 0) spliced = true;
		} else if (line === '#EXT-X-ENDLIST') {
			ended = true;
		} else if (line.startsWith('#EXT')) {
			const tag = line.split(':')[0].slice(1);
			if (UNREAD_TAGS.includes(tag)) unread.add(tag);
		} else if (!line.startsWith('#') && duration !== null) {
			const url = resolved(line, base);
			const pieceRange = range ? byteRange(range, rangeEnds.get(url)) : null;
			if (pieceRange) rangeEnds.set(url, pieceRange.end);
			segments.push({ url, range: pieceRange, durationSec: duration });
			duration = null;
			range = null;
		}
	}
	return { kind: 'media', segments, map, ended, encryption, spliced, unread: [...unread] };
}

/**
 * `baseUrl` is where the playlist was served from; its addresses are relative
 * to that. Throws a `FaultError` when the text is not a playlist or names
 * something unreadable. Whether the stream can be relayed is `mediaFault`'s call.
 */
export function parsePlaylist(text: string, baseUrl: string): Playlist {
	const lines = text
		.replace(/^\uFEFF/, '')
		.split(/\r?\n/)
		.map((line) => line.trim())
		.filter(Boolean);
	if (lines[0] !== '#EXTM3U') {
		throw broken('The stream gave something that is not a playlist where a playlist should be.');
	}
	// Only a master playlist lists variants.
	if (lines.some((line) => line.startsWith('#EXT-X-STREAM-INF:'))) {
		return parseMaster(lines, baseUrl);
	}
	return parseMedia(lines, baseUrl);
}

/**
 * Why the stream cannot be relayed, or null when it can. Its pieces are passed
 * on as rep 0 untouched, so it must be finished, unencrypted, MP4 fragments
 * behind one init segment, and one continuous recording. Encrypted and live
 * come first because saving to a file would not fix them.
 */
export function mediaFault(playlist: MediaPlaylist): Fault | null {
	if (playlist.encryption) {
		return {
			code: 'encrypted',
			detail: `This stream is encrypted (${playlist.encryption}), so its pieces cannot be passed on to the room as they are.`
		};
	}
	if (!playlist.ended) {
		return {
			code: 'live',
			detail:
				'This is a live stream: its playlist is still being added to. Only a finished recording can be watched together, because everyone has to be able to be at the same moment of it.'
		};
	}
	if (playlist.segments.length === 0) {
		return { code: 'damaged', detail: 'This stream lists no video at all: its playlist is empty.' };
	}
	if (!playlist.map) {
		return {
			code: 'container',
			detail:
				'This stream is kept as MPEG-TS pieces, and only a stream kept as MP4 pieces (fMP4) can be read so far.',
			remedy: SAVE_REMEDY
		};
	}
	if (playlist.spliced) {
		return {
			code: 'container',
			detail:
				'This stream is several recordings joined end to end, each starting its own clock, and only one continuous recording can be relayed so far.',
			remedy: SAVE_REMEDY
		};
	}
	if (playlist.unread.length > 0) {
		return {
			code: 'container',
			detail: `This stream's playlist uses ${playlist.unread.join(' and ')}, which is not read here, so parts of it would be played wrong.`,
			remedy: SAVE_REMEDY
		};
	}
	return null;
}

/** Whether an RFC 6381 codec string names audio. Anything else is taken as video. */
export const isAudioCodec = (codec: string): boolean =>
	/^(mp4a|ac-3|ec-3|ac-4|opus|flac|alac|dts)/i.test(codec);

const hasPicture = (v: Variant): boolean =>
	v.height !== null || (v.codecs?.some((c) => !isAudioCodec(c)) ?? false);

/**
 * Picks the variant to relay as rep 0, or null when the playlist offers none:
 * the best picture this browser plays natively, at or under `MAX_REP0_HEIGHT`
 * when there is one. `playable` is only asked about variants that state their
 * codecs; one that does not is judged later, from its init segment. When
 * nothing is playable the best of the rest is returned anyway, and the probe
 * decides whether it can be converted.
 */
export function chooseVariant(
	master: MasterPlaylist,
	playable: (variant: Variant) => boolean
): Variant | null {
	const withPicture = master.variants.filter(hasPicture);
	// An audio-only playlist is still relayed.
	const all = withPicture.length > 0 ? withPicture : [...master.variants];
	if (all.length === 0) return null;

	const natively = all.filter((v) => v.codecs === null || playable(v));
	const pool = natively.length > 0 ? natively : all;

	const best = (of: Variant[]): Variant =>
		of.reduce((a, b) =>
			(b.height ?? 0) > (a.height ?? 0) ||
			((b.height ?? 0) === (a.height ?? 0) && b.bandwidth > a.bandwidth)
				? b
				: a
		);
	const within = pool.filter((v) => (v.height ?? 0) <= MAX_REP0_HEIGHT);
	if (within.length > 0) return best(within);
	// Everything is over the cap: take the smallest.
	return pool.reduce((a, b) => ((b.height ?? 0) < (a.height ?? 0) ? b : a));
}

/**
 * The audio rendition for a variant: its group's DEFAULT, else AUTOSELECT,
 * else the first. Null when the variant names no group, which means its sound
 * (if any) is in its own pieces.
 */
export function audioFor(master: MasterPlaylist, variant: Variant): Rendition | null {
	if (!variant.audioGroup) return null;
	const group = master.audio.filter((r) => r.groupId === variant.audioGroup);
	return group.find((r) => r.isDefault) ?? group.find((r) => r.autoselect) ?? group[0] ?? null;
}
