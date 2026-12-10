<script lang="ts">
	/**
	 * The host's first move: hand the room a file off local disk.
	 *
	 * Drops land anywhere in the window rather than only on the box. Aiming a
	 * dragged file at a small target is the fiddly part of drag-and-drop, and
	 * there is nothing else on this page a file could sensibly be dropped onto.
	 */

	import FaultNotice from '$lib/FaultNotice.svelte';
	import type { Fault } from '$lib/protocol/control';

	type Props = {
		onFile: (file: File) => void;
		/** Anything we can answer without touching the probe: folders, non-video, several at once. */
		onReject: (fault: Fault) => void;
		/** A file is being read. Picking a second one now would race the first. */
		busy?: boolean;
		/**
		 * Why the last file handed to this picker will not play - whether we refused
		 * it outright or the probe did.
		 *
		 * It renders here rather than at the top of the page because this is the
		 * control it is about: the message names a file the picker was just given
		 * and asks for a different one. Once the picker could also open below a
		 * playing film, the page-top banner was 710px away from it and, with the
		 * picker scrolled into view to be used at all, 282px above the top of the
		 * viewport - so a host dropped a bad file and watched the screen not change.
		 */
		rejected?: Fault | null;
		/**
		 * `screen` stands in for the film before there is one: the empty screen,
		 * at the film's own shape. `compact` opens under a film that is still
		 * playing, where it must not compete with it.
		 */
		size?: 'screen' | 'compact';
	};

	let { onFile, onReject, busy = false, rejected = null, size = 'screen' }: Props = $props();

	const notVideo = (detail: string): Fault => ({ code: 'not-video', detail });

	let dragging = $state(false);
	let chosen = $state('');

	/**
	 * dragenter/dragleave fire for every element the pointer crosses, so a plain
	 * boolean flickers off the moment the cursor passes onto a child. Counting
	 * enters against leaves is what keeps the highlight lit across the crossing.
	 */
	let depth = 0;

	/** Dragging selected text or a link must not light the page up. Only files may. */
	const carriesFile = (dt: DataTransfer | null) => !!dt && [...dt.types].includes('Files');

	function onDragEnter(e: DragEvent) {
		if (busy || !carriesFile(e.dataTransfer)) return;
		e.preventDefault();
		depth++;
		dragging = true;
	}

	function onDragOver(e: DragEvent) {
		if (!carriesFile(e.dataTransfer)) return;
		// Without this the browser navigates away to the file instead of letting
		// the page have it, which loses the room.
		//
		// So it happens whether or not we want the file. Bowing out while busy by
		// returning early was the same thing as refusing the drop, and refusing a
		// drop is what hands it back to the browser: a host who dropped a second
		// film while the first was still being read left the room, and took every
		// guest with them. Refusing it is `onDrop`'s job, which can refuse it
		// without also surrendering it. The cursor says so in the meantime.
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
		// Let the same file be picked twice. Without this, re-picking the path
		// that just failed fires no change event at all and the click looks dead.
		el.value = '';
	}

	function take(files: FileList | null, items: DataTransferItemList | null) {
		// A dragged folder arrives as one entry-less File, so the only way to tell
		// it from a video is to ask the entry rather than the file.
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
		// An empty type means the browser did not recognise the extension, which
		// is not the same as knowing it is not a video: the probe reads the actual
		// bytes and gives a far better answer than a guess from the name would.
		if (file.type && !file.type.startsWith('video/')) {
			onReject(notVideo(`"${file.name}" is not a video file.`));
			return;
		}
		chosen = file.name;
		onFile(file);
	}
</script>

<svelte:window
	ondragenter={onDragEnter}
	ondragover={onDragOver}
	ondragleave={onDragLeave}
	ondrop={onDrop}
/>

{#if dragging}
	<!--
		The whole window is the drop target, so the whole window is what lights up.
		The scrim has to be heavy enough that the page reads as inert behind one
		instruction. pointer-events-none so the drop still reaches the window
		handler above.
	-->
	<div
		class="pointer-events-none fixed inset-0 z-30 flex items-center justify-center bg-ground/85 p-8"
		data-testid="drop-overlay"
	>
		<p
			class="rounded-2xl border-2 border-dashed border-amber px-12 py-10 text-3xl font-semibold tracking-tight text-amber"
		>
			Drop it to play it here
		</p>
	</div>
{/if}

<div class="flex w-full flex-col {size === 'screen' ? 'max-w-6xl' : ''}">
	<!--
		Above the drop zone, so the reason and the retry read as one thing: the
		message ends in "drop another one" and the box that takes it is the next
		thing under it.
	-->
	{#if rejected}
		<div class="mb-3">
			<FaultNotice fault={rejected} testid="unplayable" />
		</div>
	{/if}
	<!-- No lit state: while a file is over the page the overlay covers this entirely. -->
	<label
		class="group flex w-full cursor-pointer flex-col items-center justify-center rounded-xl border text-center transition-colors duration-150 focus-within:border-amber {size ===
		'screen'
			? 'aspect-video max-h-[calc(100dvh-8rem)] min-h-64 px-8 py-12'
			: 'px-4 py-6'} {busy
			? 'cursor-progress border-line bg-panel'
			: 'border-dashed border-ink/25 bg-panel/60 hover:border-amber/60 hover:bg-panel'}"
		data-testid="file-picker"
	>
		<input
			type="file"
			accept="video/*"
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
					: 'mb-3 h-10 w-10'} rounded-full bg-amber/15 text-amber transition-colors duration-150 group-hover:bg-amber/25"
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
				>{size === 'screen' ? 'Pick a video to play' : 'Pick another video'}</span
			>
			<span class="mt-2 text-sm text-mute"
				>Drop it anywhere on this page, or <span
					class="font-medium text-ink underline decoration-amber/60 underline-offset-4"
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
</div>

<style>
	.spinner {
		width: 2rem;
		height: 2rem;
		border-radius: 9999px;
		border: 3px solid rgb(var(--line));
		border-top-color: rgb(var(--amber));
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
