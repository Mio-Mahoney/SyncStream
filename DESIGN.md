---
name: SyncStream
description: Watch a video off your own disk together, in sync, with no upload and no server.
colors:
  ground: '#17110f'
  rail: '#1c1513'
  panel: '#241b18'
  raised: '#302521'
  line: '#40312c'
  ink: '#f3e7da'
  mute: '#baa799'
  faint: '#968477'
  velvet: '#5e1d26'
  velvet-hi: '#762631'
  amber: '#f0b44c'
  amber-hi: '#f7c76e'
  amber-ink: '#241605'
  danger: '#f48d7a'
  danger-surface: '#3a1a17'
  danger-line: '#7a2e28'
typography:
  wordmark:
    fontFamily: 'Schibsted Grotesk Variable, ui-sans-serif, system-ui, sans-serif'
    fontSize: '3.75rem'
    fontWeight: 800
    letterSpacing: '-0.035em'
  title:
    fontFamily: 'Schibsted Grotesk Variable, ui-sans-serif, system-ui, sans-serif'
    fontSize: '1.25rem'
    fontWeight: 600
    letterSpacing: '-0.01em'
  body:
    fontFamily: 'Schibsted Grotesk Variable, ui-sans-serif, system-ui, sans-serif'
    fontSize: '0.875rem'
    fontWeight: 400
    lineHeight: 1.43
  label:
    fontFamily: 'Schibsted Grotesk Variable, ui-sans-serif, system-ui, sans-serif'
    fontSize: '0.75rem'
    fontWeight: 600
  code:
    fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace'
    fontSize: '0.75rem'
rounded:
  md: '6px'
  lg: '8px'
  xl: '12px'
  2xl: '16px'
  full: '9999px'
spacing:
  rail-width: '20rem'
  header-height: '3.5rem'
  stage-padding: '1.25rem'
  section-gap: '1.5rem'
components:
  button-primary:
    backgroundColor: '{colors.amber}'
    textColor: '{colors.amber-ink}'
    rounded: '{rounded.lg}'
    padding: '8px 16px'
  button-primary-hover:
    backgroundColor: '{colors.amber-hi}'
  button-secondary:
    textColor: '{colors.ink}'
    rounded: '{rounded.lg}'
    padding: '8px 16px'
  field:
    backgroundColor: '{colors.ground}'
    textColor: '{colors.ink}'
    rounded: '{rounded.lg}'
    padding: '8px 12px'
  header:
    backgroundColor: '{colors.velvet}'
    textColor: '{colors.ink}'
    height: '3.5rem'
  rail:
    backgroundColor: '{colors.rail}'
    width: '20rem'
  player-bar:
    backgroundColor: '{colors.panel}'
---

# Design System: SyncStream

## Overview

**Creative North Star: "House lights"**

SyncStream is a darkened auditorium. People watch in the evening, in different homes, and the film should be the brightest thing on every screen. The shell is a velvet band; the room is warm near-black; amber, the colour of the lights that come up when a film stops, is reserved for actions, progress, and the moment the room stops.

The signature move is state carried by light. While a film plays uninterrupted, the chrome dims (value only, never hue, never below 4.5:1 for text). When anything stops it, the house lights come up: the picture dims and warms from above, the velvet band brightens, and the reason is written on the film itself, where a fullscreen viewer is already looking.

This is an Operate surface. Controls are standard web controls; the world lends only type, palette, density and the lights.

**Key characteristics:**

- One face, Schibsted Grotesk Variable, self-hosted (no third-party font requests from an app whose promise is that nothing leaves your machine).
- Dark by scene, not by category: warm browns, never blue-black slate.
- Amber means "do this" or "this is happening". Never decoration.
- Every stop is explained on the picture; every dead end is a card with a way out.

## Colors

Defined as RGB channels in `src/app.css` and exposed as semantic Tailwind colours in `tailwind.config.js` (`bg-panel`, `text-mute`, `bg-amber/15`). Components never reference a hue directly.

