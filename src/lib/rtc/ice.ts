/**
 * ICE configuration. STUN only unless a TURN server is configured: TURN needs
 * a server and relays every byte. STUN alone fails on symmetric NAT and CGNAT.
 */

export const STUN_URLS = [
	'stun:stun.l.google.com:19302',
	'stun:stun1.l.google.com:19302',
	'stun:stun.cloudflare.com:3478'
];

/**
 * Read as a raw record rather than through `$env/static/public`, which fails
 * the build when a var is unset; here unset means "no TURN". Vite inlines the
 * `PUBLIC_` keys because vite.config.ts adds that prefix to `envPrefix`.
 */
const env = import.meta.env as unknown as Record<string, string | undefined>;

/**
 * The TURN server, if one is configured. Credentials in a static build are
 * public (anyone can read them out of the bundle), so this must point at a
 * quota'd or ephemeral-credential service.
 */
function turnServer(): RTCIceServer | null {
	const urls = env.PUBLIC_TURN_URLS;
	if (!urls) return null;
	const username = env.PUBLIC_TURN_USERNAME;
	const credential = env.PUBLIC_TURN_CREDENTIAL;
	// A TURN URL without credentials is a server the browser tries and fails on
	// for every connection, so a half-configured TURN counts as none.
	if (!username || !credential) return null;
	return { urls: urls.split(',').map((u) => u.trim()), username, credential };
}

/**
 * `iceTransportPolicy` stays at its default 'all' even with TURN configured:
 * TURN is the fallback for peers that cannot connect directly.
 */
function buildRtcConfig(): RTCConfiguration {
	const turn = turnServer();
	return {
		iceServers: turn ? [{ urls: STUN_URLS }, turn] : [{ urls: STUN_URLS }],
		// Small pool: pre-gathering more costs STUN round trips we do not need.
		iceCandidatePoolSize: 1
	};
}

export const RTC_CONFIG: RTCConfiguration = buildRtcConfig();

/** `relay` means the connection went through TURN; `host` and `srflx` did not need it. */
export type CandidateType = 'host' | 'srflx' | 'prflx' | 'relay' | 'unknown';

/** The local candidate type of the pair in use, or 'unknown' when it cannot be read. */
export async function selectedCandidateType(pc: RTCPeerConnection): Promise<CandidateType> {
	let report: RTCStatsReport;
	try {
		report = await pc.getStats();
	} catch {
		return 'unknown';
	}

	let pairId: string | undefined;
	report.forEach((s) => {
		if (s.type === 'transport' && typeof s.selectedCandidatePairId === 'string') {
			pairId = s.selectedCandidatePairId;
		}
	});

	let localId: string | undefined;
	if (pairId) {
		const pair = report.get(pairId) as { localCandidateId?: string } | undefined;
		localId = pair?.localCandidateId;
	} else {
		// Firefox does not always expose transport.selectedCandidatePairId.
		report.forEach((s) => {
			const p = s as RTCIceCandidatePairStats & { selected?: boolean };
			if (p.type === 'candidate-pair' && (p.selected || p.state === 'succeeded') && p.nominated) {
				localId = p.localCandidateId;
			}
		});
	}
	if (!localId) return 'unknown';

	const cand = report.get(localId) as { candidateType?: string } | undefined;
	const t = cand?.candidateType;
	return t === 'host' || t === 'srflx' || t === 'prflx' || t === 'relay' ? t : 'unknown';
}
