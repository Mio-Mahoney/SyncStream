<script lang="ts">
	import type { SoundtrackChoice } from '$lib/media/shaka/config';

	/**
	 * Play, pause and seek go out through callbacks: the host is the only playback
	 * authority. Volume, mute and fullscreen are the viewer's own and stay local.
	 */
	interface Props {
		video: HTMLVideoElement;
		/** Fullscreened instead of the bare <video>, so these controls survive it. */
		container: HTMLElement | undefined;
		/**
		 * Whether the film is on screen. The component stays mounted when it is not
		 * (unmounting would take the <video> with it), so the window shortcuts check this.
		 */
		ready: boolean;
		playing: boolean;
		currentTime: number;
		duration: number;
		/**
		 * Whether this viewer may move the film. Only the host scrubs: a guest's
		 * bar still shows where the film is, but cannot be dragged, and the arrow
		 * keys do nothing. The host refuses a guest's seek regardless, so this is
		 * the page being honest about that rather than the rule itself.
		 */
		canSeek: boolean;
		onToggle: () => void;
		onSeek: (seconds: number) => void;
		/** This viewer's own choice of sound, like volume: never synced. */
		soundtracks: SoundtrackChoice[];
		onSoundtrack: (label: string) => void;
	}

	let {
		video,
		container,
		ready,
		playing,
		currentTime,
		duration,
		canSeek,
		onToggle,
		onSeek,
		soundtracks,
		onSoundtrack
	}: Props = $props();

	const SKIP = 5;

	let volume = $state(1);
	let muted = $state(false);

	let fullscreenEl = $state<Element | null>(null);
	/** Our player is fullscreen, not merely something on this document. */
	const fullscreen = $derived(!!container && !!fullscreenEl && container.contains(fullscreenEl));

	/** No pointer or key activity for IDLE_MS. Only set while fullscreen and playing. */
	let idle = $state(false);
	let hovering = $state(false);
	/**
	 * Keyboard focus is inside the bar. `:focus-visible`, not focus: clicking the
	 * fullscreen button leaves it focused, which would keep the bar up for good.
	 */
	let focusWithin = $state(false);
	/** The soundtrack menu is up. A menu that vanished mid-choice would be a trap. */
	let menuOpen = $state(false);
	let menuButton = $state<HTMLButtonElement>();
	let menu = $state<HTMLElement>();
	/** One soundtrack is no choice, so there is nothing to show. */
	const choosable = $derived(soundtracks.length > 1);
	const activeSoundtrack = $derived(soundtracks.find((s) => s.active));
	let idleTimer: ReturnType<typeof setTimeout> | undefined;

	const IDLE_MS = 2500;

	/** Only while playing: a paused fullscreen film with no controls shows no way to resume. */
	const chromeHidden = $derived(
		fullscreen && playing && idle && !hovering && !focusWithin && !menuOpen
	);

	function wake() {
		idle = false;
		clearTimeout(idleTimer);
		if (!fullscreen || !playing) return;
		idleTimer = setTimeout(() => (idle = true), IDLE_MS);
	}

	// Entering fullscreen or resuming gets a full IDLE_MS, not a timer from before.
	$effect(() => {
		void fullscreen;
		void playing;
		wake();
		return () => clearTimeout(idleTimer);
	});

	// The cursor sits over the film, not the bar, so it is hidden on the container.
	$effect(() => {
		if (!container) return;
		container.classList.toggle('cursor-none', chromeHidden);
		return () => container.classList.remove('cursor-none');
	});

	/** The scrub target while dragging; null otherwise. The seek is sent when the drag settles. */
	let scrubbing = $state<number | null>(null);
	const shownTime = $derived(scrubbing ?? currentTime);
	const progress = $derived(duration > 0 ? (shownTime / duration) * 100 : 0);

	/** m:ss, or h:mm:ss past the hour. `pad` zero-pads the minutes under an hour too. */
	function fmt(seconds: number, pad: boolean): string {
		if (!Number.isFinite(seconds) || seconds < 0) seconds = 0;
		const total = Math.floor(seconds);
		const h = Math.floor(total / 3600);
		const m = Math.floor((total % 3600) / 60);
		const s = total % 60;
		const mm = pad || h > 0 ? String(m).padStart(2, '0') : String(m);
		return h > 0
			? `${h}:${mm}:${String(s).padStart(2, '0')}`
			: `${mm}:${String(s).padStart(2, '0')}`;
	}

	const long = $derived(duration >= 3600);
	const elapsed = $derived(fmt(shownTime, long));
	const total = $derived(fmt(duration, long));

	function commitSeek(e: Event) {
		const t = Number((e.target as HTMLInputElement).value);
		scrubbing = null;
		onSeek(t);
	}

	/** A guest reached for the bar: say once, briefly, why it will not move. */
	let lockedNote = $state(false);
	let lockedTimer: ReturnType<typeof setTimeout> | undefined;
	function explainLocked() {
		lockedNote = true;
		clearTimeout(lockedTimer);
		lockedTimer = setTimeout(() => (lockedNote = false), 2500);
	}

	function skip(by: number) {
		if (!canSeek) return;
		onSeek(Math.min(Math.max(currentTime + by, 0), duration || Infinity));
	}

	function applyVolume() {
		video.volume = volume;
		video.muted = muted || volume === 0;
	}

	/** A muted slider reads 0, so dragging it anywhere unmutes. Dragging to zero mutes. */
	function onVolumeInput(e: Event) {
		volume = Number((e.target as HTMLInputElement).value);
		muted = volume === 0;
		applyVolume();
	}

	function toggleMute() {
		muted = !muted;
		// Unmuting at volume zero would change nothing audible.
		if (!muted && volume === 0) volume = 1;
		applyVolume();
	}

	function items(): HTMLElement[] {
		return [...(menu?.querySelectorAll<HTMLElement>('[role="menuitemradio"]') ?? [])];
	}

	function openMenu() {
		menuOpen = true;
		// After the menu renders: focus lands on the choice in force, so a
		// keyboard starts where the viewer already is.
		queueMicrotask(() => {
			const all = items();
			(all.find((el) => el.getAttribute('aria-checked') === 'true') ?? all[0])?.focus();
		});
	}

	function closeMenu(refocus: boolean) {
		menuOpen = false;
		if (refocus) menuButton?.focus();
	}

	function pick(label: string) {
		onSoundtrack(label);
		closeMenu(true);
	}

	function onMenuKey(e: KeyboardEvent) {
		const all = items();
		const at = all.indexOf(document.activeElement as HTMLElement);
		switch (e.key) {
			case 'Escape':
				e.preventDefault();
				e.stopPropagation();
				closeMenu(true);
				break;
			case 'ArrowDown':
				e.preventDefault();
				all[(at + 1) % all.length]?.focus();
				break;
			case 'ArrowUp':
				e.preventDefault();
				all[(at - 1 + all.length) % all.length]?.focus();
				break;
			case 'Home':
				e.preventDefault();
				all[0]?.focus();
				break;
			case 'End':
				e.preventDefault();
				all.at(-1)?.focus();
				break;
			case 'Tab':
				closeMenu(false);
				break;
		}
	}

	/** Anywhere else closes it, as every menu does. */
	function onWindowPointerDown(e: PointerEvent) {
		wake();
		if (!menuOpen) return;
		const target = e.target as Node | null;
		if (menu?.contains(target) || menuButton?.contains(target)) return;
		closeMenu(false);
	}

	$effect(() => {
		if (!choosable || !ready) menuOpen = false;
	});

	async function toggleFullscreen() {
		const target = container ?? video;
		if (document.fullscreenElement) await document.exitFullscreen();
		else await target.requestFullscreen();
	}

	/** The element is, or is inside, a control the browser itself activates from the keyboard. */
	const activatable = (el: HTMLElement | null) =>
		!!el?.closest?.('button, summary, a[href], [role="button"]');

	/** A window listener, since the viewer's focus is on the video, not the bar. */
	function onKey(e: KeyboardEvent) {
		// The component stays mounted over the waiting room and the picker.
		if (!ready) return;
		// Before the guards: any keystroke counts as activity, ours or not.
		wake();
		const el = e.target as HTMLElement | null;
		if (el && (el.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(el.tagName))) return;
		if (e.metaKey || e.ctrlKey || e.altKey) return;

		switch (e.key) {
			case ' ':
			case 'k':
				// Space on a focused button belongs to the button: cancelling the
				// keydown would suppress the click the browser raises from it. `k`
				// and the arrows mean nothing to a button, so they always act.
				if (e.key === ' ' && activatable(el)) return;
				e.preventDefault();
				onToggle();
				break;
			case 'ArrowLeft':
				// Left to the browser for a guest, so the arrows still scroll the
				// page rather than being swallowed by a skip that would not happen.
				if (!canSeek) return;
				e.preventDefault();
				skip(-SKIP);
				break;
			case 'ArrowRight':
				if (!canSeek) return;
				e.preventDefault();
				skip(SKIP);
				break;
			case 'm':
				toggleMute();
				break;
			case 'f':
				void toggleFullscreen();
				break;
		}
	}
