import { expect, test, type Page } from '@playwright/test';
import { heardHz, openGuest, openHost, snapshot, until, videoTime } from './helpers';

/**
 * A film with several audio tracks: an E-AC-3 default that no browser plays
 * as it is, then Spanish and an English commentary in AAC. The default is
 * converted to AAC (dolby.spec.ts); the others stream untouched, and every
 * viewer picks their own.
 */
/** The same soundtracks in both containers the host can open. */
const FILMS = ['multi-audio.mp4', 'multi-audio.mkv'];
const ENGLISH = 'English';
const SPANISH = 'Español';
const COMMENTARY = "English · Director's commentary";

/** The fixture's tones, one per track: what each soundtrack sounds like. */
const ENGLISH_HZ = 440;
const SPANISH_HZ = 660;
const COMMENTARY_HZ = 880;

const options = (page: Page) => page.getByTestId('soundtrack-option');

const near = (hz: number) => (heard: number) => Math.abs(heard - hz) < 20;

async function openMenu(page: Page) {
	await page.getByTestId('soundtrack-button').click();
	await expect(page.getByTestId('soundtrack-menu')).toBeVisible();
}

for (const FILM of FILMS) {
	test(`${FILM}: a film whose default soundtrack must be converted plays it, and offers the others`, async ({
		page
	}) => {
		const { errors } = await openHost(page, FILM);
		await until(
			() => snapshot(page),
			(s) => s.tier === 'transcode',
			{ what: 'the E-AC-3 default to be converted, not left out', timeout: 45_000 }
		);
		await expect(page.getByTestId('host-note')).not.toContainText('left out');

		// The host plays it through its own origin, where the choice is.
		await until(
			() => snapshot(page),
			(s) => s.soundtrack === 0,
			{ what: "the host's player to start on the default soundtrack", timeout: 30_000 }
		);
		await page.getByTestId('play').click();
		await until(() => heardHz(page), near(ENGLISH_HZ), {
			what: 'the host to hear the converted English soundtrack',
			timeout: 30_000
		});

		await openMenu(page);
		await expect(options(page)).toHaveText([ENGLISH, SPANISH, COMMENTARY]);
		await expect(options(page).first()).toHaveAttribute('aria-checked', 'true');

		// By keyboard: the menu opens on the choice in force, and Escape gives the
		// focus back to the button that opened it.
		await expect(options(page).first()).toBeFocused();
		await page.keyboard.press('ArrowDown');
		await expect(options(page).nth(1)).toBeFocused();
		await page.keyboard.press('Escape');
		await expect(page.getByTestId('soundtrack-menu')).toBeHidden();
		await expect(page.getByTestId('soundtrack-button')).toBeFocused();

		await page.keyboard.press('Enter');
		await expect(options(page).first()).toBeFocused();
		await page.keyboard.press('ArrowDown');
		await page.keyboard.press('ArrowDown');
		await page.keyboard.press('Enter');
		await expect(page.getByTestId('soundtrack-menu')).toBeHidden();
		await until(
			() => snapshot(page),
			(s) => s.soundtrack === 2,
			{ what: 'the host to switch to the commentary', timeout: 30_000 }
		);
		await until(() => heardHz(page), near(COMMENTARY_HZ), {
			what: 'the host to hear the commentary',
			timeout: 30_000
		});
		await openMenu(page);
		await expect(options(page).nth(2)).toHaveAttribute('aria-checked', 'true');
		expect(errors, 'host page errors').toEqual([]);
	});

	test(`${FILM}: each viewer picks their own soundtrack, and the room plays on in sync`, async ({
		page,
		context
	}) => {
		const { code, secret } = await openHost(page, FILM);
		const { page: guest, errors } = await openGuest(context, { code, secret });
		await until(
			() => snapshot(guest),
			(s) => s.ttff !== null && s.soundtrack === 0,
			{ what: 'the guest to play the default soundtrack', timeout: 60_000 }
		);

		await page.getByTestId('play').click();
		await until(
			() => snapshot(guest),
			(s) => s.playing && Math.abs(s.drift) < 0.5,
			{ what: 'the guest to lock onto the host clock', timeout: 30_000 }
		);

		await until(() => heardHz(guest), near(ENGLISH_HZ), {
			what: 'the guest to hear the converted English soundtrack',
			timeout: 30_000
		});

		// From a converted soundtrack to one that streams untouched.
		await openMenu(guest);
		await expect(options(guest)).toHaveText([ENGLISH, SPANISH, COMMENTARY]);
		await options(guest).nth(2).click();
		await expect(guest.getByTestId('soundtrack-menu')).toBeHidden();

		await until(
			() => snapshot(guest),
			(s) => s.soundtrack === 2,
			{ what: 'the guest to switch to the commentary', timeout: 30_000 }
		);
		await until(() => heardHz(guest), near(COMMENTARY_HZ), {
			what: 'the guest to hear the commentary',
			timeout: 30_000
		});
		// Sound is the viewer's own business: the host heard nothing change.
		expect((await snapshot(page)).soundtrack).toBe(0);
		expect(near(ENGLISH_HZ)(await heardHz(page)), 'the host still hears English').toBe(true);

		// And the film went on through the switch: same room, same moment, no stall.
		const at = await videoTime(guest);
		await until(
			() => videoTime(guest),
			(t) => t > at + 3,
			{ what: 'the guest playhead to keep moving after the switch', timeout: 30_000 }
		);
		const after = await snapshot(guest);
		expect(after.playing).toBe(true);
		expect(Math.abs(after.drift), 'drift after the switch').toBeLessThan(0.5);
		expect(after.stalls, 'stalls through the switch').toBe(0);
		expect((await snapshot(page)).playing, 'the room was never paused for it').toBe(true);
		expect(errors, 'guest page errors').toEqual([]);
	});
}

/**
 * A default soundtrack nothing here can decode (DTS) is left out rather than
 * refusing the film: it plays on the one that works, and the host is told which
 * is missing.
 */
test('a film whose default soundtrack cannot be decoded plays on the other, and says so', async ({
	page
}) => {
	const { errors } = await openHost(page, 'dts-default.mkv');
	await until(
		() => snapshot(page),
		(s) => s.tier === 'direct',
		{ what: 'the film to be accepted, not refused', timeout: 45_000 }
	);

	// Named, with its codec, beside the film it is missing from.
	const note = page.getByTestId('host-note');
	await expect(note).toContainText('"English" (DTS)');
	await expect(note).toContainText('left out');

	await until(
		() => snapshot(page),
		(s) => s.soundtrack === 0,
		{ what: "the host's player to start on the soundtrack that plays", timeout: 30_000 }
	);
	await page.getByTestId('play').click();
	await until(() => heardHz(page), near(SPANISH_HZ), {
		what: 'the host to hear the Spanish soundtrack',
		timeout: 30_000
	});
	// One soundtrack left, so there is nothing to choose between.
	await expect(page.getByTestId('soundtrack-button')).toBeHidden();
	expect(errors, 'host page errors').toEqual([]);
});
