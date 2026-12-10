<script lang="ts">
	import { onMount } from 'svelte';
	import { page } from '$app/state';
	import { replaceState } from '$app/navigation';
	import { resolve } from '$app/paths';
	import BarrierNotice from '$lib/BarrierNotice.svelte';
	import DebugOverlay from '$lib/DebugOverlay.svelte';
	import FilePicker from '$lib/FilePicker.svelte';
	import HostBar from '$lib/HostBar.svelte';
	import InvitePanel from '$lib/InvitePanel.svelte';
	import PlayerControls from '$lib/PlayerControls.svelte';
	import NameTag from '$lib/NameTag.svelte';
	import NowPlaying from '$lib/NowPlaying.svelte';
	import PausedNotice from '$lib/PausedNotice.svelte';
	import Presence from '$lib/Presence.svelte';
	import SourceNotice from '$lib/SourceNotice.svelte';
	import WaitingRoom from '$lib/WaitingRoom.svelte';
	import { roomPhase } from '$lib/room/phase';
	import FaultNotice from '$lib/FaultNotice.svelte';
	import { fallbackName, readName, saveName } from '$lib/identity';
	import { soundtrackNote, tierMessage } from '$lib/media/probe';
	import type { SoundtrackChoice } from '$lib/media/shaka/config';
	import type { Link } from '$lib/media/remote';
	import type { ProbeResult } from '$lib/media/types';
	import { FaultError, faultOf, type Fault } from '$lib/protocol/control';
	import { isDebug, exposeTestOracle, stats } from '$lib/stats.svelte';
	import { startHostRoom, type HostRoom } from '$lib/room/host';
	import { startGuestRoom, type GuestRoom } from '$lib/room/guest';
	import {
		RendezvousError,
		STRATEGY_PARAM,
		UnreachableError,
		strategyFromParams
	} from '$lib/rendezvous/room';
	import {
		generateRoomSecret,
		isValidRoomCode,
		roomHash,
		secretFromHash
	} from '$lib/rendezvous/codes';

	// $state because the control bar takes it as a prop and bind:this only assigns
	// after the first render. Non-null asserted: every reader runs after mount.
	let video = $state<HTMLVideoElement>()!;
	/** Fullscreened in place of the video, so the controls come along with it. */
	let player = $state<HTMLElement>();
	/** The picker that opens under a playing film. */
	let changePicker = $state<HTMLElement>();

	const code = $derived(page.params.id ?? '');
	// The share link never carries `create`, so a guest opening it can never
	// race the host for the same code.
	const isHost = $derived(page.url.searchParams.get('create') === '1');

	/** The code the host announced. Differs from the URL's when a collision drew a fresh one. */
	let hostedCode = $state<string | null>(null);
	const shownCode = $derived(hostedCode ?? code);

	/**
	 * The room is announced and `host` exists. Gates the file picker: a file chosen
	 * before this would land on a null host and be dropped.
	 */
	let opened = $state(false);

	let error = $state('');
	/** The last file this host offered that will not play, or null. */
	let unplayable = $state<Fault | null>(null);
	/** A film the host tried to switch to and could not; the current one stays on. Both roles. */
	let switchFailed = $state<{ title: string; fault: Fault } | null>(null);
	/**
	 * The link the current film is read from has stopped giving the host bytes.
	 * Both roles. Null again once the link answers or another film goes on.
	 */
	let sourceFault = $state<Fault | null>(null);
	/** Host only: guests whose browser refused the film. The barrier no longer waits on them. */
	let cannotPlay = $state<{ peerId: string; name: string; fault: Fault }[]>([]);
	/** Rendezvous found peers in the room and none is the host. Cleared when a host says hello. */
	let hostless = $state(false);
	/**
	 * Host only: the note shown while the current film is converted as it streams
	 * instead of played off disk, or ''. Written only once a film is accepted, so a
	 * rejected one leaves it alone.
	 */
	let converting = $state('');
	/** The film's audio tracks this browser had to leave out, for the host who chose it. */
	let leftOut = $state('');
	/** What this viewer can switch the sound to. Their own business, like volume. */
	let soundtracks = $state<SoundtrackChoice[]>([]);
	/** The film's title as the host names it. The host has it from `onSource`, a guest from `ready`. */
	let film = $state('');
	let shareUrl = $state('');
	/** Guests holding the room up, never including whoever is reading this page. */
	let waitingOn = $state<string[]>([]);
	/** This page's reader is one of them. Only ever true for a guest. */
	let waitingOnYou = $state(false);
	/**
	 * Who paused the film, as the host names them, or ''. Also '' for the person
	 * who paused: the host flags that as `pausedByYou` rather than us matching names.
	 */
	let pausedBy = $state('');
	let pausedByYou = $state(false);
	let guests = $state<{ peerId: string; name: string }[]>([]);
	/**
	 * A guest's view of the roster, as the host states it. `guests` above is the
	 * host's own view and never contains a host.
	 */
	let company = $state<{ host: string; guests: string[] }>({ host: '', guests: [] });
	/** The host, then the other guests. */
	const room = $derived([company.host, ...company.guests].filter(Boolean));
	let ready = $state(false);
	/** Set once the host says hello. Empty means we are still searching. */
	let hostName = $state('');
	/** Rendezvous tried every strategy and failed: a guest found no room, a host opened none. */
	let rendezvousFailure = $state<RendezvousError | null>(null);
	/** The URL's code is not a valid room code, so nothing was attempted. */
	let badCode = $state(false);
	/** A guest's link carried no key, so nothing was attempted. A host without one mints one. */
	let noKey = $state(false);
	/**
	 * Not a secure context, so nothing was attempted. `crypto.subtle` (which
	 * signaling needs) and WebCodecs exist only on https and localhost; a plain
	 * http LAN address such as http://192.168.x.x lands here.
	 */
	let insecure = $state(false);
	/** The host's announce never landed, so `shownCode` names nothing. */
	const roomUnopened = $derived(isHost && rendezvousFailure !== null);
	/**
	 * The code on screen names a room that exists and will keep that code. False
	 * for a host until `opened`: the code is a guess until the announce shows no
	 * rival host on it, and a collision replaces it.
	 */
	const codeNamesARoom = $derived(
		!badCode && !noKey && !insecure && !roomUnopened && (!isHost || opened)
	);

	let roomOver = $state(false);
	/** A file is being probed. Picking a second one now would race the first. */
	let reading = $state(false);
	/**
	 * The host opened the picker over a playing film. Opt-in because the picker
	 * owns window-wide drag-and-drop.
	 */
	let changing = $state(false);
	let barrierEnabled = $state(true);
	let debug = $state(false);

	let host: HostRoom | null = null;
	let guest: GuestRoom | null = null;

	let playing = $state(false);
	let duration = $state(0);
	let currentTime = $state(0);
	/**
	 * The film has played for this reader at some point. Lets the barrier notice
	 * tell a mid-film stall from the opening buffer; latched because `playing` is
	 * false in both cases once the barrier pauses. Per reader, so a guest joining
	 * mid-film starts false.
	 */
	let started = $state(false);

	/** What the room calls us: the remembered name, else a fallback. Set in onMount. */
	let name = $state('');

	function rename(next: string) {
		name = next;
		saveName(next);
		host?.setName(next);
		guest?.setName(next);
	}

	/** Which waiting screen to show, or null. The precedence lives in room/phase.ts. */
	const phase = $derived(
		roomPhase({
			isHost,
			badCode,
			insecure,
			noKey,
			opened,
			error: error !== '',
			rendezvous:
				rendezvousFailure === null
					? 'pending'
					: rendezvousFailure instanceof UnreachableError
						? 'unreachable'
						: 'failed',
			roomOver,
			ready,
			rejected: unplayable !== null,
			hostFound: hostName !== '',
			hostless
		})
	);

	/** Shows the code only when the header does. */
	const title = $derived(
		badCode
			? 'Not a room'
			: noKey
				? 'Link is missing its key'
				: insecure
					? 'Needs a secure address'
					: roomUnopened
						? "Couldn't open the room"
						: codeNamesARoom
							? `Room ${shownCode}`
							: 'Opening your room'
	);

	onMount(() => {
		debug = isDebug();
		exposeTestOracle();
		name = readName() || fallbackName(isHost ? 'host' : 'guest');

		if (!isValidRoomCode(code)) {
			// A dead end for the waiting room, not the mid-session `error` banner.
			badCode = true;
			return;
		}

		if (!window.isSecureContext) {
			insecure = true;
			return;
		}

		// The key rides the URL fragment. A host without one mints it; a guest
		// without one has a truncated link and cannot connect.
		let secret = secretFromHash(page.url.hash);
		if (!secret) {
			if (!isHost) {
				noKey = true;
				return;
			}
			// Written into the address bar once the room is open (see asHost).
			secret = generateRoomSecret();
		}

		const ac = new AbortController();
		(isHost ? asHost(ac.signal, secret) : asGuest(ac.signal, secret)).catch((e: Error) => {
			// Either role: the waiting room words a rendezvous failure and offers a retry.
			if (e instanceof RendezvousError) rendezvousFailure = e;
			else error = e.message;
		});

		return () => {
			ac.abort();
			host?.close();
			guest?.close();
		};
	});

	async function asHost(signal: AbortSignal, secret: string) {
		host = await startHostRoom({
			video,
			name,
			origin: page.url.origin,
			code,
			secret,
			// `?s=` pins the strategy for the host too; the e2e suite uses it to pin the
			// localhost relay. On the public strategies it only reorders announce priority.
			strategy: strategyFromParams(page.url.searchParams),
			signal,
			onSource: ({ title }) => {
				// The engine has already pointed the video element at the film.
				film = title;
				ready = true;
				changing = false;
				sourceFault = null;
				// A new film has not played for anyone yet.
				started = false;
			},
			onError: (e) => (error = e.message),
			onSwitchFailed: (title, fault) => (switchFailed = { title, fault }),
			onSourceFault: (fault) => (sourceFault = fault),
			onCannotPlay: (guest, fault) => {
				const rest = cannotPlay.filter((c) => c.peerId !== guest.peerId);
				cannotPlay = fault ? [...rest, { ...guest, fault }] : rest;
			},
			onGuests: (g) => {
				guests = g;
				// A guest who left takes their note with them.
				cannotPlay = cannotPlay.filter((c) => g.some((x) => x.peerId === c.peerId));
			},
			// A host is never one of the guests the barrier waits on.
			onWaiting: (on) => {
				waitingOn = on;
				stats.waitingOn = on;
			},
			onPaused: (by, you) => {
				pausedBy = by ?? '';
				pausedByYou = you;
			},
			onSoundtracks: (choices) => (soundtracks = choices)
		});
		hostedCode = host.code;
		shareUrl = host.shareUrl;
		opened = true;
		if (host.code !== code || secretFromHash(page.url.hash) !== secret) {
			// The code was regenerated after a collision, or the key was just minted.
			// Fix the address bar so a reload re-hosts this room with the same key and strategy.
			const path = resolve('/room/[id]', { id: host.code });
			const strategy = strategyFromParams(page.url.searchParams);
			const query = strategy ? `?create=1&${STRATEGY_PARAM}=${strategy}` : '?create=1';
			// The path is resolved; the rule cannot see through the appended query string.
			// eslint-disable-next-line svelte/no-navigation-without-resolve
			replaceState(`${path}${query}${roomHash(secret)}`, {});
		}
	}

	async function asGuest(signal: AbortSignal, secret: string) {
		const nameOnEntry = name;
		guest = await startGuestRoom({
			video,
			code,
			secret,
			name: nameOnEntry,
			preferred: strategyFromParams(page.url.searchParams),
			signal,
			onReady: ({ duration: d, title }) => {
				duration = d;
				film = title;
				// A film that arrived supersedes an earlier rejection or failed switch.
				unplayable = null;
				switchFailed = null;
				ready = true;
				// A new film has not played for this reader yet.
				started = false;
			},
			onHostName: (n) => {
				hostName = n;
				hostless = false;
				// A host who reloads comes back on the same code, so the room is live again.
				roomOver = false;
			},
			onNoHost: () => (hostless = true),
			onCompany: (r) => (company = r),
			onUnplayable: (fault) => (unplayable = fault),
			onSwitchFailed: (title, fault) => (switchFailed = { title, fault }),
			onSourceFault: (fault) => (sourceFault = fault),
			onWaiting: (on, you) => {
				waitingOn = on;
				waitingOnYou = you;
				// The oracle reports everyone the room waits on, so our own name goes in.
				stats.waitingOn = you ? [...on, name] : on;
			},
			onPaused: (by, you) => {
				pausedBy = by ?? '';
				pausedByYou = you;
			},
			onSoundtracks: (choices) => (soundtracks = choices),
			onError: (e) => (error = e.message),
			// guest.ts stops the film: clearing `ready` only hides the player, and
			// display:none does not stop a <video>.
			onHostGone: () => {
				// The room exists only while the host is connected.
				roomOver = true;
				ready = false;
			}
		});
		// A rename made while rendezvous was still running had no `guest` to reach.
		// We said hello as `nameOnEntry`, so send the correction now.
		if (name !== nameOnEntry) guest.setName(name);
	}

	async function putOn(set: (h: HostRoom) => Promise<ProbeResult>) {
		if (!host) return;
		reading = true;
		unplayable = null;
		switchFailed = null;
		try {
			const probe = await set(host);
			// Assigned either way, so a film that plays off disk clears the previous note.
			converting = probe.tier === 'direct' ? '' : tierMessage(probe, true);
			leftOut = soundtrackNote(probe) ?? '';
			cannotPlay = [];
		} catch (err) {
			// The engine has already told the room; this is the host's own copy, for the picker.
			unplayable = err instanceof FaultError ? err.fault : faultOf(err);
		} finally {
			reading = false;
		}
	}

	const onFile = (file: File) => putOn((h) => h.setFile(file));
	const onLink = (link: Link) => putOn((h) => h.setLink(link));

	// Guests send intent; the host decides and broadcasts.
	function togglePlay() {
		const action = playing ? 'pause' : 'play';
		// Through host.intent, not the sync engine directly, so the room knows who paused.
		if (host) host.intent(action, video.currentTime);
		else guest?.sendIntent(action, video.currentTime);
	}

	function seek(t: number) {
		if (host) host.intent('seek', t);
		else guest?.sendIntent('seek', t);
	}

	function onTimeUpdate() {
		currentTime = video.currentTime;
		syncDuration();
		syncPlayState();
	}

	/** timeupdate does not fire until playback starts, so the metadata events also set the duration. */
	function syncDuration() {
		if (Number.isFinite(video.duration) && video.duration > 0) duration = video.duration;
	}

	/** timeupdate fires only while the media advances, so every play-state transition calls this too. */
	function syncPlayState() {
		playing = !video.paused;
		if (playing) started = true;
		stats.mediaTime = video.currentTime;
		stats.playing = playing;
	}

	/**
	 * Reloads rather than re-running asHost/asGuest: the failed attempt leaves a
	 * half-built network behind. Safe for a host because the announce failed, so
	 * there is no room to end, and the URL still carries the code and `create=1`.
	 */
	function retryRendezvous() {
		location.reload();
	}

	/** Closing the picker also clears the rejection shown inside it. */
	function toggleChanging() {
		changing = !changing;
		if (!changing) unplayable = null;
	}

	function toggleBarrier() {
		barrierEnabled = !barrierEnabled;
		host?.barrier.setEnabled(barrierEnabled);
	}

	// Hiding the player with display:none does not exit fullscreen, so leave it
	// when the film goes away. Not tied to the barrier, which also stops the film
	// but resumes within seconds.
	$effect(() => {
		if (ready || !player) return;
		const fs = document.fullscreenElement;
		if (!fs || !player.contains(fs)) return;
		// Rejects if fullscreen was already exited, which is fine.
		void document.exitFullscreen().catch(() => {});
	});

	// The picker mounts below the fold, under the film. `nearest` scrolls the least
	// that brings it into view, which keeps the film on screen above it.
	$effect(() => {
		if (!changing || !changePicker) return;
		changePicker.scrollIntoView({
			block: 'nearest',
			behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth'
		});
	});
