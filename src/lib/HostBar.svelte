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
		onToggleChanging,
		quietInvite = false,
		guestsSeek,
		onToggleGuestsSeek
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
		/** The film is running: the invite steps back to a secondary action. */
		quietInvite?: boolean;
		/** Guests may skip through the film. Off by default. */
		guestsSeek: boolean;
		onToggleGuestsSeek: () => void;
	} = $props();
</script>

<!-- What is on, beside the only way off it. -->
<section class="flex flex-col gap-3">
	<NowPlaying {title} testid="host-now-playing" />
	{#if note}
		<p class="text-sm text-mute" data-testid="host-note">{note}</p>
	{/if}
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
		people={[
			{ name, note: name === 'Host' ? 'you' : 'you · host' },
			...guests.map((g) => ({ name: g.name }))
		]}
		testid="guests"
	/>
	<NameTag {name} {onRename} testid="host-name" />
</section>

<section class="flex flex-col gap-3">
	<h2 class="label">Invite</h2>
	{#if shareUrl}
		<CopyLink {shareUrl} variant="compact" label="Copy invite link" quiet={quietInvite} />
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
			data-testid="barrier-switch"
		/>
	</label>
	<label class="flex cursor-pointer items-start justify-between gap-4 text-sm">
		<span>
			<span class="block font-medium text-ink">Let guests skip through the film</span>
			<span class="mt-0.5 block text-mute">A guest's jump moves everyone, like yours does.</span>
		</span>
		<input
			type="checkbox"
			role="switch"
			class="switch mt-0.5"
			checked={guestsSeek}
			onchange={onToggleGuestsSeek}
			data-testid="guests-seek-switch"
		/>
	</label>
</section>

<style>
	/** A native checkbox drawn as a switch: same keyboard and form behaviour. */
	.switch {
		appearance: none;
		flex-shrink: 0;
		position: relative;
		width: 2.75rem;
		height: 1.5rem;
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
		width: 18px;
		height: 18px;
		border-radius: 9999px;
		background: rgb(var(--mute));
		transition:
			transform 150ms cubic-bezier(0.16, 1, 0.3, 1),
			background-color 150ms;
	}
	.switch:checked {
		background: rgb(var(--accent));
		box-shadow: none;
	}
	.switch:checked::after {
		transform: translateX(1.25rem);
		background: rgb(var(--accent-ink));
	}
	@media (prefers-reduced-motion: reduce) {
		.switch,
		.switch::after {
			transition: none;
		}
	}
</style>
