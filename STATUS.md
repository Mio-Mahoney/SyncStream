# SyncStream - status

Current performance measurements and known gaps. For the design, see [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md).

Last measured: 2026-10-23, on one machine (Apple Silicon laptop, Chromium via Playwright, host and guest in separate browser contexts over loopback, rendezvous on the localhost relay). The machine was not idle: load averages of 6-10 during the runs, so the spread is wider than a quiet machine would show. Reproduce with `scripts/measure-scale.sh 10`.

## Performance against the targets

Against `large-2gb.mp4` (2.2 GB, 30 min, 1080p H.264, direct tier), ten runs:

| Measurement                                  | Criterion | Measured (min / median / max)                           | How                                                                                                                |
| -------------------------------------------- | --------- | ------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------ |
| Time to first frame                          | < 5 s     | **2000 / 3472 / 6786 ms**, over the bar in 2 of 10 runs | from the host's `ready` landing to the first frame _painted_ (`requestVideoFrameCallback`), at the host's position |
| Seek to 900 s                                | < 2 s     | **459 / 488 / 723 ms**                                  | from the seek control to a _landed_ seek: not seeking, a decodable frame, within 2 s of the target                 |
| Peak process memory, heavier side            | < 500 MB  | **404 / 432 / 577 MB**, over the bar in 1 of 10 runs    | renderer RSS from `ps`, pids from the browser over CDP, sampled every 500 ms; the heavier renderer is the host     |
| Host JS heap                                 | < 500 MB  | 130 / 150 / 176 MB                                      | `usedJSHeapSize`                                                                                                   |
| Guest JS heap                                | < 500 MB  | 28 / 79 / 83 MB                                         | `usedJSHeapSize`                                                                                                   |
| Stalls during 20 s of playback past the seek | 0         | 0 / 0 / 0                                               | `waiting` events outside a seek, counted in `stats.stalls`                                                         |

Notes on reading these:

- **First frame** is a painted frame at the host's position, not `loadeddata` at position 0. Host-side setup (probe plus origin) is about 120 ms; the rest is the guest's player. Shaka's initial bandwidth estimate is 1 Mbps, so a guest's first pick is the lowest warm rung, and the bottom rung only becomes selectable once the host has encoded the opening segments of all three rungs (the warm set must stay a contiguous prefix, see `shaka/rungs.ts`). That takes about 3 s on this machine. Deferring the warm-up moved the first frame later by the same amount.
- **Seek** is a landed seek, not the intent round trip.
- **Memory** is process RSS, not JS heap. The encode worker applies backpressure so raw frames do not queue up; without it the host renderer peaked at 515-640 MB.

## Still open

- **The mesh target** (four guests hold native quality over a 12 Mbps host uplink) is unmet. `mesh.spec.ts` carries a `test.fail()` for it. The host's uplink is not reduced by the mesh today.
- **Matroska and WebM** open directly (`src/lib/media/matroska/`). Tested in Chromium on generated fixtures only: H.264/AAC MKV with B-frames, VP9/Opus WebM, a cue-less live WebM, and an MKV with several soundtracks. The Vorbis-to-AAC tier 2 path is untested here because open-source Chromium has no AAC encoder. Not yet measured: a real two-hour MKV against the table above, HEVC open-GOP files, and Safari/Firefox. Audio segment times in the manifest are the video cut times, so a segment's first audio frame can start up to one frame (~21 ms) after its timeline entry; Shaka tolerates that.
- **Drift over 30 minutes on two machines** has never been measured. The suite asserts single samples under 0.5 s on one machine.
- **Codec asymmetry's first pick** is windowed, but the e2e spec does not assert which rung the first segment came from.
- **A host that closes mid-film** ends the party for guests within seconds; a prompt before leaving is not possible with the rendezvous library's teardown.
- **Safari and Firefox** are untested, as are real NATs, public-relay outages, background tabs and laptop sleep.

## Reproducing the numbers

```bash
bun run test:unit                 # the pure modules, under a second
bun run test:e2e                  # the whole suite, ~25 minutes with the large fixture
scripts/measure-scale.sh 10       # the table above
```

`tests/e2e/scale.spec.ts` prints every quantity in the table and a fetch trace for the first frame on both sides, so a regression can be attributed from the test output alone.
