/**
 * JSON control protocol. The host is the sole authority for playback state and
 * media bytes: guests send intent, never state, and the only guest-to-guest
 * traffic is mesh segment exchange. `state` carries absolute values, never
 * relative toggles, so it is idempotent and safe to re-apply or drop.
 */

export type Track = 'video' | 'audio';

/** segIdx sentinel for a representation's init segment. */
export const INIT_SEGMENT = -1;

export type Role = 'host' | 'guest';

/** The stable part of a Fault: what the UI picks its advice by and what a test asserts. */
export type FaultCode =
	/**
	 * Not something the origin can index: another container, an MP4 that is
	 * already fragmented, or a stream kept in a shape that cannot be relayed.
	 */
	| 'container'
	/** No usable index: a truncated or damaged MP4, or a stream whose playlist is broken. */
	| 'damaged'
	/** A track's codec cannot be decoded on the host, so it cannot be served. */
	| 'codec'
	/** Keyframes too far apart to cut a seekable segment grid. */
	| 'keyframes'
	/** No audio and no video track at all. */
	| 'empty'
	/** The host's browser lacks something the pipeline needs (MSE, WebCodecs). */
	| 'browser'
	/** The file needs converting and the encoder could not start. */
	| 'encoder'
	/** The picker's own refusals: a folder, several files, a non-video. */
	| 'not-video'
	/** This browser cannot play the stream the host is serving. */
	| 'unsupported-here'
	/** What was pasted is not a link this page can try: malformed, the wrong scheme, a web page. */
	| 'link'
	/** The link's server answers, but does not let another site's page read the answer. */
	| 'cors'
	/** The link's server cannot be asked for part of the file, only all of it. */
	| 'ranges'
	/** Nothing answered at the link, or it stopped answering. */
	| 'unreachable'
	/** The link's server answered with an error: expired, missing, failing. */
	| 'http'
	/** The link is a stream still being broadcast, with no fixed timeline to share. */
	| 'live'
	/** The link is a stream whose pieces are encrypted, so they cannot be passed on. */
	| 'encrypted'
	| 'unknown';

/** A failure that reaches a person. Every screen renders one through FaultNotice. */
export type Fault = {
	code: FaultCode;
	/** One sentence naming the cause, written for whoever owns the thing that failed. */
	detail: string;
	/** What the reader can do about it, when there is something. */
	remedy?: string;
};

export class FaultError extends Error {
	readonly fault: Fault;
	constructor(fault: Fault) {
		super(fault.detail);
		this.name = 'FaultError';
		this.fault = fault;
	}
}

/** Any thrown thing as a Fault. `code` applies only when `err` is not a FaultError. */
export function faultOf(err: unknown, code: FaultCode = 'unknown'): Fault {
	if (err instanceof FaultError) return err.fault;
	const detail = err instanceof Error ? err.message : String(err);
	return { code, detail };
}

/** Runtime check for a Fault off the wire. A peer's message is typed, not trusted. */
export function isFault(x: unknown): x is Fault {
	if (typeof x !== 'object' || x === null) return false;
	const f = x as Record<string, unknown>;
	return (
		typeof f.code === 'string' &&
		typeof f.detail === 'string' &&
		(f.remedy === undefined || typeof f.remedy === 'string')
	);
}

/** First message on every control channel. Also how a would-be host finds a room code occupied. */
export type Hello = { t: 'hello'; role: Role; name: string };

/**
 * A peer's chosen name, replacing the fallback on its `hello`. A guest sends it
 * to the host, who re-states the roster; the host broadcasts its own.
 */
export type Rename = { t: 'rename'; name: string };