</script>

<!-- `wake` is on the window: in fullscreen the player fills it, and elsewhere it does nothing. -->
<svelte:window
	onkeydown={onKey}
	onpointermove={wake}
	onpointerdown={onWindowPointerDown}
	onfullscreenchange={() => (fullscreenEl = document.fullscreenElement)}
/>

<!--
	Two rows below `sm`. `order` rather than two blocks of markup: the seek sits
	between the fixed parts when inline and above all of them when wrapped.
	`shrink-0` because the player is an `overflow-hidden` flex column the window can
	squeeze. In fullscreen the bar is out of flow so it can fade without resizing the film.
-->
<div
	role="group"
	aria-label="Playback controls"
	onpointerenter={() => (hovering = true)}
	onpointerleave={() => (hovering = false)}
	onfocusin={(e) => (focusWithin = (e.target as HTMLElement).matches(':focus-visible'))}
	onfocusout={() => (focusWithin = false)}
	class="relative z-20 flex shrink-0 flex-wrap items-center gap-x-3 gap-y-1.5 px-3 py-2 {fullscreen
		? '!absolute inset-x-0 bottom-0 bg-black/75 transition-opacity duration-300 motion-reduce:transition-none'
		: 'bg-panel'} {chromeHidden ? 'pointer-events-none opacity-0' : 'opacity-100'}"
	data-testid="controls"
	data-chrome-hidden={chromeHidden}
