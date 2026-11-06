/** Caps what goes on the wire: a guest renders whatever title the host sends. */
export const TITLE_MAX = 120;

/** The film's display name: the filename as picked, whitespace collapsed, truncated with an ellipsis. */
export function filmTitle(fileName: string): string {
	const t = fileName.replace(/\s+/g, ' ').trim();
	return t.length > TITLE_MAX ? `${t.slice(0, TITLE_MAX - 1)}…` : t;
}
