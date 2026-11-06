import { expect, test } from '@playwright/test';
import { openGuest, openHost, snapshot, until, videoTime } from './helpers';

/**
 * The sync engine runs on the monotonic clock, so the host must answer pings
 * with it and not with Date.now(). The host's wall clock is skewed by a minute
 * here; on one machine the true offset between two tabs is a few milliseconds.
 */
test("a host whose wall clock has drifted does not drag its guests' playheads", async ({
	page,
	context
}) => {
	await page.addInitScript(() => {
		const real = Date.now.bind(Date);
		Date.now = () => real() + 60_000;
	});

	const { code, secret } = await openHost(page, 'tiny-60s.mp4');
	const { page: guest } = await openGuest(context, { code, secret });
	await until(
		() => snapshot(guest),
		(s) => s.ttff !== null,
		{ what: 'first frame', timeout: 60_000 }
	);

	await page.getByTestId('play').click();
	const locked = await until(
		() => snapshot(guest),
		(s) => s.playing && s.rtt > 0 && s.mediaTime > 2,
		{ what: 'the guest to be playing with a measured clock', timeout: 30_000 }
	);

	expect(
		Math.abs(locked.clockOffset),
		"the offset must be measured against the host's sync clock, not its wall clock"
	).toBeLessThan(1000);

	const [host, follower] = await Promise.all([videoTime(page), videoTime(guest)]);
	expect(Math.abs(host - follower), 'guest and host playheads').toBeLessThan(1);
});