/** Host to guests: the film is being segmented and the manifest is valid. */
export type Ready = {
	t: 'ready';
	/**
	 * The manifest, gzipped and in base64 (`packMpd`). A control message has to
	 * fit one data channel message (256KB in Chrome), and every soundtrack adds
	 * a timeline to the manifest: a long film with several overran it as text.
	 */
	mpdGz: string;
	duration: number;
	title: string;
	/**
	 * A fresh random id per `setFile`. Segment keys repeat across films, so every
	 * segment request and cache announcement carries it. Guests also dedupe a
	 * repeated `ready` by it.
	 */
	film: string;
	/** Segment count of the grid. Not derivable from duration: a stream's grid is its publisher's. */
	segments: number;
	/** Warm rungs (see `Rungs`). Here too because the guest picks its first variant as `ready` lands. */
	rungs: number[];
};

/** Host to guests: the host cannot serve this file at all. */
export type Unplayable = { t: 'unplayable'; fault: Fault };

/** Host to guests: a change of film failed. The film already on keeps playing. */
export type SwitchFailed = { t: 'switchFailed'; title: string; fault: Fault };

/** Guest to host: its player could not load the film. The host stops waiting on it at the barrier. */
export type CannotPlay = { t: 'cannotPlay'; film: string; fault: Fault };

/** Host to guests: the link behind the film stopped answering, or with `fault` null, recovered. */
export type SourceFault = { t: 'sourceFault'; film: string; fault: Fault | null };

/** The payload comes back on the data channel as SegData frames keyed by `reqId`. */
export type SegReq = {
	t: 'segReq';
	reqId: number;
	repId: number;
	track: Track;
	/** INIT_SEGMENT for the init segment. */
	segIdx: number;
	/** The film this key belongs to (see `Ready.film`). */
	film: string;
};

export type SegErr = { t: 'segErr'; reqId: number; reason: string };

export type SegCancel = { t: 'segCancel'; reqId: number };

/** Clock sync. The guest pings with its send time `t0`; the host answers with its clock `t1`. */
export type Ping = { t: 'ping'; t0: number };
export type Pong = { t: 'pong'; t0: number; t1: number };

/** Host to guests: authoritative playback state. `seq` is monotonic; guests drop stale ones. */
export type State = {
	t: 'state';
	playing: boolean;
	/** Seconds. */
	mediaTime: number;
	/** The host's nowMs() when `mediaTime` was read, in milliseconds. */
	atHostClock: number;
	seq: number;
};

/**
 * Guest asks; the host decides and broadcasts. A guest may ask for play or
 * pause only: scrubbing is the host's alone, so a guest's `seek` is dropped on
 * arrival. `seek` stays in the type because the host's own controls go through
 * the same funnel.
 */
export type Intent = {
	t: 'intent';
	action: 'play' | 'pause' | 'seek';
	mediaTime: number;
};

/**
 * Whether the host acts on a guest's intent: play and pause always, a seek only
 * while the host lets guests skip. Checked on arrival, because a guest is a peer
 * we do not control and its page may not have heard the rule change yet.
 */
export function guestMayAsk(i: Intent, guestsSeek = false): boolean {
	return i.action === 'play' || i.action === 'pause' || (guestsSeek && i.action === 'seek');
}

/**
 * Host to guests: the room's rules a guest's page has to draw. Sent on hello
 * and on every change. Off until the host turns it on.
 */
export type Rules = { t: 'rules'; guestsSeek: boolean };

/**
 * Host to each guest: who paused the film. `by` is null when nobody did (a
 * barrier hold, or the film ended). `you` marks the recipient as the pauser.
 */
export type Paused = { t: 'paused'; by: string | null; you: boolean };

/** Guest to host: buffer health for the readiness barrier. */
export type Status = {
	t: 'status';
	bufferedAhead: number;
	/** Fully buffered through the ending, or already ended. Older guests omit it. */
	atEnd?: boolean;
	rung: number | null;
	throughput: number;
	name: string;
};

/**
 * Host to each guest: who the room is waiting for. `on` excludes the recipient;
 * `you` says whether the recipient is being waited on too.
 */
export type Waiting = { t: 'waiting'; on: string[]; you: boolean };

/**
 * Host to each guest: who is in the room. `guests` excludes the recipient. A
 * guest cannot derive this from its own peers: mesh links are not exhaustive.
 */
export type Roster = { t: 'roster'; host: string; guests: string[] };

