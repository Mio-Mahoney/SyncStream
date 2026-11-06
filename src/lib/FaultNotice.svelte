<script lang="ts">
	/** The only place a `Fault` becomes markup. Tests find any fault by `data-fault`. */
	import type { Fault } from '$lib/protocol/control';

	let {
		fault,
		lead = '',
		tone = 'error',
		testid = 'fault'
	}: {
		fault: Fault;
		/** A sentence that gives the detail a subject, e.g. "Couldn't switch to X." */
		lead?: string;
		/** `note` is quieter: something that did not happen, rather than something broken. */
		tone?: 'error' | 'note';
		testid?: string;
	} = $props();
</script>

<div
	class="rounded px-4 py-3 {tone === 'error'
		? 'bg-tangerine-100 text-tangerine-900'
		: 'bg-vanilla-500 text-moonstone-900'}"
	role="alert"
	data-testid={testid}
	data-fault={fault.code}
>
	{#if lead}
		<p class="font-medium">{lead}</p>
	{/if}
	<p class={lead ? 'mt-1' : ''}>{fault.detail}</p>
	{#if fault.remedy}
		<p class="mt-1 text-sm opacity-90" data-testid="{testid}-remedy">{fault.remedy}</p>
	{/if}
</div>
