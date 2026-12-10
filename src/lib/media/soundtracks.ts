/**
 * What a film's audio tracks are called, and which plays first.
 *
 * Pure, so the naming can be tested without a browser. The labels are made
 * once, on the host, and travel in the manifest: every screen shows the same
 * words for the same track, and they double as the key a player selects by.
 */

import type { AudioTrackInfo } from '$lib/media/types';

/** ISO 639-2/B codes whose /T form differs. Intl only knows the /T ones. */
const BIBLIOGRAPHIC: Readonly<Record<string, string>> = {
	alb: 'sqi',
	arm: 'hye',
	baq: 'eus',
	bur: 'mya',
	chi: 'zho',
	cze: 'ces',
	dut: 'nld',
	fre: 'fra',
	geo: 'kat',
	ger: 'deu',
	gre: 'ell',
	ice: 'isl',
	mac: 'mkd',
	mao: 'mri',
	may: 'msa',
	per: 'fas',
	rum: 'ron',
	slo: 'slk',
	tib: 'bod',
	wel: 'cym'
};

/** Names muxers write into a track by default, which say nothing about it. */
const MUXER_NAME = /handler|core media|iso media|^\s*$/i;

/**
 * A language tag as a film states it (`eng`, `fre`, `en-US`, `und`) in BCP 47,
 * or `und` when it states nothing usable.
 */
export function normalizeLanguage(code: string | null | undefined): string {
	const raw = (code ?? '').trim().toLowerCase();
	if (!raw || raw === 'und' || raw === 'mis' || raw === 'mul' || raw === 'zxx') return 'und';
	try {
		return Intl.getCanonicalLocales(BIBLIOGRAPHIC[raw] ?? raw)[0] ?? 'und';
	} catch {
		return 'und';
	}
}

/** The language in its own words ("Español"), or null for `und`. */
export function languageName(language: string): string | null {
	if (language === 'und') return null;
	try {
		const name = new Intl.DisplayNames([language], { type: 'language' }).of(language);
		if (!name || name.toLowerCase() === language.toLowerCase()) return null;
		return name.charAt(0).toLocaleUpperCase(language) + name.slice(1);
	} catch {
		return null;
	}
}

/** A track title worth showing: not a muxer's placeholder, nor its language again. */
export function trackTitle(name: string | null | undefined, language: string): string | null {
	const title = (name ?? '').replace(/\0+$/, '').trim();
	if (!title || MUXER_NAME.test(title)) return null;
	const said = [language, languageName(language), englishName(language)];
	if (said.some((s) => s && s.toLowerCase() === title.toLowerCase())) return null;
	return title;
}

function englishName(language: string): string | null {
	if (language === 'und') return null;
	try {
		return new Intl.DisplayNames(['en'], { type: 'language' }).of(language) ?? null;
	} catch {
		return null;
	}
}

function channelName(channels: number): string | null {
	switch (channels) {
		case 0:
			return null;
		case 1:
			return 'Mono';
		case 2:
			return 'Stereo';
		case 6:
			return '5.1';
		case 8:
			return '7.1';
		default:
			return `${channels} channels`;
	}
}

/**
 * One label per track, in order, and no two alike: language, then title,
 * then whatever tells otherwise identical tracks apart.
 */
export function soundtrackLabels(tracks: readonly AudioTrackInfo[]): string[] {
	const labels = tracks.map((t, i) => {
		const parts = [languageName(t.language), t.title].filter((p): p is string => !!p);
		return parts.length > 0 ? parts.join(' · ') : `Soundtrack ${i + 1}`;
	});
	for (const [label, members] of shared(labels)) {
		const extras = members.map((i) => channelName(tracks[i].channels));
		if (new Set(extras).size < 2) continue;
		members.forEach((i, k) => {
			if (extras[k]) labels[i] = `${label} · ${extras[k]}`;
		});
	}
	for (const [label, members] of shared(labels)) {
		members.forEach((i, k) => {
			if (k > 0) labels[i] = `${label} (${k + 1})`;
		});
	}
	return labels;
}

/** Labels held by more than one track, with the tracks holding each. */
function shared(labels: readonly string[]): [string, number[]][] {
	const groups = new Map<string, number[]>();
	labels.forEach((label, i) => groups.set(label, [...(groups.get(label) ?? []), i]));
	return [...groups].filter(([, members]) => members.length > 1);
}

/**
 * Where the default goes: first. The film's own default if it is offered,
 * the first offered track otherwise; the rest keep the film's order.
 */
export function defaultFirst<T extends { info: AudioTrackInfo }>(offered: readonly T[]): T[] {
	const at = Math.max(
		0,
		offered.findIndex((s) => s.info.isDefault)
	);
	return offered.length === 0 ? [] : [offered[at], ...offered.filter((_, i) => i !== at)];
}
