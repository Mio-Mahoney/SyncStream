# Surface brief: the room (landing, waiting, host and guest room)

Scope: `src/routes/+page.svelte`, `src/routes/room/[id]/+page.svelte` and the components they compose. Mode: Operate.

Audience and job: a host and a few guests in different homes, usually in the evening, watching one film together. The host's job is to open a room, invite, pick a file and keep the room in sync; a guest's job is to get in and watch. Constraints: e2e `data-testid` contracts, fullscreen as the normal way to watch, a 1280x720 laptop must show the whole room without scrolling.

Unresolved: audio track and caption controls land next, in the player bar's right-hand group.

## Direction contract

THESIS: The room is a drive-in at night. The film is the only lit thing, and the lot lights tell you the room's state: down while it plays, up the moment anything stops it. Refuses the category default of a neutral-grey streaming shell with a blue accent. Replaces the earlier "House lights" scheme, which Mio rejected on colour.

OWN-WORLD: deep navy ground (#0b111e), lifted rail (#0f1727) and panels (#152037), a navy band (#1c2c4f) for the shell, sodium orange (#ff8a3d) reserved for actions, progress and the lights-up glow, cool near-white ink (#e9effc). Manrope Variable, self-hosted, for everything. Rounded-xl surfaces with offset soft shadows. People as initials on six light tints.

STORY: a host drops a film on the lit screen of the landing page and the room opens with it on; they copy the link. Guests arrive and see who is here, by name. While the film plays the chrome dims. When anyone pauses or falls behind, the picture dims, warms from above, and says why.

FIRST VIEWPORT: 56px navy band with wordmark and room code. Left: the film (or, before one, the empty screen that takes a file; for a waiting guest, the dark screen it will play on) at the largest size the window allows. Right: a 20rem rail with Now playing and Change video, In the room, Invite (orange Copy invite link), and the barrier switch. Primary actions: Play, Copy invite link.

FORM: code-led; chosen by Mio from a re-roll of four rendered schemes (Drive-in, Programme, Green room, Matinee, plus a neutral canon); seed: none (unavailable).

FINISH: unreviewed and undocumented is unfinished; this build ends with the finish review, the verdict, DESIGN.md, and every shipping raster carrying its provenance