</script>

<svelte:head>
	<title>{title} - SyncStream</title>
</svelte:head>

{#if debug}
	<DebugOverlay />
{/if}

<main class="flex min-h-screen flex-col items-center px-4 py-6 font-sans">
	{#if codeNamesARoom}
		<header class="mb-4 flex w-full max-w-5xl items-center gap-4">
			<div>
				<span class="text-sm text-moonstone-800">Room</span>
				<b class="ml-2 font-mono text-2xl tracking-[0.2em]" data-testid="room-code">{shownCode}</b>
			</div>
		</header>
	{/if}

	{#if error}
		<p
			class="mb-4 max-w-2xl rounded bg-tangerine-100 px-4 py-3 text-tangerine-900"
			role="alert"
			data-testid="error"
		>
			{error}
		</p>
	{/if}

	<!-- Stays mounted after a rejection, so the host can offer another file. -->
	{#if isHost && opened && !ready}
		<InvitePanel {shareUrl} {guests} {name} onRename={rename} />
		<FilePicker
			{onFile}
			{onLink}
			onReject={(fault) => (unplayable = fault)}
			busy={reading}
			rejected={unplayable}
		/>
	{/if}

	{#if phase}
		<WaitingRoom
			{phase}
			code={shownCode}
			address={page.url.host}
			{hostName}
			attempts={rendezvousFailure?.attempts ?? []}
			cause={rendezvousFailure instanceof UnreachableError ? rendezvousFailure.cause : 'timeout'}
			reason={unplayable}
			others={company.guests}
			onRetry={retryRendezvous}
			{name}
			onRename={isHost ? undefined : rename}
		/>
	{/if}

	<!--
		Capped to the window height so the rows under the player stay in view, and a
		flex column so the cap shrinks the film rather than them. 6rem is the header
		(2rem plus its 1rem margin) and the page's 1.5rem of padding at each end.
	-->
	<div class="flex max-h-[calc(100dvh-6rem)] w-full max-w-5xl flex-col" class:hidden={!ready}>
		<div
			bind:this={player}
			class="player relative flex min-h-0 flex-col overflow-hidden rounded bg-black"
		>
			<!-- min-h-0 lets the film shrink under the cap; object-contain keeps its aspect ratio. -->
			<video
				bind:this={video}
				ontimeupdate={onTimeUpdate}
				onloadedmetadata={syncDuration}
				ondurationchange={syncDuration}
				onplay={syncPlayState}
				onpause={syncPlayState}
				onended={syncPlayState}
				class="min-h-0 w-full bg-black object-contain"
				data-testid="video"
				playsinline
			></video>

			<PlayerControls
				{video}
				container={player}
				{ready}
				{playing}
				{currentTime}
				{duration}
				onToggle={togglePlay}
				onSeek={seek}
				{soundtracks}
				onSoundtrack={(label) => (host ?? guest)?.selectSoundtrack(label)}
			/>

			<!--
				Notices sit inside the player because it is the fullscreen element. One at
				a time, the barrier's first. `waitingOn` excludes the reader, hence
				`waitingOnYou`; `pausedBy` is the last person to pause, so it needs `!playing`.
			-->
			{#if sourceFault && (waitingOn.length || waitingOnYou)}
				<!-- The barrier is holding the film, and the link is why. -->
				<SourceNotice host={isHost} />
			{:else if waitingOn.length || waitingOnYou}
				<BarrierNotice on={waitingOn} you={waitingOnYou} {started} />
			{:else if !playing && pausedBy && !pausedByYou}
				<PausedNotice by={pausedBy} />
			{/if}
		</div>

		<!--
			The rows below are gated on `ready`, not on this block's `hidden`: the block
			stays mounted so the <video> survives, which would leave them in the DOM
			while the waiting room is showing.
		-->
		{#if !isHost && ready}
			<NowPlaying title={film} testid="guest-now-playing" />
			<div class="mt-3 flex flex-wrap items-center justify-between gap-x-6 gap-y-2">
				<Presence names={room} reader="guest" testid="company" />
				<NameTag {name} onRename={rename} testid="guest-name" />
			</div>
		{/if}

		{#if ready && switchFailed}
			<div class="mt-3">
				<FaultNotice
					fault={switchFailed.fault}
					lead="Couldn't switch to {switchFailed.title}. This video keeps playing."
					tone="note"
					testid="switch-failed"
				/>
			</div>
		{/if}
		{#if ready && sourceFault}
			<div class="mt-3">
				<FaultNotice
					fault={sourceFault}
					lead={isHost
						? 'The link this video is streaming from has stopped working. It plays until what has already loaded runs out.'
						: "The host's link to this video has stopped working. It plays until what has already loaded runs out."}
					testid="source-fault"
				/>
			</div>
		{/if}
		{#if isHost && ready}
			{#each cannotPlay as c (c.peerId)}
				<div class="mt-3">
					<FaultNotice
						fault={c.fault}
						lead="{c.name}'s browser can't play this video, so the room isn't waiting for them."
						tone="note"
						testid="cannot-play"
					/>
				</div>
			{/each}
		{/if}

		{#if isHost && ready}
			<HostBar
				{shareUrl}
				{guests}
				{name}
				onRename={rename}
				title={film}
				note={[converting, leftOut].filter(Boolean).join(' ')}
				{barrierEnabled}
				onToggleBarrier={toggleBarrier}
				{changing}
				onToggleChanging={toggleChanging}
			/>
		{/if}
	</div>

	<!--
		Below the player, so the current film keeps playing meanwhile. `onSource`
		closes it once a new film is accepted; a rejected one leaves it open.
	-->
	{#if isHost && ready && changing}
		<div bind:this={changePicker} class="mt-6 flex w-full flex-col items-center">
			<FilePicker
				{onFile}
				{onLink}
				onReject={(fault) => (unplayable = fault)}
				busy={reading}
				rejected={unplayable}
			/>
		</div>
	{/if}
</main>

<style>
	/* Fullscreen is on the wrapper, not the video. The control bar leaves the flow there, so the film grows to fill the screen. */
	.player:fullscreen video {
		flex: 1;
	}
</style>
