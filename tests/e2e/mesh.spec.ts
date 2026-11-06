import { existsSync } from 'node:fs';
import { expect, test, type BrowserContext, type Page } from '@playwright/test';
import { fixture, openGuest, openHost, snapshot, throttle, until, videoTime } from './helpers';

/**
 * Four guests on a 12 Mbps host uplink. Native is ~9.7 Mbps, so four guests on
 * native are ~39 Mbps of demand, which the host cannot carry unless guests
 * serve each other.
 *
 * The throttle is the app's own uplink shaper because CDP cannot shape SCTP.
 * Generate the fixture with: bash tests/fixtures/gen.sh --large
 */
const large = fixture('large-2gb.mp4');

const GUESTS = 4;
const HOST_UPLINK_BPS = 12_000_000;
/** Seconds of lockstep playback the room must hold in the passing test. */
const WINDOW_S = 30;

/** rep 0, the passthrough rung. */
const NATIVE_RUNG = 0;

/**
 * Seconds all four guests must hold native together. Matched to WINDOW_S so
 * both tests measure over the same span: ~7 segments at the 4s target, longer
 * than a rung the room is only passing through.
 */
const NATIVE_HOLD_S = 30;

async function openRoomOfFour(
	page: Page,
	browser: { newContext(): Promise<BrowserContext> }
): Promise<{ guests: Page[]; contexts: BrowserContext[] }> {
	const { code, secret } = await openHost(page, 'large-2gb.mp4');
	// Capped before anyone joins, so the mesh is never warmed through a fat pipe.
	await throttle(page, HOST_UPLINK_BPS);

	const contexts: BrowserContext[] = [];
	const guests: Page[] = [];
	for (let i = 0; i < GUESTS; i++) {
		const ctx = await browser.newContext();
		contexts.push(ctx);
		const { page: guest } = await openGuest(ctx, { code, secret });
		guests.push(guest);
		// Joins are staggered: four simultaneous rendezvous would test the relay,
		// not the mesh.
		await until(
			() => snapshot(guest),
			(s) => s.ttff !== null,
			{ what: `guest ${i + 1} of ${GUESTS} to reach first frame`, timeout: 120_000 }
		);
	}
	return { guests, contexts };
}

