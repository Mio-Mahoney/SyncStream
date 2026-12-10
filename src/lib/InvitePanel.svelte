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

<div class="flex flex-col gap-6" data-testid="invite-panel">
	<section class="flex flex-col gap-3">
		<h2 class="text-lg font-semibold tracking-tight">Invite people</h2>
		<p class="text-sm text-mute">
			Send this link. It opens the room straight away, and it works now, so people can arrive while
			you pick a video.
		</p>
		<CopyLink {shareUrl} />
	</section>

	<section class="flex flex-col gap-3 border-t border-line pt-5">
		<Presence
			names={guests.map((g) => g.name)}
			people={[{ name, note: 'you · host' }, ...guests.map((g) => ({ name: g.name }))]}
			testid="invite-guests"
		/>
		<NameTag {name} {onRename} testid="host-name" />
	</section>
</div>
