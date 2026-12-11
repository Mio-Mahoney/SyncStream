---
name: SyncStream
description: Watch a video off your own disk together, in sync, with no upload and no server.
colors:
  ground: '#0b111e'
  rail: '#0f1727'
  panel: '#152037'
  raised: '#1d2b47'
  line: '#283a5d'
  ink: '#e9effc'
  mute: '#a2b2d1'
  faint: '#8394b6'
  band: '#1c2c4f'
  band-hi: '#25396a'
  accent: '#ff8a3d'
  accent-hi: '#ffa262'
  accent-ink: '#1a0b01'
  danger: '#ff8f80'
  danger-surface: '#3a1820'
  danger-line: '#7a2f3a'
typography:
  wordmark:
    fontFamily: 'Manrope Variable, ui-sans-serif, system-ui, sans-serif'
    fontSize: '3.75rem'
    fontWeight: 800
    letterSpacing: '-0.035em'
  title:
    fontFamily: 'Manrope Variable, ui-sans-serif, system-ui, sans-serif'
    fontSize: '1.25rem'
    fontWeight: 600
    letterSpacing: '-0.01em'
  body:
    fontFamily: 'Manrope Variable, ui-sans-serif, system-ui, sans-serif'
    fontSize: '0.875rem'
    fontWeight: 400
    lineHeight: 1.43
  label:
    fontFamily: 'Manrope Variable, ui-sans-serif, system-ui, sans-serif'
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
    backgroundColor: '{colors.accent}'
    textColor: '{colors.accent-ink}'
    rounded: '{rounded.lg}'
    padding: '8px 16px'
  button-primary-hover:
    backgroundColor: '{colors.accent-hi}'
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
    backgroundColor: '{colors.band}'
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

**Creative North Star: "Drive-in"**

SyncStream is a drive-in at night. People watch in the evening, in different homes, and the film should be the brightest thing on every screen. The page is deep navy night; the shell is a slightly lifted navy band; sodium orange, the colour of the lot lamps that come on when the film stops, is reserved for actions, progress, and the moment the room stops. Chosen by Mio on 2026-12-10 from four rendered options (Drive-in, Programme, Green room, Matinee) after an earlier warm "House lights" scheme was rejected.

The signature move is state carried by light. While a film plays uninterrupted, the chrome dims (value only, never hue, never below 4.5:1 for text). When anything stops it, the lights come up: the picture dims and warms from above, the band brightens, and the reason is written on the film itself, where a fullscreen viewer is already looking.

This is an Operate surface. Controls are standard web controls; the world lends only type, palette, density and the lights.

**Key characteristics:**

- One face, Manrope Variable, self-hosted (no third-party font requests from an app whose promise is that nothing leaves your machine).
- Dark by scene: cool navy, never brown, never pure black outside the player.
- Orange means "do this" or "this is happening". Never decoration.
- Every stop is explained on the picture; every dead end is a card with a way out.

## Colors

Defined as RGB channels in `src/app.css` and exposed as semantic Tailwind colours in `tailwind.config.js` (`bg-panel`, `text-mute`, `bg-accent/15`). Components never reference a hue directly, so a scheme change is a token change.

- **Ground** `#0b111e`: the night. Page background.
- **Rail** `#0f1727`, **Panel** `#152037`, **Raised** `#1d2b47`: three lifts for the room panel, the player bar and cards, and inset elements such as switch tracks.
- **Line** `#283a5d`: hairlines and borders.
- **Ink** `#e9effc` (primary text), **Mute** `#a2b2d1` (secondary), **Faint** `#8394b6` (tertiary, about 6:1 on rail; never for body copy).
- **Band** `#1c2c4f` / **Band hi** `#25396a`: the header, brightened when the film stops.
- **Accent** `#ff8a3d` / **Accent hi** `#ffa262` on **Accent ink** `#1a0b01`: primary actions, progress, focus rings, selection, the lights-up glow.
- **Danger** family: errors only. Notes that are not errors use Panel and Line.
- **People swatches** (Presence): six light tints, warm and cool, picked from a hash of the name so a person wears the same colour for every viewer. Decorative only.

## Typography

Manrope Variable for everything, including numerals (tabular figures for time). Monospace only for things that are literally code or links (the invite link, the debug overlay, relay diagnostics). Fixed rem scale: label 12px semibold, body 14px, rail film title 17px semibold, dialog titles 20px semibold, landing wordmark 48 to 60px extrabold with tight tracking. No eyebrows or kickers; section labels in the rail are small semibold labels set in Mute, sentence case.

## Layout

- **Room:** a 56px band header (wordmark, room code). Below it, on large screens, a two-column grid: the stage (film, or the empty screen that takes a file, or the waiting screen) and a 20rem rail. The page is exactly one viewport tall on large screens; the stage and the rail scroll independently, so a 1280x720 laptop never scrolls the page. Below `lg` the rail stacks under the stage.
- **Player:** capped at `100dvh - 6rem` so the bar is always on screen; the film shrinks with `object-contain`.
- **Rail order (host):** Now playing + Change video (+ picker when open), In the room, Invite, Pause when someone falls behind. **Guest:** Now playing, In the room.
- **Landing:** the wordmark above "the screen", a lit 2.2:1 file picker: choosing, dropping or linking a film opens the room with it on. Below it at lower weight, the join field and a secondary Create room for hosts who invite first.
- Waits that resolve into a film are drawn as the dark 16:9 screen the film will appear on. Dead ends are compact cards with a retry and Back to start.

## Elevation & Depth

Tonal layering first (ground, rail, panel, raised), soft offset shadows second: `0 24px 60px -20px rgb(0 0 0 / 0.8)` under the player and cards. No zero-offset glows; the only coloured light is the accent wash of lights-up and the landing screen's downward spill.

## Shapes

Rounded 8px for buttons and fields, 12px for the player, notices and drop zones, 16px for cards and the landing screen, full for avatars, switches and the play button. Borders are 1px Line; drop zones use a dashed Ink/25 border that turns orange on hover and focus.

## Components

- **Buttons** (`.btn` + `.btn-primary` / `.btn-secondary` / `.btn-quiet` in `app.css`): one vocabulary everywhere. Primary is orange; secondary is a hairline outline; quiet is an underlined text action ("Change" on a name).
- **Field** (`.field`): ground-coloured, Line border, accent border and soft ring on focus, accent caret.
- **Switch:** a native checkbox with `role="switch"`, drawn as a pill. Same keyboard and form behaviour as a checkbox.
- **Player bar:** Panel in the window, black/75 over the picture in fullscreen, auto-hiding there. Orange play button and progress, Ink thumb. The right-hand group (mute, volume, fullscreen) is where audio track and caption menus go next.
- **Notices on the film** (paused by, barrier): a Panel card with an accent hairline over the lights-up wash.
- **Roster:** each person by name with an initial on one of six swatches derived from the name, so the same person wears the same colour for every viewer; "you" and "host" marked beside the name.

## Do's and Don'ts

- Do keep the accent for actions, progress and state. Don't use it to decorate.
- Do explain every stop on the picture itself, so fullscreen viewers see it.
- Do dim chrome by value only while playing. Don't hide it, and don't let text fall under 4.5:1.
- Don't load fonts or anything else from third-party origins.
- Don't introduce a second typeface, gradient text, glass panels, side-stripe borders or eyebrow labels.
- Don't use the danger palette for notes that are not errors.
