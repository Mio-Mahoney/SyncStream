/**
 * The host broadcasts absolute playback state, never a relative toggle, so a
 * state can be dropped, duplicated or reordered and still converge. Guests send
 * intent and apply state; they never send state to each other.
 *
 * Units: mediaTime and currentTime are SECONDS. atHostClock and hostNow() are
 * MILLISECONDS in the nowMs() domain.
 */

import type { Intent, State } from '$lib/protocol/control';
import { ClockSync, nowMs } from '$lib/sync/clock';

export const HEARTBEAT_MS = 1000;
export const CORRECT_MS = 250;

/** Below this the error is not worth touching playback for. */
export const DEADBAND_SEC = 0.05;

/** Max rate deviation. 5% is under the ~6% where pitch shift becomes audible. */
export const MAX_NUDGE = 0.05;

/** At or above this, rate correction would take >10s. Take the visible seek. */
export const HARD_SEEK_SEC = 0.5;

/** Buffer depth that trips the barrier, and the deeper one that clears it. */
export const BARRIER_LOW_SEC = 1;
export const BARRIER_HIGH_SEC = 5;

/** A guest that has not reported in this long is treated as gone, not as stalled. */
export const BARRIER_STALE_MS = 5000;

/** HTMLMediaElement.HAVE_METADATA, without touching the global in a test env. */
const HAVE_METADATA = 1;
/** HTMLMediaElement.HAVE_FUTURE_DATA: enough buffered that the element is advancing. */
const HAVE_FUTURE_DATA = 3;

function clamp(v: number, lo: number, hi: number): number {
	return v < lo ? lo : v > hi ? hi : v;
}

function isState(s: State): boolean {
	return (
		typeof s.playing === 'boolean' &&
		Number.isFinite(s.mediaTime) &&
		Number.isFinite(s.atHostClock) &&
		Number.isFinite(s.seq)
	);
}

/** `duration` is NaN until metadata loads; there is no upper bound until then. */
function clampToMedia(video: HTMLMediaElement, t: number): number {
	const d = video.duration;
	return clamp(t, 0, Number.isFinite(d) ? d : Infinity);
}

/**
 * `waiting` and `playing` are the start and end of a host-side stall, which
 * guests must hear about at once rather than extrapolate through.
 */
const ANCHOR_EVENTS = ['play', 'pause', 'seeked', 'playing', 'waiting'] as const;

export class HostState {
	private readonly video: HTMLMediaElement;
	private readonly broadcast: (s: State) => void;
	private readonly onAnchor = () => this.emit();
	private seq = 0;
	private timer: ReturnType<typeof setInterval> | null = null;
	/** True only when *we* stopped playback, which is what makes resume() safe. */
	private autoPaused = false;
	private leadIn = 0;

	constructor(video: HTMLMediaElement, broadcast: (s: State) => void) {
		this.video = video;
		this.broadcast = broadcast;
	}

	/**
	 * Seconds added to this element's time to get `mediaTime` on the wire, which
	 * is a position in the stream guests play. A host playing the file off disk
	 * is behind that by `Origin.leadInSec`; zero when it plays the stream itself.
	 */
	get leadInSec(): number {
		return this.leadIn;
	}

	setLeadIn(seconds: number): void {
		this.leadIn = Number.isFinite(seconds) && seconds > 0 ? seconds : 0;
	}

	start(): void {
		if (this.timer !== null) return;
		for (const e of ANCHOR_EVENTS) this.video.addEventListener(e, this.onAnchor);
		// The heartbeat bounds how long a guest's extrapolation error can accumulate.
		this.timer = setInterval(() => this.emit(), HEARTBEAT_MS);
		this.emit();
	}

	stop(): void {
		for (const e of ANCHOR_EVENTS) this.video.removeEventListener(e, this.onAnchor);
		if (this.timer !== null) {
			clearInterval(this.timer);
			this.timer = null;
		}
	}

	/** Mints a new seq on every call. */
	snapshot(): State {
		return {
			t: 'state',
			// Advancing, not merely unpaused: a buffering host is `paused === false`
			// at a frozen currentTime, and guests must not extrapolate past it.
			playing: !this.video.paused && this.video.readyState >= HAVE_FUTURE_DATA,
			mediaTime: this.video.currentTime + this.leadIn,
			atHostClock: nowMs(),
			seq: ++this.seq
		};
	}

	/** mediaTime is honoured only for a seek, so a lagging guest's play/pause cannot move the room. */
	applyIntent(i: Intent): void {
		switch (i.action) {
			case 'play':
				// An explicit play overrides the barrier's brake.
				this.autoPaused = false;
				this.play();
				break;
			case 'pause':
				this.autoPaused = false;
				this.video.pause();
				break;
			case 'seek':
				if (!Number.isFinite(i.mediaTime)) return;
				this.video.currentTime = clampToMedia(this.video, i.mediaTime - this.leadIn);
				break;
			default:
				return;
		}
		// `seeked` only fires once the seek completes, so emit now as well.
		this.emit();
	}

