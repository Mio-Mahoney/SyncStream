<script lang="ts">
	/** The film's name under the player. The same line for the host and for guests. */
	let { title, testid }: { title: string; testid: string } = $props();
</script>

<!-- The tooltip keeps the full name. min-w-0 because truncate needs a flex child that shrinks. -->
<p
	class="mt-3 min-w-0 truncate text-sm text-moonstone-800"
	{title}
	data-testid={testid}
	data-title={title}
>
	<span class="text-moonstone-700">Now playing</span>
	<b class="ml-1 font-medium text-moonstone-900">{title}</b>
</p>
