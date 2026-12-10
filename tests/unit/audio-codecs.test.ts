import { afterEach, describe, expect, test } from 'bun:test';
import {
	resolveAacEncoder,
	resolveAudioDecoder,
	wasmCanDecode,
	wasmCanEncodeAac
} from '$lib/media/audio-codecs';

const g = globalThis as unknown as Record<string, unknown>;

/** A WebCodecs class whose isConfigSupported says yes to `accept`. */
function fakeCodec(accept: (cfg: { codec: string; numberOfChannels: number }) => boolean) {
	return {
		isConfigSupported: async (cfg: { codec: string; numberOfChannels: number }) => ({
			supported: accept(cfg),
			config: cfg
		})
	};
}

const aac = (numberOfChannels: number, sampleRate = 48_000): AudioEncoderConfig => ({
	codec: 'mp4a.40.2',
	sampleRate,
	numberOfChannels,
	bitrate: 128_000
});

afterEach(() => {
	delete g.AudioEncoder;
	delete g.AudioDecoder;
});

describe('wasmCanDecode', () => {
	test('AC-3 and E-AC-3, in either case', () => {
		expect(wasmCanDecode('ac-3')).toBe(true);
		expect(wasmCanDecode('EC-3')).toBe(true);
	});
	test('nothing else, DTS included', () => {
		expect(wasmCanDecode('dtsc')).toBe(false);
		expect(wasmCanDecode('mp4a.40.2')).toBe(false);
		expect(wasmCanDecode('ac-4')).toBe(false);
	});
});

describe('wasmCanEncodeAac', () => {
	test('mono to 7.1 at an AAC sample rate', () => {
		expect(wasmCanEncodeAac(aac(1))).toBe(true);
		expect(wasmCanEncodeAac(aac(8, 44_100))).toBe(true);
	});
	test('not past 8 channels, nor at a rate AAC cannot signal, nor without a bitrate', () => {
		expect(wasmCanEncodeAac(aac(9))).toBe(false);
		expect(wasmCanEncodeAac(aac(2, 47_000))).toBe(false);
		expect(wasmCanEncodeAac({ ...aac(2), bitrate: undefined })).toBe(false);
	});
});

describe('resolveAudioDecoder', () => {
	const eac3 = { codec: 'ec-3', sampleRate: 48_000, numberOfChannels: 6 };
	test("the browser's own decoder when it has one", async () => {
		g.AudioDecoder = fakeCodec(() => true);
		expect((await resolveAudioDecoder(eac3))?.impl).toBe('webcodecs');
	});
	test('WebAssembly for E-AC-3 where WebCodecs says no, or is missing', async () => {
		g.AudioDecoder = fakeCodec(() => false);
		expect((await resolveAudioDecoder(eac3))?.impl).toBe('wasm');
		delete g.AudioDecoder;
		expect((await resolveAudioDecoder(eac3))?.impl).toBe('wasm');
	});
	test('nothing for DTS', async () => {
		g.AudioDecoder = fakeCodec(() => false);
		expect(await resolveAudioDecoder({ ...eac3, codec: 'dtsc' })).toBeNull();
	});
	test('a decoder that throws on the codec string is a no, not a crash', async () => {
		g.AudioDecoder = {
			isConfigSupported: async () => {
				throw new TypeError('bad codec');
			}
		};
		expect((await resolveAudioDecoder(eac3))?.impl).toBe('wasm');
	});
});

describe('resolveAacEncoder', () => {
	test("any config the browser's encoder takes beats WebAssembly at the preferred one", async () => {
		// Windows: stereo only.
		g.AudioEncoder = fakeCodec((cfg) => cfg.numberOfChannels === 2);
		const enc = await resolveAacEncoder([aac(6), aac(2), aac(1)]);
		expect(enc?.impl).toBe('webcodecs');
		expect(enc?.config.numberOfChannels).toBe(2);
	});
	test('WebAssembly at the preferred config where the browser has no AAC encoder', async () => {
		g.AudioEncoder = fakeCodec(() => false);
		const enc = await resolveAacEncoder([aac(6), aac(2), aac(1)]);
		expect(enc?.impl).toBe('wasm');
		expect(enc?.config.numberOfChannels).toBe(6);
	});
	test('WebAssembly without WebCodecs at all', async () => {
		expect((await resolveAacEncoder([aac(2)]))?.impl).toBe('wasm');
	});
	test('nothing when no candidate is encodable', async () => {
		expect(await resolveAacEncoder([aac(2, 47_000)])).toBeNull();
	});
});