test.describe(() => {
	test.skip(
		!existsSync(large),
		'needs tests/fixtures/large-2gb.mp4 (bash tests/fixtures/gen.sh --large)'
	);
	// Five simultaneous 1080p pipelines on one machine.
	test.setTimeout(600_000);

	/**
	 * What the room does deliver under this load: no stalls, bytes moving
	 * guest-to-guest with no fallbacks, and a contiguous advertised ladder.
	 */
	test('four guests on a 12 Mbps uplink: zero stalls, and the mesh moves real bytes', async ({
		page,
		browser
	}) => {
		const { guests, contexts } = await openRoomOfFour(page, browser);
		await page.getByTestId('play').click();

		for (const [i, guest] of guests.entries()) {
			await until(
				() => snapshot(guest),
				(s) => s.playing && s.rung !== null,
				{ what: `guest ${i + 1} to be playing on a chosen rung`, timeout: 120_000 }
			);
		}

		// Every guest must advance WINDOW_S of media in ~WINDOW_S of wall clock. A
		// rebuffer, or the barrier pausing the room for a starved guest, costs wall
		// time without advancing media.
		const before = await Promise.all(guests.map((g) => videoTime(g)));
		const t0 = Date.now();
		await until(
			async () => {
				const times = await Promise.all(guests.map((g) => videoTime(g)));
				return Math.min(...times.map((t, i) => t - before[i]));
			},
			(advanced) => advanced >= WINDOW_S,
			{ what: 'every guest to advance through the window', timeout: (WINDOW_S + 60) * 1000 }
		);
		const elapsedS = (Date.now() - t0) / 1000;
		expect(
			elapsedS,
			'zero stalls: the window must pass in real time, not stretched by rebuffers or barrier pauses'
		).toBeLessThan(WINDOW_S + 8);

		const finals = await Promise.all(guests.map((g) => snapshot(g)));
		for (const [i, s] of finals.entries()) {
			expect(s.bufferedAhead, `guest ${i + 1} must not be running on fumes`).toBeGreaterThan(0);
			expect(
				s.availableRungs,
				`guest ${i + 1}'s advertised rungs must be a contiguous prefix`
			).toEqual(s.availableRungs.map((_, j) => j));
		}

		// fromPeers and uploaded are the two sides of the same guest-to-guest
		// transfers. A fallback is a peer fetch abandoned to the host mid-flight.
		const fromPeers = finals.reduce((sum, s) => sum + (s.mesh?.fromPeers ?? 0), 0);
		const uploaded = finals.reduce((sum, s) => sum + (s.mesh?.uploaded ?? 0), 0);
		const fallbacks = finals.reduce((sum, s) => sum + (s.mesh?.fallbacks ?? 0), 0);
		expect(fromPeers, 'the mesh must move real bytes guest-to-guest').toBeGreaterThan(0);
		expect(uploaded, 'some guest must have served what another received').toBeGreaterThan(0);
		expect(fallbacks, 'no peer fetch may be abandoned to the host').toBe(0);

		for (const ctx of contexts) await ctx.close();
	});

	/**
	 * The unmet criterion: all four guests on native in the same sample, then
	 * holding it together for NATIVE_HOLD_S while the film advances. Guests
	 * taking turns at native do not count, since only simultaneous native demand
	 * exceeds the uplink. Media time is checked across the hold because
	 * `playing` is only `!video.paused`, which stays true through a stall.
	 */
	test('PHASE 5 CRITERION (open): four guests hold native past the host uplink', async ({
		page,
		browser
	}) => {
		// Expected to fail. The mesh carries only ~20% of the bytes, so each guest's
		// bandwidth estimate (an accurate reading of its share of the uplink) stays
		// well under what native needs, and the room never has all four on native
		// at once. When mesh coverage improves this becomes an unexpected pass and
		// has to be promoted to a plain test.
		test.fail(true, 'mesh coverage is ~20%; the room never holds native together (PLAN.md §11)');
		// Convergence is slow and the hold runs after it; the describe's timeout
		// would expire mid-measurement.
		test.setTimeout(900_000);
		const { guests, contexts } = await openRoomOfFour(page, browser);
		await page.getByTestId('play').click();

		/** One compact entry per guest, so a failure can print the whole room. */
		const room = async () =>
			(await Promise.all(guests.map((g) => snapshot(g)))).map((s) => ({
				rung: s.rung,
				estMb: Math.round(s.bandwidthEstimate / 1e5) / 10,
				buf: Math.round(s.bufferedAhead),
				covPct: s.mesh
					? Math.round((s.mesh.fromPeers / Math.max(1, s.mesh.fromPeers + s.mesh.fromHost)) * 100)
					: 0
			}));

		await until(room, (r) => r.every((g) => g.rung === NATIVE_RUNG), {
			what: 'all four guests to be on the native rung in the SAME sample',
			timeout: 300_000
		});

		// Every sample across the window must still show the whole room on native.
		const before = await Promise.all(guests.map((g) => videoTime(g)));
		const heldFrom = Date.now();
		for (;;) {
			const elapsedMs = Date.now() - heldFrom;
			if (elapsedMs >= NATIVE_HOLD_S * 1000) break;
			const r = await room();
			expect(
				r.filter((g) => g.rung !== NATIVE_RUNG),
				`the room must HOLD native for ${NATIVE_HOLD_S}s, not merely touch it: ` +
					`a guest left native ${Math.round(elapsedMs / 1000)}s in, room=${JSON.stringify(r)}`
			).toEqual([]);
			await page.waitForTimeout(1000);
		}

		const after = await Promise.all(guests.map((g) => videoTime(g)));
		for (const [i, t] of after.entries()) {
			expect(
				t - before[i],
				`guest ${i + 1} must advance through the hold window, not hold native while stalled`
			).toBeGreaterThan(NATIVE_HOLD_S * 0.8);
		}

		for (const ctx of contexts) await ctx.close();
	});
});