	/**
	 * The readiness barrier's brake. Only a pause that actually stopped playback
	 * is resumable, so the barrier lifting never undoes a deliberate pause.
	 */
	pause(): void {
		if (this.video.paused) return;
		this.autoPaused = true;
		this.video.pause();
		this.emit();
	}

	resume(): void {
		if (!this.autoPaused) return;
		this.autoPaused = false;
		this.play();
		this.emit();
	}

	private play(): void {
		// Rejects under the autoplay policy; the `pause` event that follows
		// re-broadcasts the true state.
		void this.video.play().catch(() => undefined);
	}

	private emit(): void {
		this.broadcast(this.snapshot());
	}
}

export class GuestSync {
	private readonly video: HTMLMediaElement;
	private readonly clock: ClockSync;
	private timer: ReturnType<typeof setInterval> | null = null;
	private state: State | null = null;
	private err = 0;
	private playPending = false;

	constructor(video: HTMLMediaElement, clock: ClockSync) {
		this.video = video;
		this.clock = clock;
	}

	/** Last measured error in seconds, signed: positive means we are behind. */
	get drift(): number {
		return this.err;
	}

	get lastState(): State | null {
		return this.state;
	}

	start(): void {
		if (this.timer !== null) return;
		this.timer = setInterval(() => this.correct(), CORRECT_MS);
		this.correct();
	}

	stop(): void {
		if (this.timer !== null) {
			clearInterval(this.timer);
			this.timer = null;
		}
		this.setRate(1);
	}

	/** For a new host page: `seq` restarts at 1 there and would lose to the old page's last. */
	reset(): void {
		this.state = null;
		this.seekFrom = null;
		this.err = 0;
	}

	apply(s: State): void {
		if (!isState(s)) return;
		// Equal seq is a duplicate: the host mints seq and atHostClock together.
		if (this.state && s.seq <= this.state.seq) return;
		this.state = s;
		this.correct();
	}

	/** The state whose hard seek is in flight, so a newer seek by the host can be told apart from it. */
	private seekFrom: State | null = null;

	private correct(): void {
		const s = this.state;
		if (!s) return;
		// Before the seeking guard: a slow seek must not hold back a pause.
		if (this.video.readyState < HAVE_METADATA) return;
		this.follow(s);

		// currentTime already reads as the target of the in-flight seek, so only a
		// different seek by the host may interrupt it.
		if (this.video.seeking) {
			if (this.seekFrom && this.supersedes(s, this.seekFrom)) {
				this.seekFrom = s;
				this.video.currentTime = clampToMedia(this.video, this.targetOf(s));
			}
			return;
		}
		this.seekFrom = null;

		// Until the first pong hostNow() is our own clock, and the skew between
		// two machines would read as a hard seek. A paused state does not extrapolate.
		if (s.playing && this.clock.samples === 0) return;

		const target = this.targetOf(s);
		const err = target - this.video.currentTime;
		this.err = err;

		const mag = Math.abs(err);
		if (mag >= HARD_SEEK_SEC) {
			this.setRate(1);
			this.seekFrom = s;
			this.video.currentTime = clampToMedia(this.video, target);
		} else if (s.playing && mag >= DEADBAND_SEC) {
			// Converges a 0.5s error in 10s. Behind (err > 0) means speed up.
			this.setRate(1 + clamp(err, -MAX_NUDGE, MAX_NUDGE));
		} else {
			this.setRate(1);
		}
	}

	/** Where the host is now, per `s`. The one place seconds and milliseconds meet. */
	private targetOf(s: State): number {
		const elapsedSec = (this.clock.hostNow() - s.atHostClock) / 1000;
		return s.playing ? s.mediaTime + elapsedSec : s.mediaTime;
	}

	/** Whether `next` is a new seek rather than `from` a moment later, allowing for playback between. */
	private supersedes(next: State, from: State): boolean {
		if (next === from) return false;
		const elapsedSec = from.playing ? (next.atHostClock - from.atHostClock) / 1000 : 0;
		const predicted = from.mediaTime + elapsedSec;
		return Math.abs(next.mediaTime - predicted) >= HARD_SEEK_SEC;
	}

	/** Runs every tick, not only on change: the autoplay policy can refuse play(), so it is retried. */
	private follow(s: State): void {
		if (!s.playing) {
			if (!this.video.paused) this.video.pause();
			return;
		}
		if (!this.video.paused || this.video.ended || this.playPending) return;
		this.playPending = true;
		void this.video
			.play()
			.catch(() => undefined)
			.finally(() => {
				this.playPending = false;
			});
	}

