import type { Link } from '$lib/media/remote';

/**
 * A film picked on the landing page before its room exists. The landing page
 * stashes it and navigates; the room takes it once it has opened. In memory
 * only: a File cannot be put in a URL or storage, so a reload drops it, and the
 * room then asks for the film like any room the host reloads.
 */
export type PendingFilm = { kind: 'file'; file: File } | { kind: 'link'; link: Link };

let pending: PendingFilm | null = null;

export function stashFilm(film: PendingFilm): void {
	pending = film;
}

/** The stashed film, once. A second room opened later in the same tab starts empty. */
export function takeFilm(): PendingFilm | null {
	const film = pending;
	pending = null;
	return film;
}
