import { expect, test } from '@playwright/test';
import { openGuest, openRoom, snapshot, until } from './helpers';
import { playing, putOnLink, startLinkServer, type LinkServer } from './link-server';

/**
 * A film put on by link (media/remote.ts). The host's browser reads the link in
 * byte ranges and relays it, so guests behave as for a local file. These cover
 * the server behind the link (link-server.ts): one that will not share with
 * other sites, cannot send part of a file, is not there, or dies mid-film.
 */

let links: LinkServer;
test.beforeEach(async () => {
	links = await startLinkServer();
});
test.afterEach(async () => {
	await links.close();
});

test('a film put on by link plays for the room, read in ranges and never whole', async ({
	page,
	context
}) => {
	const { code, secret, errors } = await openRoom(page);
	await putOnLink(page, links.url('open', 'tiny-60s.mp4'));

	// The film is named by the link's last path segment.
	await expect(page.getByTestId('host-now-playing')).toContainText('tiny-60s.mp4', {
		timeout: 30_000
	});

	const { page: guest, errors: guestErrors } = await openGuest(context, { code, secret });
	await until(
		() => snapshot(guest),
		(s) => s.ttff !== null,
		{ what: 'the guest to paint a frame of the linked film', timeout: 60_000 }
	);
	await expect(guest.getByTestId('guest-now-playing')).toContainText('tiny-60s.mp4');

	await page.getByTestId('play').click();
	await playing(guest, 'the guest to be watching the linked film');
	// The host has no copy on disk: it watches through its own origin.
	await playing(page, 'the host to be watching the linked film');

	// One open-ended request to learn the size (abandoned once it has answered),
	// then every byte by range. Only GETs, so no preflight.
	expect(links.hits.every((h) => h.method === 'GET')).toBe(true);
	expect(links.hits.every((h) => h.range !== null)).toBe(true);
	expect(links.hits.filter((h) => h.range === 'bytes=0-')).toHaveLength(1);
	expect(links.hits.length).toBeGreaterThan(1);

	expect(errors, 'host page errors').toEqual([]);
	expect(guestErrors, 'guest page errors').toEqual([]);
});

test('a file whose index is at the end goes on from a link too', async ({ page }) => {
	const { errors } = await openRoom(page);
	await putOnLink(page, links.url('open', 'moov-at-end.mp4'));
	await expect(page.getByTestId('host-now-playing')).toContainText('moov-at-end.mp4', {
		timeout: 30_000
	});
	await page.getByTestId('play').click();
	await playing(page, 'the host to be watching it');
	expect(errors, 'host page errors').toEqual([]);
});

test("a server that won't share with other sites is refused for that, in the room too", async ({
	page,
	context
}) => {
	const { code, secret } = await openRoom(page);
	const { page: guest } = await openGuest(context, { code, secret });
	await expect(guest.getByTestId('waiting-room')).toBeVisible({ timeout: 45_000 });

	const url = links.url('closed', 'tiny-60s.mp4');
	await putOnLink(page, url);

	const notice = page.getByTestId('unplayable');
	await expect(notice).toBeVisible({ timeout: 30_000 });
	await expect(notice).toHaveAttribute('data-fault', 'cors');
	await expect(page.getByTestId('unplayable-remedy')).toContainText('Download');

	// The picker stays, with the address still in it.
	await expect(page.getByTestId('file-picker')).toBeVisible();
	await expect(page.getByTestId('link-input')).toHaveValue(url);
	await expect(page.getByTestId('link-input')).toBeEnabled();

	await expect(guest.getByTestId('reject-reason')).toHaveAttribute('data-fault', 'cors', {
		timeout: 30_000
	});
});

test('a server that only sends whole files is refused before the film is downloaded', async ({
	page
}) => {
	await openRoom(page);
	await putOnLink(page, links.url('whole', 'tiny-60s.mp4'));

	await expect(page.getByTestId('unplayable')).toHaveAttribute('data-fault', 'ranges', {
		timeout: 30_000
	});
	expect(links.hits, 'one request, and no second one for the whole file').toHaveLength(1);
});

