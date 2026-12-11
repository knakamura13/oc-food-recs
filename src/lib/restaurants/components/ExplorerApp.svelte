<script lang="ts">
	import { ChevronUp, List, LoaderCircle, LocateFixed, Map as MapIcon, Minus, Plus } from 'lucide-svelte';
	import { onMount, tick, untrack } from 'svelte';
	import { replaceState } from '$app/navigation';
	import type { Restaurant, SortKey, ThreadSummary } from '$lib/restaurants/types';
	import {
		appState,
		normalizeCuisine,
		normalizeCity,
		dateExtentOf
	} from '$lib/restaurants/stores.svelte';
	import {
		countEndorsements,
		createSliceCache
	} from '$lib/restaurants/filter-restaurants';
	import { SEARCH_DEBOUNCE_MS, scheduleDebounced } from '$lib/debounce';
	import {
		filterPageFacetPopulations,
		filterPageRestaurantsWithSearch
	} from '$lib/restaurants/filter-page-restaurants';
	import { coordsForFitBounds, restaurantsInBounds, type MapViewBounds } from '$lib/restaurants/explorer-bounds';
	import {
		buildPageTitle,
		buildPageDescription,
		buildCanonicalShareUrl,
		DEFAULT_TITLE,
		type PageMeta
	} from '$lib/restaurants/page-meta';
	import { applyUrlStateSnapshot } from '$lib/restaurants/apply-url-state';
	import { buildSearchParams } from '$lib/restaurants/url-state';
	import { initSavedState, savedState } from '$lib/restaurants/saved-restaurants.svelte';
	import { setLastVisitNow } from '$lib/restaurants/visit-tracker';
	import Hero from '$lib/restaurants/components/Hero.svelte';
	import SearchBar from '$lib/restaurants/components/SearchBar.svelte';
	import FilterBar from '$lib/restaurants/components/FilterBar.svelte';
	import Map from '$lib/restaurants/components/Map.svelte';
	import RestaurantList from '$lib/restaurants/components/RestaurantList.svelte';
	import SiteFooter from '$lib/components/SiteFooter.svelte';
	import BackToTop from '$lib/restaurants/components/BackToTop.svelte';
	import type { ExplorerPageData } from '$lib/restaurants/explorer-page-data';
	import { trackEvent } from '$lib/events';
	import { scheduleCommentSearch, type CommentSearchHit } from '$lib/restaurants/comment-search';
	import { searchRankBySlug } from '$lib/restaurants/search-restaurants';

	let {
		data,
		initialPageMeta = {
			title: DEFAULT_TITLE,
			description: 'Explore community-recommended mom and pop restaurants in Orange County.',
			shareUrl: data.pageOrigin
		},
		onPageMetaChange,
		routerReady = false
	}: {
		data: ExplorerPageData;
		initialPageMeta?: PageMeta;
		onPageMetaChange?: (pageMeta: PageMeta) => void;
		routerReady?: boolean;
	} = $props();

	const allRestaurants: Restaurant[] = $derived.by(() =>
		(data.dataset.restaurants as Restaurant[]).map((r) => ({
			...r,
			endorsement_count: r.endorsement_count ?? countEndorsements(r.mentions)
		}))
	);

	// thread_id -> subreddit, so mentions/restaurants can be attributed to their origin subreddit.
	// (Plain object, not a Map — `Map` is shadowed by the Map.svelte component import above.)
	const threadSubreddit = $derived.by(() => {
		const lookup: Record<string, string> = {};
		for (const t of data.dataset.meta.source_threads) lookup[t.id] = t.subreddit;
		return lookup;
	});

	const threadsById = $derived.by(() => {
		const lookup: Record<string, ThreadSummary> = {};
		for (const t of data.dataset.meta.source_threads) lookup[t.id] = t;
		return lookup;
	});

	// Full-dataset comment-date range (epoch ms) — the fixed extent for the recency slider/axis.
	const dateExtent = $derived(dateExtentOf(allRestaurants));

	// Compute unique cuisine and city names for search matching
	const cuisineNames = $derived.by(() => {
		const set = new Set<string>();
		for (const r of allRestaurants) {
			const c = normalizeCuisine(r.cuisine);
			if (c !== 'Unknown' && c !== 'Other') set.add(c);
		}
		return [...set].sort();
	});
	const cityNames = $derived.by(() => {
		const set = new Set<string>();
		for (const r of allRestaurants) {
			const city = normalizeCity(r.location);
			if (city && city !== 'Other') set.add(city);
		}
		return [...set].sort();
	});

	let prevCuisines = $state('');
	let prevCities = $state('');
	let prevSubreddits = $state('');
	let prevSavedOnly = $state(false);
	let prevRadius = $state('');

	let mapExpanded = $state(false);
	// Mirrors the short-phone @media block below: there the page scrolls, not `.list-scroll`.
	const SHORT_PHONE_QUERY = '(max-width: 1023px) and (max-height: 720px)';
	let shortPhone = $state(typeof window !== 'undefined' && window.matchMedia(SHORT_PHONE_QUERY).matches);
	const VIEW_BAR_HEIGHT = 64;
	const DRAWER_HEADER_HEIGHT = 54;
	let drawerOffset = $state(0);
	let listOffset = 0;
	let mapPreviewSlug = $state<string | null>(null);
	let resultsScroller = $state<HTMLDivElement>();
	let viewButton = $state<HTMLButtonElement>();
	let viewBarHeight = $state(0);
	let map: {
		readBounds(): MapViewBounds | null;
		zoomBy(amount: 1 | -1): void;
		jumpToCurrentLocation(): Promise<void>;
	} | undefined;
	let mapInitialized = $state(false);
	/** What the open map shows right now; the list follows it instead of a Search this area button. */
	let mapBounds = $state<MapViewBounds | null>(null);
	/**
	 * Bumped when the list re-scopes because the map moved for a selection (pin tap, row tap,
	 * Show on map). Only then does the list bring the open row back into view; a visitor who
	 * scrolled away from it and pans keeps their scroll position.
	 */
	let revealOpenRowRequest = $state(0);

	function handleMapBoundsChange(bounds: MapViewBounds, { selectionMoved }: { selectionMoved: boolean }) {
		mapBounds = bounds;
		if (selectionMoved) revealOpenRowRequest += 1;
	}
	let viewportHeight = $state(0);
	let controlsHeight = $state(0);
	let mapDesktopHovered = $state(false);
	let mapOpener = $state<HTMLButtonElement | null>(null);
	let mapPaneEl = $state<HTMLDialogElement | undefined>(undefined);
	let appTrapEl = $state<HTMLDivElement | undefined>(undefined);
	let controlsBarEl = $state<HTMLDivElement | undefined>(undefined);
	/** Subscribed by mobile-map $effect so resize clears scroll lock when crossing the breakpoint */
	let viewportWidth = $state(0);
	// True only while the window is actively resizing; gates off the desktop map-pane transition
	// so crossing the desktop/mobile breakpoint switches layouts instantly.
	let suppressMapTransition = $state(false);
	let resizeSettleTimer: ReturnType<typeof setTimeout> | undefined;

	const MOBILE_MAX_PX = 1023;
	const DESKTOP_MAP_HOVER_OPEN_MS = 0;
	const DESKTOP_MAP_HOVER_CLOSE_MS = 400;
	const FINE_HOVER_POINTER_QUERY = '(hover: hover) and (pointer: fine)';
	let desktopMapHoverOpenTimer: ReturnType<typeof setTimeout> | undefined;
	let desktopMapHoverCloseTimer: ReturnType<typeof setTimeout> | undefined;

	let clientHydrated = $state(false);

	$effect.pre(() => {
		if (typeof window === 'undefined') return;
		const urlState = data.urlState ?? {};
		const restaurants = data.dataset.restaurants as Restaurant[];
		untrack(() => applyUrlStateSnapshot(urlState, restaurants));
		clientHydrated = true;
	});

	const selectedRestaurantName = $derived.by(() => {
		const slug = appState.selectedRestaurantSlug;
		if (!slug) return null;
		return allRestaurants.find((r) => r.slug === slug)?.name ?? null;
	});

	const pageTitle = $derived.by(() => {
		if (!clientHydrated) return initialPageMeta.title;
		return buildPageTitle(
			{
				searchQuery: appState.searchQuery,
				activeCuisines: appState.activeCuisines,
				activeCities: appState.activeCities,
				activeSubreddits: appState.activeSubreddits,
				freshnessCutoff: appState.freshnessCutoff,
				freshnessSource: appState.freshnessSource,
				showUnmapped: appState.showUnmapped,
				sortKey: appState.sortKey,
				sortDirection: appState.sortDirection,
				selectedRestaurantSlug: appState.selectedRestaurantSlug
			},
			selectedRestaurantName
		);
	});

	const pageDescription = $derived.by(() => {
		if (!clientHydrated) return initialPageMeta.description;
		return buildPageDescription(
			{
				searchQuery: appState.searchQuery,
				activeCuisines: appState.activeCuisines,
				activeCities: appState.activeCities,
				activeSubreddits: appState.activeSubreddits,
				showUnmapped: appState.showUnmapped,
				freshnessCutoff: appState.freshnessCutoff
			},
			allRestaurants,
			data.dataset.meta,
			threadSubreddit
		);
	});

	const shareUrl = $derived.by(() => {
		const state = {
			searchQuery: appState.searchQuery,
			activeCuisines: appState.activeCuisines,
			activeCities: appState.activeCities,
			activeSubreddits: appState.activeSubreddits,
			freshnessCutoff: appState.freshnessCutoff,
			freshnessSource: appState.freshnessSource,
			showUnmapped: appState.showUnmapped,
			sortKey: appState.sortKey,
			sortDirection: appState.sortDirection,
			selectedRestaurantSlug: appState.selectedRestaurantSlug
		};
		if (!clientHydrated) return initialPageMeta.shareUrl;
		const origin = typeof window !== 'undefined' ? window.location.origin : data.pageOrigin;
		const pathname = typeof window !== 'undefined' ? window.location.pathname : '/';
		return buildCanonicalShareUrl(origin, pathname, state);
	});

	$effect(() => {
		onPageMetaChange?.({ title: pageTitle, description: pageDescription, shareUrl });
	});

	function isMobileViewport() {
		const w = viewportWidth || (typeof window !== 'undefined' ? window.innerWidth : MOBILE_MAX_PX + 1);
		return w <= MOBILE_MAX_PX;
	}

	/** Scroll document so controls (search) sit at the top; bypasses `html { scroll-behavior: smooth }` */
	function snapMobileShellToTop() {
		if (typeof window === 'undefined') return;
		const anchor = controlsBarEl ?? appTrapEl;
		if (!anchor) return;
		const html = document.documentElement;
		const prev = html.style.scrollBehavior;
		html.style.scrollBehavior = 'auto';
		const y = window.scrollY + anchor.getBoundingClientRect().top;
		window.scrollTo(0, Math.max(0, y));
		html.style.scrollBehavior = prev;
	}

	function restoreMapFocus(opener: HTMLButtonElement | null, focusDesktopMap: boolean) {
		void tick().then(() => {
			const canRestoreOpener =
				opener?.isConnected &&
				opener.getClientRects().length > 0 &&
				(!focusDesktopMap || opener.classList.contains('map-link'));
			if (canRestoreOpener) {
				opener.focus();
				return;
			}
			if (!focusDesktopMap) return;
			requestAnimationFrame(() => {
				const desktopMap = document.querySelector<HTMLElement>('.map-container');
				if (desktopMap?.isConnected && desktopMap.getClientRects().length > 0) {
					if (desktopMap.tabIndex < 0) desktopMap.tabIndex = 0;
					desktopMap.focus({ preventScroll: true });
				}
			});
		});
	}

	function openMobileMap(opener: HTMLButtonElement) {
		if (!isMobileViewport()) return;
		skipNextMapFocus = false;
		listOffset = resultsScroller?.scrollTop ?? 0;
		rememberPhoneView('map');
		trackEvent('map_opened');
		mapOpener = opener;
		snapMobileShellToTop();
		drawerOffset = 0;
		mapExpanded = true;
	}

	/**
	 * Phones land on the map with the list in its drawer. The List button and Escape
	 * switch to results for that area. A fresh map landing leaves focus in place.
	 */
	let skipNextMapFocus = false;
	/** A visitor who chose the list stays on it for the tab's session, reloads included. */
	const PHONE_VIEW_KEY = 'oc-phone-view';
	/**
	 * A tab opened from another tab starts with a copy of that tab's sessionStorage, so the stored
	 * choice carries this tab's `window.name` id and only counts when the ids match. A reload keeps
	 * `window.name`; a cloned tab does not, so it lands on the map.
	 */
	function phoneViewTabId() {
		if (!window.name.startsWith('oc-tab-')) window.name = `oc-tab-${Math.random().toString(36).slice(2)}`;
		return window.name;
	}
	function rememberPhoneView(view: 'map' | 'list') {
		try {
			sessionStorage.setItem(PHONE_VIEW_KEY, `${view}:${phoneViewTabId()}`);
		} catch {
			// Storage can be blocked; the choice then lasts until the next load.
		}
	}
	function prefersListView() {
		try {
			return sessionStorage.getItem(PHONE_VIEW_KEY) === `list:${window.name}`;
		} catch {
			return false;
		}
	}
	function openMapOnLanding() {
		if (!isMobileViewport() || prefersListView()) return;
		skipNextMapFocus = true;
		drawerOffset = 0;
		mapExpanded = true;
	}

	function closeMobileMap({ focusDesktopMap = false }: { focusDesktopMap?: boolean } = {}) {
		if (!mapExpanded && !mapPaneEl?.open) return;
		// A map opened on landing has no opener; land on the Map button so focus is not dropped.
		const opener = mapOpener ?? viewButton ?? null;
		if (!focusDesktopMap) rememberPhoneView('list');
		mapBounds = focusDesktopMap ? null : map?.readBounds() ?? mapBounds;
		mapExpanded = false;
		mapOpener = null;
		if (mapPaneEl?.open) {
			mapPaneEl.close();
		}
		restoreMapFocus(opener, focusDesktopMap);
		if (!focusDesktopMap) void tick().then(() => {
			if (resultsScroller) resultsScroller.scrollTop = listOffset;
		});
	}

	function handleMapDialogClose() {
		if (!mapExpanded) return;
		const opener = mapOpener;
		mapBounds = map?.readBounds() ?? mapBounds;
		mapExpanded = false;
		mapOpener = null;
		restoreMapFocus(opener ?? viewButton ?? null, false);
	}

	let appTrapTopInset = $state(0);
	const mapSpace = $derived(Math.max(80, viewportHeight - appTrapTopInset - controlsHeight - (viewBarHeight || VIEW_BAR_HEIGHT)));
	const peekHeight = $derived(Math.min(200, Math.round(mapSpace * 0.39)));
	const mapAtPeek = $derived(mapSpace - peekHeight);
	const mapMinimum = $derived(Math.min(mapAtPeek, Math.max(110, Math.round(mapSpace * 0.34))));
	const drawerTravel = $derived(mapAtPeek - mapMinimum);
	const drawerGap = $derived(Math.max(0, drawerTravel - drawerOffset));
	const mapHeight = $derived(mapMinimum + drawerGap);
	const phoneMap = $derived(mapExpanded && viewportWidth > 0 ? {
		width: viewportWidth,
		height: mapAtPeek,
		minScale: mapMinimum / mapAtPeek,
		scale: mapHeight / mapAtPeek
	} : undefined);

	function moveDrawer(expand: boolean) {
		resultsScroller?.scrollTo({
			top: expand ? drawerTravel : 0,
			behavior: window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 'instant' : 'smooth'
		});
	}

	function handleDrawerKey(event: KeyboardEvent) {
		if (event.key !== 'ArrowUp' && event.key !== 'ArrowDown') return;
		event.preventDefault();
		moveDrawer(event.key === 'ArrowUp');
	}

	$effect(() => {
		if (!mapExpanded || !resultsScroller) return;
		resultsScroller.scrollTop = 0;
		drawerOffset = 0;
	});

	function toggleMobileMap(opener: HTMLButtonElement) {
		if (mapExpanded) {
			closeMobileMap();
		} else {
			openMobileMap(opener);
		}
	}

	function clearDesktopMapHoverTimers() {
		clearTimeout(desktopMapHoverOpenTimer);
		clearTimeout(desktopMapHoverCloseTimer);
		desktopMapHoverOpenTimer = undefined;
		desktopMapHoverCloseTimer = undefined;
	}

	function collapseDesktopMap() {
		clearDesktopMapHoverTimers();
		mapDesktopHovered = false;
	}

	function hasFineHoverPointer() {
		return typeof window !== 'undefined' && window.matchMedia(FINE_HOVER_POINTER_QUERY).matches;
	}

	function canHoverWidenDesktopMap(event: PointerEvent) {
		if (isMobileViewport()) return false;
		if (event.pointerType === 'touch') return false;
		return hasFineHoverPointer();
	}

	function handleDesktopMapPointerEnter(event: PointerEvent) {
		if (!canHoverWidenDesktopMap(event)) return;
		clearTimeout(desktopMapHoverCloseTimer);
		desktopMapHoverCloseTimer = undefined;
		if (mapDesktopHovered) return;
		clearTimeout(desktopMapHoverOpenTimer);
		desktopMapHoverOpenTimer = undefined;
		if (DESKTOP_MAP_HOVER_OPEN_MS <= 0) {
			mapDesktopHovered = true;
			return;
		}
		desktopMapHoverOpenTimer = setTimeout(() => {
			mapDesktopHovered = true;
			desktopMapHoverOpenTimer = undefined;
		}, DESKTOP_MAP_HOVER_OPEN_MS);
	}

	function handleDesktopMapPointerLeave() {
		if (isMobileViewport()) return;
		clearTimeout(desktopMapHoverOpenTimer);
		desktopMapHoverOpenTimer = undefined;
		clearTimeout(desktopMapHoverCloseTimer);
		desktopMapHoverCloseTimer = setTimeout(() => {
			mapDesktopHovered = false;
			desktopMapHoverCloseTimer = undefined;
		}, DESKTOP_MAP_HOVER_CLOSE_MS);
	}

	function handleDesktopMapEscape(event: KeyboardEvent) {
		if (event.key !== 'Escape') return;
		if (isMobileViewport()) {
			// The map is no longer a modal dialog, so Escape no longer closes it natively.
			if (!mapExpanded || document.querySelector('dialog.filters-sheet[open]')) return;
			const target = event.target;
			if (target instanceof HTMLElement && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.isContentEditable)) return;
			if (document.querySelector('.dropdown-trigger[aria-expanded="true"]')) return;
			event.preventDefault();
			closeMobileMap();
			return;
		}
		if (!mapDesktopHovered) return;
		const target = event.target;
		if (target instanceof HTMLElement) {
			if (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.isContentEditable) {
				return;
			}
		}
		if (document.querySelector('.dropdown-trigger[aria-expanded="true"]')) return;
		event.preventDefault();
		collapseDesktopMap();
	}

	// Keep the native <dialog> open state in sync with mapExpanded + viewport. On phones
	// it opens non-modal (show()) so the list sheet and filter chips stay usable over it.
	$effect(() => {
		const dialog = mapPaneEl;
		if (!dialog) return;

		const wantModal = mapExpanded && isMobileViewport();
		try {
			if (wantModal) {
				if (!dialog.open) {
					dialog.show();
					if (skipNextMapFocus) {
						skipNextMapFocus = false;
						// show() runs the dialog focusing steps, which would land on Close map.
						if (document.activeElement instanceof HTMLElement && dialog.contains(document.activeElement)) {
							document.activeElement.blur();
						}
					} else void tick().then(() => viewButton?.focus({ preventScroll: true }));
				}
			} else if (dialog.open) {
				dialog.close();
			}
		} catch {
			// jsdom and older engines may not implement HTMLDialogElement.show.
			skipNextMapFocus = false;
		}
	});

	// The full-screen mobile dialog locks document scrolling until it closes.
	$effect(() => {
		if (typeof window === 'undefined') return;

		const expanded = mapExpanded;
		const _vw = viewportWidth;
		const mobile = isMobileViewport();

		if (!expanded || !mobile) {
			document.documentElement.classList.remove('mobile-map-expanded-lock');
			return;
		}
		document.documentElement.classList.add('mobile-map-expanded-lock');

		return () => {
			document.documentElement.classList.remove('mobile-map-expanded-lock');
		};
	});

	const subredditSliceCache = createSliceCache();
	const recencySliceCache = createSliceCache();

	// Keep the search caret live; only the page list/virtualizer waits for this copy.
	let debouncedSearchQuery = $state('');
	let searchDebouncePrimed = false;
	$effect.pre(() => {
		if (searchDebouncePrimed) return;
		searchDebouncePrimed = true;
		debouncedSearchQuery = appState.searchQuery;
	});
	$effect(() => {
		const q = appState.searchQuery;
		if (q === debouncedSearchQuery) return;
		if (!q.trim()) {
			debouncedSearchQuery = q;
			return;
		}
		return scheduleDebounced(() => {
			debouncedSearchQuery = q;
		}, SEARCH_DEBOUNCE_MS);
	});

	// Searching switches the list to Relevance; clearing the search restores the prior sort.
	let sortBeforeSearch: { key: SortKey; direction: 'asc' | 'desc' } | null = null;
	let hadSearchQuery: boolean | null = null;
	$effect(() => {
		const hasQuery = appState.searchQuery.trim().length > 0;
		untrack(() => {
			if (hadSearchQuery !== null && hasQuery !== hadSearchQuery) {
				if (hasQuery) {
					if (appState.sortKey !== 'relevance') {
						sortBeforeSearch = { key: appState.sortKey, direction: appState.sortDirection };
						appState.sortKey = 'relevance';
						appState.sortDirection = 'desc';
					}
				} else {
					if (appState.sortKey === 'relevance') {
						const previous = sortBeforeSearch?.key === 'distance' && !appState.userLocation
							? null : sortBeforeSearch;
						appState.sortKey = previous?.key ?? 'score';
						appState.sortDirection = previous?.direction ?? 'desc';
					}
					sortBeforeSearch = null;
				}
			}
			hadSearchQuery = hasQuery;
		});
	});

	let commentMatches = $state<CommentSearchHit[]>([]);
	let commentSearchStatus = $state<'idle' | 'loading' | 'ready' | 'error'>('idle');
	$effect(() => {
		const query = appState.searchQuery.trim();
		commentMatches = [];
		commentSearchStatus = query ? 'loading' : 'idle';
		if (!query) return;
		if (query.length > 160) {
			commentSearchStatus = 'error';
			return;
		}
		return scheduleCommentSearch(query, (matches) => {
			commentMatches = matches;
			commentSearchStatus = 'ready';
		}, () => { commentSearchStatus = 'error'; });
	});

	const pageFilterState = $derived({
		activeSubreddits: appState.activeSubreddits,
		activeCuisines: appState.activeCuisines,
		activeCities: appState.activeCities,
		showUnmapped: appState.showUnmapped,
		freshnessCutoff: appState.freshnessCutoff,
		userLocation: appState.userLocation,
		radiusMiles: appState.radiusMiles,
		searchQuery: debouncedSearchQuery,
		commentMatches
	});

	// "Saved" narrows the population before the shared filters so the histogram,
	// counts, and map all reflect only the saved set while it's active.
	const baseRestaurants = $derived.by(() => {
		if (!appState.showSavedOnly) return allRestaurants;
		const saved = new Set(savedState.slugs);
		return allRestaurants.filter((r) => saved.has(r.slug));
	});

	const pageFilterResult = $derived.by(() =>
		filterPageRestaurantsWithSearch(baseRestaurants, pageFilterState, {
			threadSubreddit,
			dateExtent,
			subredditSliceCache,
			recencySliceCache
		})
	);

	// Facet counts follow the same geographic area as the results.
	const facetBase = $derived(mapBounds
		? restaurantsInBounds(baseRestaurants, mapBounds, { keepUnmapped: appState.showUnmapped })
		: baseRestaurants);
	const facetPopulations = $derived.by(() =>
		filterPageFacetPopulations(facetBase, pageFilterState, {
			threadSubreddit,
			dateExtent,
			subredditSliceCache,
			recencySliceCache
		})
	);

	const restaurantsBeforeFreshness = $derived(pageFilterResult.beforeFreshness);
	const filteredRestaurants = $derived(pageFilterResult.filtered);
	// The drawer and full List share the area selected on the map. Raising the drawer
	// scales that area on screen without changing its geographic bounds.
	const listRestaurants = $derived(
		mapBounds
			? restaurantsInBounds(filteredRestaurants, mapBounds, { keepUnmapped: appState.showUnmapped })
			: filteredRestaurants
	);
	const areaScoped = $derived(mapBounds !== null);
	const areaSearchSlugs = $derived(mapBounds
		? new Set(restaurantsInBounds(allRestaurants, mapBounds, { keepUnmapped: appState.showUnmapped }).map((restaurant) => restaurant.slug))
		: null);
	// Only body-only matches get the second-tier label; existing Fuse matches retain precedence.
	const visibleCommentMatches = $derived.by(() => {
		const nameRanks = searchRankBySlug(allRestaurants, debouncedSearchQuery);
		const visible = new Set(filteredRestaurants.map((restaurant) => restaurant.slug));
		return commentMatches.filter((match) => visible.has(match.slug) && !nameRanks?.has(match.slug));
	});
	const commentQuotes = $derived(Object.fromEntries(visibleCommentMatches.map((match) => [match.slug, match.quote])));

	function refitUnscopedMap() {
		if (untrack(() => !mapExpanded && !mapBounds)) {
			appState.fitBoundsTarget = coordsForFitBounds(filteredRestaurants);
		}
	}

	// Trigger fitBounds when filters change
	$effect(() => {
		const cuisineKey = appState.activeCuisines.join(',');
		const cityKey = appState.activeCities.join(',');
		const subredditKey = appState.activeSubreddits.join(',');
		const savedKey = appState.showSavedOnly;
		const radiusKey = appState.radiusMiles === null ? '' : `${appState.radiusMiles}|${appState.userLocation?.lat}|${appState.userLocation?.lng}`;
		const prevKey = `${prevCuisines}|${prevCities}|${prevSubreddits}|${prevSavedOnly}|${prevRadius}`;
		const currentKey = `${cuisineKey}|${cityKey}|${subredditKey}|${savedKey}|${radiusKey}`;

		if (currentKey !== prevKey) {
			prevCuisines = cuisineKey;
			prevCities = cityKey;
			prevSubreddits = subredditKey;
			prevSavedOnly = savedKey;
			prevRadius = radiusKey;

			refitUnscopedMap();
		}
	});

	// Recency commits ~10×/sec while dragging; debounce the map re-zoom to drag-end so it doesn't
	// continuously animate. (The list + counts still update live off filteredRestaurants.)
	let freshnessMapInitialized = false;
	let mapFreshnessTimer: ReturnType<typeof setTimeout> | undefined;
	$effect(() => {
		const cutoff = appState.freshnessCutoff; // the only tracked dependency
		void cutoff;
		if (!freshnessMapInitialized) {
			freshnessMapInitialized = true;
			return;
		}
		clearTimeout(mapFreshnessTimer);
		mapFreshnessTimer = setTimeout(() => {
			refitUnscopedMap();
		}, 250);
		return () => clearTimeout(mapFreshnessTimer);
	});

	// Search typing can be rapid; debounce map re-zoom like recency so it settles after pauses.
	let searchMapInitialized = false;
	let mapSearchTimer: ReturnType<typeof setTimeout> | undefined;
	$effect(() => {
		const searchKey = appState.searchQuery.trim();
		const commentKey = commentMatches.map((match) => match.slug).join('|');
		void searchKey;
		void commentKey;
		if (!searchMapInitialized) {
			searchMapInitialized = true;
			if (searchKey.length > 0) {
				clearTimeout(mapSearchTimer);
				mapSearchTimer = setTimeout(() => {
					refitUnscopedMap();
				}, 250);
			}
			return () => clearTimeout(mapSearchTimer);
		}
		clearTimeout(mapSearchTimer);
		mapSearchTimer = setTimeout(() => {
			refitUnscopedMap();
		}, 250);
		return () => clearTimeout(mapSearchTimer);
	});

	onMount(() => {
		initSavedState();
		viewportWidth = window.innerWidth;
		viewportHeight = window.innerHeight;
		appTrapTopInset = appTrapEl ? parseFloat(getComputedStyle(appTrapEl).paddingTop) || 0 : 0;
		const shortPhoneQuery = window.matchMedia(SHORT_PHONE_QUERY);
		const onShortPhoneChange = () => (shortPhone = shortPhoneQuery.matches);
		onShortPhoneChange();
		shortPhoneQuery.addEventListener('change', onShortPhoneChange);
		openMapOnLanding();
		let wasMobileViewport = window.innerWidth <= MOBILE_MAX_PX;
		const onVisChange = () => {
			if (document.visibilityState === 'hidden') setLastVisitNow();
		};
		window.addEventListener('beforeunload', setLastVisitNow);
		document.addEventListener('visibilitychange', onVisChange);
		const onResize = () => {
			const nextWidth = window.innerWidth;
			const nextIsMobile = nextWidth <= MOBILE_MAX_PX;
			const crossedToDesktop = wasMobileViewport && !nextIsMobile;
			const wasMobileBefore = wasMobileViewport;
			wasMobileViewport = nextIsMobile;
			viewportWidth = nextWidth;
			viewportHeight = window.innerHeight;
			appTrapTopInset = appTrapEl ? parseFloat(getComputedStyle(appTrapEl).paddingTop) || 0 : 0;
			if (crossedToDesktop) {
				if (mapExpanded) closeMobileMap({ focusDesktopMap: true });
				mapBounds = null;
			}
			if (!wasMobileBefore && nextIsMobile && !mapExpanded && !prefersListView()) openMapOnLanding();
			if (nextIsMobile) {
				collapseDesktopMap();
			}
			// Kill the map-pane transition for the duration of the resize so crossing the
			// 1024px breakpoint switches layouts instantly; re-enable once the drag settles.
			suppressMapTransition = true;
			clearTimeout(resizeSettleTimer);
			resizeSettleTimer = setTimeout(() => {
				suppressMapTransition = false;
			}, 200);
		};
		window.addEventListener('resize', onResize, { passive: true });
		return () => {
			shortPhoneQuery.removeEventListener('change', onShortPhoneChange);
			window.removeEventListener('resize', onResize);
			window.removeEventListener('beforeunload', setLastVisitNow);
			document.removeEventListener('visibilitychange', onVisChange);
			clearTimeout(resizeSettleTimer);
			clearDesktopMapHoverTimers();
		};
	});

	// SvelteKit's replaceState throws (dev guard) when called before the router has
	// initialized, and the initial effect flush happens during hydration — before that.
	// The throw also aborts the rest of the flush (the list's initial sort never
	// activates), so gate URL writes until +page.svelte arms `routerReady` via
	// afterNavigate. That subscription cannot live here: Kit does not replay the
	// initial `'enter'` navigation for components that missed it behind {#await}.

	// Sync state -> URL params
	$effect(() => {
		if (!routerReady) return;

		const params = buildSearchParams({
			searchQuery: appState.searchQuery,
			activeCuisines: appState.activeCuisines,
			activeCities: appState.activeCities,
			activeSubreddits: appState.activeSubreddits,
			freshnessCutoff: appState.freshnessCutoff,
			freshnessSource: appState.freshnessSource,
			showUnmapped: appState.showUnmapped,
			sortKey: appState.sortKey,
			sortDirection: appState.sortDirection,
			selectedRestaurantSlug: appState.selectedRestaurantSlug
		});

		const qs = params.toString();

		if (window.location.search !== (qs ? `?${qs}` : '')) {
			replaceState(qs ? `?${qs}` : window.location.pathname, {});
		}
	});
