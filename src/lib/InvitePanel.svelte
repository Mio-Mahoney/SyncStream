<script lang="ts">
	/** The host's invite link and arrivals before the film starts. HostBar takes over once it does. */

	import CopyLink from '$lib/CopyLink.svelte';
	import NameTag from '$lib/NameTag.svelte';
	import Presence from '$lib/Presence.svelte';

	let {
		shareUrl,
		guests,
		name,
		onRename
	}: {
		shareUrl: string;
		guests: readonly { peerId: string; name: string }[];
		/** What the room calls the host: "Host" until they rename themselves. */
		name: string;
		onRename: (name: string) => void;
	} = $props();
</script>

<section
	class="mb-4 w-full max-w-xl rounded-xl border border-moonstone-200 bg-white/70 p-6"
	data-testid="invite-panel"
>
	<h2 class="text-lg font-medium">Invite people</h2>
	<p class="mt-1 text-sm text-moonstone-800">
		Send this link. It opens the room straight away, with no code to type. It works now - they can
		arrive while you pick a video.
	</p>

	<div class="mt-4">
		<CopyLink {shareUrl} />
	</div>

	<div
		class="mt-5 flex flex-wrap items-center justify-between gap-x-6 gap-y-2 border-t border-moonstone-100 pt-4"
	>
		<Presence names={guests.map((g) => g.name)} testid="invite-guests" />
		<NameTag {name} {onRename} testid="host-name" />
	</div>
</section>
