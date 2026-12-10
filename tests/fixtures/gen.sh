#!/usr/bin/env bash
# Generates the test fixtures: one file per real-world shape the media path
# has to handle. The small ones are committed; large-2gb.mp4 (--large) is
# gitignored. `--hls` regenerates only the HLS streams.
#
# Requires ffmpeg.
set -euo pipefail

cd "$(dirname "$0")"

if ! command -v ffmpeg >/dev/null 2>&1; then
	echo "gen.sh: ffmpeg not found. Install it (brew install ffmpeg) and re-run." >&2
	exit 1
fi

# A moving pattern with a burned-in timecode, so drift is visible in screenshots.
src_video() {
	local dur=$1 size=$2 fps=$3
	echo "-f lavfi -i testsrc2=size=${size}:rate=${fps}:duration=${dur}"
}
src_audio() {
	local dur=$1
	echo "-f lavfi -i sine=frequency=440:sample_rate=48000:duration=${dur}"
}

# Keyframe every 2s (-g is in frames) so the 4s segment grid has sync samples
# to cut at. crf 34 keeps the committed fixtures a few MB each.
h264_common="-c:v libx264 -preset veryfast -pix_fmt yuv420p -g 60 -keyint_min 60 -sc_threshold 0 -crf 34"

# HLS playlists with fMP4 segments, for src/lib/media/hls-source.ts.
hls() {
	rm -rf hls
	mkdir -p hls/film hls/ranged hls/muxed

	echo "==> hls/film - two renderings and a soundtrack kept apart, in 2s pieces"
	# Master playlist, one media playlist per rendition, audio in its own group.
	# 2s segments (not the origin's 4s) so nothing can assume the segment length,
	# and 60s long so the player's 30s buffer cannot fetch the whole stream.
	# shellcheck disable=SC2046
	ffmpeg -y -loglevel error $(src_video 60 1280x720 30) $(src_audio 60) \
		-filter_complex "[0:v]split=2[hi][lo0];[lo0]scale=320:180[lo]" \
		-map "[hi]" -map "[lo]" -map 1:a \
		-c:v libx264 -preset veryfast -pix_fmt yuv420p -g 60 -keyint_min 60 -sc_threshold 0 \
		-crf:v:0 46 -crf:v:1 48 -c:a aac -b:a 64k \
		-f hls -hls_time 2 -hls_playlist_type vod -hls_segment_type fmp4 \
		-hls_flags independent_segments \
		-hls_segment_filename 'hls/film/%v/seg%d.m4s' -hls_fmp4_init_filename 'init.mp4' \
		-master_pl_name master.m3u8 \
		-var_stream_map "v:0,agroup:aud,name:720p v:1,agroup:aud,name:180p a:0,agroup:aud,name:audio,default:yes" \
		'hls/film/%v/index.m3u8'

	echo "==> hls/ranged - one file, its pieces addressed as byte ranges of it"
	# EXT-X-BYTERANGE segments in one file, and a media playlist with no master.
	# shellcheck disable=SC2046
	ffmpeg -y -loglevel error $(src_video 10 640x360 30) \
		-c:v libx264 -preset veryfast -pix_fmt yuv420p -g 60 -keyint_min 60 -sc_threshold 0 -crf 38 \
		-f hls -hls_time 2 -hls_playlist_type vod -hls_segment_type fmp4 -hls_flags single_file \
		hls/ranged/index.m3u8

	echo "==> hls/muxed - picture and sound in the same pieces, which is refused"
	# Audio and video muxed into the same segments (ffmpeg's default). Refused by the host.
	# shellcheck disable=SC2046
	ffmpeg -y -loglevel error $(src_video 4 640x360 30) $(src_audio 4) \
		-c:v libx264 -preset veryfast -pix_fmt yuv420p -g 60 -keyint_min 60 -sc_threshold 0 -crf 38 \
		-c:a aac -b:a 96k \
		-f hls -hls_time 2 -hls_playlist_type vod -hls_segment_type fmp4 \
		hls/muxed/index.m3u8

	du -sh hls/*
}

if [[ "${1:-}" == "--hls" ]]; then
	hls
	exit 0
fi

echo "==> tiny-60s.mp4 (H.264/AAC, faststart, 1080p) - the happy path"
# Bitrate-capped rather than crf to keep a 1080p minute around 5MB.
# shellcheck disable=SC2046
ffmpeg -y -loglevel error $(src_video 60 1920x1080 30) $(src_audio 60) \
	-c:v libx264 -preset veryfast -pix_fmt yuv420p -g 60 -keyint_min 60 -sc_threshold 0 \
	-b:v 550k -maxrate 800k -bufsize 1200k \
	-c:a aac -b:a 96k -movflags +faststart tiny-60s.mp4

echo "==> moov-at-end.mp4 - exercises the tail-read path"
# No +faststart, so moov lands after mdat.
# shellcheck disable=SC2046
ffmpeg -y -loglevel error $(src_video 30 1280x720 30) $(src_audio 30) \
	$h264_common -c:a aac -b:a 128k moov-at-end.mp4

echo "==> ac3-audio.mp4 - AC-3, which no browser plays, converted to AAC"
# Common in MP4s remuxed from MKV. Decoded by @mediabunny/ac3, then encoded to AAC.
# shellcheck disable=SC2046
ffmpeg -y -loglevel error $(src_video 30 1280x720 30) $(src_audio 30) \
	$h264_common -c:a ac3 -b:a 192k -strict -2 ac3-audio.mp4

echo "==> eac3-audio.mp4 - E-AC-3 (Dolby Digital Plus), what streaming-service remuxes carry"
# Also converted to AAC. One channel, so the fold-down is not what is under test.
# shellcheck disable=SC2046
ffmpeg -y -loglevel error $(src_video 20 640x360 24) $(src_audio 20) \
	-c:v libx264 -preset veryfast -pix_fmt yuv420p -g 48 -keyint_min 48 -sc_threshold 0 -crf 38 \
	-c:a eac3 -b:a 96k -movflags +faststart eac3-audio.mp4

echo "==> eac3-5.1.mkv - 5.1 E-AC-3 in Matroska, the usual shape of a film rip"
# A different tone per channel (L 440, R 660, C 550, LFE 60, Ls 880, Rs 990),
# so the fold-down to stereo is audible as a chord, not a single note.
# shellcheck disable=SC2046
ffmpeg -y -loglevel error $(src_video 20 640x360 24) \
	-f lavfi -i "sine=frequency=440:sample_rate=48000:duration=20" \
	-f lavfi -i "sine=frequency=660:sample_rate=48000:duration=20" \
	-f lavfi -i "sine=frequency=550:sample_rate=48000:duration=20" \
	-f lavfi -i "sine=frequency=60:sample_rate=48000:duration=20" \
	-f lavfi -i "sine=frequency=880:sample_rate=48000:duration=20" \
	-f lavfi -i "sine=frequency=990:sample_rate=48000:duration=20" \
	-filter_complex "[1:a][2:a][3:a][4:a][5:a][6:a]join=inputs=6:channel_layout=5.1[a]" \
	-map 0:v -map "[a]" \
	-c:v libx264 -preset veryfast -pix_fmt yuv420p -g 48 -keyint_min 48 -sc_threshold 0 -crf 38 \
	-c:a eac3 -b:a 192k eac3-5.1.mkv

echo "==> dts-audio.mkv - DTS, which nothing here decodes, so it is refused"
# shellcheck disable=SC2046
ffmpeg -y -loglevel error $(src_video 10 640x360 24) $(src_audio 10) \
	-c:v libx264 -preset veryfast -pix_fmt yuv420p -g 48 -keyint_min 48 -sc_threshold 0 -crf 40 \
	-c:a dca -strict -2 -b:a 320k dts-audio.mkv

echo "==> no-audio.mp4"
# shellcheck disable=SC2046
ffmpeg -y -loglevel error $(src_video 30 1280x720 30) \
	$h264_common -movflags +faststart no-audio.mp4

echo "==> vfr.mp4 - variable frame rate, so nbSamples-from-fps is a lie"
# shellcheck disable=SC2046
ffmpeg -y -loglevel error $(src_video 30 1280x720 30) $(src_audio 30) \
	-vf "setpts='if(lt(random(0),0.5),PTS+0.02/TB,PTS)'" -fps_mode vfr \
	$h264_common -c:a aac -b:a 128k -movflags +faststart vfr.mp4

echo "==> surround-5.1.mp4"
# shellcheck disable=SC2046
ffmpeg -y -loglevel error $(src_video 30 1280x720 30) \
	-f lavfi -i "sine=frequency=440:sample_rate=48000:duration=30" \
	$h264_common -af "pan=5.1|c0=c0|c1=c0|c2=c0|c3=c0|c4=c0|c5=c0" \
	-c:a aac -b:a 384k -movflags +faststart surround-5.1.mp4

echo "==> multi-audio.mp4 - three soundtracks, the default one undecodable"
# Remuxes of films carry a soundtrack per language plus commentaries, and the
# one marked default is often E-AC-3, which no desktop Chromium decodes. The
# film must still play on the AAC ones, and each viewer picks among them. One
# tone per track (440/660/880Hz) says by ear which is playing.
# shellcheck disable=SC2046
# 480p and capped, so the minute stays ~3MB in git and still has a rung below.
ffmpeg -y -loglevel error $(src_video 60 854x480 30) \
	-f lavfi -i "sine=frequency=440:sample_rate=48000:duration=60" \
	-f lavfi -i "sine=frequency=660:sample_rate=48000:duration=60" \
	-f lavfi -i "sine=frequency=880:sample_rate=48000:duration=60" \
	-map 0:v -map 1:a -map 2:a -map 3:a \
	-c:v libx264 -preset veryfast -pix_fmt yuv420p -g 60 -keyint_min 60 -sc_threshold 0 \
	-b:v 250k -maxrate 400k -bufsize 600k \
	-c:a:0 eac3 -b:a:0 96k -c:a:1 aac -b:a:1 48k -c:a:2 aac -b:a:2 48k \
	-metadata:s:a:0 language=eng -metadata:s:a:0 title=English \
	-metadata:s:a:1 language=spa \
	-metadata:s:a:2 language=eng -metadata:s:a:2 "title=Director's commentary" \
	-disposition:a:0 default -disposition:a:1 0 -disposition:a:2 0 \
	-movflags +faststart multi-audio.mp4

echo "==> sparse-keyframe.mp4 - one GOP over the whole file; no seam to cut at"
# Segments can only be cut at sync samples, so the probe must reject this.
# -g past the frame count leaves one sync sample: a single 60s GOP.
# shellcheck disable=SC2046
ffmpeg -y -loglevel error $(src_video 60 640x360 30) $(src_audio 60) \
	-c:v libx264 -preset veryfast -pix_fmt yuv420p -g 100000 -keyint_min 100000 -sc_threshold 0 -crf 40 \
	-c:a aac -b:a 96k -movflags +faststart sparse-keyframe.mp4

echo "==> hevc.mp4 - tier 2 unless the platform decodes HEVC"
# shellcheck disable=SC2046
ffmpeg -y -loglevel error $(src_video 30 1280x720 30) $(src_audio 30) \
	-c:v libx265 -preset ultrafast -pix_fmt yuv420p -tag:v hvc1 -crf 34 \
	-x265-params "keyint=60:min-keyint=60:scenecut=0:log-level=error" \
	-c:a aac -b:a 128k -movflags +faststart hevc.mp4

echo "==> edit-list.mp4 - trimmed without re-encoding, so the trim is an edit list"
# A stream-copy cut keeps every sample and adds an elst saying where playback
# starts. -ss 5 lands mid-GOP, the hardest edit start to honour.
ffmpeg -y -loglevel error -ss 5 -i tiny-60s.mp4 -t 20 -c copy -movflags +faststart edit-list.mp4

echo "==> fragmented.mp4 - already fMP4, so there is no sample table to cut from"
# An empty moov with the index spread across moofs. The probe must reject it.
ffmpeg -y -loglevel error -i tiny-60s.mp4 -t 10 -c copy \
	-movflags frag_keyframe+empty_moov+default_base_moof fragmented.mp4

hls

echo "==> h264-aac.mkv - Matroska, the container people actually have"
# H.264 with B-frames and AAC, as ffmpeg and HandBrake write it: Cues at the
# end, a CodecDelay on the audio (so the first timestamps are negative), and
# presentation-only timestamps the origin has to turn into CMAF decode times.
# shellcheck disable=SC2046
ffmpeg -y -loglevel error $(src_video 20 640x360 24) $(src_audio 20) \
	-c:v libx264 -preset veryfast -pix_fmt yuv420p -g 48 -keyint_min 48 -sc_threshold 0 -bf 3 -crf 34 \
	-c:a aac -b:a 96k h264-aac.mkv

echo "==> vp9-opus.webm - WebM, plays natively once repackaged as CMAF"
# shellcheck disable=SC2046
ffmpeg -y -loglevel error $(src_video 20 640x360 24) $(src_audio 20) \
	-c:v libvpx-vp9 -deadline realtime -cpu-used 8 -g 48 -keyint_min 48 -b:v 300k \
	-c:a libopus -b:a 64k vp9-opus.webm

echo "==> h264-vorbis.mkv - tier 2: Vorbis decodes, but MSE cannot play it in MP4"
# shellcheck disable=SC2046
ffmpeg -y -loglevel error $(src_video 20 640x360 24) $(src_audio 20) \
	$h264_common -c:a libvorbis -q:a 2 h264-vorbis.mkv

echo "==> no-cues.webm - a live recording: no Cues, so the keyframes are found by walking"
# What MediaRecorder and OBS's live mode write. The cluster walk is bounded to
# small files; this one is.
# shellcheck disable=SC2046
ffmpeg -y -loglevel error $(src_video 12 640x360 24) $(src_audio 12) \
	-c:v libvpx-vp9 -deadline realtime -cpu-used 8 -g 48 -keyint_min 48 -b:v 300k \
	-c:a libopus -b:a 64k -live 1 no-cues.webm

echo "==> multi-audio.mkv - the same soundtracks as multi-audio.mp4, in Matroska"
# Where several audio tracks are most often found. Copied from the MP4; the
# titles are restated because ffmpeg does not read them back out of an MP4.
ffmpeg -y -loglevel error -i multi-audio.mp4 -map 0 -c copy \
	-metadata:s:a:0 title=English -metadata:s:a:2 "title=Director's commentary" \
	multi-audio.mkv

echo "==> dts-default.mkv - a DTS default soundtrack that is left out, and an AAC one that plays"
# Nothing here decodes DTS, so the film plays on the Spanish track (660 Hz) and
# the host is told the English one (440 Hz) is missing.
# shellcheck disable=SC2046
ffmpeg -y -loglevel error $(src_video 20 640x360 24) \
	-f lavfi -i "sine=frequency=440:sample_rate=48000:duration=20" \
	-f lavfi -i "sine=frequency=660:sample_rate=48000:duration=20" \
	-map 0:v -map 1:a -map 2:a \
	-c:v libx264 -preset veryfast -pix_fmt yuv420p -g 48 -keyint_min 48 -sc_threshold 0 -crf 40 \
	-c:a:0 dca -strict -2 -b:a:0 320k -c:a:1 aac -b:a:1 48k \
	-metadata:s:a:0 language=eng -metadata:s:a:0 title=English -metadata:s:a:1 language=spa \
	-disposition:a:0 default -disposition:a:1 0 \
	dts-default.mkv

if [[ "${1:-}" == "--large" ]]; then
	echo "==> large-2gb.mp4 (gitignored, slow) - 30 minutes of 1080p for the scale tests"
	# shellcheck disable=SC2046
	ffmpeg -y -loglevel error $(src_video 1800 1920x1080 30) $(src_audio 1800) \
		-c:v libx264 -preset ultrafast -pix_fmt yuv420p -g 60 -keyint_min 60 -sc_threshold 0 \
		-b:v 9500k -c:a aac -b:a 192k -movflags +faststart large-2gb.mp4
fi

echo
ls -lh ./*.mp4 ./*.mkv ./*.webm
