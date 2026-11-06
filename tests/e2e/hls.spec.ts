import { expect, test } from '@playwright/test';
import { landedSeek, openGuest, openRoom, snapshot, until, videoTime } from './helpers';
import { playing, putOnLink, startLinkServer, type LinkServer } from './link-server';

/**
 * A film put on as a stream: a link to an HLS playlist whose pieces are MP4
 * fragments (media/hls.ts, media/hls-source.ts).
 *
 * The host relays here too. It passes the stream's own pieces on as rep 0 and
 * the room is served from the same origin it is served from for a file, so a
 * guest cannot tell the difference and none of what a guest does is covered
 * again. What these cover is what a stream is that a file is not: many
 * addresses instead of one, a grid cut by somebody else, a rendering to be
 * chosen, and several shapes that cannot be relayed and have to be refused by
 * name rather than found out as a player error.
 */

let links: LinkServer;
test.beforeEach(async () => {
	links = await startLinkServer();
});
test.afterEach(async () => {
	await links.close();
});

const FILM = 'hls/film/master.m3u8';

const paths = (kind: string) =>
	links.hits.filter((h) => h.path.startsWith(`/${kind}/`)).map((h) => h.path.split('/hls/')[1]);

test('a stream put on by link plays for the room, relayed piece by piece', async ({
	page,
	context
}) => {
	const { code, secret, errors } = await openRoom(page);
	await putOnLink(page, links.url('open', FILM));

	// A playlist is called "master"; the film is named after where it is kept.
	await expect(page.getByTestId('host-now-playing')).toContainText('film', { timeout: 30_000 });
	expect((await snapshot(page)).tier).toBe('direct');

	const { page: guest, errors: guestErrors } = await openGuest(context, { code, secret });
	await until(
		() => snapshot(guest),
		(s) => s.ttff !== null,
		{ what: 'the guest to paint a frame of the stream', timeout: 60_000 }
	);
	await expect(guest.getByTestId('guest-now-playing')).toContainText('film');

	await page.getByTestId('play').click();
	await playing(guest, 'the guest to be watching the stream');
	await playing(page, 'the host to be watching the stream');

	// The lower rungs are made here from the stream's pieces, as they are from a
	// file's segments: the encoder was handed somebody else's fMP4 and took it.
	await until(
		() => snapshot(page),
		(s) => s.availableRungs.length > 1,
		{ what: 'an encoded rung to warm from the stream', timeout: 60_000 }
	);

	// The better of the two renderings and the soundtrack that goes with it,
	// and nothing of the rendering that was not chosen.
	const asked = paths('open');
	expect(asked.filter((p) => p === 'film/master.m3u8')).toHaveLength(1);
	expect(asked).toContain('film/720p/index.m3u8');
	expect(asked).toContain('film/audio/index.m3u8');
	expect(asked.some((p) => p.startsWith('film/720p/seg'))).toBe(true);
	expect(asked.some((p) => p.startsWith('film/audio/seg'))).toBe(true);
	expect(asked.filter((p) => p.startsWith('film/180p/'))).toEqual([]);
	// Pieces are asked for whole, with a plain GET: no Range for a server to
	// refuse, and no preflight for it to fail.
	expect(links.hits.every((h) => h.method === 'GET')).toBe(true);
	expect(links.hits.filter((h) => h.path.endsWith('.m4s')).every((h) => h.range === null)).toBe(
		true
	);

	expect(errors, 'host page errors').toEqual([]);
	expect(guestErrors, 'guest page errors').toEqual([]);
});

test("a seek lands where the stream's own grid says it should, for the guest too", async ({
	page,
	context
}) => {
	const { code, secret } = await openRoom(page);
	await putOnLink(page, links.url('open', FILM));
	await expect(page.getByTestId('host-now-playing')).toBeVisible({ timeout: 30_000 });
	const { page: guest } = await openGuest(context, { code, secret });
	await until(
		() => snapshot(guest),
		(s) => s.ttff !== null,
		{ what: 'the guest to paint a frame', timeout: 60_000 }
	);

	// Two-second pieces, not the origin's four: 13s is in piece 6 of 30 by the
	// playlist, and it is the playlist the index was made from. The guest asks,
	// and has a frame it can show there; the host is taken to the same place.
	await landedSeek(guest, 13);
	await until(
		() => videoTime(page),
		(t) => Math.abs(t - 13) < 2,
		{ what: 'the host to be at the moment the guest sought to', timeout: 30_000 }
	);
	expect(paths('open')).toContain('film/720p/seg6.m4s');

	await page.getByTestId('play').click();
	await playing(guest, 'the guest to play on from the seek');
});

test('a stream plays from a server that cannot send part of a file', async ({ page }) => {
	// The refusal a single file gets from this server (link.spec) does not
	// apply: a stream's pieces are files of their own, asked for whole.
	const { errors } = await openRoom(page);
	await putOnLink(page, links.url('whole', FILM));
	await expect(page.getByTestId('host-now-playing')).toBeVisible({ timeout: 30_000 });
	await page.getByTestId('play').click();
	await playing(page, 'the host to be watching it');
	expect(errors, 'host page errors').toEqual([]);
});

