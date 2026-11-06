import { existsSync } from 'node:fs';
import { expect, test } from '@playwright/test';
import { fixture, openGuest, openHost, snapshot, throttle, until, videoTime } from './helpers';

/**
 * After the throttle lifts, the guest climbs back to the native rung. Needs the
 * 30-minute fixture: a 60s film fits in Shaka's buffer once the cap lifts, so
 * fetching stops and the bandwidth estimator gets no samples to upshift on.
 */
const large = fixture('large-2gb.mp4');

test.describe(() => {
	test.skip(
		!existsSync(large),
		'needs tests/fixtures/large-2gb.mp4 (bash tests/fixtures/gen.sh --large)'
	);
	// Real encoding at 1080p plus a 30-minute timeline; the default is too tight.
	test.setTimeout(360_000);

	test('a guest returns to the native rung once the throttle lifts', async ({ page, context }) => {
		const { code, secret } = await openHost(page, 'large-2gb.mp4');
		const { page: guest } = await openGuest(context, { code, secret });
		await until(
			() => snapshot(guest),
			(s) => s.ttff !== null,
			{
				what: 'first frame',
				timeout: 120_000
			}
		);

		// The barrier would pause the room when the guest starves and mask what ABR did.
		await page.getByLabel('Pause when someone falls behind').uncheck();

		await throttle(page, 1_500_000);
		await page.getByTestId('play').click();

		const down = await until(
			() => snapshot(guest),
			(s) => s.rung !== null && s.rung > 0,
			{
				what: 'ABR to downshift under a 1.5 Mbps cap',
				timeout: 120_000
			}
		);
		expect(down.rung).toBeGreaterThan(0);

		await throttle(page, null);
		const liftedAt = Date.now();
		await until(
			() => snapshot(guest),
			(s) => s.rung === 0,
			{
				what: 'ABR to climb back to the native rung',
				timeout: 120_000
			}
		);
		// Shaka's estimator is conservative on the way up, so the bound is generous.
		expect(Date.now() - liftedAt, 'time to return to native').toBeLessThan(60_000);

		await until(
			() => videoTime(guest),
			(t) => t > 1,
			{ what: 'playback still advancing' }
		);
	});
});
