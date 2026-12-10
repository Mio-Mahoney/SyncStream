import type { Handle } from '@sveltejs/kit';
import { building } from '$app/environment';
import { env } from '$env/dynamic/public';
import { DESCRIPTION } from '$lib/copy';

/**
 * Fills in the description and origin in the shell's link-preview tags
 * (src/app.html). Runs only at build time; there is no server.
 */
export const handle: Handle = ({ event, resolve }) =>
	resolve(event, {
		transformPageChunk: ({ html }) =>
			html.replaceAll('%app.description%', attr(DESCRIPTION)).replaceAll('%app.origin%', origin)
	});

/** The deploy origin without a trailing slash, or '' when unset. */
const origin = attr((env.PUBLIC_ORIGIN ?? '').trim().replace(/\/+$/, ''));

// Nothing else fails without it: the invite card just has no image.
if (building && !origin) {
	console.warn(
		'\nlink previews: PUBLIC_ORIGIN is not set, so og:image is a relative URL and preview ' +
			'crawlers will ignore it.\nBuild with PUBLIC_ORIGIN=https://your.host for a deploy ' +
			'(README.md, "Link previews").\n'
	);
}

function attr(value: string): string {
	return value.replaceAll('&', '&amp;').replaceAll('"', '&quot;').replaceAll('<', '&lt;');
}