- **Ground** `#17110f`: the room. Page background.
- **Rail** `#1c1513`, **Panel** `#241b18`, **Raised** `#302521`: three lifts for the room panel, the player bar and cards, and inset elements such as switch tracks.
- **Line** `#40312c`: hairlines and borders.
- **Ink** `#f3e7da` (primary text), **Mute** `#baa799` (secondary, 8:1 on ground), **Faint** `#968477` (tertiary, about 5:1; never for body copy).
- **Velvet** `#5e1d26` / **Velvet hi** `#762631`: the header band, brightened when the film stops.
- **Amber** `#f0b44c` / **Amber hi** `#f7c76e` on **Amber ink** `#241605`: primary actions, progress, focus rings, selection, the lights-up glow.
- **Danger** family: errors only. Notes that are not errors use Panel and Line.

## Typography

Schibsted Grotesk Variable for everything, including numerals (tabular figures for time). Monospace only for things that are literally code or links (the invite link, the debug overlay, relay diagnostics). Fixed rem scale: label 12px semibold, body 14px, rail film title 17px semibold, dialog titles 20px semibold, landing wordmark 48 to 60px extrabold with tight tracking. No eyebrows or kickers; section labels in the rail are small semibold labels set in Mute, sentence case.

## Layout

- **Room:** a 56px velvet header (wordmark, room code). Below it, on large screens, a two-column grid: the stage (film, or the empty screen that takes a file, or the waiting screen) and a 20rem rail. The page is exactly one viewport tall on large screens; the stage and the rail scroll independently, so a 1280x720 laptop never scrolls the page. Below `lg` the rail stacks under the stage.
- **Player:** capped at `100dvh - 6rem` so the bar is always on screen; the film shrinks with `object-contain`.
- **Rail order (host):** Now playing + Change video (+ picker when open), In the room, Invite, Pause when someone falls behind. **Guest:** Now playing, In the room.
- **Landing:** "the screen", a lit 2.2:1 panel holding the wordmark and Create room, with the join field below it at lower weight.
- Waits that resolve into a film are drawn as the dark 16:9 screen the film will appear on. Dead ends are compact cards with a retry and Back to start.

## Elevation & Depth

Tonal layering first (ground, rail, panel, raised), soft offset shadows second: `0 24px 60px -20px rgb(0 0 0 / 0.8)` under the player and cards. No zero-offset glows; the only coloured light is the amber wash of lights-up and the landing screen's downward spill.

## Shapes

Rounded 8px for buttons and fields, 12px for the player, notices and drop zones, 16px for cards and the landing screen, full for avatars, switches and the play button. Borders are 1px Line; drop zones use a dashed Ink/25 border that turns amber on hover and focus.

## Components

- **Buttons** (`.btn` + `.btn-primary` / `.btn-secondary` / `.btn-quiet` in `app.css`): one vocabulary everywhere. Primary is amber; secondary is a hairline outline; quiet is an underlined text action ("Change" on a name).
- **Field** (`.field`): ground-coloured, Line border, amber border and soft ring on focus, amber caret.
- **Switch:** a native checkbox with `role="switch"`, drawn as a pill. Same keyboard and form behaviour as a checkbox.
- **Player bar:** Panel in the window, black/75 over the picture in fullscreen, auto-hiding there. Amber play button and progress, Ink thumb. The right-hand group (mute, volume, fullscreen) is where audio track and caption menus go next.
- **Notices on the film** (paused by, barrier): a Panel card with an amber hairline over the lights-up wash.
- **Roster:** each person by name with an initial on one of six warm swatches derived from the name, so the same person wears the same colour for every viewer; "you" and "host" marked beside the name.

## Do's and Don'ts

- Do keep amber for actions, progress and state. Don't use it to decorate.
- Do explain every stop on the picture itself, so fullscreen viewers see it.
- Do dim chrome by value only while playing. Don't hide it, and don't let text fall under 4.5:1.
- Don't load fonts or anything else from third-party origins.
- Don't introduce a second typeface, gradient text, glass panels, side-stripe borders or eyebrow labels.
- Don't use the danger palette for notes that are not errors.
