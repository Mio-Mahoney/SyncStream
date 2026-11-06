import { expect, test, type Page } from '@playwright/test';
import { fixture, openGuest, openHost, snapshot, until } from './helpers';

/** The room names the film that is on, to the host and to guests. */

/** The name the room reports, or null if no screen carries one. */
const nowPlaying = (p: Page, testid: string) =>
	p.evaluate(
		(id) => document.querySelector(`[data-testid="${id}"]`)?.getAttribute('data-title') ?? null,
		testid
	);

test('the room says what it is watching, to both ends of it', async ({ page, context }) => {
	const { code, secret } = await openHost(page, 'tiny-60s.mp4');

	// The guest joins after the host has picked: the title rides on `ready`, which
	// a latecomer only gets in reply to its hello.
	const { page: guest } = await openGuest(context, { code, secret });
	await until(
		() => snapshot(guest),
		(x) => x.ttff !== null,
		{
			what: 'the guest to be playing the film',
			timeout: 60_000
		}
	);

	expect(await nowPlaying(guest, 'guest-now-playing')).toBe('tiny-60s.mp4');
	expect(await nowPlaying(page, 'host-now-playing')).toBe('tiny-60s.mp4');

	// The title must sit with the "Change video" control, which replaces that film.
	const bar = page.getByTestId('host-now-playing');
	await expect(bar).toBeInViewport({ ratio: 1 });
	const gap = await page.evaluate(() => {
		const t = document.querySelector('[data-testid="host-now-playing"]')!.getBoundingClientRect();
		const b = document.querySelector('[data-testid="change-video"]')!.getBoundingClientRect();
		return Math.abs(b.top - t.bottom);
	});
	expect(gap).toBeLessThan(100);
});

test('a second film renames the room, on both ends', async ({ page, context }) => {
	const { code, secret } = await openHost(page, 'tiny-60s.mp4');
	const { page: guest } = await openGuest(context, { code, secret });
	await until(
		() => snapshot(guest),
		(x) => x.ttff !== null,
		{
			what: 'the guest to be playing the first film',
			timeout: 60_000
		}
	);
	expect(await nowPlaying(guest, 'guest-now-playing')).toBe('tiny-60s.mp4');

	await page.getByTestId('change-video').click();
	await page.getByTestId('file-input').setInputFiles(fixture('no-audio.mp4'));

	// Both ends: the host reads its own file's name, while the guest only knows
	// what crossed on the second `ready`.
	await until(
		() => nowPlaying(page, 'host-now-playing'),
		(t) => t === 'no-audio.mp4',
		{
			what: 'the host to report the film it just put on',
			timeout: 30_000
		}
	);
	await until(
		() => nowPlaying(guest, 'guest-now-playing'),
		(t) => t === 'no-audio.mp4',
		{
			what: 'the guest to be told the film changed',
			timeout: 60_000
		}
	);
});

test('a file the host cannot play never renames the film that is on', async ({ page }) => {
	await openHost(page, 'tiny-60s.mp4');
	await expect(page.getByTestId('host-now-playing')).toHaveAttribute('data-title', 'tiny-60s.mp4');

	await page.getByTestId('change-video').click();
	await page.getByTestId('file-input').setInputFiles(fixture('gen.sh'));

	await expect(page.getByTestId('unplayable')).toBeVisible();
	expect(await nowPlaying(page, 'host-now-playing')).toBe('tiny-60s.mp4');
});
