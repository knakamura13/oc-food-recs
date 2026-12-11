<script lang="ts">
	import { Bookmark, ChevronDown, ChevronLeft, ChevronRight, Map as MapIcon, Share2, LocateFixed, SlidersHorizontal, X } from 'lucide-svelte';
	import type { Restaurant } from '$lib/restaurants/types';
	import {
		appState,
		clearExplorerFilters,
		cuisineFacetKey,
		normalizeCity,
		UNCATEGORIZED_CUISINE,
		formatMonthYear,
		setFreshnessFilter
	} from '$lib/restaurants/stores.svelte';
	import { savedState } from '$lib/restaurants/saved-restaurants.svelte';
	import { getPriorVisitMs } from '$lib/restaurants/visit-tracker';
	import { onMount, tick } from 'svelte';
	import type { Attachment } from 'svelte/attachments';
	import { toast } from '$lib/toast';
	import { trackEvent, type EventProps } from '$lib/events';
	import { requestUserLocation, forgetUserLocation } from '$lib/restaurants/location';
	import RecencyHistogram from './RecencyHistogram.svelte';

	interface Props {
		/** Full roster: defines which options exist (and their stable "More cuisines" tiering). */
		restaurants: Restaurant[];
		/**
		 * Rows each facet would show after selecting an option: every other active filter
		 * applied, this facet's own ignored. Default to `restaurants` (no cross-filtering).
		 */
		cuisineFacetRestaurants?: Restaurant[];
		cityFacetRestaurants?: Restaurant[];
		subredditFacetRestaurants?: Restaurant[];
		/** thread_id -> subreddit, used to attribute each restaurant to its origin subreddit. */
		threadSubreddit: Record<string, string>;
		/** Restaurants after every filter EXCEPT recency — the histogram's reactive population. */
		restaurantsForHistogram: Restaurant[];
		/** Full-dataset comment-date range (epoch ms) — the fixed slider/axis extent. */
		dateExtent: { min: number; max: number };
		/** Unmapped restaurants that match the current filters/search (whether or not they are included). */
		unmappedCount?: number;
		/** Places the current filters return, for the Filters sheet's apply button. */
		resultCount?: number;
		mapExpanded?: boolean;
		onMapToggle?: (opener: HTMLButtonElement) => void;
	}

	let {
		restaurants,
		cuisineFacetRestaurants,
		cityFacetRestaurants,
		subredditFacetRestaurants,
		threadSubreddit,
		restaurantsForHistogram,
		dateExtent,
		unmappedCount = 0,
		resultCount,
		mapExpanded = false,
		onMapToggle
	}: Props = $props();

	// Phones: one Filters sheet replaces the four facet dropdowns.
	let filtersSheetEl = $state<HTMLDialogElement | undefined>(undefined);
	let filtersSheetOpen = $state(false);
	let filtersSheetTrigger: HTMLButtonElement | null = null;

	type FilterCategory = 'Cuisine' | 'City' | 'Distance' | 'Recency' | 'Subreddit' | 'More options';
	let filterCategory = $state<FilterCategory | null>(null);
	let facetSearch = $state('');
	let categoryHeading = $state<HTMLHeadingElement>();

	function openCategory(category: FilterCategory) {
		filterCategory = category;
		facetSearch = '';
		void tick().then(() => categoryHeading?.focus());
	}

	function returnToCategories() {
		const category = filterCategory;
		filterCategory = null;
		facetSearch = '';
		void tick().then(() => {
			filtersSheetEl?.querySelector<HTMLButtonElement>(`[data-category="${category}"]`)?.focus();
		});
	}

	function matchingOptions(items: FacetItem[]) {
		const query = facetSearch.trim().toLocaleLowerCase();
		return query ? items.filter(({ name }) => name.toLocaleLowerCase().includes(query)) : items;
	}

	function openFiltersSheet(event: MouseEvent & { currentTarget: HTMLButtonElement }) {
		filtersSheetTrigger = event.currentTarget;
		filterCategory = null;
		dismissOpenFilter();
		filtersSheetOpen = true;
		try {
			filtersSheetEl?.showModal();
		} catch {
			// jsdom and older engines may not implement HTMLDialogElement.showModal.
			filtersSheetEl?.setAttribute('open', '');
		}
	}

	function closeFiltersSheet() {
		const dialog = filtersSheetEl;
		if (dialog?.open && typeof dialog.close === 'function') {
			dialog.close();
			return;
		}
		// No native close (jsdom): close the sheet ourselves.
		dialog?.removeAttribute('open');
		handleFiltersSheetClosed();
	}

	function handleFiltersSheetClosed() {
		filtersSheetOpen = false;
		const opener = filtersSheetTrigger;
		filtersSheetTrigger = null;
		if (opener?.isConnected) opener.focus();
	}

	let showCuisineDropdown = $state(false);
	let showCityDropdown = $state(false);
	let showSubredditDropdown = $state(false);
	let showRecencyDropdown = $state(false);
	let lastVisitMs = $state<number | null>(null);

	async function nearMe() {
		if (!await requestUserLocation()) return;
		appState.sortKey = 'distance';
		appState.sortDirection = 'asc';
	}

	function refreshLastVisit() {
		lastVisitMs = getPriorVisitMs();
	}

	onMount(() => {
		refreshLastVisit();
	});

	const isNewSinceVisit = $derived(
		lastVisitMs !== null &&
			appState.freshnessSource === 'visit' &&
			appState.freshnessCutoff === lastVisitMs
	);
	const isCustomRecency = $derived(appState.freshnessCutoff !== null && !isNewSinceVisit);

	// The sheet is phone-only. If the window grows past the desktop breakpoint while it is open,
	// close it: its trigger is gone and a modal dialog would otherwise block the desktop UI.
	onMount(() => {
		if (typeof window.matchMedia !== 'function') return;
		const desktop = window.matchMedia('(min-width: 1024px)');
		const closeOnDesktop = () => {
			if (desktop.matches && filtersSheetOpen) closeFiltersSheet();
		};
		desktop.addEventListener('change', closeOnDesktop);
		return () => desktop.removeEventListener('change', closeOnDesktop);
	});

	const activeFacetCount = $derived(
		appState.activeCuisines.length +
			appState.activeCities.length +
			appState.activeSubreddits.length +
			(appState.freshnessCutoff === null ? 0 : 1) +
			(appState.radiusMiles === null ? 0 : 1) +
			(appState.showSavedOnly ? 1 : 0) +
			(appState.showUnmapped ? 1 : 0)
	);

	function trackFilterApplied(kind: EventProps<'filter_applied'>['kind']) {
		trackEvent('filter_applied', { kind });
	}

	function toggleNewSinceVisit() {
		if (lastVisitMs === null) return;
		if (isNewSinceVisit) setFreshnessFilter(null);
		else {
			trackFilterApplied('new_since_visit');
			setFreshnessFilter(lastVisitMs, 'visit');
		}
	}

	function closeAllDropdowns() {
		showCuisineDropdown = false;
		showCityDropdown = false;
		showSubredditDropdown = false;
		showRecencyDropdown = false;
	}

	const COMPACT_FILTER_MQ = '(max-width: 1023px)';

	function isCompactFilterViewport() {
		if (typeof window === 'undefined') return false;
		if (typeof window.matchMedia === 'function') {
			return window.matchMedia(COMPACT_FILTER_MQ).matches;
		}
		return window.innerWidth <= 1023;
	}

	function dismissOpenFilter() {
		const openTrigger = document.querySelector<HTMLElement>(
			'.dropdown-trigger[aria-expanded="true"]'
		);
		closeAllDropdowns();
		openTrigger?.focus();
	}

	function handleDropdownFocusOut(event: FocusEvent) {
		const wrapper = event.currentTarget as HTMLElement;
		const next = event.relatedTarget as Node | null;
		if (next && wrapper.contains(next)) return;
		if (!next) {
			requestAnimationFrame(() => {
				if (wrapper.contains(document.activeElement)) return;
				closeAllDropdowns();
			});
			return;
		}
		closeAllDropdowns();
	}

	function toggleDropdown(which: 'cuisine' | 'city' | 'subreddit' | 'recency') {
		const next = {
			cuisine: which === 'cuisine' ? !showCuisineDropdown : false,
			city: which === 'city' ? !showCityDropdown : false,
			subreddit: which === 'subreddit' ? !showSubredditDropdown : false,
			recency: which === 'recency' ? !showRecencyDropdown : false
		};
		showCuisineDropdown = next.cuisine;
		showCityDropdown = next.city;
		showSubredditDropdown = next.subreddit;
		showRecencyDropdown = next.recency;
	}

	// Flattened dated mentions for the density histogram; reacts to the other active filters.
	let histogramMentions = $derived(restaurantsForHistogram.flatMap((r) => r.mentions));
	// Non-empty only when the recency filter is engaged; doubles as the pill label.
	let recencyLabel = $derived.by(() => {
		if (appState.freshnessCutoff === null) return '';
		if (isNewSinceVisit) return 'New since last visit';
		return `Since ${formatMonthYear(appState.freshnessCutoff)}`;
	});

	type FacetItem = { name: string; count: number; total: number };

	function countBy(list: Restaurant[], keyOf: (r: Restaurant) => string | string[] | null) {
		const counts = new Map<string, number>();
		for (const r of list) {
			const keys = keyOf(r);
			if (keys === null) continue;
			for (const key of new Set(Array.isArray(keys) ? keys : [keys])) {
				counts.set(key, (counts.get(key) || 0) + 1);
			}
		}
		return counts;
	}

	/** Every option from the full roster, with its cross-filtered count (0 = greyed out). */
	function buildFacetItems(
		all: Restaurant[],
		facet: Restaurant[],
		keyOf: (r: Restaurant) => string | string[] | null
	): FacetItem[] {
		const totals = countBy(all, keyOf);
		const counts = countBy(facet, keyOf);
		return [...totals.entries()]
			.map(([name, total]) => ({ name, total, count: counts.get(name) ?? 0 }))
			.sort((a, b) => b.count - a.count || b.total - a.total || a.name.localeCompare(b.name));
	}

	const subredditOf = (r: Restaurant): string[] =>
		r.source_threads.map((tid) => threadSubreddit[tid]).filter(Boolean);

	let subredditCounts = $derived(
		buildFacetItems(restaurants, subredditFacetRestaurants ?? restaurants, subredditOf)
	);

	// Only worth showing the subreddit filter once data spans more than one subreddit.
	let showSubredditFilter = $derived(subredditCounts.length > 1);

	// Cuisines with fewer roster rows than this sit behind "More cuisines".
	const MIN_PRIMARY_CUISINE_TOTAL = 3;
	let showMoreCuisines = $state(false);

	let cuisineItems = $derived(
		buildFacetItems(restaurants, cuisineFacetRestaurants ?? restaurants, (r) =>
			cuisineFacetKey(r.cuisine)
		)
	);
	let primaryCuisines = $derived.by(() => {
		// A roster too small for any cuisine to reach the threshold has no "long tail" to tuck away.
		const hasPopular = cuisineItems.some((c) => c.total >= MIN_PRIMARY_CUISINE_TOTAL);
		const list = cuisineItems.filter(
			(c) =>
				c.name !== UNCATEGORIZED_CUISINE &&
				(!hasPopular ||
					c.total >= MIN_PRIMARY_CUISINE_TOTAL ||
					appState.activeCuisines.includes(c.name))
		);
		const uncategorized = cuisineItems.find((c) => c.name === UNCATEGORIZED_CUISINE);
		return uncategorized ? [...list, uncategorized] : list;
	});
	let moreCuisines = $derived(
		cuisineItems.filter(
			(c) => c.name !== UNCATEGORIZED_CUISINE && !primaryCuisines.some((p) => p.name === c.name)
		)
	);

	let cityCounts = $derived(
		buildFacetItems(restaurants, cityFacetRestaurants ?? restaurants, (r) => {
			const city = normalizeCity(r.location);
			return city && city !== 'Other' ? city : null;
		})
	);

	function toggleCuisine(cuisine: string) {
		const idx = appState.activeCuisines.indexOf(cuisine);
		if (idx >= 0) {
			appState.activeCuisines = appState.activeCuisines.filter((c) => c !== cuisine);
		} else {
			trackFilterApplied('cuisine');
			appState.activeCuisines = [...appState.activeCuisines, cuisine];
		}
	}

	function toggleCity(city: string) {
		const idx = appState.activeCities.indexOf(city);
		if (idx >= 0) {
			appState.activeCities = appState.activeCities.filter((c) => c !== city);
		} else {
			trackFilterApplied('city');
			appState.activeCities = [...appState.activeCities, city];
		}
	}

	function toggleSubreddit(subreddit: string) {
		const idx = appState.activeSubreddits.indexOf(subreddit);
		if (idx >= 0) {
			appState.activeSubreddits = appState.activeSubreddits.filter((s) => s !== subreddit);
		} else {
			trackFilterApplied('subreddit');
			appState.activeSubreddits = [...appState.activeSubreddits, subreddit];
		}
	}

	function clearAllFilters() {
		clearExplorerFilters({ includeSearch: true });
	}

	function copyShareUrl() {
		if (typeof window === 'undefined' || !navigator.clipboard?.writeText) {
			toast.error('Could not copy share link');
			return;
		}
		trackEvent('share_clicked', { surface: 'view' });
		navigator.clipboard.writeText(window.location.href).then(
			() => toast.success('Share link copied to clipboard!'),
			() => toast.error('Could not copy share link')
		);
	}

	let savedCount = $derived(savedState.slugs.length);
	let searchPillLabel = $derived(appState.searchQuery.trim());

	let hasActiveFilters = $derived(
		searchPillLabel.length > 0 ||
			appState.activeCuisines.length > 0 ||
			appState.activeCities.length > 0 ||
			appState.activeSubreddits.length > 0 ||
			appState.freshnessCutoff !== null ||
			appState.showUnmapped ||
			appState.showSavedOnly || appState.radiusMiles !== null
	);

	function clearSearchFilter() {
		appState.searchQuery = '';
	}

	let overflowStart = $state(false);
	let overflowEnd = $state(false);

	/** `position: fixed` is relative to a transform/filter/backdrop ancestor, not the viewport. */
	function getFixedContainingOrigin(el: HTMLElement): { top: number; left: number; bottom: number } {
		let parent = el.parentElement;
		while (parent && parent !== document.documentElement) {
			const cs = getComputedStyle(parent);
			const webkitBackdropFilter =
				(cs as CSSStyleDeclaration & { webkitBackdropFilter?: string }).webkitBackdropFilter ??
				'none';
			const backdrop = cs.backdropFilter !== 'none' || webkitBackdropFilter !== 'none';
			if (
				cs.transform !== 'none' ||
				cs.filter !== 'none' ||
				backdrop ||
				cs.contain === 'paint' ||
				cs.willChange.includes('transform')
			) {
				const r = parent.getBoundingClientRect();
				return { top: r.top, left: r.left, bottom: r.bottom };
			}
			parent = parent.parentElement;
		}
		return { top: 0, left: 0, bottom: window.innerHeight };
	}

	/** Pin menus to the viewport so a horizontally scrolling filter row cannot clip them. */
	const pinDropdownPanel: Attachment<HTMLElement> = (node) => {
		const place = () => {
			const trigger = node.parentElement?.querySelector<HTMLElement>('.dropdown-trigger');
			if (!trigger) return;
			const rect = trigger.getBoundingClientRect();
			const origin = getFixedContainingOrigin(node);
			const edgeGutter = 16;
			const compact = isCompactFilterViewport();
			const listPeek = compact ? 112 : edgeGutter;
			const vw = window.innerWidth;
			const vh = window.innerHeight;
			const maxWidth = Math.max(160, vw - edgeGutter * 2);
			const panelCap = 320;
			const spaceBelow = vh - rect.bottom - listPeek;
			const spaceAbove = rect.top - edgeGutter;
			const flipUp = spaceBelow < 180 && spaceAbove > spaceBelow;
			node.style.position = 'fixed';
			node.style.right = 'auto';
			node.style.maxWidth = `${maxWidth}px`;
			node.style.zIndex = '2000';
			const available = flipUp ? spaceAbove : spaceBelow;
			if (flipUp) {
				node.style.top = 'auto';
				node.style.bottom = `${Math.round(origin.bottom - rect.top + 4)}px`;
			} else {
				node.style.bottom = 'auto';
				node.style.top = `${Math.round(rect.bottom + 4 - origin.top)}px`;
			}
			node.style.maxHeight = `${Math.round(Math.min(panelCap, Math.max(0, available)))}px`;
			node.style.minHeight = '0';
			node.style.overflowY = 'auto';
			const panelWidth = Math.min(node.getBoundingClientRect().width || 220, maxWidth);
			let left = rect.left;
			if (left + panelWidth > vw - edgeGutter) {
				left = Math.max(edgeGutter, vw - edgeGutter - panelWidth);
			}
			if (left < edgeGutter) left = edgeGutter;
			node.style.left = `${Math.round(left - origin.left)}px`;
			const placed = node.getBoundingClientRect();
			const overflowBottom = placed.bottom - (vh - listPeek);
			if (overflowBottom > 0) {
				node.style.maxHeight = `${Math.round(Math.max(0, placed.height - overflowBottom))}px`;
			}
			const overflowTop = edgeGutter - placed.top;
			if (overflowTop > 0) {
				const next = node.getBoundingClientRect();
				node.style.maxHeight = `${Math.round(Math.max(0, next.height - overflowTop))}px`;
			}
			if (node.classList.contains('recency-panel')) {
				node.style.overflowY = 'hidden';
				node.style.display = 'flex';
				node.style.flexDirection = 'column';
				node.style.minHeight = '0';
			}
		};
		place();
		const frame = requestAnimationFrame(place);
		window.addEventListener('resize', place);
		window.addEventListener('scroll', place, true);
		return () => {
			cancelAnimationFrame(frame);
			window.removeEventListener('resize', place);
			window.removeEventListener('scroll', place, true);
		};
	};

	/** Fade the ends of the filter chip row when more controls sit off-screen. */
	const trackFilterOverflow: Attachment<HTMLElement> = (node) => {
		const threshold = 4;
		const update = () => {
			const nextStart = node.scrollLeft > threshold;
			const nextEnd = node.scrollWidth - node.clientWidth - node.scrollLeft > threshold;
			if (nextStart !== overflowStart) overflowStart = nextStart;
			if (nextEnd !== overflowEnd) overflowEnd = nextEnd;
		};
		const resizeObserver = new ResizeObserver(update);
		resizeObserver.observe(node);
		const mutationObserver = new MutationObserver((changes) => {
			for (const change of changes) {
				const trigger = change.target as HTMLElement;
				if (change.type === 'attributes' && trigger.matches('.dropdown-trigger.has-active') &&
					!change.oldValue?.split(/\s+/).includes('has-active') && isCompactFilterViewport()) {
					trigger.scrollIntoView({ block: 'nearest', inline: 'nearest' });
				}
			}
			update();
		});
		mutationObserver.observe(node, { childList: true, subtree: true, attributes: true,
			attributeFilter: ['class'], attributeOldValue: true });
		node.addEventListener('scroll', update, { passive: true });
		window.addEventListener('resize', update);
		const frame = requestAnimationFrame(update);
		return () => {
			cancelAnimationFrame(frame);
			resizeObserver.disconnect();
			mutationObserver.disconnect();
			node.removeEventListener('scroll', update);
			window.removeEventListener('resize', update);
		};
	};
