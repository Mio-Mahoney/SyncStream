/**
 * NTP-style clock offset estimation. Only the guest runs a ClockSync; the host
 * is the clock and answers pings statelessly.
 *
 *   rtt    = t2 - t0
 *   offset = t1 - (t0 + t2) / 2
 *
 * The offset error is bounded by rtt/2, so we take the minimum-RTT sample from
 * a window instead of averaging.
 */

import type { Ping, Pong } from '$lib/protocol/control';

export const PING_INTERVAL_MS = 2000;

/** Sliding window size. 16 samples at 2s covers ~30s of network conditions. */
export const WINDOW_SIZE = 16;

/** A ping older than this lost its pong. Bounds `pending` without a second timer. */
const PING_TIMEOUT_MS = 10_000;

/**
 * Epoch milliseconds from the monotonic clock. Every timestamp on the wire uses
 * this on both machines; Date.now() can step when the OS adjusts its clock,
 * which would read as drift.
 */
export function nowMs(): number {
	return performance.timeOrigin + performance.now();
}

type Sample = { rtt: number; offset: number };

/** Queueing only adds delay, so the fastest round trip carries the least biased offset. */
function minRtt(window: readonly Sample[]): Sample | null {
	let best: Sample | null = null;
	for (const s of window) {
		if (!best || s.rtt < best.rtt) best = s;
	}
	return best;
}

export class ClockSync {
	private readonly send: (msg: Ping) => void;
	private readonly window: Sample[] = [];
	private best: Sample | null = null;
	/** t0 of each ping still awaiting a pong. */
	private readonly pending = new Set<number>();
	private timer: ReturnType<typeof setInterval> | null = null;

	constructor(send: (msg: Ping) => void) {
		this.send = send;
	}

	/** Add to our clock to get the host's. Zero until the first pong lands. */
	get offset(): number {
		return this.best ? this.best.offset : 0;
	}

	/** The rtt of the sample the offset came from, not the latest rtt. */
	get rtt(): number {
		return this.best ? this.best.rtt : 0;
	}

	get samples(): number {
		return this.window.length;
	}

	/** The host's clock, now. Before the first pong this is our own clock; check `samples`. */
	hostNow(): number {
		return nowMs() + this.offset;
	}

	start(): void {
		if (this.timer !== null) return;
		this.ping();
		this.timer = setInterval(() => this.ping(), PING_INTERVAL_MS);
	}

	stop(): void {
		if (this.timer !== null) {
			clearInterval(this.timer);
			this.timer = null;
		}
		this.pending.clear();
	}

	/** For a new host page, whose clock the old samples say nothing about. Pings at once if running. */
	reset(): void {
		this.window.length = 0;
		this.best = null;
		this.pending.clear();
		if (this.timer !== null) this.ping();
	}

	/**
	 * `receivedAt` must come from nowMs(). Pass the channel's arrival timestamp
	 * when there is one: delay before this call biases the offset by half of it.
	 */
	onPong(msg: Pong, receivedAt: number = nowMs()): void {
		// A duplicate or fabricated pong must not inject a sample.
		if (!this.pending.delete(msg.t0)) return;
		if (!Number.isFinite(msg.t1)) return;

		const rtt = receivedAt - msg.t0;
		if (!Number.isFinite(rtt) || rtt < 0) return;

		this.window.push({ rtt, offset: msg.t1 - (msg.t0 + receivedAt) / 2 });
		if (this.window.length > WINDOW_SIZE) this.window.shift();
		this.best = minRtt(this.window);
	}

	private ping(): void {
		const t0 = nowMs();
		for (const sent of this.pending) {
			if (t0 - sent > PING_TIMEOUT_MS) this.pending.delete(sent);
		}
		this.pending.add(t0);
		this.send({ t: 'ping', t0 });
	}
}
