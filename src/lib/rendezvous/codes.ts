/**
 * Room codes and keys, generated client-side. No server allocates or checks
 * them; a host that finds its code occupied regenerates (see `rendezvous/room.ts`).
 */

/** A-Z without I and O, digits 2-9. 32 characters, so five random bits map to one with no bias. */
export const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
export const CODE_LENGTH = 6;

/**
 * Length of the room key (80 bits). The code only names the room; the key is
 * the password the rendezvous layer encrypts every offer and answer with, so a
 * peer with the code alone finds the room and connects to nobody. It travels in
 * the link fragment (`#k=...`), which browsers never send in an HTTP request.
 */
export const SECRET_LENGTH = 16;

export const KEY_PARAM = 'k';

const BITS_PER_CHAR = 5; // 2^5 === CODE_ALPHABET.length

function randomString(length: number): string {
	if (CODE_ALPHABET.length !== 1 << BITS_PER_CHAR) {
		throw new Error('codes: alphabet must be exactly 32 characters for unbiased sampling');
	}
	const bytes = new Uint8Array(length);
	crypto.getRandomValues(bytes);
	let out = '';
	for (const b of bytes) {
		out += CODE_ALPHABET[b & ((1 << BITS_PER_CHAR) - 1)];
	}
	return out;
}

export function generateRoomCode(): string {
	return randomString(CODE_LENGTH);
}

export function generateRoomSecret(): string {
	return randomString(SECRET_LENGTH);
}

function inAlphabet(s: string, length: number): boolean {
	if (s.length !== length) return false;
	for (const ch of s) {
		if (!CODE_ALPHABET.includes(ch)) return false;
	}
	return true;
}

export function isValidRoomCode(code: string): boolean {
	return inAlphabet(code, CODE_LENGTH);
}

export function isValidRoomSecret(secret: string): boolean {
	return inAlphabet(secret, SECRET_LENGTH);
}

export function roomHash(secret: string): string {
	return `#${KEY_PARAM}=${secret}`;
}

/** The key from a URL fragment, or null when there is no valid one. */
export function secretFromHash(hash: string): string | null {
	const raw = hash.startsWith('#') ? hash.slice(1) : hash;
	if (!raw) return null;
	const secret = new URLSearchParams(raw).get(KEY_PARAM);
	return secret !== null && isValidRoomSecret(secret) ? secret : null;
}

/** Uppercases, drops anything outside the alphabet (0 and O are not remapped), clamps to length. */
export function normalizeRoomCode(input: string): string {
	let out = '';
	for (const ch of input.toUpperCase()) {
		if (CODE_ALPHABET.includes(ch)) out += ch;
		if (out.length === CODE_LENGTH) break;
	}
	return out;
}

const LOOKS_LIKE_LINK = /^\w+:\/\/|\/room\//i;
const ROOM_PATH = /\/room\/([^/?#]+)/i;

export function looksLikeLink(input: string): boolean {
	return LOOKS_LIKE_LINK.test(input.trim());
}

export type RoomRef = { code: string; secret: string };

/**
 * The code (from the path) and key (from the fragment) of an invite link, or
 * null when either is missing or invalid. A link must not go through
 * `normalizeRoomCode`, which would reduce the whole URL to six valid
 * characters. Nothing else is taken from the link, so `?create=1` is ignored.
 */
export function roomFromLink(input: string): RoomRef | null {
	const trimmed = input.trim();
	const match = ROOM_PATH.exec(trimmed);
	if (!match) return null;
	let path: string;
	try {
		path = decodeURIComponent(match[1]);
	} catch {
		return null; // A malformed %-escape is not a code.
	}
	const code = normalizeRoomCode(path);
	if (!isValidRoomCode(code) || code.length !== path.length) return null;
	const hashAt = trimmed.indexOf('#');
	const secret = hashAt === -1 ? null : secretFromHash(trimmed.slice(hashAt));
	return secret ? { code, secret } : null;
}

/** True when a pasted link names a room but carries no valid key. */
export function linkLacksKey(input: string): boolean {
	const trimmed = input.trim();
	const match = ROOM_PATH.exec(trimmed);
	if (!match) return false;
	const hashAt = trimmed.indexOf('#');
	return hashAt === -1 || secretFromHash(trimmed.slice(hashAt)) === null;
}
