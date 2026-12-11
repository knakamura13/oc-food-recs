<script lang="ts">
	import { requestUserLocation } from '$lib/restaurants/location';
	import { onMount, untrack } from 'svelte';
	import { SEARCH_DEBOUNCE_MS, scheduleDebounced } from '$lib/debounce';
	import { coordsForFitBounds, fitCorners, restaurantsInBounds, type MapViewBounds } from '$lib/restaurants/explorer-bounds';
	import type { Restaurant } from '$lib/restaurants/types';
	import { appState, isUnmappedRestaurant } from '$lib/restaurants/stores.svelte';

	const reduceMotion = () =>
		typeof window !== 'undefined' && window.matchMedia('(prefers-reduced-motion: reduce)').matches;

	interface Props {
		restaurants: Restaurant[];
		mapExpanded: boolean;
		/**
		 * Called (debounced) with the visible area each time the map settles, while expanded.
		 * `selectionMoved` is true when the map itself moved for a selection (focusing it, or
		 * panning its label into view) rather than the visitor panning or a filter refitting.
		 */
		onBoundsChange?: (bounds: MapViewBounds, detail: { selectionMoved: boolean }) => void;
		/** Space covered by floating chrome; fits keep pins out from under it. */
		insets?: { top: number; bottom: number };
		onPinSelect?: (slug: string) => void;
		mapInitialized?: boolean;
		/** The full active map area is kept at its original Leaflet zoom as the drawer scales it. */
		phoneMap?: { width: number; height: number; minScale: number; scale: number };
		/**
		 * The strip of the viewport (y coordinates, in px) that is never covered by chrome. The
		 * emitted bounds are limited to it so places hidden under the chips or the list sheet
		 * are not counted as "in this area".
		 */
		visibleBand?: { top: number; bottom: number };
	}

	let { restaurants, mapExpanded = false, onBoundsChange, insets, visibleBand, phoneMap, onPinSelect, mapInitialized = $bindable(false) }: Props = $props();

	const BOUNDS_EMIT_DELAY_MS = 150;
	let boundsEmitTimer: ReturnType<typeof setTimeout> | null = null;
	/** Set just before a move made for a selection; its moveend hands it to the next emit. */
	let selectionMoveInFlight = false;
	let boundsAfterSelectionMove = false;

	function handleMoveEnd() {
		if (selectionMoveInFlight) {
			selectionMoveInFlight = false;
			boundsAfterSelectionMove = true;
		}
		scheduleBoundsEmit();
	}

	function scheduleBoundsEmit() {
		// Only the phone sheet follows the map; desktop pans need no timer.
		if (!onBoundsChange || !mapExpanded) {
			boundsAfterSelectionMove = false;
			return;
		}
		if (boundsEmitTimer) clearTimeout(boundsEmitTimer);
		boundsEmitTimer = setTimeout(() => {
			boundsEmitTimer = null;
			const selectionMoved = boundsAfterSelectionMove;
			boundsAfterSelectionMove = false;
			if (destroyed || !leafletMap || !mapExpanded) return;
			const bounds = readBounds();
			if (bounds) onBoundsChange?.(bounds, { selectionMoved });
		}, BOUNDS_EMIT_DELAY_MS);
	}

	export function readBounds(): MapViewBounds | null {
		if (!leafletMap || !mapInitialized) return null;
		if (phoneMap) {
			const size = leafletMap.getSize();
			const left = (size.x - phoneMap.width) / 2;
			const nw = leafletMap.containerPointToLatLng([left, 0]);
			const se = leafletMap.containerPointToLatLng([size.x - left, size.y]);
			return { north: nw.lat, west: nw.lng, south: se.lat, east: se.lng };
		}
		const view = leafletMap.getBounds();
		let north = view.getNorth();
		let south = view.getSouth();
		if (visibleBand && mapContainer) {
			// Latitude is not linear in pixels (Web Mercator), so convert the band's edges.
			const rect = mapContainer.getBoundingClientRect();
			const top = Math.min(Math.max(visibleBand.top - rect.top, 0), rect.height);
			const bottom = Math.min(Math.max(visibleBand.bottom - rect.top, 0), rect.height);
			if (bottom > top) {
				north = leafletMap.containerPointToLatLng([0, top]).lat;
				south = leafletMap.containerPointToLatLng([rect.width, bottom]).lat;
			}
		}
		return { south, west: view.getWest(), north, east: view.getEast() };
	}

	/** fitBounds padding: the usual margin, or margins that clear the chips and list sheet. */
	function fitPadding() {
		if (phoneMap) return { padding: [30 + (leafletMap.getSize().x - phoneMap.width) / 2, 24] };
		return insets
			? { paddingTopLeft: [30, 30 + insets.top], paddingBottomRight: [30, 30 + insets.bottom] }
			: { padding: [30, 30] };
	}

	/**
	 * Under the phone list sheet, focusing a restaurant zooms to street level rather than the
	 * maximum: the list follows the visible area, and at max zoom it shrank to one or two rows.
	 */
	const SHEET_FOCUS_ZOOM = 15;

	/** Center and zoom that put a restaurant in view; under the sheet, between chips and sheet. */
	function focusView(lat: number, lng: number): { center: any; zoom: number } {
		const maxZoom = leafletMap.getMaxZoom();
		if (phoneMap) return {
			center: [lat, lng],
			zoom: Math.min(Math.max(leafletMap.getZoom(), SHEET_FOCUS_ZOOM), maxZoom)
		};
		if (!insets) return { center: [lat, lng], zoom: maxZoom };
		const zoom = Math.min(Math.max(leafletMap.getZoom(), SHEET_FOCUS_ZOOM), maxZoom);
		// Shift the map center south so the pin lands mid-way down the uncovered band.
		const point = leafletMap.project([lat, lng], zoom).add([0, (insets.bottom - insets.top) / 2]);
		return { center: leafletMap.unproject(point, zoom), zoom };
	}

	let mapContainer: HTMLDivElement | undefined = $state();
	let leafletMap: any = $state();
	let markers = new Map<string, any>();
	let mapInitializationStarted = $state(false);
	let mapLoadError = $state(false);
	let postInitInvalidateTimer: ReturnType<typeof setTimeout> | null = null;
	let mobileViewportQuery: MediaQueryList | null = null;
	let mapInitializationGeneration = 0;
	let destroyed = false;
	let tooltipPanFrame: number | null = null;

	let unmappedCount = $derived(restaurants.filter(isUnmappedRestaurant).length);
	let mappedRestaurants = $derived(restaurants.filter((r) => !isUnmappedRestaurant(r)));
	let showMapLoading = $derived(
		(mapExpanded || mapInitializationStarted) && !mapInitialized && !mapLoadError
	);

	$effect(() => {
		const target = appState.mapTarget;
		if (target && leafletMap && (mapExpanded || !mobileViewportQuery?.matches)) {
			appState.mapTarget = null;
			if (target.lat != null && target.lng != null) {
				focusOnRestaurant(target.slug, target.lat, target.lng);
			}
		}
	});

	// Bumped per selection so a stale, slow-firing moveend callback from a previous focus
	// can bail out instead of spiderfying the wrong (now off-screen) cluster.
	let focusToken = 0;
	let pendingFocus: { slug: string; lat: number; lng: number } | null = null;

	// Center + zoom all the way in on a selected restaurant, then guarantee its individual pin
	// is visible — spiderfying its cluster when near-duplicate coordinates keep it grouped even
	// at max zoom — and highlight it. The reveal is driven here rather than relying on an
	// incidental mouse move or cluster animation, so the pin + tooltip appear on the first
	// click from the list/search whether or not the restaurant was part of a cluster.
	function focusOnRestaurant(slug: string, lat: number, lng: number) {
		if (!leafletMap) return;
		if (addingMarkerBatch) {
			focusToken += 1;
			pendingFocus = { slug, lat, lng };
			return;
		}
		pendingFocus = null;
		const token = ++focusToken;
		const marker = markers.get(slug);
		const view = focusView(lat, lng);
		selectionMoveInFlight = true;
		if (!marker || !clusterGroupRef) {
			leafletMap.setView(view.center, view.zoom, { animate: !reduceMotion() });
			return;
		}

		// Reveal + highlight once the view settles. A large zoom jump fires no cluster
		// 'animationend', and a spiderfy() issued before markercluster finishes re-clustering
		// is silently dropped — so poll: re-issue spiderfy() until the marker is individually
		// visible (lone, or fanned out of its cluster), then highlight it (pin + tooltip).
		let tries = 0;
		const reveal = () => {
			if (token !== focusToken) return;
			const parent = clusterGroupRef.getVisibleParent(marker);
			if (parent === marker || clusterGroupRef._spiderfied) {
				applyHighlight();
				return;
			}
			if (parent && typeof parent.spiderfy === 'function') parent.spiderfy();
			if (++tries < 15) setTimeout(reveal, 80);
			else applyHighlight();
		};
		// Register before setView: a large zoom jump fires 'moveend' synchronously inside
		// setView, so a listener attached afterward would miss it.
		leafletMap.once('moveend', () => setTimeout(reveal, 0));
		leafletMap.setView(view.center, view.zoom, { animate: !reduceMotion() });
	}

	// Highlight the hovered (preferred) or selected restaurant's pin. This is the
	// single source of truth shared with the list via appState — both list-hover
	// and pin-hover write the same slug, and this one effect drives the visual.
	$effect(() => {
		// Read both so the effect re-runs whenever either changes.
		void appState.hoveredRestaurantSlug;
		void appState.selectedRestaurantSlug;
		applyHighlight();
	});

	let clusterGroupRef: any = null;
	let addingMarkerBatch = false;
	const pendingMapDisposals = new Map<any, any>();
	let L: any = null;
	let dotIcon: any = null;

	// Hover/highlight bookkeeping — imperative handles, intentionally NOT $state
	// (mutating them must not re-trigger the highlight effect).
	let hoverTimer: ReturnType<typeof setTimeout> | null = null;
	let clusterHoverTimer: ReturnType<typeof setTimeout> | null = null;
	let appliedSlug: string | null = null;

	let locationMarker: any = null;

	function syncScrollWheelZoom() {
		if (!leafletMap) return;
		const isMobileViewport = mobileViewportQuery?.matches ?? window.innerWidth <= 1023;
		if (isMobileViewport) leafletMap.scrollWheelZoom.disable();
		else leafletMap.scrollWheelZoom.enable();
	}

	function disposeMap() {
		pendingFocus = null;
		if (boundsEmitTimer) clearTimeout(boundsEmitTimer);
		boundsEmitTimer = null;
		selectionMoveInFlight = false;
		boundsAfterSelectionMove = false;
		if (locationMarker && leafletMap) leafletMap.removeLayer(locationMarker);
		locationMarker = null;
		// markercluster does not cancel its internal chunk timer on removal.
		if (addingMarkerBatch && clusterGroupRef) pendingMapDisposals.set(clusterGroupRef, leafletMap);
		else leafletMap?.remove();
		addingMarkerBatch = false;
		leafletMap = undefined;
		clusterGroupRef = null;
		L = null;
		dotIcon = null;
		markers.clear();
	}

	async function initMap() {
		if (mapInitializationStarted || mapInitialized || !mapContainer) return;
		const generation = ++mapInitializationGeneration;
		mapInitializationStarted = true;
		mapLoadError = false;

		try {
			const leafletModule = await import('leaflet');
			L = leafletModule.default || leafletModule;
			await import('leaflet/dist/leaflet.css');
			await import('leaflet.markercluster');
			await import('leaflet.markercluster/dist/MarkerCluster.css');
			await import('leaflet.markercluster/dist/MarkerCluster.Default.css');
			if (destroyed || generation !== mapInitializationGeneration) return;

			// Restaurant pins and clusters stay pointer/touch targets. Putting hundreds
			// of them in the tab order buries the list behind unnamed "2"/"27" buttons.
			// Keyboard users browse via the list; the map container itself remains a
			// single arrow-key pan stop.
			L.Marker?.mergeOptions?.({ keyboard: false });
			L.MarkerCluster?.mergeOptions?.({ keyboard: false });

			// One combined marker carrying both a resting dot and an (initially hidden)
			// red pin. The highlight toggles an `is-active` class on the element rather
			// than swapping icons, so the dot->pin CSS transition fires cleanly.
			dotIcon = L.divIcon({
				className: 'rec-marker',
				html:
					'<span class="rec-dot"></span>' +
					'<svg class="rec-pin" viewBox="0 0 30 42" xmlns="http://www.w3.org/2000/svg" aria-hidden="true">' +
					'<path d="M15 1C7.8 1 2 6.8 2 14c0 9.4 13 26 13 26s13-16.6 13-26C28 6.8 22.2 1 15 1z" fill="#ff4500" stroke="#fffcf8" stroke-width="2"/>' +
					'<circle cx="15" cy="14" r="5" fill="#fffcf8"/></svg>',
				iconSize: [30, 42],
				iconAnchor: [15, 40],
				tooltipAnchor: [0, -42]
			});

			leafletMap = L.map(mapContainer).setView([33.7, -117.8], 10);
			syncScrollWheelZoom();

			L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png', {
				attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap contributors</a>',
				maxZoom: 19
			}).addTo(leafletMap);

			leafletMap.on('click', () => {
				appState.selectedRestaurantSlug = null;
			});
			leafletMap.on('moveend', handleMoveEnd);

			updateMarkers();
			mapInitialized = true;

			postInitInvalidateTimer = setTimeout(() => {
				postInitInvalidateTimer = null;
				if (!destroyed) leafletMap?.invalidateSize();
			}, 100);
		} catch {
			if (destroyed || generation !== mapInitializationGeneration) return;
			disposeMap();
			mapInitializationStarted = false;
			mapLoadError = true;
		}
	}

	onMount(() => {
		if (!mapContainer) return;
		mobileViewportQuery = window.matchMedia('(max-width: 1023px)');
		const handleViewportChange = () => syncScrollWheelZoom();
		mobileViewportQuery.addEventListener('change', handleViewportChange);
		let observer: IntersectionObserver | null = null;

		// Defer the Leaflet imports until the map approaches either viewport.
		{
			observer = new IntersectionObserver(
				(entries) => {
					if (entries[0].isIntersecting) {
						void initMap();
						observer?.disconnect();
					}
				},
				{ rootMargin: '100px' }
			);
			observer.observe(mapContainer);
		}

		return () => {
			destroyed = true;
			mapInitializationGeneration += 1;
			observer?.disconnect();
			mobileViewportQuery?.removeEventListener('change', handleViewportChange);
			mobileViewportQuery = null;
			if (hoverTimer) clearTimeout(hoverTimer);
			if (clusterHoverTimer) clearTimeout(clusterHoverTimer);
			if (postInitInvalidateTimer) clearTimeout(postInitInvalidateTimer);
			if (tooltipPanFrame !== null) cancelAnimationFrame(tooltipPanFrame);
			hoverTimer = null;
			clusterHoverTimer = null;
			postInitInvalidateTimer = null;
			focusToken += 1;
			disposeMap();
		};
	});

	function ensureClusterGroup() {
		if (!leafletMap || !L) return null;
		if (clusterGroupRef) return clusterGroupRef;

		const generation = mapInitializationGeneration;
		const group = L.markerClusterGroup({
			maxClusterRadius: 40,
			spiderfyOnMaxZoom: true,
			showCoverageOnHover: false,
			chunkedLoading: true,
			chunkProgress: (processed: number, total: number) => {
				if (processed === total && pendingMapDisposals.has(group)) {
					const map = pendingMapDisposals.get(group);
					pendingMapDisposals.delete(group);
					// The callback precedes the plugin's final render: dispose afterward.
					queueMicrotask(() => map?.remove());
					return;
				}
				if (processed === total && !destroyed && generation === mapInitializationGeneration) {
					addingMarkerBatch = false;
					// removeLayer cannot remove a marker still waiting in a chunk.
					// Wait for the plugin's final render, then reconcile the latest filters.
					queueMicrotask(() => {
						if (destroyed || generation !== mapInitializationGeneration) return;
						untrack(() => {
							syncMarkers();
							if (pendingFocus && pendingFocus.slug === appState.selectedRestaurantSlug) {
								const { slug, lat, lng } = pendingFocus;
								focusOnRestaurant(slug, lat, lng);
							}
						});
					});
				}
			}
		});
		clusterGroupRef = group;

		clusterGroupRef.on('clustermouseover', (e: any) => {
			if (clusterHoverTimer) clearTimeout(clusterHoverTimer);
			const cluster = e.layer;
			clusterHoverTimer = setTimeout(() => {
				const childRestaurants = (cluster.getAllChildMarkers() as any[])
					.map((m) => m.restaurant as Restaurant)
					.filter(Boolean)
					.sort((a, b) => b.aggregate_score - a.aggregate_score);
				cluster
					.bindTooltip(clusterTooltipHtml(childRestaurants), {
						permanent: true,
						direction: 'auto',
						className: 'rec-tooltip rec-tooltip--cluster',
						opacity: 1
					})
					.openTooltip();
				panTooltipIntoView(cluster.getTooltip());
				clusterHoverTimer = null;
			}, 150);
		});
		clusterGroupRef.on('clustermouseout', (e: any) => {
			if (clusterHoverTimer) {
				clearTimeout(clusterHoverTimer);
				clusterHoverTimer = null;
			}
			e.layer.unbindTooltip();
		});

		clusterGroupRef.on('clusterclick', () => {
			appState.selectedRestaurantSlug = null;
		});

		clusterGroupRef.on('animationend', () => applyHighlight());

		leafletMap.addLayer(clusterGroupRef);
		return clusterGroupRef;
	}

	function createMarker(r: Restaurant) {
		const marker = L.marker([r.lat, r.lng], {
			icon: dotIcon,
			keyboard: false,
			title: r.name,
			riseOnHover: true
		});

		marker.on('click', (e: any) => {
			L.DomEvent.stopPropagation(e);
			const current = (marker as any).restaurant as Restaurant;
			if (appState.selectedRestaurantSlug === current.slug) {
				appState.selectedRestaurantSlug = null;
			} else {
				const bounds = phoneMap ? readBounds() : null;
				onPinSelect?.(current.slug);
				appState.selectedRestaurantSlug = current.slug;
				if (bounds && !restaurantsInBounds([current], bounds).length && current.lat != null && current.lng != null) {
					appState.mapTarget = { slug: current.slug, lat: current.lat, lng: current.lng };
				}
				appState.listScrollTarget = current.slug;
			}
		});

		marker.on('mouseover', () => {
			if (hoverTimer) clearTimeout(hoverTimer);
			hoverTimer = setTimeout(() => {
				appState.hoveredRestaurantSlug = ((marker as any).restaurant as Restaurant).slug;
				hoverTimer = null;
			}, 150);
		});
		marker.on('mouseout', () => {
			if (hoverTimer) {
				clearTimeout(hoverTimer);
				hoverTimer = null;
			}
			const slug = ((marker as any).restaurant as Restaurant).slug;
			if (appState.hoveredRestaurantSlug === slug) {
				appState.hoveredRestaurantSlug = null;
			}
		});

		marker.on('focus', () => {
			appState.hoveredRestaurantSlug = ((marker as any).restaurant as Restaurant).slug;
		});
		marker.on('blur', () => {
			const slug = ((marker as any).restaurant as Restaurant).slug;
			if (appState.hoveredRestaurantSlug === slug) {
				appState.hoveredRestaurantSlug = null;
			}
		});

		(marker as any).restaurant = r;
		return marker;
	}

	function syncMarkers() {
		if (!leafletMap || !L || !dotIcon || addingMarkerBatch) return;

		const group = ensureClusterGroup();
		if (!group) return;

		const nextSlugs = new Set(mappedRestaurants.map((r) => r.slug));
		if (pendingFocus && !nextSlugs.has(pendingFocus.slug)) pendingFocus = null;

		for (const [slug, marker] of [...markers.entries()]) {
			if (!nextSlugs.has(slug)) {
				group.removeLayer(marker);
				markers.delete(slug);
				if (appliedSlug === slug) appliedSlug = null;
			}
		}

		const additions: any[] = [];
		for (const r of mappedRestaurants) {
			const existing = markers.get(r.slug);
			if (existing) {
				(existing as any).restaurant = r;
				continue;
			}
			const marker = createMarker(r);
			markers.set(r.slug, marker);
			additions.push(marker);
		}
		if (additions.length) {
			addingMarkerBatch = true;
			group.addLayers(additions);
		}

		applyHighlight();
	}

	function updateMarkers() {
		syncMarkers();
	}

	let phoneViewReady = false;

	// A cold/opened mobile dialog needs bounds calculated after its full-size layout.
	// Explicit list/search focus takes precedence over fitting the whole population.
	$effect(() => {
		const expanded = mapExpanded;
		if (!mapInitialized || !leafletMap || (!expanded && mobileViewportQuery?.matches)) return;
		let secondFrame: number | null = null;
		const firstFrame = requestAnimationFrame(() => {
			secondFrame = requestAnimationFrame(() => {
				if (destroyed || !leafletMap) return;
				leafletMap.invalidateSize({ animate: false });
				untrack(() => {
					const focused = appState.mapTarget ?? mappedRestaurants.find(
						(r) => r.slug === appState.selectedRestaurantSlug
					);
					if (expanded && phoneViewReady && !appState.mapTarget) {
						applyHighlight();
					} else if (focused?.lat != null && focused.lng != null) {
						focusOnRestaurant(focused.slug, focused.lat, focused.lng);
					} else if (mappedRestaurants.length && (expanded || !mobileViewportQuery?.matches)) {
						const corners = fitCorners(coordsForFitBounds(mappedRestaurants));
						if (corners) leafletMap.fitBounds(L.latLngBounds(corners),
							{ ...fitPadding(), maxZoom: 14, animate: false });
					}
					if (expanded) {
						phoneViewReady = true;
						scheduleBoundsEmit();
					} else if (!mobileViewportQuery?.matches) phoneViewReady = false;
				});
			});
		});
		return () => {
			cancelAnimationFrame(firstFrame);
			if (secondFrame !== null) cancelAnimationFrame(secondFrame);
		};
	});

	// Leaflet Tooltip has no Popup autoPan option: measure its actual overflow.
	// `forSelection`: the label belongs to the selected restaurant, so a pan counts as a move
	// made for the selection (the list then keeps that restaurant's open row in view).
	function panTooltipIntoView(tooltip: any, forSelection = false) {
		if (tooltipPanFrame !== null) cancelAnimationFrame(tooltipPanFrame);
		tooltipPanFrame = requestAnimationFrame(() => {
			tooltipPanFrame = null;
			const element = tooltip?.getElement();
			if (destroyed || !leafletMap || !mapContainer || !element?.isConnected) return;
			const viewport = mapContainer.getBoundingClientRect();
			// Under the phone list sheet only the band between the chips and the sheet is visible.
			const top = viewport.top + (insets?.top ?? 0);
			const bottom = viewport.bottom - (insets?.bottom ?? 0);
			const gutter = 12;
			element.style.maxWidth = `${Math.max(0, viewport.width - gutter * 2)}px`;
			const tip = element.getBoundingClientRect();
			// Keep the pin in view with its label: a pin tapped low on the map ends up under the
			// sheet once the sheet lifts to show its row.
			const pin = tooltip?._source?.getElement?.()?.getBoundingClientRect();
			const tipTop = Math.min(tip.top, pin?.top ?? tip.top);
			const tipBottom = Math.max(tip.bottom, pin?.bottom ?? tip.bottom);
			const dx = Math.max(0, tip.right - viewport.right + gutter) + Math.min(0, tip.left - viewport.left - gutter);
			const dy = Math.max(0, tipBottom - bottom + gutter) + Math.min(0, tipTop - top - gutter);
			if (!dx && !dy) return;
			if (forSelection) selectionMoveInFlight = true;
			leafletMap.panBy([dx, dy], { animate: !reduceMotion() });
		});
	}

	// Re-render markers when filtered restaurants change. Debounce so typing
	// search does not rebuild markercluster on every keystroke.
	$effect(() => {
		void mappedRestaurants;
		if (!(leafletMap && L)) return;
		return scheduleDebounced(() => {
			untrack(() => syncMarkers());
		}, SEARCH_DEBOUNCE_MS);
	});

	// Fit map bounds when fitBoundsTarget is set
	$effect(() => {
		const targets = appState.fitBoundsTarget;
		if (targets && leafletMap && L) {
			const mapped = targets.filter((r) => r.lat !== null && r.lng !== null);
			const corners = fitCorners(mapped.map((r) => ({ lat: r.lat as number, lng: r.lng as number })));
			if (corners) {
				leafletMap.fitBounds(L.latLngBounds(corners), { ...fitPadding(), maxZoom: 14, animate: !reduceMotion() });
			}
			appState.fitBoundsTarget = null;
		}
	});

	// Invalidate map size when the pane actually resizes (hover widen / mobile sheet).
	$effect(() => {
		if (!mapContainer || !leafletMap) return;

		const mapPane = mapContainer.closest('.map-pane');
		let rafId: number | null = null;

		const invalidate = () => {
			if (mapContainer?.clientWidth && mapContainer.clientHeight) leafletMap.invalidateSize({ animate: false });
		};

		const scheduleInvalidate = () => {
			if (rafId !== null) return;
			rafId = requestAnimationFrame(() => {
				rafId = null;
				invalidate();
			});
		};

		const onTransitionEnd = (e: TransitionEvent) => {
			if (e.propertyName === 'flex-basis') invalidate();
		};

		const ro = new ResizeObserver(scheduleInvalidate);
		ro.observe(mapContainer);
		mapPane?.addEventListener('transitionend', onTransitionEnd as EventListener);

		return () => {
			ro.disconnect();
			mapPane?.removeEventListener('transitionend', onTransitionEnd as EventListener);
			if (rafId !== null) cancelAnimationFrame(rafId);
		};
	});

	$effect(() => {
		const location = appState.userLocation;
		if (!mapInitialized || !leafletMap || !L) return;
		if (locationMarker) leafletMap.removeLayer(locationMarker);
		locationMarker = location ? L.circleMarker([location.lat, location.lng], {
			radius: 8, fillColor: '#4285f4', fillOpacity: 1, color: '#fff', weight: 2.5
		}).addTo(leafletMap) : null;
	});

	export function zoomBy(amount: 1 | -1) {
		leafletMap?.setZoom(leafletMap.getZoom() + amount, { animate: !reduceMotion() });
	}

	export async function jumpToCurrentLocation() {
		if (!await requestUserLocation() || destroyed || !leafletMap) return;
		const location = appState.userLocation;
		if (location) leafletMap.setView([location.lat, location.lng], 14, { animate: !reduceMotion() });
	}

	function escapeHtml(value: string): string {
		return value
			.replace(/&/g, '&amp;')
			.replace(/</g, '&lt;')
			.replace(/>/g, '&gt;')
			.replace(/"/g, '&quot;')
			.replace(/'/g, '&#39;');
	}

	function tooltipHtml(r: Restaurant): string {
		return `<div class="rec-tip-inner"><strong>${escapeHtml(r.name)}</strong>${
			r.cuisine ? `<span class="rec-tip-cuisine">${escapeHtml(r.cuisine)}</span>` : ''
		}<span class="rec-tip-score">${r.aggregate_score} points</span></div>`;
	}

	function clusterTooltipHtml(restaurants: Restaurant[]): string {
		const CAP = 8;
		const shown = restaurants.slice(0, CAP);
		const extra = restaurants.length - shown.length;
		const items = shown
			.map(
				(r) =>
					`<li><span class="rec-clist-name">${escapeHtml(r.name)}</span><span class="rec-clist-score">${r.aggregate_score}</span></li>`
			)
			.join('');
		return `<div class="rec-clist"><ul>${items}</ul>${
			extra > 0 ? `<div class="rec-clist-more">+${extra} more</div>` : ''
		}</div>`;
	}

	// Reconcile the on-map highlight with the current hovered/selected slug.
	// Idempotent and safe to call from the effect, from updateMarkers, and from
	// cluster 'animationend' (so a pin that un-clusters into view lights up).
	function applyHighlight() {
		if (!clusterGroupRef) return;
		const active = appState.hoveredRestaurantSlug ?? appState.selectedRestaurantSlug;

		// Revert the previously highlighted marker if it is no longer active.
		if (appliedSlug && appliedSlug !== active) {
			const prev = markers.get(appliedSlug);
			if (prev) {
				prev.setZIndexOffset(0);
				prev.unbindTooltip();
				prev.getElement()?.classList.remove('is-active');
			}
			appliedSlug = null;
		}

		if (!active) return;
		if (appliedSlug === active) {
			if (phoneMap) markers.get(active)?.unbindTooltip();
			else if (markers.get(active)?.getTooltip() == null) appliedSlug = null;
			if (appliedSlug) return;
		}

		const next = markers.get(active);
		if (!next) return;
		// Only highlight a marker that is individually on the map. If it is inside a
		// collapsed cluster, no-op now; 'animationend' retries when the cluster opens.
		if (clusterGroupRef.getVisibleParent(next) !== next) return;

		const r = (next as any).restaurant as Restaurant;
		next.setZIndexOffset(1000);
		next.getElement()?.classList.add('is-active');
		appliedSlug = active;
		if (phoneMap) return;
		next
			.bindTooltip(tooltipHtml(r), {
				permanent: true,
				direction: 'auto',
				className: 'rec-tooltip',
				opacity: 1
			})
			.openTooltip();
		panTooltipIntoView(next.getTooltip(), active === appState.selectedRestaurantSlug);
	}
</script>

<div class="map-panel" class:phone-map={phoneMap !== undefined}
	style:--map-base-height={phoneMap ? `${phoneMap.height}px` : undefined}
	style:--map-base-width={phoneMap ? `${Math.ceil(phoneMap.width / phoneMap.minScale)}px` : undefined}
	style:--map-scale={phoneMap?.scale}
	style:--active-area-width={phoneMap ? `${phoneMap.width * phoneMap.scale}px` : undefined}
>
	<div
		class="map-container"
		bind:this={mapContainer}
		role="application"
		aria-label="Map of restaurants in Orange County"
		aria-hidden={!mapInitialized}
		aria-busy={showMapLoading ? 'true' : undefined}
	></div>
	{#if mapLoadError}
		<div class="map-load-error" role="alert">
			<span>Map couldn’t load.</span>
			<button class="map-load-retry" type="button" onclick={() => window.location.reload()}>Reload page</button>
		</div>
	{:else if showMapLoading}
		<div class="map-loading" role="status">Loading map…</div>
	{/if}

	{#if phoneMap && phoneMap.scale < 0.995}
		<div class="area-fade" aria-hidden="true"></div>
	{/if}
	{#if mapInitialized && phoneMap}
		<a class="phone-attribution" href="https://www.openstreetmap.org/copyright" title="OpenStreetMap map data attribution">© OpenStreetMap contributors</a>
	{/if}
	{#if mapInitialized && !phoneMap}
		<button
			class="locate-me-btn"
			class:is-locating={appState.locating}
			onclick={jumpToCurrentLocation}
			title={appState.locating ? 'Getting your location…' : 'Jump to my location'}
			aria-label="Jump to my current location"
			disabled={appState.locating}
		>
			{#if appState.locating}
				<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" aria-hidden="true" class="spinner">
					<path d="M12 2a10 10 0 1 0 10 10"/>
				</svg>
			{:else}
				<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
					<circle cx="12" cy="12" r="3"/>
					<path d="M12 2v3M12 19v3M2 12h3M19 12h3"/>
				</svg>
			{/if}
		</button>
	{/if}
	{#if mapInitialized && appState.locationError}
		<div class="location-error" role="alert">{appState.locationError}</div>
	{/if}

	{#if appState.showUnmapped && unmappedCount > 0}
		<p class="unmapped-status" role="status">
			{unmappedCount === 1
				? '1 restaurant in the list isn’t on the map'
				: `${unmappedCount} restaurants in the list aren’t on the map`}
		</p>
	{/if}
</div>

<style>
	.map-panel {
		display: flex;
		flex-direction: column;
		height: 100%;
		min-height: 0;
		position: relative;
		overflow: hidden;
	}

	.map-container {
		flex: 1 1 auto;
		min-height: 0;
		border-radius: 8px;
		overflow: hidden;
	}

	.phone-map .map-container {
		position: absolute;
		top: 0;
		left: 50%;
		width: var(--map-base-width);
		height: var(--map-base-height);
		transform-origin: 50% 0;
		transform: translateX(-50%) scale(var(--map-scale));
		border-radius: 0;
	}
	.phone-map :global(.leaflet-control-container) { display: none; }
	.phone-map :global(.rec-tooltip) { display: none; }
	.area-fade {
		position: absolute;
		inset: 0 auto 0 50%;
		width: var(--active-area-width);
		transform: translateX(-50%);
		box-shadow: 0 0 0 1600px rgb(250 245 231 / 48%);
		filter: blur(8px);
		pointer-events: none;
	}
	.phone-attribution {
		position: absolute;
		right: 0;
		bottom: 0;
		padding: 3px 8px;
		background: #fffcf8;
		color: #4b3b30;
		font-size: 0.75rem;
		text-decoration: none;
		transition: background 160ms;
	}
	.phone-attribution:hover { background: #f4ebe0; text-decoration: underline; }
	.phone-attribution:active { background: #eadbca; }
	@media (prefers-reduced-motion: reduce) {
		.phone-attribution { transition: none; }
	}

	.map-loading,
	.map-load-error {
		position: absolute;
		inset: 0;
		z-index: 450;
		display: flex;
		align-items: center;
		justify-content: center;
		border-radius: 8px;
		background: #f0ebe3;
		color: #5d4e37;
		font-size: 0.9rem;
		font-weight: 500;
		pointer-events: none;
	}

	.map-load-error {
		flex-direction: column;
		gap: 0.75rem;
	}

	.map-load-retry {
		padding: 0.5rem 0.75rem;
		border: 1px solid #d6c8ba;
		border-radius: 6px;
		background: #fffcf8;
		color: #5d4e37;
		font: inherit;
		cursor: pointer;
		pointer-events: auto;
	}

	.map-load-retry:hover {
		background: #fff0eb;
	}

	.map-load-retry:focus-visible {
		outline: 2px solid #ff4500;
		outline-offset: 2px;
	}

	.unmapped-status {
		position: absolute;
		bottom: 28px;
		left: 64px;
		right: auto;
		max-width: calc(100% - 76px);
		z-index: 500;
		margin: 0;
		padding: 0.4rem 0.65rem;
		border-radius: 6px;
		background: rgba(255, 252, 248, 0.94);
		border: 1px solid #e8e0d6;
		box-shadow: 0 1px 5px rgba(0, 0, 0, 0.12);
		color: #5d4e37;
		font-size: 0.78rem;
		font-weight: 500;
		line-height: 1.35;
		pointer-events: none;
	}

	@media (max-width: 1023px) {
		.map-panel {
			min-height: 0;
			overflow: visible;
			width: 100%;
			height: 100%;
		}

		.map-container {
			width: 100%;
			min-height: 0;
			height: 100%;
			flex: 1;
		}

		.unmapped-status {
			display: none;
		}
	}

	/* === Custom markers + hover tooltips ===
	   Leaflet renders these into its own panes, outside this component's DOM,
	   so every selector must be :global to escape Svelte's scoping. */
	:global(.rec-marker) {
		background: transparent;
		border: none;
	}

	/* Resting state: small dot centered on the geo point */
	:global(.rec-dot) {
		position: absolute;
		left: 8px;
		top: 33px;
		width: 14px;
		height: 14px;
		border-radius: 50%;
		background: #ff4500;
		border: 2px solid #fffcf8;
		box-shadow: 0 1px 3px rgba(62, 44, 35, 0.4);
		box-sizing: border-box;
		transition: opacity 0.15s ease, transform 0.15s ease;
	}

	/* Active state: larger red pin whose tip sits on the geo point */
	:global(.rec-pin) {
		position: absolute;
		left: 0;
		top: 0;
		width: 30px;
		height: 42px;
		opacity: 0;
		transform: scale(0.4);
		transform-origin: 15px 40px;
		transition: opacity 0.15s ease, transform 0.15s ease;
		filter: drop-shadow(0 2px 4px rgba(62, 44, 35, 0.4));
		pointer-events: none;
	}

	:global(.rec-marker.is-active .rec-dot) {
		opacity: 0;
		transform: scale(0.3);
	}

	:global(.rec-marker.is-active .rec-pin) {
		opacity: 1;
		transform: scale(1);
	}

	:global(.rec-marker::after) {
		content: '';
		position: absolute;
		left: 15px;
		top: 40px;
		width: 12px;
		height: 12px;
		background: rgba(255, 69, 0, 0.5);
		border-radius: 50%;
		transform: translate(-50%, -50%) scale(0);
		opacity: 0;
		pointer-events: none;
		z-index: -1;
	}

	:global(.rec-marker.is-active::after) {
		animation: pin-pulse 2s cubic-bezier(0.2, 0.8, 0.2, 1) infinite;
	}

	@keyframes pin-pulse {
		0% {
			transform: translate(-50%, -50%) scale(0.8);
			opacity: 1;
		}
		100% {
			transform: translate(-50%, -50%) scale(3.5);
			opacity: 0;
		}
	}

	/* Tooltip box above the pin / cluster (matches the app's cream palette) */
	:global(.rec-tooltip.leaflet-tooltip) {
		background: #fffcf8;
		border: 1px solid #e0d6cc;
		border-radius: 8px;
		box-shadow: 0 2px 10px rgba(62, 44, 35, 0.18);
		color: #3e2c23;
		font-family: 'DM Sans', sans-serif;
		font-size: 0.8rem;
		padding: 6px 10px;
		white-space: normal;
		/* Absolutely positioned boxes shrink to the space left of their anchor, so a pin
		   near the map edge squeezed this to one character per line. Size to content. */
		width: max-content;
		max-width: 240px;
		overflow-wrap: break-word;
		box-sizing: border-box;
	}

	:global(.rec-tooltip.leaflet-tooltip-top::before) {
		border-top-color: #fffcf8;
	}
	:global(.rec-tooltip.leaflet-tooltip-bottom::before) {
		border-bottom-color: #fffcf8;
	}
	:global(.rec-tooltip.leaflet-tooltip-left::before) {
		border-left-color: #fffcf8;
	}
	:global(.rec-tooltip.leaflet-tooltip-right::before) {
		border-right-color: #fffcf8;
	}

	:global(.rec-tip-inner strong) {
		display: block;
		font-weight: 600;
		color: #3e2c23;
	}
	:global(.rec-tip-cuisine) {
		display: block;
		color: #8a7866;
		font-size: 0.78rem;
	}
	:global(.rec-tip-score) {
		display: block;
		color: #c43700;
		font-weight: 600;
		font-size: 0.78rem;
		margin-top: 2px;
	}

	/* Cluster popover list */
	:global(.rec-tooltip--cluster) {
		white-space: normal;
	}
	:global(.rec-clist) {
		min-width: 150px;
	}
	:global(.rec-clist ul) {
		margin: 0;
		padding: 0;
		list-style: none;
	}
	:global(.rec-clist li) {
		display: flex;
		justify-content: space-between;
		align-items: center;
		gap: 14px;
		padding: 2px 0;
		font-size: 0.78rem;
	}
	:global(.rec-clist-name) {
		color: #3e2c23;
	}
	:global(.rec-clist-score) {
		color: #c43700;
		font-weight: 600;
	}
	:global(.rec-clist-more) {
		margin-top: 4px;
		padding-top: 4px;
		border-top: 1px solid #e0d6cc;
		color: #8a7866;
		font-size: 0.72rem;
	}

	@media (prefers-reduced-motion: reduce) {
		:global(.rec-dot),
		:global(.rec-pin) {
			transition: none !important;
		}

		:global(.rec-marker.is-active::after) {
			animation: none;
		}
	}

	.locate-me-btn {
		position: absolute;
		top: 10px;
		right: 10px;
		z-index: 600;
		width: 44px;
		height: 44px;
		min-width: 44px;
		min-height: 44px;
		padding: 0;
		border: 2px solid rgba(0, 0, 0, 0.2);
		border-radius: 6px;
		background: #fffcf8;
		color: #3e2c23;
		cursor: pointer;
		display: flex;
		align-items: center;
		justify-content: center;
		box-shadow: 0 1px 5px rgba(0, 0, 0, 0.15);
		transition: background 0.15s, color 0.15s, border-color 0.15s, right 0.25s ease;
	}

	.locate-me-btn:hover:not(:disabled) {
		background: #fff0eb;
		color: #c43700;
		border-color: rgba(0, 0, 0, 0.3);
	}

	.locate-me-btn:active:not(:disabled) {
		transform: scale(0.96);
	}

	.locate-me-btn:disabled {
		cursor: default;
		opacity: 0.75;
	}

	.spinner {
		animation: spin 0.8s linear infinite;
	}

	@keyframes spin {
		to { transform: rotate(360deg); }
	}

	.location-error {
		position: absolute;
		top: 62px;
		right: 10px;
		z-index: 600;
		transition: right 0.25s ease;
		background: #3e2c23;
		color: #fffcf8;
		font-size: 0.75rem;
		padding: 5px 10px;
		border-radius: 6px;
		white-space: nowrap;
		box-shadow: 0 2px 6px rgba(0, 0, 0, 0.2);
		pointer-events: none;
	}

	@media (max-width: 1023px) {
		.locate-me-btn {
			right: 68px;
		}

		.location-error {
			right: 68px;
			box-sizing: border-box;
			max-width: calc(100% - 80px);
			white-space: normal;
			text-align: center;
		}

		/* Leaflet default zoom hits are 26px (30px with .leaflet-touch). */
		:global(.leaflet-control-zoom a),
		:global(.leaflet-touch .leaflet-control-zoom a) {
			width: 44px;
			min-width: 44px;
			height: 44px;
			min-height: 44px;
			line-height: 44px;
			font-size: 18px;
		}
	}

	@media (prefers-reduced-motion: reduce) {
		.spinner {
			animation: none;
		}

		.locate-me-btn,
		.location-error {
			transition: none;
		}
	}
</style>