>
	<button
		onclick={onToggle}
		class="order-2 flex h-11 w-11 shrink-0 items-center justify-center rounded-full bg-accent text-accent-ink transition-colors duration-150 hover:bg-accent-hi sm:order-1 sm:h-9 sm:w-9"
		title={playing ? 'Pause (space)' : 'Play (space)'}
		aria-label={playing ? 'Pause' : 'Play'}
		data-testid="play"
	>
		{#if playing}
			<svg class="h-4 w-4" viewBox="0 0 12 14" fill="currentColor" aria-hidden="true">
				<rect x="0" y="0" width="4" height="14" rx="1" />
				<rect x="8" y="0" width="4" height="14" rx="1" />
			</svg>
		{:else}
			<svg class="ml-0.5 h-4 w-4" viewBox="0 0 12 14" fill="currentColor" aria-hidden="true">
				<path d="M0 1.2C0 .4.9-.1 1.5.3l10 4.8c.7.4.7 1.4 0 1.8l-10 4.8c-.6.4-1.5-.1-1.5-.9z" />
			</svg>
		{/if}
	</button>

	<span
		class="order-3 shrink-0 text-sm font-medium tabular-nums text-ink sm:order-2"
		data-testid="elapsed"
	>
		{elapsed}
	</span>

	<!-- Only once the two timestamps are neighbours does the pair need reading as one. -->
	<span class="order-3 -mx-1.5 text-sm text-mute sm:hidden" aria-hidden="true">/</span>

	<!--
		`basis-full`, not `w-full`: a 100% width still shrinks to share a line, a 100%
		basis gets its own. `min-w-0` lets flex-1 go below a range input's intrinsic width.
	-->
	{#if canSeek}
		<input
			type="range"
			min="0"
			max={duration || 0}
			step="0.1"
			value={shownTime}
			oninput={(e) => (scrubbing = Number((e.target as HTMLInputElement).value))}
			onchange={commitSeek}
			disabled={!duration}
			style="--progress: {progress}%"
			class="seek order-1 h-6 basis-full cursor-pointer disabled:cursor-default disabled:opacity-50 sm:order-3 sm:min-w-0 sm:flex-1 sm:basis-0"
			aria-label="Seek"
			aria-valuetext="{elapsed} of {total}"
			data-testid="seek"
		/>
	{:else}
		<!--
			A guest's bar: a progress line that says why it will not move. Focusable
			and pressable, so touch and keyboard readers get the reason a tooltip
			only ever gave a mouse.
		-->
		<div
			role="slider"
			tabindex="0"
			aria-label="Seek"
			aria-disabled="true"
			aria-valuemin={0}
			aria-valuemax={Math.round(duration) || 0}
			aria-valuenow={Math.round(shownTime)}
			aria-valuetext="{elapsed} of {total}. Only the host can skip."
			onpointerdown={explainLocked}
			onkeydown={(e) => {
				if (/^(Arrow|Home|End|Page)/.test(e.key)) explainLocked();
			}}
			style="--progress: {progress}%"
			class="seek locked relative order-1 flex h-6 basis-full cursor-default items-center bg-none sm:order-3 sm:min-w-0 sm:flex-1 sm:basis-0"
			data-testid="seek"
		>
			<span class="track h-1.5 w-full rounded-full" aria-hidden="true"></span>
			{#if lockedNote}
				<span
					class="absolute bottom-full left-1/2 mb-2 -translate-x-1/2 whitespace-nowrap rounded-md border border-line bg-panel px-2.5 py-1 text-xs text-ink shadow-[0_8px_24px_-8px_rgb(0_0_0/0.7)]"
					data-testid="seek-locked-note">The host hasn't let guests skip through the film.</span
				>
			{/if}
		</div>
	{/if}
	<span class="sr-only" role="status"
		>{lockedNote ? "The host hasn't let guests skip through the film." : ''}</span
	>

	<span class="order-4 shrink-0 text-sm tabular-nums text-mute" data-testid="duration">
		{total}
	</span>

	<div class="order-5 ml-auto flex shrink-0 items-center gap-1.5 sm:ml-0">
		{#if choosable}
			<!--
				Above the bar, over the foot of the picture: below it there is
				nothing in fullscreen, and the page in the window.
			-->
			<div class="relative">
				<button
					bind:this={menuButton}
					onclick={() => (menuOpen ? closeMenu(false) : openMenu())}
					class="flex h-11 w-11 items-center justify-center rounded-md sm:h-8 sm:w-8 text-ink transition-colors duration-150 hover:bg-ink/10 {menuOpen
						? 'bg-ink/10'
						: ''}"
					title={activeSoundtrack ? `Soundtrack: ${activeSoundtrack.label}` : 'Soundtrack'}
					aria-label="Soundtrack"
					aria-haspopup="menu"
					aria-expanded={menuOpen}
					data-testid="soundtrack-button"
				>
					<svg
						class="h-4 w-4"
						viewBox="0 0 16 16"
						fill="none"
						stroke="currentColor"
						stroke-width="1.4"
						stroke-linecap="round"
						stroke-linejoin="round"
						aria-hidden="true"
					>
						<path
							d="M2.5 2.5h11a1 1 0 0 1 1 1v7a1 1 0 0 1-1 1H7l-3 2.5v-2.5H2.5a1 1 0 0 1-1-1v-7a1 1 0 0 1 1-1z"
						/>
						<path d="M5 6.5v1M7 5v4M9 5.75v2.5M11 6.5v1" />
					</svg>
				</button>
				{#if menuOpen}
					<div
						bind:this={menu}
						role="menu"
						tabindex="-1"
						aria-label="Soundtrack"
						onkeydown={onMenuKey}
						class="absolute bottom-full right-0 z-20 mb-2 max-h-60 w-max min-w-44 max-w-72 overflow-y-auto rounded-lg border border-line bg-panel py-1 shadow-[0_16px_48px_-12px_rgb(0_0_0/0.7)]"
						data-testid="soundtrack-menu"
					>
						{#each soundtracks as s (s.repId)}
							<button
								role="menuitemradio"
								aria-checked={s.active}
								onclick={() => pick(s.label)}
								class="flex w-full items-center gap-2 px-3 py-1.5 text-left text-sm text-ink transition-colors duration-150 hover:bg-ink/10 focus-visible:bg-ink/10 focus-visible:outline-none"
								data-testid="soundtrack-option"
								data-active={s.active}
							>
								<svg
									class="h-3.5 w-3.5 shrink-0 text-accent {s.active ? '' : 'invisible'}"
									viewBox="0 0 16 16"
									fill="none"
									stroke="currentColor"
									stroke-width="2"
									stroke-linecap="round"
									stroke-linejoin="round"
									aria-hidden="true"
								>
									<path d="M3 8.5l3.2 3L13 4.5" />
								</svg>
								<span class="min-w-0 break-words">{s.label}</span>
							</button>
						{/each}
					</div>
				{/if}
			</div>
		{/if}
		<button
			onclick={toggleMute}
			class="flex h-11 w-11 items-center justify-center rounded-md sm:h-8 sm:w-8 text-ink transition-colors duration-150 hover:bg-ink/10"
			title={muted || volume === 0 ? 'Unmute (m)' : 'Mute (m)'}
			aria-label={muted || volume === 0 ? 'Unmute' : 'Mute'}
			data-testid="mute"
		>
			<svg class="h-4 w-4" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true">
				<path
					d="M7 2.2 3.6 5H1.2C.5 5 0 5.5 0 6.2v3.6c0 .7.5 1.2 1.2 1.2h2.4L7 13.8c.5.4 1.2 0 1.2-.6V2.8c0-.6-.7-1-1.2-.6z"
				/>
				{#if muted || volume === 0}
					<path
						d="M11 6l3.5 3.5M14.5 6L11 9.5"
						stroke="currentColor"
						stroke-width="1.4"
						stroke-linecap="round"
						fill="none"
					/>
				{:else}
					<path
						d="M10.6 5.4a3.7 3.7 0 0 1 0 5.2M12.8 3.2a6.8 6.8 0 0 1 0 9.6"
						stroke="currentColor"
						stroke-width="1.4"
						stroke-linecap="round"
						fill="none"
					/>
				{/if}
			</svg>
		</button>
		<!-- Hidden when narrow: phones have volume keys, and iOS makes `video.volume` read-only. -->
		<input
			type="range"
			min="0"
			max="1"
			step="0.05"
			value={muted ? 0 : volume}
			oninput={onVolumeInput}
			style="--progress: {(muted ? 0 : volume) * 100}%"
			class="seek hidden h-6 w-20 cursor-pointer sm:block"
			aria-label="Volume"
			data-testid="volume"
		/>
	</div>

	<button
		onclick={toggleFullscreen}
		class="order-6 flex h-11 w-11 shrink-0 sm:h-8 sm:w-8 items-center justify-center rounded-md text-ink transition-colors duration-150 hover:bg-ink/10"
		title={fullscreen ? 'Exit fullscreen (f)' : 'Fullscreen (f)'}
		aria-label={fullscreen ? 'Exit fullscreen' : 'Fullscreen'}
		data-testid="fullscreen"
	>
		<svg
			class="h-4 w-4"
			viewBox="0 0 16 16"
			fill="none"
			stroke="currentColor"
			stroke-width="1.6"
			stroke-linecap="round"
			stroke-linejoin="round"
			aria-hidden="true"
		>
			{#if fullscreen}
				<path d="M6 1v5H1M10 15v-5h5" />
			{:else}
				<path d="M1 6V1h5M15 10v5h-5" />
			{/if}
		</svg>
	</button>
</div>

<style>
	/* Hand-styled: no cross-browser native filled track, and `accent-color` cannot size the thumb. */
	.seek {
		-webkit-appearance: none;
		appearance: none;
		background: linear-gradient(
			to right,
			rgb(var(--accent)) var(--progress, 0%),
			rgb(var(--ink) / 0.4) var(--progress, 0%)
		);
		/* A 6px line in a 24px hit area: the track is drawn, the box is what a finger hits. */
		background-size: 100% 6px;
		background-position: center;
		background-repeat: no-repeat;
		border-radius: 9999px;
		outline: none;
	}

	.seek:focus-visible {
		outline: 2px solid rgb(var(--accent));
		outline-offset: 4px;
	}

	.seek::-webkit-slider-thumb {
		-webkit-appearance: none;
		appearance: none;
		width: 14px;
		height: 14px;
		border-radius: 9999px;
		background: rgb(var(--ink));
		box-shadow: 0 1px 4px rgb(0 0 0 / 0.5);
		cursor: pointer;
		transition: transform 150ms cubic-bezier(0.16, 1, 0.3, 1);
	}

	.seek::-moz-range-thumb {
		width: 14px;
		height: 14px;
		border: 0;
		border-radius: 9999px;
		background: rgb(var(--ink));
		box-shadow: 0 1px 4px rgb(0 0 0 / 0.5);
		cursor: pointer;
	}

	.seek:hover::-webkit-slider-thumb,
	.seek:active::-webkit-slider-thumb {
		transform: scale(1.2);
	}

	.seek:disabled::-webkit-slider-thumb {
		background: rgb(var(--faint));
		cursor: default;
	}

	.seek:disabled::-moz-range-thumb {
		background: rgb(var(--faint));
		cursor: default;
	}

	/**
	 * A guest's bar: a progress line, not a disabled control. Greyed out at half
	 * strength it read as broken for the whole film, and a thumb invites a drag
	 * that cannot happen. Out-specifies Tailwind's `disabled:opacity-50`.
	 */
	.seek.locked {
		background: none;
	}
	.seek.locked .track {
		background: linear-gradient(
			to right,
			rgb(var(--accent)) var(--progress, 0%),
			rgb(var(--ink) / 0.4) var(--progress, 0%)
		);
	}

	.seek.locked::-webkit-slider-thumb {
		width: 0;
		border-width: 0;
	}

	.seek.locked::-moz-range-thumb {
		width: 0;
		border-width: 0;
	}
</style>
