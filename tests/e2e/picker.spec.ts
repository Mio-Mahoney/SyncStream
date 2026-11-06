import { expect, test } from '@playwright/test';
import { dropFile, fixture, openHost, openRoom, snapshot, until } from './helpers';

/**
 * The host's file picker. A drop is accepted anywhere in the window, not only
 * on the box, so the drag tests drive `body`.
 */

test('a video dropped anywhere on the page reaches the probe', async ({ page }) => {
	const { errors } = await openRoom(page);

	// The bytes are not a real MP4, so the probe rejects it. A message that only
	// the probe produces shows the drop reached it.
	await dropFile(page, { name: 'movie.mp4', type: 'video/mp4' });

	const probed = await until(
		() => snapshot(page),
		(s) => s.tier !== null,
		{
			what: 'the dropped file to be probed',
			timeout: 30_000
		}
	);
	expect(probed.tier).toBe('reject');
	await expect(page.getByTestId('unplayable')).toContainText('moov');
	expect(errors, 'host page errors').toEqual([]);
});

test('dragging a file over the page says where it can be dropped', async ({ page }) => {
	await openRoom(page);
	await expect(page.getByTestId('drop-overlay')).toBeHidden();

	const dt = await page.evaluateHandle(() => {
		const dt = new DataTransfer();
		dt.items.add(new File(['x'], 'movie.mp4', { type: 'video/mp4' }));
		return dt;
	});
	await page.dispatchEvent('body', 'dragenter', { dataTransfer: dt });
	await expect(page.getByTestId('drop-overlay')).toBeVisible();

	await page.dispatchEvent('body', 'dragleave', { dataTransfer: dt });
	await expect(page.getByTestId('drop-overlay')).toBeHidden();
});

/**
 * A non-video is refused by name without being read. The probe would reject it
 * too, but only after pulling up to ~40MB off disk.
 */
test('dropping a non-video is refused by name, and the picker stays', async ({ page }) => {
	await openRoom(page);

	await dropFile(page, { name: 'notes.txt', type: 'text/plain' });

	await expect(page.getByTestId('unplayable')).toContainText('"notes.txt" is not a video file.');
	await expect(page.getByTestId('file-picker')).toBeVisible();
	expect((await snapshot(page)).tier, 'the probe must not have run').toBeNull();
});

/**
 * The picker can open below a playing film, so a rejection has to render next
 * to the picker. At the top of the page it would be off screen.
 */
test('a file rejected mid-film is explained at the picker, not off screen', async ({ page }) => {
	const { errors } = await openHost(page, 'tiny-60s.mp4');
	await expect(page.getByTestId('video')).toBeVisible();

	await page.getByTestId('change-video').click();
	const picker = page.getByTestId('file-picker');
	await expect(picker).toBeVisible();

	// Opening the picker already scrolls it into view. This keeps the measurement
	// below about the notice even if that scroll regresses.
	await picker.scrollIntoViewIfNeeded();
	await dropFile(page, { name: 'notes.txt', type: 'text/plain' });

	const notice = page.getByTestId('unplayable');
	await expect(notice).toContainText('"notes.txt" is not a video file.');

	await picker.scrollIntoViewIfNeeded();
	const seen = await page.evaluate(() => {
		const n = document.querySelector('[data-testid="unplayable"]')!.getBoundingClientRect();
		const p = document.querySelector('[data-testid="file-picker"]')!.getBoundingClientRect();
		return {
			onScreen: n.top >= 0 && n.bottom <= window.innerHeight,
			gapPx: Math.round(p.top - n.bottom)
		};
	});
	expect(seen.onScreen, 'the reason the drop failed must be on screen with the picker').toBe(true);
	expect(seen.gapPx, 'the reason must sit against the picker it is about').toBeLessThan(100);

	// Closing the picker discards the rejection: reopening must not show it again.
	await page.getByTestId('change-video').click();
	await expect(picker).toBeHidden();
	await page.getByTestId('change-video').click();
	await expect(page.getByTestId('unplayable')).toBeHidden();
	expect(errors, 'host page errors').toEqual([]);
});

/**
 * The picker opens under the film, and the film fills the window, so the picker
 * mounts below the fold and has to be scrolled into view.
 */
