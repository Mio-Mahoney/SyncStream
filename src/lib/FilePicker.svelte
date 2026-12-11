<script lang="ts">
	/** The host picks a film: a file, dropped anywhere in the window or browsed for, or a link. */

	import FaultNotice from '$lib/FaultNotice.svelte';
	import { parseLink, type Link } from '$lib/media/remote';
	import { faultOf, type Fault } from '$lib/protocol/control';

	/** `video/*` alone greys out .mkv where the system has no MIME type for it. */
	const ACCEPT = 'video/*,.mkv,.mk3d,.webm,.mov,.m4v';

	type Props = {
		onFile: (file: File) => void;
		/** A link that parsed. Nothing has been fetched yet. */
		onLink: (link: Link) => void;
		/**
		 * Rejections decided here, without the probe or the network: folders,
		 * non-video, several files at once, something that is not a link.
		 */
		onReject: (fault: Fault) => void;
		/** A file is being read. Picking a second one now would race the first. */
		busy?: boolean;
		/** Why the last pick will not play, whether refused here or by the probe. */
		rejected?: Fault | null;
		/**
		 * `screen` stands in for the film before there is one: the empty screen,
		 * at the film's own shape. `compact` opens under a film that is still
		 * playing, where it must not compete with it.
		 */
		size?: 'screen' | 'compact';
		/** The line on the empty screen. Defaults to what a room's own picker says. */
		heading?: string;
		/**
		 * Sees pasted text before it is read as a video link, and returns true if it
		 * dealt with it. The landing page uses it to send an invite link pasted here
		 * to its room instead of trying to play the room's page as a film.
		 */
		intercept?: (text: string) => boolean;
		/**
		 * Drawn as the landing page's lit screen: wider and shorter than a room's,
		 * on the light the page around it casts, rather than on its own panel.
		 */
		lit?: boolean;
	};

	let {
		onFile,
		onLink,
		onReject,
		busy = false,
		rejected = null,
		size = 'screen',
		heading = '',
		intercept,
		lit = false
	}: Props = $props();

	const notVideo = (detail: string): Fault => ({ code: 'not-video', detail });

	let dragging = $state(false);
	let chosen = $state('');
	let pasted = $state('');

	/**
	 * dragenter/dragleave fire for every element the pointer crosses, so enters
	 * are counted against leaves; a plain boolean would flicker.
	 */
	let depth = 0;

	/** True for file drags only, not dragged text or links. */
	const carriesFile = (dt: DataTransfer | null) => !!dt && [...dt.types].includes('Files');

	function onDragEnter(e: DragEvent) {
		if (busy || !carriesFile(e.dataTransfer)) return;
		e.preventDefault();
		depth++;
		dragging = true;
	}

	function onDragOver(e: DragEvent) {
		if (!carriesFile(e.dataTransfer)) return;
		// Always, even while busy: an unclaimed file drop makes the browser
		// navigate to the file, which ends the room. onDrop does the refusing.
		e.preventDefault();
		if (e.dataTransfer) e.dataTransfer.dropEffect = busy ? 'none' : 'copy';
	}

	function onDragLeave(e: DragEvent) {
		if (!carriesFile(e.dataTransfer)) return;
		depth = Math.max(0, depth - 1);
		if (depth === 0) dragging = false;
	}

	function onDrop(e: DragEvent) {
		depth = 0;
		dragging = false;
		if (!carriesFile(e.dataTransfer)) return;
		e.preventDefault();
		if (busy) return;
		take(e.dataTransfer!.files, e.dataTransfer!.items);
	}

	function onChange(e: Event) {
		const el = e.target as HTMLInputElement;
		take(el.files, null);
		// Otherwise picking the same file again fires no change event.
		el.value = '';
	}

	function take(files: FileList | null, items: DataTransferItemList | null) {
		// A dragged folder arrives as a File; only its entry says it is a directory.
		const entry = items?.[0]?.webkitGetAsEntry?.();
		if (entry?.isDirectory) {
			onReject(notVideo(`"${entry.name}" is a folder. Drop the video file inside it instead.`));
			return;
		}
		if (!files?.length) return;
		if (files.length > 1) {
			onReject(notVideo('Drop one video at a time. A room plays a single file.'));
			return;
		}

		const file = files[0];
		// An empty type only means the browser did not recognise the extension;
		// the probe decides from the bytes.
		if (file.type && !file.type.startsWith('video/')) {
			onReject(notVideo(`"${file.name}" is not a video file.`));
			return;
		}
		chosen = file.name;
		onFile(file);
	}

	function submitLink(e: SubmitEvent) {
		e.preventDefault();
		if (busy) return;
		if (intercept?.(pasted)) return;
		let link: Link;
		try {
			link = parseLink(pasted, location.protocol);
		} catch (err) {
			onReject(faultOf(err, 'link'));
			return;
		}
		chosen = link.name;
		onLink(link);
	}