/**
 * Host to guests: which rungs are warm enough to select. The MPD lists every
 * rung the host can produce; warmth lands on Shaka's `abr.restrictions`.
 */
export type Rungs = { t: 'rungs'; available: number[] };

/** Mesh: a guest tells the host's tracker which keys it holds, and asks it who holds others. */
export type Have = { t: 'have'; film: string; keys: string[] };
export type SourcesReq = { t: 'sourcesReq'; reqId: number; film: string; keys: string[] };
export type SourcesRes = { t: 'sourcesRes'; reqId: number; sources: Record<string, string[]> };

/**
 * Host to each guest: its prefetch stripe, the segments where
 * `segIdx % of === slot`, at every rung in `rungs` (what the room is playing).
 * Re-dealt on every join and leave; a stale plan only costs duplicate fetches.
 */
export type MeshPlan = { t: 'meshPlan'; slot: number; of: number; rungs: number[] };

export type ControlMessage =
	| Hello
	| Rename
	| Ready
	| Unplayable
	| SwitchFailed
	| CannotPlay
	| SourceFault
	| SegReq
	| SegErr
	| SegCancel
	| Ping
	| Pong
	| State
	| Intent
	| Paused
	| Status
	| Waiting
	| Roster
	| Rules
	| Rungs
	| Have
	| SourcesReq
	| SourcesRes
	| MeshPlan;

/** Key for a segment in caches, `have` sets, and the mesh tracker. */
export function segKey(repId: number, track: Track, segIdx: number): string {
	return `${repId}/${track}/${segIdx}`;
}

export function parseSegKey(key: string): { repId: number; track: Track; segIdx: number } | null {
	const parts = key.split('/');
	if (parts.length !== 3) return null;
	const repId = Number(parts[0]);
	const segIdx = Number(parts[2]);
	const track = parts[1];
	if (!Number.isInteger(repId) || !Number.isInteger(segIdx)) return null;
	if (track !== 'video' && track !== 'audio') return null;
	return { repId, track, segIdx };
}

/** No real manifest inflates past this; a `ready` that does is not one. */
const MPD_MAX_BYTES = 16 * 1024 * 1024;

/** A manifest as `Ready.mpdGz` carries it. */
export async function packMpd(mpd: string): Promise<string> {
	const gz = new Uint8Array(
		await new Response(
			new Blob([mpd]).stream().pipeThrough(new CompressionStream('gzip'))
		).arrayBuffer()
	);
	let binary = '';
	const STEP = 0x8000;
	for (let i = 0; i < gz.length; i += STEP) {
		binary += String.fromCharCode(...gz.subarray(i, i + STEP));
	}
	return btoa(binary);
}

/** The manifest out of `Ready.mpdGz`. Rejects on anything that is not one `packMpd` made. */
export async function unpackMpd(packed: string): Promise<string> {
	const gz = Uint8Array.from(atob(packed), (c) => c.charCodeAt(0));
	const reader = new Blob([gz]).stream().pipeThrough(new DecompressionStream('gzip')).getReader();
	const decoder = new TextDecoder();
	let mpd = '';
	let size = 0;
	for (;;) {
		const { done, value } = await reader.read();
		if (done) break;
		size += value.byteLength;
		if (size > MPD_MAX_BYTES) {
			await reader.cancel();
			throw new Error('The host sent a manifest too large to be one.');
		}
		mpd += decoder.decode(value, { stream: true });
	}
	return mpd + decoder.decode();
}

export function encodeControl(msg: ControlMessage): string {
	return JSON.stringify(msg);
}

/** Returns null on garbage rather than throwing. Only `t` is checked: typed, not validated. */
export function decodeControl(raw: string): ControlMessage | null {
	let val: unknown;
	try {
		val = JSON.parse(raw);
	} catch {
		return null;
	}
	if (typeof val !== 'object' || val === null) return null;
	const t = (val as { t?: unknown }).t;
	if (typeof t !== 'string') return null;
	return val as ControlMessage;
}
