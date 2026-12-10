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

if [[ "${1:-}" == "--large" ]]; then
	echo "==> large-2gb.mp4 (gitignored, slow) - the Phase 0 reproduction file"
	# shellcheck disable=SC2046
	ffmpeg -y -loglevel error $(src_video 1800 1920x1080 30) $(src_audio 1800) \
		-c:v libx264 -preset ultrafast -pix_fmt yuv420p -g 60 -keyint_min 60 -sc_threshold 0 \
		-b:v 9500k -c:a aac -b:a 192k -movflags +faststart large-2gb.mp4
fi

echo
ls -lh ./*.mp4 ./*.mkv ./*.webm
