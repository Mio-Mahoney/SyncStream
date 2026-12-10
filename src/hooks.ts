import type { Reroute } from '@sveltejs/kit';
import { resolve } from '$app/paths';
import { parseRoomCode, roomParam } from '$lib/rendezvous/codes';

/**
 * Serves the room page at `/?room=K7M4PQ`. On GitHub Pages a room path is the
 * 404.html shell with a 404 status, which preview crawlers won't render; the
 * root is a real file. A reroute keeps the address, so reloads work too.
 * `/room/[id]` still opens for older links.
 */
export const reroute: Reroute = ({ url }) => {
	const raw = roomParam(url.searchParams);
	// An empty `?room=` names no room; let the landing page have it.
	if (!raw || !isRoot(url.pathname)) return;
	// Never the raw value: `.` and `..` would collapse out of the route, so
	// anything that is not a code becomes a fixed broken one.
	return resolve('/room/[id]', { id: parseRoomCode(raw) ?? NOT_A_CODE });
};

/** A room id that can never be a code, standing in for every value that is not one. */
const NOT_A_CODE = '-';

/**
 * Every spelling of the root an invite can arrive on. They are one file to the
 * host, but the link passes through messengers that trim a trailing slash and
 * hosts that serve the shell at `index.html` without redirecting, and an exact
 * match dropped the code on those: the guest got the start page, or a 404, and
 * no hint that the link had named a room.
 */
function isRoot(pathname: string): boolean {
	const root = resolve('/');
	return pathname === root || `${pathname}/` === root || pathname === `${root}index.html`;
}
