import { createReadStream, readFileSync, statSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { normalize } from 'node:path';
import type { Page } from '@playwright/test';
import { fixture, until, videoTime } from './helpers';

/**
 * The far side of a link: the server a film or a stream is fetched from when
 * it is not on the host's disk (media/remote.ts).
 *
 * It is a different origin from the app (another port), so the browser applies
 * CORS to it exactly as it would to a real host. The first path segment picks
 * what kind of server it is, and the rest is a path under tests/fixtures.
 */

export type Hit = { method: string; path: string; range: string | null };

/** 'open' shares and serves ranges, 'closed' sends no CORS header, 'whole' ignores Range, 'page' is HTML. */
export type ServerKind = 'open' | 'closed' | 'whole' | 'page';

export type LinkServer = {
	url(kind: ServerKind, file: string): string;
	hits: Hit[];
	/** Every request from now on is refused, the way an expired link is. */
	kill(): void;
	revive(): void;
	/**
	 * Edits a playlist on its way out, given the path it was asked for. How a
	 * test says what kind of stream this is, without a fixture for each.
	 */
	rewrite: (path: string, text: string) => string;
	close(): Promise<void>;
};

const TYPES: Record<string, string> = {
	m3u8: 'application/vnd.apple.mpegurl',
	mp4: 'video/mp4',
	m4s: 'video/iso.segment'
};

export async function startLinkServer(): Promise<LinkServer> {
	const hits: Hit[] = [];
	let dead = false;

	const links: LinkServer = {
		url: () => '',
		hits,
		kill: () => (dead = true),
		revive: () => (dead = false),
		rewrite: (_path, text) => text,
		close: async () => {}
	};

	const server: Server = createServer((req, res) => {
		const { pathname } = new URL(req.url ?? '/', 'http://localhost');
		const [, kind, ...rest] = pathname.split('/');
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

		// Normalised first, so no request can name a file outside the fixtures.
		const name = normalize(rest.join('/')).replace(/^(\.\.(\/|$))+/, '');
		const path = fixture(name);
		const type = TYPES[name.split('.').pop() ?? ''] ?? 'application/octet-stream';
		let size: number;
		try {
			const stat = statSync(path);
			if (!stat.isFile()) throw new Error('not a file');
			size = stat.size;
		} catch {
			res.writeHead(404, cors).end();
			return;
		}

		if (name.endsWith('.m3u8')) {
			const text = links.rewrite(pathname, readFileSync(path, 'utf8'));
			res
				.writeHead(200, {
					...cors,
					'content-type': type,
					'content-length': Buffer.byteLength(text)
				})
				.end(text);
			return;
		}

		const m = /^bytes=(\d+)-(\d*)$/.exec(range ?? '');
		if (!m || kind === 'whole') {
			res.writeHead(200, { ...cors, 'content-type': type, 'content-length': size });
			const whole = createReadStream(path);
			res.on('close', () => whole.destroy());
			whole.pipe(res);
			return;
		}
		const start = Number(m[1]);
		const end = m[2] ? Math.min(Number(m[2]), size - 1) : size - 1;
		res.writeHead(206, {
			...cors,
			'content-type': type,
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

	links.url = (kind, file) => `http://localhost:${port}/${kind}/${file}`;
	links.close = () =>
		new Promise<void>((resolve) => {
			server.closeAllConnections();
			server.close(() => resolve());
		});
	return links;
}

/** Pastes an address into the picker's link field and submits it. */
export const putOnLink = async (page: Page, url: string) => {
	await page.getByTestId('link-input').fill(url);
	await page.getByTestId('link-submit').click();
};

/** Waits until the film is moving on this page: its clock half a second on from where it was. */
export const playing = async (p: Page, what: string) => {
	const was = await videoTime(p);
	await until(
		() => videoTime(p),
		(t) => t > was + 0.5,
		{ what, timeout: 30_000 }
	);
};
