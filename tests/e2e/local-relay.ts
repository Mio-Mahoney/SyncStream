/**
 * The localhost signaling relay the e2e suite runs against: a topic pub/sub
 * with JSON `sub`/`unsub`/`pub` frames in and `msg` frames out. Started by
 * playwright.config.ts; `?s=local` points a page at it (see
 * src/lib/rendezvous/local.ts). Everything above it is trystero's production
 * signaling, unchanged.
 *
 * Two behaviours match the production relays:
 * - Live delivery only, no replay. A late subscriber catches up off the
 *   re-announce cadence. A client's subscribes are processed before anything
 *   it later publishes (one FIFO socket), so its subscriptions are registered
 *   before any peer can react to its announce.
 * - The publisher receives its own messages if subscribed (server.publish, not
 *   ws.publish); trystero filters them by peerId.
 *
 * Uses Bun.serve's built-in websocket topics: static.spec.ts asserts the `ws`
 * package stays out of the manifest.
 */

import { LOCAL_RELAY_PORT } from './base';

type ClientFrame =
	| { t: 'sub'; topic: string }
	| { t: 'unsub'; topic: string }
	| { t: 'pub'; topic: string; msg: string };

const parseFrame = (raw: string | Buffer): ClientFrame | null => {
	let parsed: unknown;
	try {
		parsed = JSON.parse(String(raw));
	} catch {
		return null;
	}
	if (!parsed || typeof parsed !== 'object') return null;
	const f = parsed as Record<string, unknown>;
	if (typeof f.topic !== 'string') return null;
	if (f.t === 'sub' || f.t === 'unsub') return { t: f.t, topic: f.topic };
	if (f.t === 'pub' && typeof f.msg === 'string') return { t: 'pub', topic: f.topic, msg: f.msg };
	return null;
};

const server = Bun.serve({
	port: LOCAL_RELAY_PORT,
	fetch(req, srv) {
		if (srv.upgrade(req)) return undefined;
		return new Response('SyncStream local signaling relay: connect over WebSocket', {
			status: 426
		});
	},
	websocket: {
		message(ws, raw) {
			const frame = parseFrame(raw);
			if (!frame) return;
			switch (frame.t) {
				case 'sub':
					ws.subscribe(frame.topic);
					break;
				case 'unsub':
					ws.unsubscribe(frame.topic);
					break;
				case 'pub':
					server.publish(
						frame.topic,
						JSON.stringify({ t: 'msg', topic: frame.topic, msg: frame.msg })
					);
					break;
			}
		}
		// No close handler: Bun drops a socket's subscriptions with the socket.
	}
});

console.log(`local signaling relay listening on ws://localhost:${server.port}`);