</script>

{#snippet facetOption(item: FacetItem, active: boolean, label: string, onToggle: () => void)}
	{@const empty = item.count === 0 && !active}
	<button
		class="dropdown-item"
		title={empty ? 'No matching restaurants' : `${active ? 'Remove' : 'Select'} ${label}`}
		class:active
		class:empty
		onclick={() => {
			if (!empty) onToggle();
		}}
		role="option"
		aria-selected={active}
		aria-disabled={empty ? 'true' : undefined}
	>
		<span class="item-check" aria-hidden="true">{active ? '\u2713' : ''}</span>
		<span class="item-name">{label}</span>
		<span class="item-count">({item.count})</span>
	</button>
{/snippet}

{#snippet cuisineOptionList()}
	{#each primaryCuisines as item (item.name)}
		{@render facetOption(item, appState.activeCuisines.includes(item.name), item.name, () =>
			toggleCuisine(item.name)
		)}
	{/each}
	{#if moreCuisines.length > 0}
		<button
			type="button"
			class="dropdown-item more-toggle"
			aria-expanded={showMoreCuisines}
			onclick={() => (showMoreCuisines = !showMoreCuisines)}
		>
			<span class="item-name">
				{showMoreCuisines ? 'Fewer cuisines' : `More cuisines (${moreCuisines.length})`}
			</span>
			<span class="arrow" aria-hidden="true" class:open={showMoreCuisines}>
				<ChevronDown size={14} aria-hidden="true" />
			</span>
		</button>
		{#if showMoreCuisines}
			{#each moreCuisines as item (item.name)}
				{@render facetOption(item, appState.activeCuisines.includes(item.name), item.name, () =>
					toggleCuisine(item.name)
				)}
			{/each}
		{/if}
	{/if}
{/snippet}

{#snippet cityOptionList()}
	{#each cityCounts as item (item.name)}
		{@render facetOption(item, appState.activeCities.includes(item.name), item.name, () =>
			toggleCity(item.name)
		)}
	{/each}
{/snippet}

{#snippet subredditOptionList()}
	{#each subredditCounts as item (item.name)}
		{@render facetOption(
			item,
			appState.activeSubreddits.includes(item.name),
			`r/${item.name}`,
			() => toggleSubreddit(item.name)
		)}
	{/each}
{/snippet}

{#snippet distanceControls(disclosureId = 'location-disclosure')}
		<button type="button" class="dropdown-trigger near-me"
			class:has-active={appState.userLocation !== null}
			disabled={appState.locating} aria-label="Near me" aria-describedby={disclosureId}
			title="Sort by distance from your location" onclick={nearMe}>
			<LocateFixed size={13} aria-hidden="true" />
			{appState.locating ? 'Locating…' : 'Near me'}
		</button>
		{#if appState.userLocation}
			<select class="dropdown-trigger radius-control" aria-label="Distance radius" title="Limit restaurants by distance"
				value={appState.radiusMiles ?? ''}
				onchange={event => { appState.radiusMiles = Number(event.currentTarget.value) || null; }}>
				<option value="">Any distance</option>
				{#each [1, 2, 5, 10, 25] as miles (miles)}
					<option value={miles}>Within {miles} mi</option>
				{/each}
			</select>
		{/if}
{/snippet}

{#snippet moreControls(inSheet = false)}
		<!-- Saved — only once the user has bookmarked something (or the filter is on) -->
		{#if savedCount > 0 || appState.showSavedOnly}
			<button
				class="dropdown-trigger mapped-only-toggle saved-toggle"
				class:has-active={appState.showSavedOnly}
				title="Show saved restaurants"
				aria-pressed={appState.showSavedOnly}
				aria-label={savedCount > 0 ? `Saved, ${savedCount}` : 'Saved'}
				onclick={() => {
					if (!appState.showSavedOnly) trackFilterApplied('saved');
					appState.showSavedOnly = !appState.showSavedOnly;
				}}
			>
				<Bookmark size={13} aria-hidden="true" />
				<span class="saved-label">Saved</span>
				{#if savedCount > 0}
					<span class="badge">{savedCount}</span>
				{/if}
			</button>
		{/if}

		{#if unmappedCount > 0 || appState.showUnmapped}
			<button
				class="dropdown-trigger mapped-only-toggle unmapped-toggle"
				class:has-active={appState.showUnmapped}
				title="Include restaurants without map pins"
				aria-pressed={appState.showUnmapped}
				aria-label={appState.showUnmapped
					? `Unmapped ${unmappedCount}, stop including in the list`
					: `Unmapped ${unmappedCount}, include in the list`}
				onclick={() => {
					if (!appState.showUnmapped) trackFilterApplied('unmapped');
					appState.showUnmapped = !appState.showUnmapped;
				}}
			>
				{#if appState.showUnmapped}
					<span aria-hidden="true">✓</span>
				{/if}
				{inSheet ? 'Include places without map pins' : 'Unmapped'}
				{#if unmappedCount > 0}
					<span class="badge">{unmappedCount}</span>
				{/if}
			</button>
		{/if}

		<button
			class="dropdown-trigger share-btn"
			title="Share view"
			aria-label="Share view"
			onclick={copyShareUrl}
		>
			<Share2 size={13} aria-hidden="true" />
			<span class="action-label">Share</span>
		</button>
{/snippet}

{#snippet newSinceControl()}
		<!-- New-since — only when a prior visit exists and the data has comments newer than it -->
		{#if isNewSinceVisit || (lastVisitMs !== null && dateExtent.max > lastVisitMs)}
			<button
				class="dropdown-trigger mapped-only-toggle"
				class:has-active={isNewSinceVisit}
				title="Show new recommendations since your last visit"
				aria-pressed={isNewSinceVisit}
				onclick={toggleNewSinceVisit}
			>
				{#if isNewSinceVisit}
					<span aria-hidden="true">✓</span>
				{/if}
				New since last visit
			</button>
		{/if}
{/snippet}

{#snippet locationDisclosure(id: string, force: boolean)}
	<p id={id} class="location-disclosure"
		class:quiet={!force && (!(appState.userLocation || appState.locating || appState.locationError))}>
		Near me uses your location for this session. <a href="/about#location-privacy">Location privacy</a>
		{#if appState.userLocation || appState.locating}
			<button type="button" onclick={forgetUserLocation}>Forget location</button>
		{/if}
	</p>
	{/snippet}

<nav class="filter-bar" aria-label="Restaurant filters">
	<div
		class="filter-row"
		class:overflow-start={overflowStart}
		class:overflow-end={overflowEnd}
		{@attach trackFilterOverflow}
		onfocusin={(event) => {
			const target = event.target;
			if (target instanceof HTMLElement && isCompactFilterViewport()) {
				target.scrollIntoView({ block: 'nearest', inline: 'nearest' });
			}
		}}
	>
	<div class="filter-controls">
		<!-- Phones: one button opens every facet in a sheet; the dropdowns below are desktop-only. -->
		<button
			type="button"
			class="dropdown-trigger filters-sheet-trigger"
			class:has-active={activeFacetCount > 0}
			title="Choose restaurant filters"
		aria-haspopup="dialog"
			aria-expanded={filtersSheetOpen}
			onclick={openFiltersSheet}
		>
			<SlidersHorizontal size={16} aria-hidden="true" />
			Filters
			{#if activeFacetCount > 0}
				<span class="badge">{activeFacetCount}</span>
			{/if}
		</button>

		<!-- Cuisine dropdown -->
		<div class="dropdown-wrapper" onfocusout={handleDropdownFocusOut}>
			<button
				class="dropdown-trigger"
				class:has-active={appState.activeCuisines.length > 0}
				aria-expanded={showCuisineDropdown}
				aria-haspopup="listbox"
				aria-controls={showCuisineDropdown ? 'cuisine-listbox' : undefined}
				onclick={() => toggleDropdown('cuisine')}
			>
				Cuisine
				{#if appState.activeCuisines.length > 0}
					<span class="badge">{appState.activeCuisines.length}</span>
				{/if}
				<span class="arrow" aria-hidden="true" class:open={showCuisineDropdown}>
					<ChevronDown size={16} aria-hidden="true" />
				</span>
			</button>

			{#if showCuisineDropdown}
				<div
					class="dropdown-panel"
					id="cuisine-listbox"
					role="listbox"
					aria-label="Filter by cuisine"
					{@attach pinDropdownPanel}
				>
					{@render cuisineOptionList()}
				</div>
			{/if}
		</div>

		<!-- City dropdown -->
		<div class="dropdown-wrapper" onfocusout={handleDropdownFocusOut}>
			<button
				class="dropdown-trigger"
				class:has-active={appState.activeCities.length > 0}
				aria-expanded={showCityDropdown}
				aria-haspopup="listbox"
				aria-controls={showCityDropdown ? 'city-listbox' : undefined}
				onclick={() => toggleDropdown('city')}
			>
				City
				{#if appState.activeCities.length > 0}
					<span class="badge">{appState.activeCities.length}</span>
				{/if}
				<span class="arrow" aria-hidden="true" class:open={showCityDropdown}>
					<ChevronDown size={16} aria-hidden="true" />
				</span>
			</button>

			{#if showCityDropdown}
				<div
					class="dropdown-panel"
					id="city-listbox"
					role="listbox"
					aria-label="Filter by city"
					{@attach pinDropdownPanel}
				>
					{@render cityOptionList()}
				</div>
			{/if}
		</div>

		<!-- Recency dropdown — comment-density histogram + freshness cutoff -->
		<div class="dropdown-wrapper" onfocusout={handleDropdownFocusOut}>
			<button
				class="dropdown-trigger"
				class:has-active={isCustomRecency}
				aria-expanded={showRecencyDropdown}
				aria-haspopup="true"
				aria-controls={showRecencyDropdown ? 'recency-panel' : undefined}
				onclick={() => toggleDropdown('recency')}
			>
				Recency
				<span class="arrow" aria-hidden="true" class:open={showRecencyDropdown}>
					<ChevronDown size={16} aria-hidden="true" />
				</span>
			</button>

			{#if showRecencyDropdown}
				<div
					class="dropdown-panel recency-panel"
					id="recency-panel"
					role="group"
					aria-label="Filter by comment recency"
					{@attach pinDropdownPanel}
				>
					<RecencyHistogram mentions={histogramMentions} extent={dateExtent} onDone={dismissOpenFilter} />
				</div>
			{/if}
		</div>

		<!-- Subreddit dropdown (only when data spans more than one subreddit) -->
		{#if showSubredditFilter}
			<div class="dropdown-wrapper" onfocusout={handleDropdownFocusOut}>
				<button
					class="dropdown-trigger"
					class:has-active={appState.activeSubreddits.length > 0}
					aria-expanded={showSubredditDropdown}
					aria-haspopup="listbox"
					aria-controls={showSubredditDropdown ? 'subreddit-listbox' : undefined}
					onclick={() => toggleDropdown('subreddit')}
				>
					Subreddit
					{#if appState.activeSubreddits.length > 0}
						<span class="badge">{appState.activeSubreddits.length}</span>
					{/if}
					<span class="arrow" aria-hidden="true" class:open={showSubredditDropdown}>
						<ChevronDown size={16} aria-hidden="true" />
					</span>
				</button>

				{#if showSubredditDropdown}
					<div
						class="dropdown-panel"
						id="subreddit-listbox"
						role="listbox"
						aria-label="Filter by subreddit"
						{@attach pinDropdownPanel}
					>
						{@render subredditOptionList()}
					</div>
				{/if}
			</div>
		{/if}


		{@render newSinceControl()}


	</div>

	<div class="filter-actions">
		{@render distanceControls()}

		{#if onMapToggle}
			<button
				type="button"
				class="dropdown-trigger mobile-map-trigger"
				class:has-active={mapExpanded}
				aria-label={mapExpanded ? 'Close map' : 'Open map'}
				aria-expanded={mapExpanded}
				aria-controls="restaurant-map-panel"
				onclick={(event) => onMapToggle?.(event.currentTarget)}
			>
				<MapIcon size={13} aria-hidden="true" />
				<span class="action-label">Map</span>
			</button>
		{/if}

		{@render moreControls()}
	</div>
	</div>

	<div class="desktop-location-disclosure">{@render locationDisclosure('location-disclosure', false)}</div>
	{#if appState.locationError}<p class="location-error" role="alert">{appState.locationError}</p>{/if}

	<!-- Active filter pills — one dismissible chip per active constraint -->
	{#if hasActiveFilters}
		<div class="active-pills" aria-label="Active filters">
			{#if appState.radiusMiles !== null}
				<button class="pill" onclick={() => appState.radiusMiles = null} aria-label="Remove radius filter">
					Within {appState.radiusMiles} mi &times;
				</button>
			{/if}
			{#if searchPillLabel}
				<button
					class="pill search-pill"
					onclick={clearSearchFilter}
					aria-label="Remove search filter for {searchPillLabel}"
				>
					&ldquo;{searchPillLabel}&rdquo; &times;
				</button>
			{/if}
			{#each appState.activeCuisines as cuisine (cuisine)}
				<button class="pill cuisine-pill" onclick={() => toggleCuisine(cuisine)} aria-label="Remove {cuisine} filter">
					{cuisine} &times;
				</button>
			{/each}
			{#each appState.activeCities as city (city)}
				<button class="pill city-pill" onclick={() => toggleCity(city)} aria-label="Remove {city} filter">
					{city} &times;
				</button>
			{/each}
			{#each appState.activeSubreddits as subreddit (subreddit)}
				<button class="pill subreddit-pill" onclick={() => toggleSubreddit(subreddit)} aria-label="Remove r/{subreddit} filter">
					r/{subreddit} &times;
				</button>
			{/each}
			{#if recencyLabel}
				<button
					class="pill recency-pill"
					onclick={() => setFreshnessFilter(null)}
					aria-label={isNewSinceVisit
						? 'Remove new since last visit filter'
						: 'Remove recency filter'}
				>
					{recencyLabel} &times;
				</button>
			{/if}
			{#if appState.showSavedOnly}
				<button
					class="pill saved-pill"
					onclick={() => (appState.showSavedOnly = false)}
					aria-label="Remove saved filter"
				>
					Saved &times;
				</button>
			{/if}
			{#if appState.showUnmapped}
				<button
					class="pill unmapped-pill"
					onclick={() => (appState.showUnmapped = false)}
					aria-label="Stop including unmapped restaurants"
				>
					Unmapped &times;
				</button>
			{/if}
			<button class="clear-filters" onclick={clearAllFilters}>Clear all</button>
		</div>
	{/if}
	<dialog
		class="filters-sheet"
		bind:this={filtersSheetEl}
		oncancel={(event) => {
			if (!filterCategory) return;
			event.preventDefault();
			returnToCategories();
		}}
		aria-labelledby="filters-sheet-title"
		onclose={handleFiltersSheetClosed}
		onclick={(event) => {
			if (event.target === filtersSheetEl) closeFiltersSheet();
		}}
	>
		{#if filtersSheetOpen}
			<header class="filters-sheet-header">
				{#if filterCategory}
					<button type="button" class="filters-sheet-close" title="Back to filter categories" aria-label="Back to filter categories" onclick={returnToCategories}>
						<ChevronLeft size={20} aria-hidden="true" />
					</button>
				{/if}
				<h2 id="filters-sheet-title" bind:this={categoryHeading} tabindex="-1">{filterCategory ?? 'Filters'}</h2>
				{#if hasActiveFilters}
					<button type="button" class="filters-sheet-reset" title="Clear all filters" onclick={clearAllFilters}>Reset</button>
				{/if}
				<button type="button" class="filters-sheet-close" title="Close filters" aria-label="Close filters" onclick={closeFiltersSheet}>
					<X size={20} aria-hidden="true" />
				</button>
			</header>
			{#key filterCategory}
				<div class="filters-sheet-body">
					{#if !filterCategory}
						{#each ([
							['Cuisine', appState.activeCuisines.join(', ') || 'Any'],
							['City', appState.activeCities.join(', ') || 'Any'],
							['Distance', appState.radiusMiles === null ? 'Any' : `Within ${appState.radiusMiles} mi`],
							['Recency', appState.freshnessCutoff === null ? 'Any' : `Since ${formatMonthYear(appState.freshnessCutoff)}`],
							...(showSubredditFilter ? [['Subreddit', appState.activeSubreddits.join(', ') || 'Any']] : []),
							['More options', '']
						] as [FilterCategory, string][]) as [category, value] (category)}
							<button class="filter-category" type="button" data-category={category}
								title={`Open ${category.toLowerCase()}`} onclick={() => openCategory(category)}>
								<span>{category}</span>
								<span class="category-value">{value}</span>
								<ChevronRight size={16} aria-hidden="true" />
							</button>
						{/each}
					{:else if filterCategory === 'Distance'}
						<div class="sheet-actions">{@render distanceControls('sheet-location-disclosure')}</div>
						{@render locationDisclosure('sheet-location-disclosure', true)}
						{#if appState.locationError}<p class="location-error" role="alert">{appState.locationError}</p>{/if}
					{:else if filterCategory === 'More options'}
						<div class="sheet-actions">{@render moreControls(true)}</div>
					{:else if filterCategory === 'Recency'}
						<RecencyHistogram mentions={histogramMentions} extent={dateExtent} onDone={() => {}} />
						<div class="sheet-actions">{@render newSinceControl()}</div>
					{:else}
						{@const facet = filterCategory === 'Cuisine'
							? { items: [...primaryCuisines, ...moreCuisines], active: appState.activeCuisines, toggle: toggleCuisine }
							: filterCategory === 'City'
								? { items: cityCounts, active: appState.activeCities, toggle: toggleCity }
								: { items: subredditCounts, active: appState.activeSubreddits, toggle: toggleSubreddit }}
						{@const options = matchingOptions(facet.items)}
						<input class="facet-search" type="search" aria-label={`Find ${filterCategory.toLowerCase()}`}
							placeholder={`Find ${filterCategory.toLowerCase()}`} title="Search filter options" bind:value={facetSearch} />
						{#if options.length}
							<div class="sheet-options" role="listbox" aria-multiselectable="true" aria-label={`Filter by ${filterCategory.toLowerCase()}`}>
								{#each options as item (item.name)}
									{@render facetOption(item, facet.active.includes(item.name), filterCategory === 'Subreddit' ? `r/${item.name}` : item.name, () => facet.toggle(item.name))}
								{/each}
							</div>
						{:else}
							<p>No matching options.</p>
						{/if}
					{/if}
				</div>
			{/key}
			<footer class="filters-sheet-footer">
				<button type="button" class="filters-sheet-apply" title="Return to restaurant results" onclick={closeFiltersSheet}>
					{#if resultCount === undefined}Show results{:else}Show {resultCount.toLocaleString('en-US')} {resultCount === 1 ? 'place' : 'places'}{/if}
				</button>
			</footer>
		{/if}
	</dialog>
</nav>

<!-- Click-away & keyboard listeners -->
<svelte:window
	onclick={(e) => {
		const target = e.target as HTMLElement;
		if (!target.closest('.dropdown-wrapper')) {
			closeAllDropdowns();
		}
	}}
	onkeydown={(e) => {
		if (e.key === 'Escape') {
			const openTrigger = document.querySelector<HTMLElement>(
				'.dropdown-trigger[aria-expanded="true"]'
			);
			closeAllDropdowns();
			openTrigger?.focus();
			return;
		}
		const open =
			showCuisineDropdown || showCityDropdown || showSubredditDropdown || showRecencyDropdown;
		if (!open || (e.key !== 'ArrowDown' && e.key !== 'ArrowUp')) return;
		const panel = document.querySelector('.dropdown-panel');
		if (!panel) return;
		const items = [...panel.querySelectorAll<HTMLButtonElement>('.dropdown-item')];
		if (items.length === 0) return;
		e.preventDefault();
		const idx = items.indexOf(document.activeElement as HTMLButtonElement);
		const next =
			e.key === 'ArrowDown'
				? items[(idx + 1 + items.length) % items.length]
				: items[(idx - 1 + items.length) % items.length];
		next?.focus();
	}}
/>

<style>
	.filter-category {
		display: flex;
		align-items: center;
		gap: 8px;
		width: 100%;
		min-height: 52px;
		padding: 8px 12px;
		border: 0;
		border-radius: 8px;
		background: transparent;
		text-align: left;
		color: #3e2c23;
		font: inherit;
		cursor: pointer;
		transition: background 160ms, transform 160ms;
	}
	.filter-category + .filter-category { margin-top: 8px; }
	.category-value { margin-left: auto; color: #695b51; font-size: 0.85rem; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
	.filter-category :global(svg) { flex-shrink: 0; }
	.filter-category:hover, .filters-sheet-close:hover, .filters-sheet-reset:hover { background: #f4ebe0; }
	.filter-category:active, .filters-sheet-close:active, .filters-sheet-reset:active { background: #eadbca; transform: scale(0.98); }
	.filters-sheet-close, .filters-sheet-reset { border-radius: 8px; transition: background 160ms, transform 160ms; }
	.facet-search { width: 100%; box-sizing: border-box; min-height: 44px; margin: 8px 0 12px; border: 1px solid #d8cec0; border-radius: 8px; padding: 0 12px; background: white; font: inherit; font-size: 16px; }
	.sheet-actions { display: flex; gap: 8px; flex-wrap: wrap; margin: 8px 0 12px; }
	.sheet-actions .dropdown-trigger { min-height: 44px; }
	.sheet-options .dropdown-item + .dropdown-item { margin-top: 8px; }
	.filters-sheet-apply:hover { background: #a83107; }
	.filters-sheet-apply:active { background: #852706; }
	.filters-sheet-apply { transition: background 160ms; }
	@media (max-width: 1023px) {
		.filter-bar .filter-row { overflow: visible; mask-image: none; }
		.filter-bar .filter-actions,
		.filter-bar .filter-controls > :not(.filters-sheet-trigger),
		.filter-bar .active-pills,
		.filter-bar .desktop-location-disclosure,
		.filter-bar > .location-error { display: none; }
	}
	@media (prefers-reduced-motion: reduce) {
		.filter-category, .filters-sheet-close, .filters-sheet-reset, .filters-sheet-apply { transition: none; }
	}

	.location-disclosure { margin: 0.35rem 0 0; font-size: 0.75rem; color: #64594e; display: flex; flex-wrap: wrap; align-items: center; gap: 0 0.5rem; }
	/* Before Near me is used the note stays in the accessibility tree (the button
	   describes itself with it) but takes no space on phones. */
	.location-disclosure.quiet { position: absolute; width: 1px; height: 1px; margin: -1px; overflow: hidden; clip-path: inset(50%); white-space: nowrap; }
	.location-disclosure a { color: inherit; }
	.location-disclosure button { padding: 0; border: 0; background: transparent; color: inherit; font: inherit; text-decoration: underline; cursor: pointer; }
	.location-error { font-size: 0.85rem; color: #8a3025; margin: 0.35rem 0 0; }
	.radius-control {
		max-width: 150px;
		appearance: none;
		-webkit-appearance: none;
		box-sizing: border-box;
		height: 32px;
		padding: 0 28px 0 12px;
		background-image: url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='12' height='12' viewBox='0 0 24 24' fill='none' stroke='%235d4e37' stroke-width='2.5' stroke-linecap='round' stroke-linejoin='round'%3E%3Cpath d='m6 9 6 6 6-6'/%3E%3C/svg%3E");
		background-repeat: no-repeat;
		background-position: right 10px center;
	}

	.filter-bar {
		padding: 0.5rem 1rem;
		border-bottom: 1px solid rgba(232, 224, 214, 0.5);
		background: transparent;
		max-width: 100%;
	}

	.filter-row {
		display: flex;
		flex-wrap: wrap;
		align-items: center;
		gap: 0.5rem;
		min-width: 0;
	}

	.filter-controls {
		display: flex;
		flex-wrap: wrap;
		align-items: center;
		gap: 0.5rem;
		min-width: 0;
	}

	.filter-controls > * {
		flex-shrink: 0;
	}

	.filter-actions {
		display: flex;
		flex-wrap: wrap;
		align-items: center;
		gap: 0.5rem;
		flex-shrink: 0;
	}

	.dropdown-wrapper {
		position: relative;
	}

	.dropdown-trigger {
		display: inline-flex;
		align-items: center;
		gap: 4px;
		padding: 6px 12px;
		border: 1px solid #d4c8bb;
		border-radius: 6px;
		background: #fffcf8;
		font-family: inherit;
		font-size: 0.85rem;
		cursor: pointer;
		color: #5d4e37;
		font-weight: 500;
		transition: all 0.15s ease;
	}

	.dropdown-trigger:hover {
		border-color: #ff4500;
		color: #c43700;
	}

	.dropdown-trigger:active:not(.mobile-map-trigger) {
		transform: scale(0.97);
	}

	.dropdown-trigger.has-active {
		background: #fff0eb;
		border-color: #ff4500;
		color: #c43700;
	}

	.badge {
		background: #c43700;
		color: #fff;
		font-size: 0.7rem;
		padding: 1px 5px;
		border-radius: 10px;
		font-weight: 600;
	}

	.arrow {
		display: inline-flex;
		align-items: center;
		flex-shrink: 0;
		transition: transform 0.2s;
	}

	.arrow :global(svg) {
		width: 1.25em;
		height: 1.25em;
	}

	.arrow.open {
		transform: rotate(180deg);
	}

	.dropdown-panel {
		position: absolute;
		top: calc(100% + 4px);
		left: 0;
		min-width: min(220px, calc(100vw - 2rem));
		max-height: 320px;
		overflow-y: auto;
		overscroll-behavior: contain;
		background: #fffcf8;
		border: 1px solid #e0d6cc;
		border-radius: 8px;
		box-shadow: 0 8px 24px rgba(62, 44, 35, 0.12);
		z-index: 1100;
		padding: 4px 0;
	}

	.dropdown-item {
		display: flex;
		align-items: center;
		width: 100%;
		padding: 6px 10px;
		border: none;
		background: none;
		cursor: pointer;
		font-family: inherit;
		font-size: 0.84rem;
		text-align: left;
		gap: 6px;
		color: #3e2c23;
	}

	.dropdown-item:hover {
		background: #faf7f2;
	}

	.dropdown-item.empty {
		color: #a89d92;
		cursor: default;
	}

	.dropdown-item.empty:hover {
		background: none;
	}

	.dropdown-item.empty .item-count {
		color: #b8aea4;
	}

	.dropdown-item.more-toggle {
		color: #c43700;
		font-weight: 500;
		border-top: 1px solid rgba(232, 224, 214, 0.7);
	}

	.dropdown-item.active {
		background: #fff0eb;
		color: #c43700;
	}

	.item-check {
		width: 16px;
		font-size: 0.75rem;
		color: #c43700;
		flex-shrink: 0;
	}

	.item-name {
		flex: 1;
	}

	.item-count {
		font-size: 0.75rem;
		color: #7a6e63;
	}

	.clear-filters {
		font-family: inherit;
		font-size: 0.8rem;
		padding: 4px 10px;
		border: none;
		background: none;
		color: #c43700;
		cursor: pointer;
		font-weight: 500;
	}

	.clear-filters:hover {
		text-decoration: underline;
	}

	.active-pills {
		display: flex;
		flex-wrap: wrap;
		gap: 0.5rem;
		margin-top: 0.4rem;
	}

	.pill {
		display: inline-flex;
		align-items: center;
		gap: 3px;
		padding: 5px 10px;
		border-radius: 12px;
		font-family: inherit;
		font-size: 0.75rem;
		cursor: pointer;
		border: none;
		font-weight: 500;
		transition: opacity 0.15s ease, transform 0.1s ease;
	}

	.cuisine-pill {
		background: #f0ebe3;
		color: #5d4e37;
	}

	.city-pill {
		background: #fce8e0;
		color: #a04430;
	}

	.subreddit-pill {
		background: #e6eef5;
		color: #3a5a7a;
	}

	.recency-pill {
		background: #fff0eb;
		color: #c43700;
	}

	.saved-pill {
		background: #f3ecdd;
		color: #8a6d1f;
	}

	.search-pill {
		background: #ebe6df;
		color: #3e2c23;
		max-width: 16rem;
		overflow: hidden;
		text-overflow: ellipsis;
		white-space: nowrap;
	}

	.unmapped-pill {
		background: #e8ece8;
		color: #3d5a45;
	}

	.saved-toggle:disabled {
		opacity: 0.55;
		cursor: not-allowed;
	}

	.mobile-map-trigger {
		display: none;
	}

	.recency-panel {
		min-width: min(300px, calc(100vw - 2rem));
		width: min(300px, calc(100vw - 2rem));
		max-width: calc(100vw - 2rem);
		box-sizing: border-box;
		padding: 0;
		display: flex;
		flex-direction: column;
		min-height: 0;
		overflow: hidden;
	}

	.pill:hover {
		opacity: 0.85;
		transform: translateY(-1px);
		box-shadow: 0 2px 6px rgba(62, 44, 35, 0.1);
	}

	.pill:active {
		transform: scale(0.95) translateY(0);
		box-shadow: none;
	}

	@media (prefers-reduced-motion: reduce) {
		.dropdown-trigger {
			transition: none;
		}

		.dropdown-trigger:active:not(.mobile-map-trigger) {
			transform: none;
		}
	}

	/* Phones and tablets: every control lives in ONE horizontally scrolling row.
	   The wrappers dissolve (display: contents) so filters, Near me, Saved and
	   Unmapped are siblings in the same rail instead of wrapping onto extra rows. */
	@media (max-width: 1023px) {
		.filter-bar {
			padding: 0.4rem 0.75rem;
		}

		.filter-row {
			flex-wrap: nowrap;
			overflow-x: auto;
			overscroll-behavior-x: contain;
			-webkit-overflow-scrolling: touch;
			scrollbar-width: none;
			scroll-padding-inline: 12px;
		}

		.filter-row::-webkit-scrollbar {
			display: none;
		}

		.filter-controls,
		.filter-actions {
			display: contents;
		}

		.filter-row > *,
		.filter-controls > *,
		.filter-actions > * {
			flex-shrink: 0;
		}

		/* Near me and Saved lead the rail so neither can be scrolled out of reach. */
		.near-me,
		.radius-control {
			order: -2;
		}

		.saved-toggle {
			order: -1;
		}

		.filter-row.overflow-end {
			mask-image: linear-gradient(to right, #000 0, #000 calc(100% - 28px), transparent);
		}

		.filter-row.overflow-start {
			mask-image: linear-gradient(to right, transparent, #000 28px);
		}

		.filter-row.overflow-start.overflow-end {
			mask-image: linear-gradient(to right, transparent, #000 28px, #000 calc(100% - 28px), transparent);
		}

		/* A mask creates a stacking context and clips fixed descendants. */
		.filter-row:has(.dropdown-trigger[aria-expanded='true']) {
			mask-image: none;
			position: relative;
			z-index: 2;
		}

		/* The floating Map button in ExplorerApp replaces the in-rail one. */
		.mobile-map-trigger {
			display: none;
		}

		.pill,
		.clear-filters {
			min-height: 44px;
			display: inline-flex;
			align-items: center;
			box-sizing: border-box;
		}

		.radius-control {
			height: 44px;
		}

		.dropdown-trigger,
		.near-me,
		.radius-control {
			min-height: 44px;
			padding-top: 0;
			padding-bottom: 0;
		}

		.dropdown-item {
			min-height: 44px;
			padding-top: 0;
			padding-bottom: 0;
		}
	}

	@media (max-width: 480px) {
		.filter-actions {
			gap: 4px;
		}

		.saved-toggle,
		.unmapped-toggle {
			padding-left: 6px;
			padding-right: 6px;
			font-size: 0.8rem;
		}

		.saved-label {
			display: none;
		}

		.action-label {
			display: none;
		}

		.filter-actions .dropdown-trigger:not(.saved-toggle):not(.unmapped-toggle):not(.near-me):not(.radius-control) {
			min-width: 44px;
			min-height: 44px;
			width: 44px;
			height: 44px;
			padding: 0;
			justify-content: center;
			gap: 0;
		}

		.filter-actions .dropdown-trigger:not(.saved-toggle):not(.unmapped-toggle):not(.near-me):not(.radius-control) :global(svg) {
			width: 18px;
			height: 18px;
		}
	}

	/* ── Filters sheet (phones): one sheet replaces the Cuisine/City/Recency/Subreddit dropdowns ── */
	.filters-sheet-trigger {
		display: none;
	}

	dialog.filters-sheet {
		position: fixed;
		inset: auto 0 0 0;
		margin: 0;
		width: 100%;
		max-width: none;
		max-height: min(88dvh, 720px);
		padding: 0;
		border: none;
		border-radius: 20px 20px 0 0;
		background: #fffcf8;
		color: #3e2c23;
		box-shadow: 0 -8px 32px rgba(62, 44, 35, 0.3);
		flex-direction: column;
		overflow: hidden;
	}

	dialog.filters-sheet[open] {
		display: flex;
	}

	dialog.filters-sheet:focus,
	dialog.filters-sheet:focus-visible {
		outline: none;
	}

	dialog.filters-sheet::backdrop {
		background: rgba(62, 44, 35, 0.45);
	}

	/* A modal dialog does not stop the page behind its backdrop from scrolling. */
	:global(body:has(dialog.filters-sheet[open])) {
		overflow: hidden;
	}

	.filters-sheet-header {
		flex: none;
		display: flex;
		align-items: center;
		gap: 0.5rem;
		padding: 0.5rem 0.5rem 0.5rem 1.25rem;
		border-bottom: 1px solid #ede6dc;
	}

	.filters-sheet-header h2 {
		flex: 1;
		margin: 0;
		font-size: 1.15rem;
	}

	.filters-sheet-reset,
	.filters-sheet-close {
		min-width: 44px;
		min-height: 44px;
		padding: 0 0.75rem;
		border: none;
		background: transparent;
		color: #c43700;
		font: inherit;
		font-weight: 600;
		cursor: pointer;
		display: inline-flex;
		align-items: center;
		justify-content: center;
	}

	.filters-sheet-close {
		color: #3e2c23;
		padding: 0;
	}

	.filters-sheet-body {
		flex: 1;
		min-height: 0;
		overflow-y: auto;
		overscroll-behavior: contain;
		padding: 0.5rem 1.25rem 1rem;
	}

	.sheet-options .dropdown-item {
		min-height: 44px;
	}

	.filters-sheet-footer {
		flex: none;
		padding: 0.75rem 1.25rem calc(0.75rem + env(safe-area-inset-bottom, 0px));
		border-top: 1px solid #ede6dc;
		background: #fffcf8;
	}

	.filters-sheet-apply {
		width: 100%;
		min-height: 50px;
		border: none;
		border-radius: 14px;
		background: #c43700;
		color: #fffdf9;
		font: inherit;
		font-size: 1rem;
		font-weight: 700;
		cursor: pointer;
	}

	@media (max-width: 1023px) {
		.filters-sheet-trigger {
			display: inline-flex;
			order: -3;
		}

		.filter-controls > .dropdown-wrapper {
			display: none;
		}
	}

	@media (min-width: 1024px) {
		dialog.filters-sheet,
		dialog.filters-sheet[open] {
			display: none;
		}
	}
</style>
