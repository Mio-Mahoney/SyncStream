<script lang="ts">
	/** The host's bar under a playing video. Takes over from InvitePanel once the film starts. */

	import CopyLink from '$lib/CopyLink.svelte';
	import NameTag from '$lib/NameTag.svelte';
	import NowPlaying from '$lib/NowPlaying.svelte';
	import Presence from '$lib/Presence.svelte';

	let {
		shareUrl,
		guests,
		name,
		onRename,
		title,
		note = '',
		barrierEnabled,
		onToggleBarrier,
		changing,
		onToggleChanging
	}: {
		shareUrl: string;
		guests: readonly { peerId: string; name: string }[];
		/** What the room calls the host: "Host" until they rename themselves. */
		name: string;
		onRename: (name: string) => void;
		/** The film that is on. */
		title: string;
		/** A standing fact about the film, e.g. that it is being converted as it streams. */
		note?: string;
		barrierEnabled: boolean;
		onToggleBarrier: () => void;
		/** The picker is open below, waiting for a file to replace this one. */
		changing: boolean;
		onToggleChanging: () => void;
	} = $props();
</script>

<NowPlaying {title} testid="host-now-playing" />

{#if note}
	<p class="mt-3 text-sm text-moonstone-800" data-testid="host-note">{note}</p>
{/if}

<div class="mt-3 flex flex-wrap items-center justify-between gap-x-6 gap-y-3">
	<div class="flex flex-wrap items-center gap-x-4 gap-y-1">
		<Presence names={guests.map((g) => g.name)} testid="guests" />
		<NameTag {name} {onRename} testid="host-name" />
	</div>

	<div class="flex flex-wrap items-center gap-x-4 gap-y-2 text-sm text-moonstone-800">
		<label class="flex cursor-pointer items-center gap-2">
			<input type="checkbox" checked={barrierEnabled} onchange={onToggleBarrier} />
			Pause when someone falls behind
		</label>
		<button
			type="button"
			class="rounded border border-moonstone-400 px-3 py-1 transition hover:border-moonstone-500 hover:bg-white/80 focus-visible:ring-2 focus-visible:ring-moonstone-500 focus-visible:outline-none"
			onclick={onToggleChanging}
			aria-expanded={changing}
			data-testid="change-video"
		>
			{changing ? 'Keep this video' : 'Change video'}
		</button>
		<!-- min-w-0 so the link field a refused copy reveals shrinks instead of widening the bar. -->
		<div class="min-w-0">
			{#if shareUrl}
				<CopyLink {shareUrl} variant="compact" label="Copy invite link" />
			{/if}
		</div>
	</div>
</div>
