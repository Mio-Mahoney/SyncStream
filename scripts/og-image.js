/**
 * Renders `static/og.png`, the card a messenger shows when a SyncStream link is
 * pasted into it (see the og: tags in src/app.html).
 *
 * Committed, and this is its source: drawn in HTML from the app's own colour
 * tokens and typeface (src/app.css) and words (src/lib/copy.ts), so it can be
 * redrawn when any of them change. Run with `bun run og`; the build must not
 * need a browser. 1200x630 is what large-card previews are cropped from, and
 * the content keeps clear of the edges for clients that crop toward a square.
 */

import { chromium } from '@playwright/test';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { PROMISE, TAGLINE } from '../src/lib/copy.ts';

const WIDTH = 1200;
const HEIGHT = 630;
const FAMILY = 'Schibsted Grotesk Variable';

const out = fileURLToPath(new URL('../static/og.png', import.meta.url));

// The House lights tokens, as `R G B` channels, from the app's own :root.
const css = readFileSync(new URL('../src/app.css', import.meta.url), 'utf8');
const token = (name) => {
	const value = new RegExp(`--${name}:\\s*([\\d\\s]+);`).exec(css)?.[1];
	if (!value) throw new Error(`og-image: no --${name} in src/app.css`);
	return `rgb(${value.trim()})`;
};
const alpha = (name, a) => token(name).replace(')', ` / ${a})`);

// The face the app self-hosts, embedded so the page needs no network.
const require = createRequire(import.meta.url);
const font = readFileSync(
	require.resolve(
		'@fontsource-variable/schibsted-grotesk/files/schibsted-grotesk-latin-wght-normal.woff2'
	)
).toString('base64');

const html = `<!doctype html>
<html>
	<head>
		<meta charset="utf-8" />
		<style>
			@font-face {
				font-family: '${FAMILY}';
				font-weight: 400 900;
				src: url(data:font/woff2;base64,${font}) format('woff2');
			}
			* { box-sizing: border-box; margin: 0; }
			body {
				width: ${WIDTH}px;
				height: ${HEIGHT}px;
				display: flex;
				align-items: center;
				justify-content: center;
				background: ${token('ground')};
				color: ${token('ink')};
				font-family: '${FAMILY}', sans-serif;
				font-feature-settings: 'ss01';
			}
			.screen {
				width: 1000px;
				height: 470px;
				display: flex;
				flex-direction: column;
				align-items: center;
				justify-content: center;
				text-align: center;
				border: 2px solid ${token('line')};
				border-radius: 32px;
				background:
					radial-gradient(ellipse 70% 80% at 50% 0%, ${alpha('amber', 0.12)}, transparent 70%),
					${token('panel')};
				box-shadow: 0 60px 120px -60px ${alpha('amber', 0.25)};
			}
			h1 { font-size: 124px; font-weight: 800; letter-spacing: -0.035em; line-height: 1; }
			p {
				margin-top: 30px;
				max-width: 760px;
				font-size: 36px;
				line-height: 1.35;
				color: ${token('mute')};
				text-wrap: balance;
			}
			.pill {
				margin-top: 40px;
				padding: 16px 40px;
				font-size: 30px;
				font-weight: 600;
				color: ${token('amber-ink')};
				background: ${token('amber')};
				border-radius: 14px;
			}
		</style>
	</head>
	<body>
		<div class="screen">
			<h1>SyncStream</h1>
			<p>${TAGLINE}</p>
			<span class="pill">${PROMISE}</span>
		</div>
	</body>
</html>`;

const browser = await chromium.launch();
try {
	const page = await browser.newPage({ viewport: { width: WIDTH, height: HEIGHT } });
	await page.setContent(html, { waitUntil: 'load' });
	await page.evaluate(() => document.fonts.ready);
	// Asked of the faces themselves: `document.fonts.check()` is true when no
	// face of that name is registered at all.
	const loaded = await page.evaluate(
		(family) =>
			[...document.fonts].some(
				(face) => face.family.replace(/["']/g, '') === family && face.status === 'loaded'
			),
		FAMILY
	);
	if (!loaded) throw new Error(`og-image: ${FAMILY} did not load, refusing a fallback-font card`);
	await page.screenshot({ path: out });
	console.log(`og-image: wrote ${out}`);
} finally {
	await browser.close();
}