</script>

<svelte:window onkeydown={handleDesktopMapEscape} />

{#snippet pageFooter()}
	<SiteFooter />
{/snippet}

<main>
	<section class="hero-section" class:area-view={areaScoped}>
		<Hero meta={data.dataset.meta} />
	</section>

	<div class="app-trap" bind:this={appTrapEl}>
		<div class="controls-bar" class:over-map={mapExpanded} bind:this={controlsBarEl} bind:clientHeight={controlsHeight}>
			<div class="phone-masthead"><span>OC Food Recs</span><small>Local Reddit recommendations</small></div>
			<SearchBar phoneArea={mapExpanded || areaScoped} {areaSearchSlugs} restaurants={allRestaurants} {cuisineNames} {cityNames}
				commentMatches={visibleCommentMatches} commentQuery={appState.searchQuery.trim()}
				{commentSearchStatus} commentLimitReached={commentMatches.length >= 100} />
			<FilterBar
				restaurants={allRestaurants}
				cuisineFacetRestaurants={facetPopulations.cuisine}
				cityFacetRestaurants={facetPopulations.city}
				subredditFacetRestaurants={facetPopulations.subreddit}
				{threadSubreddit}
				restaurantsForHistogram={mapBounds ? restaurantsInBounds(restaurantsBeforeFreshness, mapBounds, { keepUnmapped: appState.showUnmapped }) : restaurantsBeforeFreshness}
				{dateExtent}
				unmappedCount={pageFilterResult.unmappedCount}
				resultCount={listRestaurants.length}
			/>
		</div>
		<div class="content-area">
			<dialog
				class="map-pane"
				class:portal-expanded={mapExpanded}
				class:desktop-expanded={mapDesktopHovered}
				class:no-map-transition={suppressMapTransition}
				id="restaurant-map-panel"
				bind:this={mapPaneEl}
				style:--controls-h={mapExpanded ? `${controlsHeight}px` : undefined}
				style:--map-height={mapExpanded ? `${mapHeight}px` : undefined}
				aria-label={mapExpanded && isMobileViewport() ? 'Restaurant map' : undefined}
				aria-hidden={isMobileViewport() && !mapExpanded ? 'true' : undefined}
				inert={isMobileViewport() && !mapExpanded ? true : undefined}
				onclose={handleMapDialogClose}
				onpointerenter={handleDesktopMapPointerEnter}
				onpointerleave={handleDesktopMapPointerLeave}
			>
				<div class="map-interactive-layer">
					<Map
						restaurants={filteredRestaurants}
						{mapExpanded}
						onBoundsChange={handleMapBoundsChange}
						onPinSelect={(slug) => {
							mapPreviewSlug = slug;
							listOffset = 0;
						}}
						{phoneMap}
						bind:this={map}
						bind:mapInitialized
					/>
				</div>
			</dialog>
			<div
				class="list-pane"
				class:sheet={mapExpanded}
				style:height={mapExpanded ? `${mapSpace - mapMinimum}px` : undefined}
				style:--view-bar-h={`${viewBarHeight || VIEW_BAR_HEIGHT}px`}
				style:--drawer-gap={`${drawerGap}px`}
			>
				{#snippet drawerHeader()}
					<div class="sheet-header">
						<button
							type="button"
							class="sheet-grabber"
							aria-label={drawerGap > 1 ? 'Expand list' : 'Collapse list'}
							title={drawerGap > 1 ? 'Expand restaurant list' : 'Collapse restaurant list'}
							onclick={() => moveDrawer(drawerGap > 1)}
							onkeydown={handleDrawerKey}
						>
							<ChevronUp size={16} aria-hidden="true" class={drawerGap <= 1 ? 'drawer-expanded' : ''} />
							<span class="sheet-summary" aria-live="polite">{listRestaurants.length.toLocaleString('en-US')} {listRestaurants.length === 1 ? 'place' : 'places'} in this area</span>
						</button>
						{#if mapInitialized}
							<div class="drawer-map-tools" role="group" aria-label="Map controls">
								<button type="button" title="Zoom in" aria-label="Zoom in" onclick={() => map?.zoomBy(1)}><Plus size={17} aria-hidden="true" /></button>
								<button type="button" title="Zoom out" aria-label="Zoom out" onclick={() => map?.zoomBy(-1)}><Minus size={17} aria-hidden="true" /></button>
								<button type="button" title={appState.locating ? 'Getting your location…' : 'Jump to my location'} aria-label="Jump to my current location"
									class="locate-me-btn" aria-busy={appState.locating} disabled={appState.locating} onclick={() => map?.jumpToCurrentLocation()}>
									{#if appState.locating}<LoaderCircle size={17} class="spinner" aria-hidden="true" />
									{:else}<LocateFixed size={17} aria-hidden="true" />{/if}
								</button>
							</div>
						{/if}
					</div>
				{/snippet}
				<RestaurantList
					restaurants={listRestaurants}
					compact={viewportWidth > 0 && viewportWidth <= MOBILE_MAX_PX}
					{areaScoped}
					bind:mapPreviewSlug
					drawer={mapExpanded ? drawerHeader : undefined}
					drawerTravel={mapExpanded ? drawerTravel : 0}
					drawerHeaderHeight={DRAWER_HEADER_HEIGHT}
					bind:resultsScroller
					onResultScroll={(offset) => { drawerOffset = offset; }}
					emptyForMapArea={areaScoped && filteredRestaurants.length > 0}
					revealOpenRow={revealOpenRowRequest}
					windowScroll={shortPhone && !mapExpanded}
					totalCount={allRestaurants.length}
					onShowOnMap={openMobileMap}
					threadsById={threadsById}
					{commentQuotes}
					footer={isMobileViewport() && !mapExpanded ? pageFooter : undefined}
				/>
			</div>
		</div>
	</div>

	{#if !mapExpanded || !isMobileViewport()}
		<BackToTop />
	{/if}

	<div class="phone-view-bar" bind:clientHeight={viewBarHeight}>
		<button
			type="button"
			class="mobile-map-trigger"
			bind:this={viewButton}
			aria-label={mapExpanded ? 'List' : 'Open map'}
			title={mapExpanded ? 'See the list for this map area' : 'Open the map'}
			aria-controls="restaurant-map-panel"
			aria-expanded={mapExpanded}
			onclick={(event) => toggleMobileMap(event.currentTarget)}
		>
			{#if mapExpanded}<List size={18} aria-hidden="true" />List
			{:else}<MapIcon size={18} aria-hidden="true" />Map{/if}
		</button>
	</div>
</main>

<style>
	/* Hero parallax fade — CSS scroll-driven, no JS */
	@supports (animation-timeline: scroll()) {
		.hero-section {
			animation: hero-fade linear both;
			animation-timeline: scroll(root);
			animation-range: 0 80%;
		}
	}

	@keyframes hero-fade {
		from {
			opacity: 1;
			transform: translateY(0);
		}
		to {
			opacity: 0;
			transform: translateY(-24px);
		}
	}

	/* Sticky trap — locks to top once hero scrolls past */
	.app-trap {
		position: sticky;
		top: 0;
		padding-top: env(safe-area-inset-top, 0px);
		height: 100dvh;
		display: flex;
		flex-direction: column;
		background: #fff;
		z-index: 1100;
		box-shadow: 0 4px 24px -8px rgba(62, 44, 35, 0.1);
	}

	/* Controls bar — no overflow set so dropdowns escape freely into the viewport */
	.controls-bar {
		flex-shrink: 0;
		position: relative;
		z-index: 1200; /* above map portal (1050) and backdrop (1040) */
	}

	.list-pane {
		container-type: inline-size;
		container-name: list-pane;
	}

	/* Content area clips its children (map + list) but NOT the controls-bar sibling */
	.content-area {
		flex: 1;
		display: flex;
		min-height: 0;
		position: relative;
		isolation: isolate;
		overflow: hidden;
	}

	/* While the window is resizing, suppress the map-pane transition so crossing the
	   desktop/mobile breakpoint switches instantly (no jump / full-height / circle morph).
	   Two classes outrank the single-class `.map-pane` rules in both media queries. */
	.map-pane.no-map-transition,
	.map-pane.no-map-transition :global(.locate-me-btn),
	.map-pane.no-map-transition :global(.location-error),
	.map-pane.no-map-transition :global(.leaflet-right) {
		transition: none !important;
	}

	/* <dialog> UA chrome (centered, bordered, display:none when closed). Desktop
	   shows the closed dialog in-flow; mobile uses showModal() for the sheet. */
	dialog.map-pane {
		margin: 0;
		padding: 0;
		border: none;
		width: auto;
		height: auto;
		max-width: none;
		max-height: none;
		background: transparent;
		color: inherit;
		position: relative;
	}

	dialog.map-pane::backdrop {
		background: transparent;
		pointer-events: none;
	}

	/* ── Desktop: hover-expand map pane (≥ 1024px) ─────────────── */
	@media (min-width: 1024px) {
		:global(html) {
			height: 100%;
			overflow: hidden;
		}

		:global(body) {
			height: 100%;
			display: flex;
			flex-direction: column;
			overflow: hidden;
		}

		main {
			flex: 1;
			min-height: 0;
			display: flex;
			flex-direction: column;
			overflow: hidden;
		}

		.hero-section {
			flex-shrink: 0;
		}

		.app-trap {
			position: relative;
			top: auto;
			height: auto;
			min-height: 0;
			flex: 1;
			overflow: hidden;
		}

		.controls-bar {
			overflow: visible;
		}

		.content-area {
			align-items: stretch;
			--map-list-overlap: 48px;
		}

		.map-pane {
			flex-basis: 25%;
			flex-shrink: 0;
			display: flex;
			flex-direction: column;
			position: relative;
			z-index: 0;
			overflow: hidden;
			height: 100%;
			min-height: 0;
			min-width: 0;
			will-change: flex-basis;
			transition: flex-basis 0.25s ease;
		}

		.list-pane {
			flex: 1;
			height: 100%;
			min-width: 0;
			position: relative;
			z-index: 2;
			isolation: isolate;
			margin-left: calc(-1 * var(--map-list-overlap)); /* overlap the map — layered depth */
			box-shadow: -8px 0 32px rgba(0, 0, 0, 0.18);
			overflow: hidden;
			overscroll-behavior: contain;
			background: #fff;
			border-radius: 12px 0 0 0;
			will-change: flex-basis, margin-left;
			transition: flex-basis 0.25s ease, margin-left 0.25s ease;
		}

		/* Expanded: map grows over the list on hover */
		.content-area:has(.map-pane.desktop-expanded) .map-pane {
			flex-basis: 33.33%;
		}

		.content-area:has(.map-pane.desktop-expanded) .list-pane {
			flex-basis: 66.67%;
			margin-left: 0;
			box-shadow: none;
		}

		/* Collapsed list overlaps the map; keep locate (and right-edge Leaflet chrome)
		   in the visible strip so widen is more map, not a hunt for buried buttons. */
		.map-pane:not(.desktop-expanded) :global(.locate-me-btn),
		.map-pane:not(.desktop-expanded) :global(.location-error) {
			right: calc(var(--map-list-overlap) + 10px);
		}

		.map-pane:not(.desktop-expanded) :global(.leaflet-right) {
			right: var(--map-list-overlap);
		}

		.map-pane :global(.leaflet-right) {
			transition: right 0.25s ease;
		}

		.map-interactive-layer {
			flex: 1;
			min-height: 0;
			display: flex;
			flex-direction: column;
			position: relative;
			z-index: 0;
		}

		@media (prefers-reduced-motion: reduce) {
			.map-pane,
			.list-pane,
			.map-pane :global(.leaflet-right) {
				transition: none;
			}
		}
	}

	/* ── Mobile: explicit control opens the map sheet (< 1024px) ───────── */
	@media (max-width: 1023px) {
		/* A blurred shadow on a full-height sticky panel repaints expensively on phones. */
		.app-trap {
			box-shadow: none;
		}

		:global(html.mobile-map-expanded-lock),
		:global(html.mobile-map-expanded-lock body) {
			overflow: hidden;
			height: 100%;
		}

		/* The map is non-modal, so nothing else is inert: Tab out of the sheet reached the site
		   footer's links behind the map, and screen readers could read the hidden hero. */
		:global(html.mobile-map-expanded-lock .site-footer),
		:global(html.mobile-map-expanded-lock) .hero-section {
			visibility: hidden;
		}

		/* On phones the footer links are the last item of the scrolling list, so the list runs to
		   the bottom of the screen instead of ending above a separate band. */
		:global(main:has(.app-trap) ~ .site-footer) {
			display: none;
		}

		.map-pane {
			display: none;
		}

		.map-pane.portal-expanded {
			display: block;
			position: fixed;
			inset: calc(var(--controls-h) + env(safe-area-inset-top, 0px)) 0 auto;
			height: var(--map-height);
			margin: 0;
			max-width: none;
			max-height: none;
			width: auto;
			border-radius: 0;
			z-index: 1;
			overflow: hidden;
			overscroll-behavior: contain;
		}

		.list-pane {
			width: 100%;
			display: flex;
			flex-direction: column;
			min-height: 0;
		}

		.list-pane.sheet {
			position: fixed;
			inset: auto 0 var(--view-bar-h);
			z-index: 3;
			clip-path: inset(var(--drawer-gap) 0 0);
		}

		.sheet-header {
			height: 54px;
			display: flex;
			align-items: center;
			justify-content: space-between;
			gap: 8px;
			padding: 4px 8px;
			background: #fffcf8;
			border-bottom: 1px solid #e4dbcf;
			box-sizing: border-box;
		}

		.sheet-grabber {
			display: inline-flex;
			align-items: center;
			gap: 8px;
			min-height: 44px;
			padding: 0 8px;
			border: 0;
			border-radius: 8px;
			background: transparent;
			color: #5d4e37;
			font: inherit;
			font-size: 0.85rem;
			font-weight: 600;
			cursor: pointer;
			transition: background 160ms, transform 160ms;
		}

		.sheet-summary { line-height: 1.2; }
		.drawer-map-tools { display: flex; gap: 8px; flex: none; }
		.drawer-map-tools button {
			display: grid;
			place-items: center;
			width: 44px;
			height: 44px;
			border: 0;
			border-radius: 8px;
			background: transparent;
			color: #3e2c23;
			cursor: pointer;
			transition: background 160ms, transform 160ms;
		}
		.drawer-map-tools button:hover { background: #f4ebe0; }
		.drawer-map-tools button:active { background: #eadbca; transform: scale(0.97); }
		.drawer-map-tools button:disabled { opacity: 0.55; cursor: default; }
		@media (prefers-reduced-motion: no-preference) {
			.drawer-map-tools :global(.spinner) { animation: locate-spin 800ms linear infinite; }
		}
		@keyframes locate-spin { to { transform: rotate(360deg); } }

		.sheet-grabber:hover { background: #f4ebe0; }
		.sheet-grabber:active { background: #eadbca; transform: scale(0.97); }
		.sheet-grabber :global(svg) { transition: transform 160ms; }
		.sheet-grabber :global(.drawer-expanded) { transform: rotate(180deg); }

		.controls-bar.over-map {
			position: fixed;
			inset: env(safe-area-inset-top, 0px) 0 auto;
			background: #fffcf8;
		}

		.hero-section.area-view { display: none; }
		.phone-masthead {
			display: flex;
			align-items: baseline;
			justify-content: space-between;
			flex-wrap: wrap;
			column-gap: 8px;
			padding: 12px 16px 0;
			color: #3e2c23;
		}
		.phone-masthead span { font: 1.3rem 'DM Serif Display', Georgia, serif; }
		.phone-masthead small { font-size: 0.75rem; }

		.controls-bar {
			display: grid;
			grid-template-columns: minmax(0, 1fr) auto;
			align-items: center;
			gap: 0 8px;
			padding-right: 12px;
		}
		.phone-masthead { grid-column: 1 / -1; }
		.controls-bar :global(.search-container) { min-width: 0; padding-right: 0; }

		.map-interactive-layer {
			height: 100%;
		}

		/* The modal fills the viewport; let it escape the shell's clipping. */
		.app-trap:has(.map-pane.portal-expanded) {
			overflow: visible;
		}
		.app-trap:has(.map-pane.portal-expanded) .content-area {
			overflow: visible;
		}
	}

	.phone-view-bar,
	.phone-masthead { display: none; }

	@media (max-width: 1023px) {
		.controls-bar .phone-masthead { display: flex; }
		.phone-view-bar {
			position: fixed;
			inset: auto 0 0;
			z-index: 1250;
			display: grid;
			place-items: center;
			box-sizing: border-box;
			height: calc(64px + env(safe-area-inset-bottom, 0px));
			padding-bottom: env(safe-area-inset-bottom, 0px);
			background: #fffcf8;
			border-top: 1px solid #e4dbcf;
		}
		:global(.back-to-top) { z-index: 1251; }
		.phone-view-bar button {
			display: inline-flex;
			align-items: center;
			justify-content: center;
			gap: 8px;
			min-width: 100px;
			min-height: 44px;
			padding: 0 16px;
			border: 0;
			border-radius: 10px;
			background: #573522;
			color: #fffdf9;
			font: inherit;
			font-weight: 600;
			cursor: pointer;
			transition: background 160ms, transform 160ms;
		}
		.phone-view-bar button:hover { background: #6e4530; }
		.phone-view-bar button:active { background: #422719; transform: scale(0.97); }
		.list-pane.sheet { min-height: 0; }
		.list-pane:not(.sheet) :global(.list-scroll) {
			padding-bottom: calc(80px + env(safe-area-inset-bottom, 0px));
		}
		@media (prefers-reduced-motion: reduce) {
			.phone-view-bar button,
			.drawer-map-tools button,
			.sheet-grabber,
			.sheet-grabber :global(svg) { transition: none; }
		}
	}

	/* Short/narrow viewports (phone at ~200% zoom): a sticky 100dvh trap plus
	   overflow:hidden clips `.list-scroll` under the non-shrinking controls.
	   Let the document scroll instead. Desktop ≥1024 keeps the split pane. */
	@media (max-width: 1023px) and (max-height: 720px) {
		.app-trap {
			height: auto;
			min-height: 0;
		}

		.content-area {
			overflow: visible;
			flex: 1 0 auto;
			min-height: 12rem;
		}

		.list-pane {
			min-height: 12rem;
		}

		.list-pane :global(.restaurant-list) {
			height: auto;
			min-height: 12rem;
		}

		.list-pane :global(.list-scroll) {
			min-height: 12rem;
		}
	}
</style>
