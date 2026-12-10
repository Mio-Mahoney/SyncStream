/**
 * Which audio decoder and AAC encoder a soundtrack conversion uses. WebCodecs
 * when the browser has one, and otherwise a WebAssembly build from Mediabunny:
 * @mediabunny/ac3 for AC-3 and E-AC-3, which no browser decodes, and
 * @mediabunny/aac-encoder where the browser ships no AAC encoder (open-source
 * Chromium, most Linux builds).
 *
 * The checks here are synchronous facts about the WebAssembly builds, so the
 * probe and the ladder can decide without loading them. The builds are loaded
 * only by the encode worker, and only once a conversion needs one.
 */

/** Who runs a codec: the browser's own WebCodecs, or a WebAssembly build. */
export type CodecImpl = 'webcodecs' | 'wasm';

/** The codec strings MP4 and Mediabunny's Matroska reader give AC-3 and E-AC-3. */
const WASM_DECODER_CODECS = new Set(['ac-3', 'ec-3']);

/** The sample rates AAC can signal (ISO 14496-3 samplingFrequencyIndex). */
const AAC_SAMPLE_RATES = new Set([
	96_000, 88_200, 64_000, 48_000, 44_100, 32_000, 24_000, 22_050, 16_000, 12_000, 11_025, 8_000,
	7_350
]);

export function wasmCanDecode(codec: string): boolean {
	return WASM_DECODER_CODECS.has(codec.toLowerCase());
}

export function wasmCanEncodeAac(config: AudioEncoderConfig): boolean {
	return (
		config.numberOfChannels >= 1 &&
		config.numberOfChannels <= 8 &&
		AAC_SAMPLE_RATES.has(config.sampleRate) &&
		config.bitrate !== undefined
	);
}

/** `isConfigSupported` rejects with TypeError on a codec string it cannot parse: also a no. */
async function nativeSupport<C>(
	probe: () => Promise<{ supported?: boolean; config?: C }>
): Promise<C | null | undefined> {
	try {
		const res = await probe();
		return res.supported ? (res.config ?? null) : undefined;
	} catch {
		return undefined;
	}
}

/**
 * The decoder for a soundtrack, or null when nothing here decodes it. The
 * browser's own is preferred: it is faster and runs off the encode worker.
 */
export async function resolveAudioDecoder(
	config: AudioDecoderConfig
): Promise<{ config: AudioDecoderConfig; impl: CodecImpl } | null> {
	if (typeof AudioDecoder !== 'undefined') {
		const native = await nativeSupport(() => AudioDecoder.isConfigSupported(config));
		if (native !== undefined) return { config: native ?? config, impl: 'webcodecs' };
	}
	return wasmCanDecode(config.codec) ? { config, impl: 'wasm' } : null;
}

/**
 * The first of `candidates`, in order of preference, that an AAC encoder here
 * takes, or null when none is. Any the browser's own encoder takes wins over
 * the WebAssembly one: Windows' encoder is stereo-only, and its stereo is
 * still better than 5.1 at a tenth of the speed.
 */
export async function resolveAacEncoder(
	candidates: AudioEncoderConfig[]
): Promise<{ config: AudioEncoderConfig; impl: CodecImpl } | null> {
	if (typeof AudioEncoder !== 'undefined') {
		for (const config of candidates) {
			const native = await nativeSupport(() => AudioEncoder.isConfigSupported(config));
			if (native !== undefined) return { config: native ?? config, impl: 'webcodecs' };
		}
	}
	const config = candidates.find(wasmCanEncodeAac);
	return config ? { config, impl: 'wasm' } : null;
}
