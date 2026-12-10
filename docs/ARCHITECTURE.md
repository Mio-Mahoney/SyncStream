# Architecture

SyncStream is a watch-party app with no backend. The host's browser acts as an origin server for a video file on its own disk (or behind a link), and guests pull that video over WebRTC and play it in sync. The site is static files; the only third parties are public signaling relays and STUN servers.

## How a film gets from the host to a guest

1. **Probe.** The host picks a file or pastes a link. `media/probe.ts` reads the MP4 index and sorts the file into one of three tiers:

   | Tier      | When                                                            | Cost                |
   | --------- | --------------------------------------------------------------- | ------------------- |
   | direct    | the container can be segmented and the browser plays the codecs | none, passthrough   |
   | transcode | a codec is not playable (HEVC, AC-3, ...)                       | host CPU            |
   | reject    | it cannot be served at all                                      | a `Fault` on screen |

2. **Origin.** `media/origin.ts` assembles what guests will fetch. `media/source.ts` reads byte ranges on demand and cuts them into CMAF segments (rep 0, the native quality). `media/ladder.ts` encodes lower-quality rungs with WebCodecs in a worker, lazily. `media/manifest.ts` describes all of it as a DASH MPD. The whole file is never read into memory.
3. **Ready.** The host sends every guest a `ready` message carrying the MPD and a film id.
4. **Playback.** Guests play the MPD in Shaka Player. Shaka does not know there is no HTTP: `media/shaka/scheme.ts` registers a `syncstream://` scheme that turns each segment request into a `segReq` on the data channel.
5. **Segments.** A `segReq` names `(repId, track, segIdx)`. The host answers it, or another guest that already holds the segment does (`mesh/`). The host can always answer, so the mesh is an optimisation and never the only path.
6. **Sync.** The host owns the playback state. Guests send `intent` (play, pause, seek); the host decides and broadcasts `state`. Guests estimate the host's clock (`sync/clock.ts`) and steer their own player toward where the host says the film is (`sync/state.ts`). A readiness barrier holds the room while a guest has nothing buffered.

A link source works the same way from step 2 on: the host's browser reads the link (`media/remote.ts`) with HTTP Range requests, or relays an HLS stream's fMP4 segments as rep 0 (`media/hls.ts`, `media/hls-source.ts`). Guests never see or fetch the link.

## Source layout

```
src/lib/
  rendezvous/   finding each other (trystero over Nostr and MQTT, or a localhost relay in tests)
  rtc/          RTCPeerConnection, data channel framing, backpressure
  protocol/     control messages, binary segment framing, the Fault type
  sync/         clock offset, playback state, readiness barrier
  media/        probe, segmenter, transcode ladder, manifest, link and HLS sources, Shaka glue
  mesh/         guests serving segments to each other
  room/         host.ts and guest.ts, which wire the layers together
src/routes/     the landing page and the room page
```

Imports flow upward through that list. `room/host.ts` and `room/guest.ts` are the place to start reading.

## Rules that hold everywhere

These are the things that are easy to break without noticing.

- **No backend.** Anything that needs a server is the wrong fix. URLs are built through `$app/paths`, because the site is deployed under a base path.
- **The host is the only authority.** Guests send intent, never state, and never send playback state to each other. `state` carries absolute values (position, playing, timestamp), never toggles, so it is safe to drop or re-apply.
- **One segment grid.** Every representation shares rep 0's segment boundaries, which is what lets a player switch quality at any segment. The grid is not always 4 seconds: a stream's grid is whatever its publisher chose. Never derive a segment count from duration; the origin and `ready.segments` state it.
- **Warm rungs are contiguous.** A rung is only offered to guests once the host has encoded its first segments. Shaka's restrictions are a min/max height window and cannot express a gap, so the ladder warms top-down and the offered set is always a contiguous prefix (`media/shaka/config.ts`, `media/shaka/rungs.ts`).
- **Everything is scoped to a film id.** `ready`, `segReq`, `have` and `sourcesReq` all carry the id the host minted when the film was set. Segment keys only identify content within one film, so a film change cannot be answered with the previous film's bytes.
- **Peers are not trusted.** Messages are validated at runtime, segment data is only accepted for requests this side made, reassembly is capped per link, and `segReq` is checked against the real segment index and capped per guest.
- **Units.** Media time is in seconds. Clocks (`atHostClock`, `hostNow()`) are in milliseconds.
- **Failures are `Fault`s.** Anything a person will read travels as a `Fault` (`protocol/control.ts`): a stable `code`, a `detail` sentence and an optional `remedy`. `FaultNotice.svelte` is the one component that renders them. Tests assert on the code.
- **Budgets are tight.** Time to first frame and host memory are both close to their limits (see [STATUS.md](../STATUS.md)). Adding work before the first frame, or holding raw frames, spends budget that is not there.

