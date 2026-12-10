<script lang="ts">
	/**
	 * The host's chrome under a playing video, and what the invite panel becomes
	 * once the film starts.
	 *
	 * The two facts the panel carried do not stop mattering when playback begins:
	 * a host still wants to know who is watching, and still needs the link to let
	 * a latecomer in. This used to be a bare "1 watching" count next to a corner
	 * button that swallowed every clipboard refusal, so both got quietly worse at
	 * the exact moment there were finally people to lose.
	 */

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
		/** What the room calls the host - "Host" until they say otherwise. */
		name: string;
		onRename: (name: string) => void;
		/**
		 * The film that is on. It answers the question "Change video" begs and
		 * never used to: that button opens a picker reading "Drop a video here",
		 * with nothing anywhere saying which film it is offering to replace.
		 */
		title: string;
		/**
		 * Something about the film that is on, true for as long as it is - today,
		 * only that it is being converted as it streams rather than played off
		 * disk. It belongs here because it is the host's fact about the host's
		 * film, and this is what the host reads under one; the page top, where it
		 * used to live, had nothing else on it by then and never cleared.
		 */
		note?: string;
		barrierEnabled: boolean;
		onToggleBarrier: () => void;
		/** The picker is open below, waiting for a file to replace this one. */
		changing: boolean;
		onToggleChanging: () => void;
	} = $props();
</script>

<!--
	What is on, and the only way off it, as one group: "Change video" opens a
	picker reading "Drop a video here", so the film it would replace has to be
	named right beside it.
-->
<section class="flex flex-col gap-3">
	<NowPlaying {title} testid="host-now-playing" />
	{#if note}
		<!--
			Quiet, because nothing is wrong: it explains why the machine is working
			hard, and there is nothing to do about it.
		-->
		<p class="text-sm text-mute" data-testid="host-note">{note}</p>
	{/if}
	<!--
		The only way off a film once it is on. Without it a host who put on the
		wrong one could reach the picker again only by reloading, which ends the
		room for everybody.
	-->
	<button
		type="button"
		class="btn btn-secondary self-start"
		onclick={onToggleChanging}
		aria-expanded={changing}
		data-testid="change-video"
	>
		{changing ? 'Keep this video' : 'Change video'}
	</button>
</section>

<section class="flex flex-col gap-3">
	<Presence
		names={guests.map((g) => g.name)}
		people={[{ name, note: 'you · host' }, ...guests.map((g) => ({ name: g.name }))]}
		testid="guests"
	/>
	<NameTag {name} {onRename} testid="host-name" />
</section>

<section class="flex flex-col gap-3">
	<h2 class="label">Invite</h2>
	{#if shareUrl}
		<CopyLink {shareUrl} variant="compact" label="Copy invite link" />
	{/if}
</section>

<section class="flex flex-col gap-3 border-t border-line pt-5">
	<label class="flex cursor-pointer items-start justify-between gap-4 text-sm">
		<span>
			<span class="block font-medium text-ink">Pause when someone falls behind</span>
			<span class="mt-0.5 block text-mute">Everyone waits while their connection catches up.</span>
		</span>
		<input
			type="checkbox"
			role="switch"
			class="switch mt-0.5"
			checked={barrierEnabled}
			onchange={onToggleBarrier}
		/>
	</label>
</section>

<style>
	/**
	 * A native checkbox drawn as a switch: same element, same keyboard and form
	 * behaviour, so nothing about how it works is reinvented, only how it looks.
	 */
	.switch {
		appearance: none;
		flex-shrink: 0;
		position: relative;
		width: 2.25rem;
		height: 1.25rem;
		border-radius: 9999px;
		background: rgb(var(--raised));
		box-shadow: inset 0 0 0 1px rgb(var(--line));
		cursor: pointer;
		transition: background-color 150ms;
	}
	.switch::after {
		content: '';
		position: absolute;
		top: 3px;
		left: 3px;
		width: 14px;
		height: 14px;
		border-radius: 9999px;
		background: rgb(var(--mute));
		transition:
			transform 150ms cubic-bezier(0.16, 1, 0.3, 1),
			background-color 150ms;
	}
	.switch:checked {
		background: rgb(var(--amber));
		box-shadow: none;
	}
	.switch:checked::after {
		transform: translateX(1rem);
		background: rgb(var(--amber-ink));
	}
	@media (prefers-reduced-motion: reduce) {
		.switch,
		.switch::after {
			transition: none;
		}
	}
</style>