test('a dead link, a missing file and a web page are each called what they are', async ({
	page
}) => {
	await openRoom(page);
	const notice = page.getByTestId('unplayable');

	await putOnLink(page, links.url('open', 'no-such-film.mp4'));
	await expect(notice).toHaveAttribute('data-fault', 'http', { timeout: 30_000 });
	await expect(notice).toContainText('404');

	await putOnLink(page, links.url('page', 'watch'));
	await expect(notice).toHaveAttribute('data-fault', 'link', { timeout: 30_000 });
	await expect(notice).toContainText('web page');

	// A port nothing is listening on: this test's own server, stopped.
	const gone = links.url('open', 'tiny-60s.mp4');
	await links.close();
	await putOnLink(page, gone);
	await expect(notice).toHaveAttribute('data-fault', 'unreachable', { timeout: 30_000 });
});

test('a DASH manifest is refused as one without a request being made', async ({ page }) => {
	await openRoom(page);
	await putOnLink(page, links.url('open', 'film.mpd'));

	const notice = page.getByTestId('unplayable');
	await expect(notice).toHaveAttribute('data-fault', 'container');
	await expect(notice).toContainText('DASH');
	expect(links.hits).toEqual([]);
	expect((await snapshot(page)).tier, 'the probe must not have run').toBeNull();
});

test('a link that dies mid-film is explained to everyone, and the film resumes if it comes back', async ({
	page,
	context
}) => {
	const { code, secret } = await openRoom(page);
	await putOnLink(page, links.url('open', 'tiny-60s.mp4'));
	await expect(page.getByTestId('host-now-playing')).toBeVisible({ timeout: 30_000 });

	const { page: guest } = await openGuest(context, { code, secret });
	await until(
		() => snapshot(guest),
		(s) => s.ttff !== null,
		{ what: 'the guest to paint a frame of the linked film', timeout: 60_000 }
	);
	await page.getByTestId('play').click();
	await playing(guest, 'the guest to be watching');

	links.kill();
	// Seek to where nothing has been read, so the next segment must come off the
	// dead link.
	await page.getByTestId('seek').fill('40');
	await page.getByTestId('seek').dispatchEvent('change');

	for (const p of [page, guest]) {
		const note = p.getByTestId('source-fault');
		await expect(note).toBeVisible({ timeout: 30_000 });
		await expect(note).toHaveAttribute('data-fault', 'http');
		await expect(note).toContainText('403');
	}
	await expect(page.getByTestId('source-fault')).toContainText('The link this video');
	await expect(guest.getByTestId('source-fault')).toContainText("The host's link");

	// The hold is attributed to the link: no barrier banner blaming the guest's
	// connection, and no player error for the segment that did not arrive.
	await expect(guest.getByTestId('source-waiting')).toBeVisible({ timeout: 30_000 });
	await expect(guest.getByTestId('source-waiting')).toContainText('Nothing is wrong on your side');
	await expect(guest.getByTestId('waiting')).toHaveCount(0);
	expect(await guest.getByTestId('error').allTextContents()).toEqual([]);
	expect(await page.getByTestId('error').allTextContents()).toEqual([]);

	// A late joiner is told the same.
	const { page: late } = await openGuest(context, { code, secret });
	await expect(late.getByTestId('source-fault')).toHaveAttribute('data-fault', 'http', {
		timeout: 60_000
	});
	await late.close();

	// Nobody does anything: the host notices on its own that the link is back.
	links.revive();
	for (const p of [page, guest]) {
		await expect(p.getByTestId('source-fault')).toHaveCount(0, { timeout: 60_000 });
		await expect(p.getByTestId('source-waiting')).toHaveCount(0);
	}
	await playing(page, 'the host to be watching again');
	await playing(guest, 'the guest to be watching again');
	expect(await guest.getByTestId('error').allTextContents()).toEqual([]);
	expect(await page.getByTestId('error').allTextContents()).toEqual([]);
});
