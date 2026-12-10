# Surface brief: the room (landing, waiting, host and guest room)

Scope: `src/routes/+page.svelte`, `src/routes/room/[id]/+page.svelte` and the components they compose. Mode: Operate.

Audience and job: a host and a few guests in different homes, usually in the evening, watching one film together. The host's job is to open a room, invite, pick a file and keep the room in sync; a guest's job is to get in and watch. Constraints: e2e `data-testid` contracts, fullscreen as the normal way to watch, a 1280x720 laptop must show the whole room without scrolling.

Unresolved: audio track and caption controls land next, in the player bar's right-hand group.

## Direction contract

THESIS: The room is a darkened auditorium. The film is the only lit thing, and the house lights tell you the room's state: down while it plays, up the moment anything stops it. Refuses the category default of a bright streaming-site shell with a chat-style sidebar.

OWN-WORLD: warm near-black ground (#17110f), a slightly lifted rail (#1c1513) and panels (#241b18), a velvet band (#5e1d26) for the shell, house-light amber (#f0b44c) reserved for actions, progress and the lights-up glow, warm cream ink (#f3e7da). Schibsted Grotesk Variable, self-hosted, for everything. Rounded-xl surfaces with offset soft shadows. People as initials on six warm swatches.

STORY: a host opens a room, copies the link, drops a film on the empty screen. Guests arrive and see who is here. While the film plays the chrome dims. When anyone pauses or falls behind, the picture dims, warms from above, and says why.

FIRST VIEWPORT: 56px velvet bar with wordmark and room code. Left: the film (or, before one, the empty screen that takes a file) at the largest size the window allows. Right: a 20rem rail with Now playing and Change video, In the room, Invite (amber Copy invite link), and the barrier switch. Primary actions: Play, Copy invite link.

FORM: code-led; position 1 of 3 presented (House lights, Marquee, Refine current); seed: none (unavailable).

FINISH: unreviewed and undocumented is unfinished; this build ends with the finish review, the verdict, DESIGN.md, and every shipping raster carrying its provenance