</script>

<svelte:window
	ondragenter={onDragEnter}
	ondragover={onDragOver}
	ondragleave={onDragLeave}
	ondrop={onDrop}
/>

{#if dragging}
	<!-- pointer-events-none so the drop still reaches the window handlers. -->
	<div
		class="pointer-events-none fixed inset-0 z-30 flex items-center justify-center bg-ground/85 p-8"
		data-testid="drop-overlay"
	>
		<p
			class="rounded-2xl border-2 border-dashed border-accent px-12 py-10 text-3xl font-semibold tracking-tight text-accent"
		>
			Drop it to play it here
		</p>
	</div>
{/if}

<div class="flex w-full flex-col {size === 'screen' ? 'max-w-6xl' : ''}">
	<!-- Above the drop zone, so the reason and the retry read as one thing. -->
	{#if rejected}
		<div class="mb-3">
			<FaultNotice fault={rejected} testid="unplayable" />
		</div>
	{/if}

	<!-- No drag-over state: the overlay covers this while a file is over the page. -->
	<label
		class="group flex w-full cursor-pointer flex-col items-center justify-center rounded-xl border text-center transition-colors duration-150 focus-within:border-accent {lit
			? 'min-h-64 px-8 py-12 sm:aspect-[2.2/1]'
			: size === 'screen'
				? 'aspect-video max-h-[calc(100dvh-13rem)] min-h-64 px-8 py-12'
				: 'px-4 py-6'} {busy
			? 'cursor-progress border-line bg-panel'
			: lit
				? 'lit-screen border-ink/20 hover:border-accent/70'
				: 'border-dashed border-ink/25 bg-panel/60 hover:border-accent/60 hover:bg-panel'}"
		data-testid="file-picker"
	>
		<input
			type="file"
			accept={ACCEPT}
			class="sr-only"
			onchange={onChange}
			disabled={busy}
			data-testid="file-input"
		/>
		{#if busy}
			<span class="spinner mb-4" aria-hidden="true"></span>
			<span class="text-sm text-mute">Reading</span>
			<span class="mt-1 max-w-full truncate text-lg font-semibold" data-testid="chosen-file"
				>{chosen}</span
			>
		{:else}
			<span
				class="grid place-items-center {size === 'screen'
					? 'mb-5 h-14 w-14'
					: 'mb-3 h-10 w-10'} rounded-full bg-accent/15 text-accent transition-colors duration-150 group-hover:bg-accent/25"
			>
				<svg
					class="h-6 w-6"
					viewBox="0 0 24 24"
					fill="none"
					stroke="currentColor"
					stroke-width="1.75"
					stroke-linecap="round"
					stroke-linejoin="round"
					aria-hidden="true"
				>
					<rect x="3" y="5" width="18" height="14" rx="2" />
					<path d="m10 9.5 4.5 2.5-4.5 2.5z" fill="currentColor" />
				</svg>
			</span>
			<span class="font-semibold tracking-tight {size === 'screen' ? 'text-xl' : 'text-base'}"
				>{heading || (size === 'screen' ? 'Pick a video to play' : 'Pick another video')}</span
			>
			<span class="mt-2 text-sm text-mute"
				>Drop it anywhere on this page, or <span
					class="font-medium text-ink underline decoration-accent/60 underline-offset-4"
					>browse your files</span
				>.</span
			>
			{#if size === 'screen'}
				<span class="mt-1 text-sm text-mute"
					>It plays straight off your disk and never uploads.</span
				>
			{/if}
		{/if}
	</label>

	<!-- The field keeps its text through a rejection so the link can be corrected in place. -->
	<form class="mt-3 flex w-full gap-2" onsubmit={submitLink} data-testid="link-form">
		<input
			bind:value={pasted}
			placeholder="Or paste a link to a video"
			aria-label="Link to a video file or stream"
			inputmode="url"
			autocapitalize="off"
			autocomplete="off"
			spellcheck="false"
			disabled={busy}
			data-testid="link-input"
			class="field min-w-0 flex-1 py-2.5 text-sm {pasted ? 'font-mono' : ''}"
		/>
		<button
			type="submit"
			disabled={busy || !pasted.trim()}
			data-testid="link-submit"
			class="btn btn-secondary shrink-0 px-5">Play link</button
		>
	</form>
	<p class="mt-1.5 text-sm text-mute">
		A video file or a live stream (.m3u8). Your browser fetches it and streams it to the room.
	</p>
</div>

<style>
	.spinner {
		width: 2rem;
		height: 2rem;
		border-radius: 9999px;
		border: 3px solid rgb(var(--line));
		border-top-color: rgb(var(--accent));
		animation: spin 0.8s linear infinite;
	}

	@keyframes spin {
		to {
			transform: rotate(1turn);
		}
	}

	@media (prefers-reduced-motion: reduce) {
		.spinner {
			animation-duration: 2.4s;
		}
	}
</style>
