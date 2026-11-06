import { existsSync } from 'node:fs';
import { expect, test } from '@playwright/test';
import { fixture, openGuest, openHost, snapshot, until, videoTime } from './helpers';

/**
 * A real full-length film through the whole pipeline; the committed fixtures are
 * all synthetic. The film is gitignored, so this skips unless one is symlinked
 * to tests/fixtures/real-movie.mp4. CI never has one.
 */
const movie = fixture('real-movie.mp4');

test.describe(() => {
	test.skip(
		!existsSync(movie),
		'needs tests/fixtures/real-movie.mp4 (symlink any real film there)'
	);
	test.setTimeout(300_000);

	test('a real movie is classified honestly and plays end to end', async ({ page, context }) => {
		const { code, secret } = await openHost(page, 'real-movie.mp4');

		const probed = await until(
			() => snapshot(page),
			(s) => s.tier !== null,
			{ what: 'the probe to classify a real film', timeout: 60_000 }
		);
		expect(probed.tier, 'a real mainstream film must never be rejected').not.toBe('reject');

		const { page: guest } = await openGuest(context, { code, secret });
		await until(
			() => snapshot(guest),
			(s) => s.ttff !== null,
			{
				// Generous: a transcode-tier film pays for its first encode here, and
				// this spec does not assert a latency bar.
				what: 'first frame of a real film',
				timeout: 120_000
			}
		);

		// An edit list can start a couple of frames after the first keyframe (an
		// x265 rip does). A stream that begins on the edit drops that keyframe and
		// its whole GOP, so check the guest is buffered from the top.
		const start = await guest.evaluate(() => {
			const v = document.querySelector('video') as HTMLVideoElement;
			return v.buffered.length > 0 ? v.buffered.start(0) : -1;
		});
		expect(start, "the guest's film must be buffered from its first frame").toBeGreaterThanOrEqual(
			0
		);
		expect(start).toBeLessThan(0.5);

		await page.getByTestId('play').click();
		const was = await videoTime(guest);
		await until(
			() => videoTime(guest),
			(t) => t > was + 5,
			{ what: 'a real film to actually play', timeout: 60_000 }
		);
		expect((await snapshot(guest)).bufferedAhead).toBeGreaterThan(0);
	});
});
