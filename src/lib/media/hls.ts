/**
 * HLS playlists, read (RFC 8216): what a playlist's text says, and whether the
 * stream it describes is one this app can relay.
 *
 * Pure text in, plain data out. Nothing here fetches anything; hls-source.ts
 * does that, and decides what to do with what this module tells it.
 *
 * A stream is relayed, not played: the host passes the stream's own pieces on
 * as rep 0 and the room sees the same origin it sees for a file (PLAN.md 3).
 * That decides what a stream has to be. Its pieces must already be what a
 * guest's browser takes - MP4 fragments behind one init segment - because
 * nothing here re-wraps them, and it must be finished, in the clear, and one
 * continuous recording, because the room is somewhere on a single fixed
 * timeline together. Each thing a stream can be instead is named below
 * (`mediaFault`) rather than discovered later as a player error.
 */

import type { Fault } from '$lib/protocol/control';
import { FaultError } from '$lib/protocol/control';
import type { ByteRange } from '$lib/media/remote';

/** Somewhere bytes are kept: a whole address, or a range of one. */
export type Piece = { readonly url: string; readonly range: ByteRange | null };

export type Segment = Piece & {
	/** EXTINF: how long the playlist says this piece plays for. */
	readonly durationSec: number;
};

export type MediaPlaylist = {
	readonly kind: 'media';
	readonly segments: readonly Segment[];
	/** EXT-X-MAP: the init segment. Null when the pieces are not MP4 fragments. */
	readonly map: Piece | null;
	/** EXT-X-ENDLIST: nothing more will be added. Without it the stream is live. */
	readonly ended: boolean;
	/** EXT-X-KEY's method, when the pieces are encrypted. */
	readonly encryption: string | null;
	/**
	 * The pieces are not one run of one recording: an EXT-X-DISCONTINUITY or a
	 * second init segment part-way through, where the timeline starts again.
	 */
	readonly spliced: boolean;
	/** Tags that change what the playlist means and are not read here, by name. */
	readonly unread: readonly string[];
};

/** EXT-X-STREAM-INF: one rendering of the film, at one size and rate. */
export type Variant = {
	readonly url: string;
	/** BANDWIDTH: the peak, in bits per second, of everything this variant plays. */
	readonly bandwidth: number;
	readonly averageBandwidth: number | null;
	readonly width: number | null;
	readonly height: number | null;
	/** CODECS, split. Null when the playlist does not say. */
	readonly codecs: readonly string[] | null;
	/** AUDIO: the group of EXT-X-MEDIA renditions this variant's sound comes from. */
	readonly audioGroup: string | null;
};

/** EXT-X-MEDIA TYPE=AUDIO: one soundtrack. */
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
 * The tallest picture taken as rep 0 when the stream offers a choice. The
 * host's uplink is the room's only transport and every lower rung is made by
 * decoding rep 0, so a 4K rendering costs the host its downlink and its CPU to
 * serve guests who will mostly be sent 720p. A stream that offers nothing at
 * or under this is taken at its smallest.
 */
export const MAX_REP0_HEIGHT = 1080;

export const SAVE_REMEDY =
	'Save it as one file first and pick that: ffmpeg -i "the link" -c copy film.mp4';

/** Tags that are honoured by ignoring them would be wrong: each changes which bytes are the film. */
const UNREAD_TAGS = ['EXT-X-GAP', 'EXT-X-DEFINE'];

const broken = (detail: string): FaultError => new FaultError({ code: 'damaged', detail });

/**
 * An attribute list: `KEY=value,KEY="quoted, with commas"`. Quotes are taken
 * off, and nothing else is interpreted.
 */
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

/** A whole number of at least `min`, or null: lengths and offsets off the wire. */
function whole(text: string | undefined, min = 0): number | null {
	if (text === undefined || !/^\d+$/.test(text)) return null;
	const n = Number(text);
	return Number.isSafeInteger(n) && n >= min ? n : null;
}

/**
 * `n[@o]`: n bytes starting at o, or where the previous range of the same
 * address ended when o is left out.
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
	/** Where the last range of each address ended, for a range that gives no offset. */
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
			// A second init segment, or one that arrives after pieces it does not
			// cover, is a second recording as far as a decoder is concerned.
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
 * Reads a playlist. `baseUrl` is where it was served from, which is what the
 * addresses in it are relative to. Throws a `FaultError` when the text is not
 * a playlist or names something unreadable; a playlist that reads fine and
 * describes a stream that cannot be relayed is `mediaFault`'s to say.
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
	// A playlist is one kind or the other, and says which by what it lists.
	if (lines.some((line) => line.startsWith('#EXT-X-STREAM-INF:'))) {
		return parseMaster(lines, baseUrl);
	}
	return parseMedia(lines, baseUrl);
}

/**
 * Why the stream this playlist describes cannot be relayed, or null when it
 * can. In the order a host would want them: a stream that is encrypted or
 * live is not one that saving to a file would fix, so it is told that first.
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

/** Whether an RFC 6381 codec string names sound. Everything a stream states that is not, is picture. */
export const isAudioCodec = (codec: string): boolean =>
	/^(mp4a|ac-3|ec-3|ac-4|opus|flac|alac|dts)/i.test(codec);

const hasPicture = (v: Variant): boolean =>
	v.height !== null || (v.codecs?.some((c) => !isAudioCodec(c)) ?? false);

/**
 * Picks the rendering to relay as rep 0, or null when the playlist offers
 * none. The best picture this browser plays untouched, held to
 * `MAX_REP0_HEIGHT` when there is anything at or under it; the lower rungs
 * are made from it here, as they are for a file.
 *
 * `playable` is the browser's answer for a variant that states its codecs. One
 * that does not state them is taken at its word and judged when its init
 * segment has been read. When nothing is playable the best of the rest is
 * returned all the same: the probe will say whether it can be converted, and
 * by name if it cannot.
 */
export function chooseVariant(
	master: MasterPlaylist,
	playable: (variant: Variant) => boolean
): Variant | null {
	const withPicture = master.variants.filter(hasPicture);
	// A playlist of sound only is a film with no picture, and is played as one.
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
	// Everything is larger than we would choose: the least of it.
	return pool.reduce((a, b) => ((b.height ?? 0) < (a.height ?? 0) ? b : a));
}

/**
 * The soundtrack that goes with a variant: its group's default, as every
 * player picks when nobody has asked for another. Null when the variant names
 * no group, which means its sound (if any) is in its own pieces.
 */
export function audioFor(master: MasterPlaylist, variant: Variant): Rendition | null {
	if (!variant.audioGroup) return null;
	const group = master.audio.filter((r) => r.groupId === variant.audioGroup);
	return group.find((r) => r.isDefault) ?? group.find((r) => r.autoselect) ?? group[0] ?? null;
}
