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
	import NamePrompt from '$lib/NamePrompt.svelte';
	import NameTag from '$lib/NameTag.svelte';
	import NowPlaying from '$lib/NowPlaying.svelte';
	import PausedNotice from '$lib/PausedNotice.svelte';
	import Presence from '$lib/Presence.svelte';
	import SourceNotice from '$lib/SourceNotice.svelte';
	import WaitingRoom from '$lib/WaitingRoom.svelte';
	import { roomPhase } from '$lib/room/phase';
	import FaultNotice from '$lib/FaultNotice.svelte';
	import { takeFilm } from '$lib/pending';
	import { fallbackName, markNameAsked, readName, saveName, shouldAskName } from '$lib/identity';
	import { soundtrackNote, tierMessage } from '$lib/media/probe';
	import type { SoundtrackChoice } from '$lib/media/shaka/config';
	import type { Link } from '$lib/media/remote';
	import type { ProbeResult } from '$lib/media/types';
	import { FaultError, faultOf, type Fault } from '$lib/protocol/control';
	import { isDebug, exposeTestOracle, stats } from '$lib/stats.svelte';
	import { startHostRoom, type HostRoom } from '$lib/room/host';
	import { startGuestRoom, type GuestRoom } from '$lib/room/guest';
	import {
		CREATE_PARAM,
		RendezvousError,
		UnreachableError,
		roomQuery,
		strategyFromParams
	} from '$lib/rendezvous/room';
	import {
		generateRoomSecret,
		isValidRoomCode,
		parseRoomCode,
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

	// Read as a link's code is read anywhere: a room path lowercased in transit
	// names the same room. What is not a code is kept as it came, to be refused.
	const code = $derived(parseRoomCode(page.params.id ?? '') ?? page.params.id ?? '');
	// The share link never carries `create`, so a guest opening it can never
	// race the host for the same code.
	const isHost = $derived(page.url.searchParams.get(CREATE_PARAM) === '1');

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
	/** The film the landing page handed over, named while the room it goes in opens. */
	let pendingName = $state('');
	/**
	 * The party ended under a film this guest was watching. The ending is then told
	 * on the player, where they were looking, rather than on an empty page.
	 */
	let hadFilm = $state(false);
	const filmEnded = $derived(roomOver && hadFilm && !isHost);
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
	/**
	 * A guest who has never named themselves is asked on arrival. Only once the
	 * link has proved it can open a room: a broken link's dead end is the one
	 * thing on screen worth reading, and a prompt over it would be a question
	 * about a room that will never exist.
	 */
	let askName = $state(false);

	function answerNamePrompt(next: string | null) {
		askName = false;
		markNameAsked();
		if (next) rename(next);
	}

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

		if (!isHost) askName = shouldAskName();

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
		// A film chosen on the landing page, which opened this room for it.
		const pendingFilm = takeFilm();
		if (pendingFilm)
			pendingName = pendingFilm.kind === 'file' ? pendingFilm.file.name : pendingFilm.link.name;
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
			const strategy = strategyFromParams(page.url.searchParams);
			const query = roomQuery(host.code, { create: true, strategy });
			// The path is resolved; the rule cannot see through the appended query string.
			// eslint-disable-next-line svelte/no-navigation-without-resolve
			replaceState(`${resolve('/')}${query}${roomHash(secret)}`, {});
		}
		if (pendingFilm) {
			pendingName = '';
			void (pendingFilm.kind === 'file' ? onFile(pendingFilm.file) : onLink(pendingFilm.link));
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
				hadFilm = false;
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
				hadFilm = ready;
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

	/** Host only: a guest's bar is read-only and the host drops a guest's seek. */
	function seek(t: number) {
		host?.intent('seek', t);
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

	/**
	 * The lot lights. While the film runs and nothing needs explaining, the room's
	 * chrome dims so the picture is the brightest thing on screen; the moment it
	 * stops for any reason, or the host opens the picker, the lights come back up.
	 * Hovering or tabbing into the chrome brings it up too (see the style block),
	 * so nothing is ever out of reach, only out of the way.
	 */
	const lightsDown = $derived(
		ready && playing && !changing && waitingOn.length === 0 && !waitingOnYou
	);

	/**
	 * The room panel beside the film. A host has one from the moment the room is
	 * open (the invite is the first thing worth doing); a guest has one once there
	 * is a film, since before that the waiting room already says everything.
	 */
	const showAside = $derived((isHost && opened && !phase) || (!isHost && ready));

	function toggleBarrier() {
		barrierEnabled = !barrierEnabled;
		host?.barrier.setEnabled(barrierEnabled);
	}

	// One stray Cmd+W on the host ends the film for every guest, so ask first while
	// anyone is watching. A reload re-hosts the same room, but the browser cannot
	// tell us which it is, so it asks for both.
	$effect(() => {
		if (!isHost || guests.length === 0) return;
		const guard = (e: BeforeUnloadEvent) => e.preventDefault();
		window.addEventListener('beforeunload', guard);
		return () => window.removeEventListener('beforeunload', guard);
	});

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

<!-- `data-lights`: down while a film plays uninterrupted, up for everything else. -->
<div
	class="room flex min-h-dvh flex-col lg:h-dvh"
	data-lights={lightsDown ? 'down' : 'up'}
	data-stopped={ready && !playing}
>
	<header class="chrome flex h-14 shrink-0 items-center gap-4 bg-band px-4 sm:px-6">
		<h1 class="sr-only">{title}</h1>
		<!--
			A guest can always walk back out to the start. The host's wordmark stays
			put: leaving is ending the party for everyone, which is not a logo click.
		-->
		{#if isHost}
			<span class="text-lg font-extrabold tracking-tight" aria-hidden="true">SyncStream</span>
		{:else}
			<a
				href={resolve('/')}
				class="text-lg font-extrabold tracking-tight"
				title="Leave the room"
				data-testid="home-link">SyncStream</a
			>
		{/if}
		<!--
			Only once the code names a room: a host's code is a guess until the announce
			clears. Plain text, not a boxed credential: the code alone opens nothing, the
			invite link does.
		-->
		{#if codeNamesARoom && !roomOver}
			<span class="text-sm text-mute">
				Room <b
					class="ml-1 font-semibold tracking-[0.12em] text-ink/80 tabular-nums"
					data-testid="room-code">{shownCode}</b
				>
			</span>
		{/if}
	</header>

	<div
		class="flex min-h-0 flex-1 flex-col lg:grid lg:overflow-hidden {showAside
			? 'lg:grid-cols-[minmax(0,1fr)_20rem]'
			: 'lg:grid-cols-1'}"
	>
		<main
			class="flex min-w-0 flex-col items-center p-4 sm:p-5 lg:overflow-y-auto {ready || filmEnded
				? 'lg:justify-center'
				: ''}"
		>
			{#if error}
				<p
					class="mb-4 w-full max-w-2xl rounded-lg border border-danger-line bg-danger-surface px-4 py-3 text-ink"
					role="alert"
					data-testid="error"
				>
					{error}
				</p>
			{/if}

			<!-- Stays mounted after a rejection, so the host can offer another file. -->
			{#if isHost && opened && !ready}
				<FilePicker
					{onFile}
					{onLink}
					onReject={(fault) => (unplayable = fault)}
					busy={reading}
					rejected={unplayable}
				/>
			{/if}

			{#if phase && !filmEnded}
				<WaitingRoom
					{phase}
					code={shownCode}
					address={page.url.host}
					{hostName}
					attempts={rendezvousFailure?.attempts ?? []}
					cause={rendezvousFailure instanceof UnreachableError
						? rendezvousFailure.cause
						: 'timeout'}
					reason={unplayable}
					others={company.guests}
					onRetry={retryRendezvous}
					{name}
					onRename={isHost ? undefined : rename}
					film={pendingName}
				/>
			{/if}

			<!-- Capped to the window, the cap landing on the film. Stays mounted so the <video> survives. -->
			<div
				class="flex max-h-[calc(100dvh-6rem)] w-full max-w-6xl flex-col"
				class:hidden={!ready && !filmEnded}
			>
				<div
					bind:this={player}
					class="player relative flex min-h-0 flex-col overflow-hidden rounded-xl bg-black shadow-[0_24px_60px_-20px_rgb(0_0_0/0.8)]"
				>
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
						canSeek={isHost}
						onToggle={togglePlay}
						onSeek={seek}
						{soundtracks}
						onSoundtrack={(label) => (host ?? guest)?.selectSoundtrack(label)}
					/>

					<!--
						Inside the player, the fullscreen element. One notice at a time, the
						barrier's first. `waitingOn` excludes the reader, hence `waitingOnYou`.
					-->
					{#if sourceFault && (waitingOn.length || waitingOnYou)}
						<!-- The barrier is holding the film, and the link is why. -->
						<SourceNotice host={isHost} />
					{:else if waitingOn.length || waitingOnYou}
						<BarrierNotice on={waitingOn} you={waitingOnYou} {started} />
					{:else if !playing && pausedByYou && (!isHost || guests.length > 0)}
						<PausedNotice by="You" you />
					{:else if !playing && pausedBy}
						<PausedNotice by={pausedBy} />
					{/if}

					<!--
						The party ending is a stop like any other, so it is told on the
						picture too: the film goes dark and the lights come up on it.
					-->
					{#if filmEnded}
						<div
							class="lights-up absolute inset-0 z-30 flex items-center justify-center overflow-y-auto p-4"
						>
							<WaitingRoom
								phase="ended"
								code={shownCode}
								address={page.url.host}
								{hostName}
								onRetry={retryRendezvous}
							/>
						</div>
					{/if}
				</div>
			</div>
		</main>

		{#if showAside}
			<!-- The room beside the film; under it on a narrow window. -->
			<aside
				class="chrome rail flex flex-1 flex-col gap-6 border-t border-line bg-rail p-5 lg:overflow-y-auto lg:border-t-0 lg:border-l"
				data-testid="room-panel"
			>
				{#if isHost && !ready}
					<InvitePanel {shareUrl} {guests} {name} onRename={rename} />
				{:else if isHost}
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
						quietInvite={playing}
					/>
					<!-- Beside the film, so it keeps playing. `onSource` closes this on success. -->
					{#if changing}
						<div bind:this={changePicker} class="-mt-2">
							<FilePicker
								size="compact"
								{onFile}
								{onLink}
								onReject={(fault) => (unplayable = fault)}
								busy={reading}
								rejected={unplayable}
							/>
						</div>
					{/if}
				{:else}
					<NowPlaying title={film} testid="guest-now-playing" />
					<section class="flex flex-col gap-3">
						<Presence
							names={room}
							people={[
								...(company.host
									? [{ name: company.host, note: company.host === 'Host' ? undefined : 'host' }]
									: []),
								...company.guests.map((g) => ({ name: g })),
								{ name, note: 'you' }
							]}
							reader="guest"
							testid="company"
						/>
						<NameTag {name} onRename={rename} testid="guest-name" />
					</section>
				{/if}

				<!-- Beside the film, not over it: the film is still running. -->
				{#if ready && switchFailed}
					<FaultNotice
						fault={switchFailed.fault}
						lead="Couldn't switch to {switchFailed.title}. This video keeps playing."
						tone="note"
						testid="switch-failed"
					/>
				{/if}
				{#if ready && sourceFault}
					<FaultNotice
						fault={sourceFault}
						lead={isHost
							? 'The link this video is streaming from has stopped working. It plays until what has already loaded runs out.'
							: "The host's link to this video has stopped working. It plays until what has already loaded runs out."}
						testid="source-fault"
					/>
				{/if}
				{#if isHost && ready}
					{#each cannotPlay as c (c.peerId)}
						<FaultNotice
							fault={c.fault}
							lead="{c.name}'s browser can't play this video, so the room isn't waiting for them."
							tone="note"
							testid="cannot-play"
						/>
					{/each}
				{/if}
			</aside>
		{/if}
	</div>
	<!-- A new guest's name, asked over the room without holding it up. -->
	{#if askName}
		<NamePrompt onName={answerNamePrompt} onSkip={() => answerNamePrompt(null)} />
	{/if}
</div>

<style>
	/* Fullscreen is on the wrapper, not the video. The control bar leaves the flow there, so the film grows to fill the screen. */
	.player:fullscreen video {
		flex: 1;
	}

	/**
	 * Lights down: the chrome steps back while the film plays. It comes
	 * straight back under the pointer or the keyboard, so it is dimmed, never
	 * hidden, and nothing in it ever needs a second gesture to reach.
	 */
	.chrome {
		transition:
			filter 600ms cubic-bezier(0.16, 1, 0.3, 1),
			background-color 600ms cubic-bezier(0.16, 1, 0.3, 1),
			box-shadow 600ms cubic-bezier(0.16, 1, 0.3, 1);
	}
	.room[data-lights='down'] .chrome:not(:hover):not(:focus-within) {
		/* Value, not opacity or saturation: the band stays band and the rail's
		   text stays above 4.5:1, it is only the room that got darker. */
		filter: brightness(0.75);
	}
	/* And up again when the film stops: the band brightens with the picture. */
	.room[data-stopped='true'] .rail {
		background-image: linear-gradient(rgb(var(--accent) / 0.08), transparent 16rem);
	}
	.room[data-stopped='true'] header.chrome {
		background-color: rgb(var(--band-hi));
		box-shadow: 0 8px 32px -8px rgb(var(--accent) / 0.25);
	}
	@media (prefers-reduced-motion: reduce) {
		.chrome {
			transition: none;
		}
	}
</style>
