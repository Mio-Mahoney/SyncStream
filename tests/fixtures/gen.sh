#!/usr/bin/env bash
# Test fixtures (PLAN.md 7, Phase 0).
#
# Each file here exists because it is a real-world shape the media path must
# not choke on, not because it is convenient to generate. The small ones are
# committed; large-2gb.mp4 is generated on demand and gitignored.
#
# Requires ffmpeg. `brew install ffmpeg` on macOS.
set -euo pipefail

cd "$(dirname "$0")"

if ! command -v ffmpeg >/dev/null 2>&1; then
	echo "gen.sh: ffmpeg not found. Install it (brew install ffmpeg) and re-run." >&2
	exit 1
fi

# A deterministic, visually legible source: a moving pattern plus a burned-in
# timecode, so drift is measurable by eye and by screenshot in the e2e tests.
src_video() {
	local dur=$1 size=$2 fps=$3
	echo "-f lavfi -i testsrc2=size=${size}:rate=${fps}:duration=${dur}"
}
src_audio() {
	local dur=$1
	echo "-f lavfi -i sine=frequency=440:sample_rate=48000:duration=${dur}"
}

# Keyframe every 2s so segmentation has sync samples to align to at our 4s
# target (PLAN.md 4.1). -g is in frames.
#
# crf 34 keeps the committed fixtures a few MB each. They are parsed, segmented,
# and transcoded by the tests; nobody watches them, so quality past "decodes and
# has legible motion" is bytes in git for nothing.
h264_common="-c:v libx264 -preset veryfast -pix_fmt yuv420p -g 60 -keyint_min 60 -sc_threshold 0 -crf 34"

# Streams rather than files: HLS playlists with fMP4 pieces, which the host
# relays as they are (src/lib/media/hls-source.ts). `gen.sh --hls` makes only
# these, so adding one does not re-encode every committed MP4 beside it.
hls() {
	rm -rf hls
	mkdir -p hls/film hls/ranged hls/muxed

	echo "==> hls/film - two renderings and a soundtrack kept apart, in 2s pieces"
	# The shape a packager makes and the one that can be passed straight on: a
	# master playlist, a media playlist per rendering, sound in its own group.
	# The second rendering is there to be passed over, so it is kept tiny.
	# Two seconds a piece, not the origin's four, because a stream's grid is its
	# publisher's and nothing downstream may assume the target length. A minute
	# long because a player buffers thirty seconds ahead: anything shorter is
	# fetched whole before a test can ask for a part of it nobody has yet.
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
	# EXT-X-BYTERANGE: the playlist names the same address every time and says
	# which bytes. A link straight to a media playlist, with no master above it.
	# shellcheck disable=SC2046
	ffmpeg -y -loglevel error $(src_video 10 640x360 30) \
		-c:v libx264 -preset veryfast -pix_fmt yuv420p -g 60 -keyint_min 60 -sc_threshold 0 -crf 38 \
		-f hls -hls_time 2 -hls_playlist_type vod -hls_segment_type fmp4 -hls_flags single_file \
		hls/ranged/index.m3u8

	echo "==> hls/muxed - picture and sound in the same pieces, which is refused"
	# What ffmpeg writes when asked for fMP4 HLS and nothing else. Relaying it
	# would mean taking every piece apart, so for now it is refused by name.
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
# Capped rather than crf: this one is 1080p for a full minute and is the fixture
# most tests touch, so it earns the extra squeeze to stay ~5MB in git.
# shellcheck disable=SC2046
ffmpeg -y -loglevel error $(src_video 60 1920x1080 30) $(src_audio 60) \
	-c:v libx264 -preset veryfast -pix_fmt yuv420p -g 60 -keyint_min 60 -sc_threshold 0 \
	-b:v 550k -maxrate 800k -bufsize 1200k \
	-c:a aac -b:a 96k -movflags +faststart tiny-60s.mp4

echo "==> moov-at-end.mp4 - exercises the tail-read path"
# The single most common real-world shape we must not choke on. No +faststart,
# so moov lands after mdat and the head read yields nothing.
# shellcheck disable=SC2046
ffmpeg -y -loglevel error $(src_video 30 1280x720 30) $(src_audio 30) \
	$h264_common -c:a aac -b:a 128k moov-at-end.mp4

echo "==> ac3-audio.mp4 - THE 4.4 CASE: browsers cannot decode AC-3"
# MP4s remuxed from MKV very commonly carry AC-3. An earlier draft of the plan
# assumed audio is always passthrough, which would produce silent video with no
# diagnostic on a large fraction of exactly the files people watch together.
# shellcheck disable=SC2046
ffmpeg -y -loglevel error $(src_video 30 1280x720 30) $(src_audio 30) \
	$h264_common -c:a ac3 -b:a 192k -strict -2 ac3-audio.mp4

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
# Screen recorders and some hardware encoders emit keyframe intervals of
# minutes. Segments cut only at sync samples and every rung shares the grid,
# so this shape can only become a few enormous segments -- the probe must
# reject it naming the cause, never silently produce a one-fetch stream.
# -g past the frame count leaves exactly one sync sample: a 60s single GOP.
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
# What a phone's trim tool or a stream-copy cut produces: every sample is kept
# and an elst says where playback really starts. A <video> honours that, so a
# stream cut from the raw sample times shows a different moment of the film at
# the same reading of the clock. Cut from tiny-60s.mp4 rather than encoded
# fresh, because the shape under test is the copy itself: -ss 5 lands a second
# into a 2s GOP, which is the mid-GOP edit start that is hardest to honour.
ffmpeg -y -loglevel error -ss 5 -i tiny-60s.mp4 -t 20 -c copy -movflags +faststart edit-list.mp4

echo "==> fragmented.mp4 - already fMP4, so there is no sample table to cut from"
# What -movflags frag_keyframe (and any recorded MSE stream, or a DASH segment
# file) produces: an empty moov and the index spread across moofs. The probe
# must reject it naming the cause; it used to pass as 'direct' and fail inside
# the origin with an internal string, after tearing down the film already on.
# Cut from tiny-60s.mp4 so the codecs are the ones that pass everywhere.
ffmpeg -y -loglevel error -i tiny-60s.mp4 -t 10 -c copy \
	-movflags frag_keyframe+empty_moov+default_base_moof fragmented.mp4

hls

if [[ "${1:-}" == "--large" ]]; then
	echo "==> large-2gb.mp4 (gitignored, slow) - the Phase 0 reproduction file"
	# shellcheck disable=SC2046
	ffmpeg -y -loglevel error $(src_video 1800 1920x1080 30) $(src_audio 1800) \
		-c:v libx264 -preset ultrafast -pix_fmt yuv420p -g 60 -keyint_min 60 -sc_threshold 0 \
		-b:v 9500k -c:a aac -b:a 192k -movflags +faststart large-2gb.mp4
fi

echo
ls -lh ./*.mp4
