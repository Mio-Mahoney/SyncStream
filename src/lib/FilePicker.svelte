<script lang="ts">
	/** The host picks a film: a file, dropped anywhere in the window or browsed for, or a link. */

	import FaultNotice from '$lib/FaultNotice.svelte';
	import { parseLink, type Link } from '$lib/media/remote';
	import { faultOf, type Fault } from '$lib/protocol/control';

	/**
	 * `video/*` alone greys out .mkv on systems that have no MIME type for it
	 * (macOS without a Matroska player installed), so the extensions the
	 * origin reads are listed too.
	 */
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
	};

	let { onFile, onLink, onReject, busy = false, rejected = null }: Props = $props();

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
		class="pointer-events-none fixed inset-0 z-20 flex items-center justify-center bg-moonstone-900/80 backdrop-blur-sm"
		data-testid="drop-overlay"
	>
		<p
			class="rounded-lg border-2 border-dashed border-vanilla-100 px-12 py-10 text-3xl text-vanilla-100"
		>
			Drop it to play it here
		</p>
	</div>
{/if}

<div class="mb-4 flex w-full max-w-xl flex-col">
	{#if rejected}
		<div class="mb-3">
			<FaultNotice fault={rejected} testid="unplayable" />
		</div>
	{/if}

	<!-- No drag-over state: the overlay covers this while a file is over the page. -->
	<label
		class="flex w-full cursor-pointer flex-col items-center rounded-lg border-2 px-8 py-12 text-center transition focus-within:ring-2 focus-within:ring-moonstone-500 {busy
			? 'cursor-progress border-solid border-moonstone-300 bg-white/50'
			: 'border-dashed border-moonstone-400 bg-white/50 hover:border-moonstone-500 hover:bg-white/80'}"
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
			<span class="spinner mb-3" aria-hidden="true"></span>
			<span class="max-w-full truncate font-mono text-lg" data-testid="chosen-file">{chosen}</span>
		{:else}
			<svg
				class="mb-3 h-10 w-10 text-moonstone-500"
				viewBox="0 0 24 24"
				fill="none"
				stroke="currentColor"
				stroke-width="1.5"
				stroke-linecap="round"
				stroke-linejoin="round"
				aria-hidden="true"
			>
				<path d="M12 16V4" />
				<path d="m7 9 5-5 5 5" />
				<path d="M4 15v3a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-3" />
			</svg>
			<span class="text-lg">Drop a video here, or <u>browse</u></span>
			<span class="mt-1 block text-sm text-moonstone-800">It never leaves your machine.</span>
		{/if}
	</label>

	<!-- The field keeps its text through a rejection so the link can be corrected in place. -->
	<form class="mt-3 flex w-full gap-2" onsubmit={submitLink} data-testid="link-form">
		<input
			bind:value={pasted}
			placeholder="Or paste a link to an MP4 or an .m3u8 stream"
			aria-label="Link to a video file or stream"
			inputmode="url"
			autocapitalize="off"
			autocomplete="off"
			spellcheck="false"
			disabled={busy}
			data-testid="link-input"
			class="min-w-0 flex-1 rounded border border-moonstone-300 bg-white/75 px-3 py-2 font-mono text-sm outline-none focus:border-moonstone-500 disabled:opacity-60"
		/>
		<button
			type="submit"
			disabled={busy || !pasted.trim()}
			data-testid="link-submit"
			class="shrink-0 rounded border border-moonstone-400 px-4 py-2 transition hover:border-moonstone-500 hover:bg-white/80 focus-visible:ring-2 focus-visible:ring-moonstone-500 focus-visible:outline-none disabled:opacity-40 disabled:hover:border-moonstone-400 disabled:hover:bg-transparent"
			>Play link</button
		>
	</form>
	<p class="mt-1 text-sm text-moonstone-800">
		Your browser fetches it and streams it to the room from here.
	</p>
</div>

<style>
	.spinner {
		width: 2rem;
		height: 2rem;
		border-radius: 9999px;
		border: 4px solid theme('colors.moonstone.200');
		border-top-color: theme('colors.moonstone.500');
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