test('asking to change the film brings the picker into view', async ({ page }) => {
	// Fixed viewport: the result depends on the player's height against the window's.
	await page.setViewportSize({ width: 1280, height: 720 });
	const { errors } = await openHost(page, 'tiny-60s.mp4');
	await expect(page.getByTestId('video')).toBeVisible();

	await page.getByTestId('change-video').click();
	await expect(page.getByTestId('file-picker')).toBeVisible();

	// The scroll is smooth, so poll for it landing instead of sampling once.
	const rects = () =>
		page.evaluate(() => {
			const p = document.querySelector('[data-testid="file-picker"]')!.getBoundingClientRect();
			const v = document.querySelector('[data-testid="video"]')!.getBoundingClientRect();
			return {
				pickerTop: Math.round(p.top),
				pickerBottom: Math.round(p.bottom),
				filmBottom: Math.round(v.bottom),
				windowHeight: window.innerHeight
			};
		});
	const seen = await until(rects, (m) => m.pickerBottom <= m.windowHeight, {
		what: 'the picker to be scrolled into view',
		timeout: 10_000
	});

	expect(
		seen.pickerTop,
		'the picker the host just asked for must be on screen'
	).toBeGreaterThanOrEqual(0);
	expect(
		seen.pickerBottom,
		'all of it, including the box a file is dropped on'
	).toBeLessThanOrEqual(seen.windowHeight);
	// The picker opens below the player, not in place of it, so the film stays
	// on while the host chooses. Scrolling must not push it off screen.
	expect(seen.filmBottom, 'the film must still be on screen above it').toBeGreaterThan(0);
	expect(errors, 'host page errors').toEqual([]);
});

test('picking a file is reported once, at the picker it was handed to', async ({ page }) => {
	// Fixed viewport: the picker's position is compared across frames.
	await page.setViewportSize({ width: 1280, height: 720 });

	// A single sample after the pick races the probe, so every frame the picker
	// is up is recorded and the history is asserted on.
	await page.addInitScript(() => {
		const w = window as unknown as { __rec?: boolean; __frames?: string[] };
		w.__frames = [];
		const tick = () => {
			requestAnimationFrame(tick);
			if (!w.__rec) return;
			const picker = document.querySelector('[data-testid="file-picker"]');
			if (!picker) return;
			const elsewhere = [...document.querySelectorAll('main *')]
				.filter((el) => !picker.contains(el) && el.children.length === 0)
				.map((el) => el.textContent?.trim() ?? '')
				.filter((t) => /reading|loading/i.test(t));
			w.__frames!.push(
				JSON.stringify({
					top: Math.round(picker.getBoundingClientRect().top),
					elsewhere,
					// Only present while the file is being read.
					chosen: document.querySelector('[data-testid="chosen-file"]')?.textContent ?? null
				})
			);
		};
		requestAnimationFrame(tick);
	});

	await openRoom(page);
	await page.evaluate(() => ((window as unknown as { __rec: boolean }).__rec = true));

	await page.getByTestId('file-input').setInputFiles(fixture('tiny-60s.mp4'));

	await until(
		() => page.getByTestId('video').isVisible(),
		(v) => v,
		{ what: 'the film to start' }
	);

	const frames = (
		await page.evaluate(() => (window as unknown as { __frames: string[] }).__frames)
	).map((f) => JSON.parse(f) as { top: number; elsewhere: string[]; chosen: string | null });

	// Precondition: the assertions below are about what the screen did during the
	// read, so at least one frame must have caught it.
	const reading = frames.filter((f) => f.chosen !== null);
	expect(reading.length, 'the picker must have been caught reading at all').toBeGreaterThan(0);

	expect(
		[...new Set(reading.map((f) => f.chosen))],
		'the picker names the file it was handed, the whole time it holds it'
	).toEqual(['tiny-60s.mp4']);

	// Nothing outside the picker may also announce the read.
	const doubled = frames.flatMap((f) => f.elsewhere);
	expect(doubled, 'the read must be announced only by the picker').toEqual([]);

	// A status line appearing above the picker would push it down mid-read.
	const tops = [...new Set(frames.map((f) => f.top))];
	expect(tops, 'the picker must not move when it is handed a file').toHaveLength(1);
});
