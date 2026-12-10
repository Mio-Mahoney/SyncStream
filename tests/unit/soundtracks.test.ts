import { describe, expect, test } from 'bun:test';
import {
	defaultFirst,
	languageName,
	normalizeLanguage,
	soundtrackLabels,
	trackTitle
} from '$lib/media/soundtracks';
import type { AudioTrackInfo } from '$lib/media/types';

const track = (over: Partial<AudioTrackInfo> = {}): AudioTrackInfo => ({
	id: 1,
	kind: 'audio',
	codec: 'mp4a.40.2',
	timescale: 48_000,
	durationSec: 60,
	channels: 2,
	sampleRate: 48_000,
	bitrate: 128_000,
	language: 'und',
	title: null,
	isDefault: false,
	...over
});

describe('normalizeLanguage', () => {
	test('ISO 639-2 as an MP4 states it, in either form, becomes BCP 47', () => {
		expect(normalizeLanguage('eng')).toBe('en');
		expect(normalizeLanguage('spa')).toBe('es');
		expect(normalizeLanguage('fra')).toBe('fr');
		expect(normalizeLanguage('fre')).toBe('fr');
		expect(normalizeLanguage('ger')).toBe('de');
		expect(normalizeLanguage('chi')).toBe('zh');
	});

	test('a tag that is already BCP 47 keeps its region', () => {
		expect(normalizeLanguage('pt-br')).toBe('pt-BR');
		expect(normalizeLanguage('en')).toBe('en');
	});

	test('anything that names no language is und', () => {
		for (const code of [undefined, null, '', '   ', 'und', 'mul', 'zxx', 'not a tag!']) {
			expect(normalizeLanguage(code)).toBe('und');
		}
	});
});

describe('languageName', () => {
	test('each language in its own words, capitalised', () => {
		expect(languageName('en')).toBe('English');
		expect(languageName('es')).toBe('Español');
		expect(languageName('de')).toBe('Deutsch');
	});

	test('no name for und', () => {
		expect(languageName('und')).toBeNull();
	});
});

describe('trackTitle', () => {
	test("a muxer's placeholder is no title", () => {
		for (const name of ['SoundHandler', 'Core Media Audio', 'GPAC ISO Audio Handler', '']) {
			expect(trackTitle(name, 'en')).toBeNull();
		}
	});

	test('nor is the language said again', () => {
		expect(trackTitle('English', 'en')).toBeNull();
		expect(trackTitle('español', 'es')).toBeNull();
		expect(trackTitle('Spanish', 'es')).toBeNull();
	});

	test('a real title survives, trailing NULs off', () => {
		expect(trackTitle("Director's commentary\0", 'en')).toBe("Director's commentary");
	});
});

describe('soundtrackLabels', () => {
	test('language, then title', () => {
		expect(
			soundtrackLabels([
				track({ language: 'en' }),
				track({ language: 'es' }),
				track({ language: 'en', title: 'Commentary' })
			])
		).toEqual(['English', 'Español', 'English · Commentary']);
	});

	test('a track that says nothing is numbered by its place', () => {
		expect(soundtrackLabels([track(), track({ title: 'Music only' })])).toEqual([
			'Soundtrack 1',
			'Music only'
		]);
	});

	test('identical tracks are told apart by channels, and by number past that', () => {
		expect(
			soundtrackLabels([
				track({ language: 'en', channels: 6 }),
				track({ language: 'en', channels: 2 }),
				track({ language: 'fr' }),
				track({ language: 'fr' })
			])
		).toEqual(['English · 5.1', 'English · Stereo', 'Français', 'Français (2)']);
	});

	test('every label is unique, because the player selects by it', () => {
		const labels = soundtrackLabels(Array.from({ length: 6 }, () => track({ language: 'en' })));
		expect(new Set(labels).size).toBe(6);
	});
});

describe('defaultFirst', () => {
	const s = (id: number, isDefault: boolean) => ({ info: track({ id, isDefault }) });

	test("the film's default leads, the rest keep their order", () => {
		expect(
			defaultFirst([s(1, false), s(2, false), s(3, true), s(4, false)]).map((x) => x.info.id)
		).toEqual([3, 1, 2, 4]);
	});

	test('with no default offered, the first offered leads', () => {
		expect(defaultFirst([s(2, false), s(3, false)]).map((x) => x.info.id)).toEqual([2, 3]);
	});

	test('nothing offered, nothing to order', () => {
		expect(defaultFirst([])).toEqual([]);
	});
});