	private setRate(rate: number): void {
		// Assigning fires ratechange, so skip no-op writes.
		if (Math.abs(this.video.playbackRate - rate) < 1e-4) return;
		this.video.playbackRate = rate;
	}
}

type PeerHealth = { name: string; blocking: boolean; at: number };

export type BlockedPeer = { peerId: string; name: string };

function samePeers(a: readonly BlockedPeer[], b: readonly BlockedPeer[]): boolean {
	return (
		a.length === b.length && a.every((v, i) => v.peerId === b[i].peerId && v.name === b[i].name)
	);
}

/**
 * Auto-pauses the room while any guest is running out of buffer. The 1s/5s gap
 * is hysteresis: a single threshold would pause and resume everyone on every
 * jitter of one guest's buffer.
 */
export class ReadinessBarrier {
	private readonly onPause: (waitingOn: BlockedPeer[]) => void;
	private readonly onResume: () => void;
	private readonly peers = new Map<string, PeerHealth>();
	private enabled: boolean;
	private engaged = false;
	/** Someone played through the current hold; see `override`. */
	private overridden = false;
	private announced: BlockedPeer[] = [];
	private timer: ReturnType<typeof setInterval> | null;

	constructor(opts: {
		onPause: (waitingOn: BlockedPeer[]) => void;
		onResume: () => void;
		enabled?: boolean;
	}) {
		this.onPause = opts.onPause;
		this.onResume = opts.onResume;
		this.enabled = opts.enabled ?? true;
		// Without the sweep a guest that goes silent while blocking holds the
		// room until the transport notices it left, an ICE timeout away.
		this.timer = setInterval(() => this.sweep(), HEARTBEAT_MS);
	}

	/** The guests the room is being held for. Nobody, once the hold was overridden. */
	get waitingOn(): BlockedPeer[] {
		return this.overridden ? [] : this.blocking();
	}

	/**
	 * An explicit play through the hold. The room stops waiting until everyone
	 * has caught up or the room seeks (`rearm`). Returns whether a hold was lifted.
	 */
	override(): boolean {
		if (!this.engaged || this.overridden) return false;
		this.overridden = true;
		this.announced = [];
		return true;
	}

	/** A seek ends an override: a guest who cannot keep up at the new position is a new stall. */
	rearm(): void {
		if (!this.overridden) return;
		this.overridden = false;
		// Verdicts on file describe the position the room just left.
		for (const p of this.peers.values()) p.blocking = false;
		this.evaluate();
	}

	private blocking(): BlockedPeer[] {
		if (!this.enabled) return [];
		const now = nowMs();
		const out: BlockedPeer[] = [];
		for (const [peerId, p] of this.peers) {
			if (p.blocking && now - p.at <= BARRIER_STALE_MS) out.push({ peerId, name: p.name });
		}
		return out;
	}

	/** End-ready peers cannot refill above the high watermark and need no hold. */
	report(peerId: string, name: string, bufferedAhead: number, atEnd = false): void {
		const now = nowMs();
		let p = this.peers.get(peerId);
		if (!p) {
			p = { name: name || peerId, blocking: false, at: now };
			this.peers.set(peerId, p);
		}
		p.name = name || peerId;
		p.at = now;

		// NaN means no buffer range yet: keep the last verdict, but count it as alive.
		if (atEnd) {
			p.blocking = false;
		} else if (Number.isFinite(bufferedAhead)) {
			if (p.blocking) {
				if (bufferedAhead > BARRIER_HIGH_SEC) p.blocking = false;
			} else if (bufferedAhead < BARRIER_LOW_SEC) {
				p.blocking = true;
			}
		}
		this.evaluate();
	}

	remove(peerId: string): void {
		if (this.peers.delete(peerId)) this.evaluate();
	}

	setEnabled(v: boolean): void {
		if (v === this.enabled) return;
		this.enabled = v;
		this.evaluate();
	}

	stop(): void {
		if (this.timer !== null) {
			clearInterval(this.timer);
			this.timer = null;
		}
	}

	private sweep(): void {
		const now = nowMs();
		let changed = false;
		for (const [id, p] of this.peers) {
			if (now - p.at > BARRIER_STALE_MS) {
				this.peers.delete(id);
				changed = true;
			}
		}
		if (changed) this.evaluate();
	}

	private evaluate(): void {
		const on = this.blocking();
		if (on.length === 0) {
			if (!this.engaged) return;
			this.engaged = false;
			this.overridden = false;
			this.announced = [];
			this.onResume();
			return;
		}
		if (this.overridden) return;
		// Re-fire while engaged when the list itself changes.
		if (this.engaged && samePeers(on, this.announced)) return;
		this.engaged = true;
		this.announced = on;
		this.onPause([...on]);
	}
}