## The quality ladder

| Rep | Resolution | Video bitrate | Source                                                     |
| --- | ---------- | ------------- | ---------------------------------------------------------- |
| 0   | native     | native        | passthrough, or a transcode when the codec is not playable |
| 1   | 1280x720   | 2.5 Mbps      | encoded                                                    |
| 2   | 854x480    | 0.9 Mbps      | encoded                                                    |
| 3   | 640x360    | 0.4 Mbps      | encoded                                                    |

Encoded rungs are H.264, because it is the codec with hardware encode nearly everywhere and the host is encoding in real time while also watching. Each soundtrack is one audio representation, passed through if the browser plays it and otherwise converted to AAC. The conversion uses WebCodecs where it can; AC-3 and E-AC-3, which no browser decodes, go through a WebAssembly decoder (`@mediabunny/ac3`), and a browser with no AAC encoder gets a WebAssembly one (`@mediabunny/aac-encoder`). Both are loaded only when a film needs them (`media/audio-codecs.ts`). Encoding runs in a worker so it cannot stall the host's own playback.

## Rendezvous and trust

WebRTC needs somewhere to exchange offers and answers. [trystero](https://github.com/dmotz/trystero) does that over public Nostr relays and MQTT brokers. The host announces on both; the invite link names the one that answered first, and a guest tries that one before the other.

trystero is used for rendezvous only. The app takes the `RTCPeerConnection` it produces and opens its own data channels with its own framing and backpressure (`rtc/channel.ts`).

A room has a 6-character code and a 16-character key. The code is the room's public name on the relays. The key travels only in the invite link's fragment (`#k=...`) and is used as the trystero password, so offers and answers are encrypted with it: someone with the code alone can find the room and connect to nobody. The link is the credential. There are no accounts.

Room codes are generated client-side. A new host checks whether the code is already in use and picks another if so; the check is best-effort, sized to trystero's announce timing.

## Decisions and their reasons

- **CMAF and a DASH MPD rather than a custom format.** Shared segment boundaries across qualities is exactly what CMAF is for, and a standard manifest means a standard player can read it.
- **Shaka Player rather than our own.** Buffer management, ABR and MSE quirks are solved problems there. We own the transport and the sync engine, not a media player.
- **Pull, not push.** Guests request segments, so fast start, seeking, bounded memory and per-guest quality all follow from one design. `captureStream()` over a media track was rejected: it is live-only, so guests cannot buffer ahead, and it re-encodes a file we already have.
- **No TURN by default.** TURN relays every byte and is the only cost that would scale with usage. Public STUN covers ordinary home NAT. A guest who cannot connect is told why. TURN can be configured with `PUBLIC_TURN_*` variables (see the README).
- **Hosts are desktop browsers, guests are anything.** Hosting reads a multi-gigabyte file and may encode for hours. Capabilities are feature-detected, never inferred from the user agent.

## Known limitations

- A host that closes the tab ends the room for everyone within seconds. A "leaving ends the party" prompt is not possible: trystero tears the room down when `beforeunload` fires, even if the user then cancels.
- The mesh does not yet reduce the host's uplink enough for four guests to hold native quality over a 12 Mbps uplink. `tests/e2e/mesh.spec.ts` carries a `test.fail()` for that.
- Room occupancy detection is best-effort.
- CI does not have the large fixtures, so the scale and real-movie specs only run locally.
- Safari and Firefox are untested.

## Testing

`tests/unit/` runs the browser-free modules under Bun with fakes. `tests/e2e/` drives real Chromium contexts with Playwright and asserts against `window.__syncstream`, the same instrumentation the `?debug` overlay shows, rather than against the DOM or timing. Tests poll for a condition with a deadline instead of sleeping. Reproduce an engine bug in the unit tier first.

## History

`docs/history/` holds the original rebuild plan, the finishing plan and the October 2026 review. They explain how the design got here and are not maintained; where they disagree with this page or the code, they are out of date.