test('a link straight to one rendering plays, its pieces byte ranges of one file', async ({
	page
}) => {
	const { errors } = await openRoom(page);
	await putOnLink(page, links.url('open', 'hls/ranged/index.m3u8'));
	await expect(page.getByTestId('host-now-playing')).toContainText('ranged', { timeout: 30_000 });
	await page.getByTestId('play').click();
	await playing(page, 'the host to be watching it');

	// One address for every piece, told apart by which bytes of it are asked for.
	const pieces = links.hits.filter((h) => h.path.endsWith('ranged/index.m4s'));
	expect(pieces.length).toBeGreaterThan(2);
	expect(pieces.every((h) => /^bytes=\d+-\d+$/.test(h.range ?? ''))).toBe(true);
	expect(pieces[0].range).toBe('bytes=0-825');
	expect(errors, 'host page errors').toEqual([]);
});

test('streams that cannot be relayed are each refused as what they are, in the room too', async ({
	page,
	context
}) => {
	const { code, secret } = await openRoom(page);
	const { page: guest } = await openGuest(context, { code, secret });
	await expect(guest.getByTestId('waiting-room')).toBeVisible({ timeout: 45_000 });
	const notice = page.getByTestId('unplayable');

	// Still being broadcast: the playlist has no end.
	links.rewrite = (path, text) =>
		path.includes('/720p/') ? text.replace('#EXT-X-ENDLIST', '') : text;
	await putOnLink(page, links.url('open', FILM));
	await expect(notice).toHaveAttribute('data-fault', 'live', { timeout: 30_000 });
	await expect(guest.getByTestId('reject-reason')).toHaveAttribute('data-fault', 'live', {
		timeout: 30_000
	});
	// Said from the playlists alone, before any of the film was fetched.
	expect(links.hits.filter((h) => !h.path.endsWith('.m3u8'))).toEqual([]);

	links.rewrite = (path, text) =>
		path.includes('/720p/')
			? text.replace('#EXT-X-MAP', '#EXT-X-KEY:METHOD=AES-128,URI="key.bin"\n#EXT-X-MAP')
			: text;
	await putOnLink(page, links.url('open', FILM));
	await expect(notice).toHaveAttribute('data-fault', 'encrypted', { timeout: 30_000 });
	await expect(notice).toContainText('AES-128');

	// MPEG-TS: pieces with no init segment in front of them.
	links.rewrite = (path, text) =>
		path.includes('/720p/') ? text.replace(/#EXT-X-MAP.*\n/, '').replace(/\.m4s/g, '.ts') : text;
	await putOnLink(page, links.url('open', FILM));
	await expect(notice).toHaveAttribute('data-fault', 'container', { timeout: 30_000 });
	await expect(notice).toContainText('MPEG-TS');
	await expect(page.getByTestId('unplayable-remedy')).toContainText('ffmpeg');

	links.rewrite = (_path, text) => text;
	await putOnLink(page, links.url('open', 'hls/muxed/index.m3u8'));
	await expect(notice).toHaveAttribute('data-fault', 'container', { timeout: 30_000 });
	await expect(notice).toContainText('same pieces');

	// The picker is still there, with the address in it, after every one.
	await expect(page.getByTestId('link-input')).toBeEnabled();
	await expect(page.getByTestId('link-input')).toHaveValue(
		links.url('open', 'hls/muxed/index.m3u8')
	);
});

test("pieces kept on a server that won't share are refused for that", async ({ page }) => {
	// The playlists are served to anyone; what they name is somewhere that is not.
	const closed = links.url('closed', 'hls/film/');
	links.rewrite = (path, text) =>
		path.endsWith('/index.m3u8')
			? text
					.replace(/URI="(init[^"]*)"/, `URI="${closed}${path.split('/').at(-2)}/$1"`)
					.replace(/^(seg\d+\.m4s)$/gm, `${closed}${path.split('/').at(-2)}/$1`)
			: text;
	await openRoom(page);
	await putOnLink(page, links.url('open', FILM));

	const notice = page.getByTestId('unplayable');
	await expect(notice).toHaveAttribute('data-fault', 'cors', { timeout: 30_000 });
	await expect(page.getByTestId('file-picker')).toBeVisible();
});

/**
 * The same failure a linked file can have (link.spec), across many addresses
 * instead of one: the pieces stop being served, and what is asked again to
 * find out whether they are back is the piece that was refused.
 */
test('a stream that dies mid-film is explained to everyone, and resumes if it comes back', async ({
	page,
	context
}) => {
	const { code, secret } = await openRoom(page);
	await putOnLink(page, links.url('open', FILM));
	await expect(page.getByTestId('host-now-playing')).toBeVisible({ timeout: 30_000 });

	const { page: guest } = await openGuest(context, { code, secret });
	await until(
		() => snapshot(guest),
		(s) => s.ttff !== null,
		{ what: 'the guest to paint a frame of the stream', timeout: 60_000 }
	);
	await page.getByTestId('play').click();
	await playing(guest, 'the guest to be watching');

	links.kill();
	// Somewhere nothing has been fetched yet, so the next piece has to come off
	// the stream, and the stream now refuses.
	await page.getByTestId('seek').fill('50');
	await page.getByTestId('seek').dispatchEvent('change');

	for (const p of [page, guest]) {
		const note = p.getByTestId('source-fault');
		await expect(note).toBeVisible({ timeout: 30_000 });
		await expect(note).toHaveAttribute('data-fault', 'http');
		await expect(note).toContainText('403');
	}
	await expect(guest.getByTestId('source-waiting')).toBeVisible({ timeout: 30_000 });
	await expect(guest.getByTestId('waiting')).toHaveCount(0);
	expect(await guest.getByTestId('error').allTextContents()).toEqual([]);
	expect(await page.getByTestId('error').allTextContents()).toEqual([]);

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
