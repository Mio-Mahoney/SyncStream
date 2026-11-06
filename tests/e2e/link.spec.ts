import { expect, test, type Page } from '@playwright/test';
import { createReadStream, statSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { basename } from 'node:path';
import { fixture, openGuest, openRoom, snapshot, until, videoTime } from './helpers';

/**
 * A film put on by link instead of off the host's disk (media/remote.ts).
 *
 * The host relays: its browser reads the link in byte ranges and the room is
 * served from there, so everything a guest does is what it does for a local
 * file. What is new, and what these cover, is the far side of the host - a
 * server that may not share with other sites, may not send part of a file, may
 * not be there, and may stop being there half-way through a film. The suite's
 * one sentence applies to each: when they can't watch, they are told why.
 *
 * The server below is that far side. It is a different origin from the app
 * (another port), so the browser applies CORS to it exactly as it would to a
 * real host, and the first path segment picks what kind of server it is.
 */

type Hit = { method: string; path: string; range: string | null };

type LinkServer = {
	/** `kind`: 'open' shares and serves ranges, 'closed' sends no CORS header, 'whole' ignores Range, 'page' is HTML. */
	url(kind: 'open' | 'closed' | 'whole' | 'page', file: string): string;
	hits: Hit[];
	/** Every request from now on is refused, the way an expired link is. */
	kill(): void;
	revive(): void;
	close(): Promise<void>;
};

async function startLinkServer(): Promise<LinkServer> {
	const hits: Hit[] = [];
	let dead = false;

	const server: Server = createServer((req, res) => {
		const { pathname } = new URL(req.url ?? '/', 'http://localhost');
		const [, kind, name = ''] = pathname.split('/');
		const range = req.headers.range ?? null;
		hits.push({ method: req.method ?? '', path: pathname, range });

		// The bare minimum a real file host sends. Deliberately no
		// Access-Control-Expose-Headers: Content-Range is unreadable cross-origin
		// on most servers, and the reader has to work without it.
		const cors: Record<string, string> =
			kind === 'closed' ? {} : { 'access-control-allow-origin': '*' };

		if (dead) {
			res.writeHead(403, cors).end();
			return;
		}
		if (kind === 'page') {
			res.writeHead(200, { ...cors, 'content-type': 'text/html' }).end('<html></html>');
			return;
		}

		const path = fixture(basename(name));
		let size: number;
		try {
			size = statSync(path).size;
		} catch {
			res.writeHead(404, cors).end();
			return;
		}

		const m = /^bytes=(\d+)-(\d*)$/.exec(range ?? '');
		if (!m || kind === 'whole') {
			res.writeHead(200, { ...cors, 'content-type': 'video/mp4', 'content-length': size });
			const whole = createReadStream(path);
			res.on('close', () => whole.destroy());
			whole.pipe(res);
			return;
		}
		const start = Number(m[1]);
		const end = m[2] ? Math.min(Number(m[2]), size - 1) : size - 1;
		res.writeHead(206, {
			...cors,
			'content-type': 'video/mp4',
			'content-length': end - start + 1,
			'content-range': `bytes ${start}-${end}/${size}`,
			'accept-ranges': 'bytes'
		});
		const part = createReadStream(path, { start, end });
		res.on('close', () => part.destroy());
		part.pipe(res);
	});

	await new Promise<void>((resolve) => server.listen(0, resolve));
	const { port } = server.address() as AddressInfo;

	return {
		url: (kind, file) => `http://localhost:${port}/${kind}/${file}`,
		hits,
		kill: () => (dead = true),
		revive: () => (dead = false),
		close: () =>
			new Promise<void>((resolve) => {
				server.closeAllConnections();
				server.close(() => resolve());
			})
	};
}

let links: LinkServer;
test.beforeEach(async () => {
	links = await startLinkServer();
});
test.afterEach(async () => {
	await links.close();
});

const putOnLink = async (page: Page, url: string) => {
	await page.getByTestId('link-input').fill(url);
	await page.getByTestId('link-submit').click();
};

const playing = async (p: Page, what: string) => {
	const was = await videoTime(p);
	await until(
		() => videoTime(p),
		(t) => t > was + 0.5,
		{ what, timeout: 30_000 }
	);
};

test('a film put on by link plays for the room, read in ranges and never whole', async ({
	page,
	context
}) => {
	const { code, secret, errors } = await openRoom(page);
	await putOnLink(page, links.url('open', 'tiny-60s.mp4'));

	// The link's last path segment is the nearest thing it has to a filename.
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
	// The host has no copy on disk to play: it watches through its own origin.
	await playing(page, 'the host to be watching the linked film');

	// One open-ended request to learn the size (abandoned once it has answered),
	// and every byte after that asked for by range. No preflight either: a plain
	// file host answers GET and nothing else.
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

	// The picker survives, with the address still in it to be corrected.
	await expect(page.getByTestId('file-picker')).toBeVisible();
	await expect(page.getByTestId('link-input')).toHaveValue(url);
	await expect(page.getByTestId('link-input')).toBeEnabled();

	// The guest was waiting on a film. They are told one was tried, and why not.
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

	// A port nothing is listening on: the server this test started, stopped.
	const gone = links.url('open', 'tiny-60s.mp4');
	await links.close();
	await putOnLink(page, gone);
	await expect(notice).toHaveAttribute('data-fault', 'unreachable', { timeout: 30_000 });
});

test('a playlist link is refused as a playlist without a request being made', async ({ page }) => {
	await openRoom(page);
	await putOnLink(page, links.url('open', 'master.m3u8'));

	const notice = page.getByTestId('unplayable');
	await expect(notice).toHaveAttribute('data-fault', 'container');
	await expect(notice).toContainText('playlist');
	expect(links.hits).toEqual([]);
	expect((await snapshot(page)).tier, 'the probe must not have run').toBeNull();
});

/**
 * The failure a local file cannot have. A link that expires mid-film used to
 * have no account at all: the film would play out its buffer and stop, and the
 * barrier would name whichever guest ran dry first as the one being waited on.
 */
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
	// Somewhere nothing has been read yet, so the next segment has to come off
	// the link, and the link now refuses.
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

	// The film is held, and the account on the picture is the link's. Not the
	// barrier's, which would tell this guest their own connection fell behind,
	// and not the player's, which would report a segment that did not arrive
	// as a second fault beside the one that caused it.
	await expect(guest.getByTestId('source-waiting')).toBeVisible({ timeout: 30_000 });
	await expect(guest.getByTestId('source-waiting')).toContainText('Nothing is wrong on your side');
	await expect(guest.getByTestId('waiting')).toHaveCount(0);
	expect(await guest.getByTestId('error').allTextContents()).toEqual([]);
	expect(await page.getByTestId('error').allTextContents()).toEqual([]);

	// Someone who walks in now is told what everyone already in the room was.
	const { page: late } = await openGuest(context, { code, secret });
	await expect(late.getByTestId('source-fault')).toHaveAttribute('data-fault', 'http', {
		timeout: 60_000
	});
	await late.close();

	// The link comes back. Nobody does anything: the host notices on its own,
	// the notes go, and the film picks up where the room left it.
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
