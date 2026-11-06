/**
 * Localhost signaling strategy for the e2e suite and local development
 * (`?s=local`), against the WebSocket relay in tests/e2e/local-relay.ts.
 * trystero's peer handshake runs unchanged; only the pub/sub layer differs.
 */

import {
	createRelayManager,
	createTopicStrategy,
	makeSocket,
	fromJson,
	toJson,
	type SocketClient,
	type StrategyMessage
} from '@trystero-p2p/core';

/** Client to relay: `sub`, `unsub`, `pub`. Relay to client: `msg`. */
type WireFrame =
	| { t: 'sub'; topic: string }
	| { t: 'unsub'; topic: string }
	| { t: 'pub'; topic: string; msg: string }
	| { t: 'msg'; topic: string; msg: string };

const relayManager = createRelayManager((client: SocketClient) => client.socket);

type TopicHandler = (topic: string, msg: string) => void;

/** Subscriptions per relay client. One handler per topic: trystero subscribes each topic once. */
const handlersByClient = new WeakMap<SocketClient, Record<string, TopicHandler>>();

const handlersFor = (client: SocketClient): Record<string, TopicHandler> => {
	let handlers = handlersByClient.get(client);
	if (!handlers) {
		handlers = {};
		handlersByClient.set(client, handlers);
	}
	return handlers;
};

type MsgFrame = Extract<WireFrame, { t: 'msg' }>;

const parseFrame = (data: string): MsgFrame | null => {
	let parsed: unknown;
	try {
		parsed = fromJson(data);
	} catch {
		return null;
	}
	if (!parsed || typeof parsed !== 'object') return null;
	const f = parsed as Record<string, unknown>;
	if (f.t !== 'msg' || typeof f.topic !== 'string' || typeof f.msg !== 'string') return null;
	return { t: 'msg', topic: f.topic, msg: f.msg };
};

/**
 * Shaped like `joinRoom` from `@trystero-p2p/nostr`; requires `relayConfig.urls`.
 * A separate strategy rather than a relay list on the nostr one, because
 * trystero runs a strategy's `init(config)` once per page, so the first join
 * would pin the relay list for every later one.
 */
export const joinLocalRoom = createTopicStrategy<SocketClient>({
	init: (config) => {
		const urls = config.relayConfig?.urls;
		if (!urls || urls.length === 0) {
			throw new Error('local rendezvous requires relayConfig.urls');
		}
		return urls.map((url) => {
			const client: SocketClient = relayManager.register(url, () =>
				makeSocket(
					url,
					(data) => {
						const frame = parseFrame(data);
						if (frame) handlersFor(client)[frame.topic]?.(frame.topic, frame.msg);
					},
					() => {
						// On reconnect the relay has lost our subscriptions. Messages
						// published in the gap are gone; trystero's re-announce recovers.
						for (const topic of Object.keys(handlersFor(client))) {
							client.send(toJson({ t: 'sub', topic } satisfies WireFrame));
						}
					}
				)
			);
			return client.ready;
		});
	},

	subscribeTopic: (client, topic, onMessage) => {
		handlersFor(client)[topic] = (t, msg) => void onMessage(t, msg);
		client.send(toJson({ t: 'sub', topic } satisfies WireFrame));
		return () => {
			delete handlersFor(client)[topic];
			client.send(toJson({ t: 'unsub', topic } satisfies WireFrame));
		};
	},

	publishTopic: (client, topic, msg: StrategyMessage) => {
		client.send(
			toJson({
				t: 'pub',
				topic,
				msg: typeof msg === 'string' ? msg : toJson(msg)
			} satisfies WireFrame)
		);
	}
});

/** Polled by trystero.ts for relay liveness, like the public strategies' `getRelaySockets`. */
export const getLocalRelaySockets = relayManager.getSockets;
