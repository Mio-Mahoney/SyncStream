# Product

<!-- impeccable:product-schema 1 -->

## Platform

web

## Users

A host and a handful of guests who are not in the same room and want to watch the same film at the same moment. The host has the video file on their own computer; guests have nothing but the invite link. (Inferred from the code and docs; pending confirmation from Mio: group size, devices, and whether evenings in a dim room are the typical scene.)

- **Host:** on a desktop or laptop (hosting reads a multi-gigabyte local file and may run hardware encodes for hours). Starts a room by picking its film (a file or a link) on the landing page, or opens an empty room first to send the invite early. Sends the link and stays the authority on play, pause and seek.
- **Guest:** on anything, including iOS. Opens a link, waits for the host, then watches under a fallback name ("Guest 482") until they choose to change it. Can pause and play for everyone; can skip through the film only if the host turns on "Let guests skip through the film" (off by default).

## Product Purpose

Open a video off your own disk and watch it together, in sync. Nothing uploads, nothing transcodes in the cloud, and there is no waiting for a download before the first frame. Success is a room that feels like sitting on the same sofa: the film starts together, stays together, and when it stops, everyone knows why.

## Positioning

There is no backend. The host's browser is the origin server for its own file, serving byte ranges as CMAF segments over WebRTC. The invite link is the whole trust model: its key rides in the URL fragment, so no server ever sees it. Neighbouring products (Teleparty, Discord streaming, Plex Watch Together) need an account, a subscription service, or an upload; this needs none.

## Operating Context

- A room exists only while the host's tab is open. Closing it ends the party.
- Rendezvous goes through public Nostr and MQTT relays and can take several seconds; the UI has to make that wait legible.
- The readiness barrier pauses the room when a guest falls behind and resumes on its own; anyone can pause for everyone, and the room says who.
- Fullscreen is the normal way to watch, so anything that explains a stopped film must render inside the player.
- Planned next: audio track selection and caption controls in the player.

## Capabilities and Constraints

- Static site on GitHub Pages; HTTPS required (WebCodecs, crypto.subtle).
- SvelteKit 2, Svelte 5 runes, Tailwind 3.
- e2e tests assert against `data-testid` hooks and `window.__syncstream`; those are contracts, not styling.
- Volume, mute and fullscreen are per-viewer; play, pause and seek are room-wide. Seeking is the host's unless the host lets guests skip.
- Container support is currently MP4-centric; other containers are a separate engineering task, not part of the visual design.

## Brand Commitments

- The name SyncStream.
- Voice: plain, specific, second person, explains the real cause and the way out ("The host closed the room. The video was streaming from their computer, so there is nothing left to play."). Every failure state has its own honest sentence. Keep it.
- No em or en dashes in copy.

## Evidence on Hand

No logos, imagery, testimonials or usage figures exist. Do not invent any. Performance claims live in STATUS.md and are measurements, not marketing.

## Product Principles

1. Nothing between the link and the room: no accounts, no name prompt, no toll booth.
2. Every stop is explained, in the place the viewer is already looking.
3. The film is the product; the chrome around it should recede while it plays.
4. Say what is actually true, including the hedge when the cause is uncertain.

## Accessibility & Inclusion

Keyboard shortcuts (space/k, arrows, m, f) and visible focus are existing commitments. Respect `prefers-reduced-motion`, which the code already honours in several places.
