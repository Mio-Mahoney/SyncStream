import { expect, test } from '@playwright/test';
import { openGuest, openHost, openRoom } from './helpers';

/** The host's invite link and presence line, before a film is picked and while it plays. */

/** Makes `clipboard.writeText` reject, as browsers do for an unfocused page. */
const refuseClipboard = (page: import('@playwright/test').Page) =>
	page.addInitScript(() => {
		Object.defineProperty(navigator, 'clipboard', {
			configurable: true,
			value: {
				writeText: () => Promise.reject(new DOMException('Document is not focused.'))
			}
		});
	});

/** The text selected in the focused input, which is what Ctrl+C would take. */
const selection = (page: import('@playwright/test').Page) =>
	page.evaluate(() => {
		const el = document.activeElement as HTMLInputElement | null;
		return el?.value.slice(el.selectionStart ?? 0, el.selectionEnd ?? 0) ?? '';
	});

test('the host can copy the invite link before picking a video', async ({ page, context }) => {
	await context.grantPermissions(['clipboard-read', 'clipboard-write']);
	const { code, errors } = await openRoom(page);

	// The link is also on screen, so it can be selected by hand if the copy is refused.
	await expect(page.getByTestId('invite-link')).toHaveValue(new RegExp(`[?]room=${code}`));

	await page.getByTestId('copy-link').click();
	await expect(page.getByTestId('copy-link')).toHaveText('Copied');
	expect(await page.evaluate(() => navigator.clipboard.readText())).toContain(`?room=${code}`);
	expect(errors, 'host page errors').toEqual([]);
});

test('a refused clipboard leaves the link selected rather than doing nothing', async ({ page }) => {
	// Browsers refuse `writeText` for an unfocused document, a permissions policy,
	// or an insecure origin (where `navigator.clipboard` is not even defined).
	await refuseClipboard(page);
	await openRoom(page);

	await page.getByTestId('copy-link').click();

	await expect(page.getByTestId('copy-manual')).toBeVisible();
	await expect(page.getByTestId('copy-link')).toHaveText('Copy');
	// The fallback the message points to: the link, selected.
	expect(await selection(page)).toContain('?room=');
});

test('a guest who joins before the video is picked shows up for the host', async ({
	page,
	context
}) => {
	const { code, secret, errors } = await openRoom(page);
	await expect(page.getByTestId('invite-guests')).toHaveText(/No one has joined yet/);

	const { page: guest } = await openGuest(context, { code, secret });

	await expect(page.getByTestId('invite-guests')).toHaveText(/Guest \d+ is here/, {
		timeout: 45_000
	});
	await guest.close();
	expect(errors, 'host page errors').toEqual([]);
});

test('the host can still invite someone once the film is playing', async ({ page, context }) => {
	await context.grantPermissions(['clipboard-read', 'clipboard-write']);
	const { code, errors } = await openHost(page, 'tiny-60s.mp4');

	// The invite panel is gone once a film is on; the bar under the player carries the link.
	await expect(page.getByTestId('copy-link')).toBeVisible({ timeout: 45_000 });
	await page.getByTestId('copy-link').click();
	await expect(page.getByTestId('copy-link')).toHaveText('Copied');
	expect(await page.evaluate(() => navigator.clipboard.readText())).toContain(`?room=${code}`);
	expect(errors, 'host page errors').toEqual([]);
});

test('a clipboard refused during playback reveals the link instead of throwing', async ({
	page
}) => {
	await refuseClipboard(page);
	const { errors } = await openHost(page, 'tiny-60s.mp4');

	await expect(page.getByTestId('copy-link')).toBeVisible({ timeout: 45_000 });
	await page.getByTestId('copy-link').click();

	await expect(page.getByTestId('copy-manual')).toBeVisible();
	// The compact bar shows the link field only after a refused copy.
	await expect(page.getByTestId('invite-link')).toHaveValue(/[?]room=/);
	expect(await selection(page)).toContain('?room=');
	expect(errors, 'host page errors').toEqual([]);
});

test('the host sees who is watching by name while the film plays', async ({ page, context }) => {
	const { code, secret, errors } = await openHost(page, 'tiny-60s.mp4');
	await expect(page.getByTestId('guests')).toHaveText(/No one has joined yet/, { timeout: 45_000 });

	const { page: guest } = await openGuest(context, { code, secret });

	await expect(page.getByTestId('guests')).toHaveText(/Guest \d+ is here/, { timeout: 45_000 });
	await guest.close();
	expect(errors, 'host page errors').toEqual([]);
});

test('a guest watching alone with the host is told so, and never named to itself', async ({
	page,
	context
}) => {
	const { code, secret } = await openHost(page, 'tiny-60s.mp4');
	const { page: guest, errors } = await openGuest(context, { code, secret });

	const company = guest.getByTestId('company');
	await expect(company).toHaveText(/Watching with Host\./, { timeout: 45_000 });

	// This guest is the only guest, so any "Guest NNN" here would be its own name.
	await expect(company).not.toHaveText(/Guest \d+/);
	expect(errors, 'guest page errors').toEqual([]);
});

test('a guest is told about the guests it is not meshed with', async ({ page, context }) => {
	const { code, secret } = await openHost(page, 'tiny-60s.mp4');
	const guests = await Promise.all([
		openGuest(context, { code, secret }),
		openGuest(context, { code, secret }),
		openGuest(context, { code, secret })
	]);

	// Three guests are needed: the mesh links guests opportunistically, so a roster
	// built from a guest's own peers can undercount, and two guests almost always
	// mesh to each other. Each reader sees the host plus the two other guests,
	// which nameList renders as "and 1 other".
	for (const { page: g } of guests) {
		await expect(g.getByTestId('company')).toHaveText(
			/Watching with Host, Guest \d+ and 1 other\./,
			{
				timeout: 45_000
			}
		);
	}

	// Someone leaving must leave the roster.
	await guests[2].page.close();
	for (const { page: g } of guests.slice(0, 2)) {
		await expect(g.getByTestId('company')).toHaveText(/Watching with Host and Guest \d+\./, {
			timeout: 45_000
		});
	}
});
