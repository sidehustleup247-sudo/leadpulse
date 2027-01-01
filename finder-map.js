// Exact vanilla JS port of leadpulse-app/components/admin/finder/LeadFinderMap.tsx
// Uses locally vendored MapLibre GL 5.1.0 CSP build (/vendor/maplibre-gl-csp.js + worker + CSS).
// OpenFreeMap Liberty (Google 2024+ Refresh Light & Extreme-Detail Night Mode) + Esri Satellite Hybrid.

const MAPLIBRE_JS_URL = '/vendor/maplibre-gl-csp.js';
const MAPLIBRE_WORKER_URL = '/vendor/maplibre-gl-csp-worker.js';
const MAPLIBRE_CSS_URL = '/vendor/maplibre-gl.css';
const LIBERTY_STYLE_URL = 'https://tiles.openfreemap.org/styles/liberty';
const DEFAULT_CENTER = [-87.6298, 41.8781];
const RADIUS_SOURCE_ID = 'lp-radius-source';
const RADIUS_FILL_ID = 'lp-radius-fill';
const RADIUS_LINE_ID = 'lp-radius-line';

const SATELLITE_HYBRID_STYLE = {
  version: 8,
  sources: {
    'esri-imagery': {
      type: 'raster',
      tiles: ['https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}'],
      tileSize: 256,
      maxzoom: 19,
      attribution: 'Tiles &copy; Esri',
    },
    'esri-transport': {
      type: 'raster',
      tiles: ['https://server.arcgisonline.com/ArcGIS/rest/services/Reference/World_Transportation/MapServer/tile/{z}/{y}/{x}'],
      tileSize: 256,
      maxzoom: 19,
    },
    'esri-labels': {
      type: 'raster',
      tiles: ['https://server.arcgisonline.com/ArcGIS/rest/services/Reference/World_Boundaries_and_Places/MapServer/tile/{z}/{y}/{x}'],
      tileSize: 256,
      maxzoom: 19,
    },
  },
  layers: [
    { id: 'esri-imagery-layer', type: 'raster', source: 'esri-imagery' },
    { id: 'esri-transport-layer', type: 'raster', source: 'esri-transport', paint: { 'raster-opacity': 0.85 } },
    { id: 'esri-labels-layer', type: 'raster', source: 'esri-labels' },
  ],
};

const POI_LAYER_IDS = ['poi_r1', 'poi_r7', 'poi_r20', 'poi_transit', 'airport'];

const state = {
  initialized: false,
  loading: false,
  map: null,
  maplibregl: null,
  mapReady: false,
  markers: [],
  searchMarker: null,
  resizeObserver: null,
  appliedStyleKey: null,
  mapOverride: null, // null = follow app theme
  layerMode: 'street', // 'street' | 'satellite'
  layersOpen: false,
  is3d: false,
  show3dBuildings: true,
  showPois: true,
  showRadius: true,
  radiusKm: 20,
  isFullscreen: false,
  pins: [],
  savedIds: new Set(),
  onSaveProspect: null,
  root: null,
  shell: null,
  canvas: null,
};

function escapePopupHtml(text) {
  return String(text || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function getAppTheme() {
  return document.documentElement.getAttribute('data-theme') === 'dark' ? 'dark' : 'light';
}

function isDarkActive() {
  return (state.mapOverride ?? getAppTheme()) === 'dark';
}

function setPaintSafe(map, layerId, prop, value) {
  if (!map.getLayer(layerId)) return;
  try { map.setPaintProperty(layerId, prop, value); } catch {}
}

function setLayoutSafe(map, layerId, prop, value) {
  if (!map.getLayer(layerId)) return;
  try { map.setLayoutProperty(layerId, prop, value); } catch {}
}

function buildRadiusGeoJson(centerLng, centerLat, radiusKm) {
  const steps = 64;
  const coords = [];
  const latRad = (centerLat * Math.PI) / 180;
  const kmPerDegLat = 110.574;
  const kmPerDegLng = Math.max(10, 111.32 * Math.cos(latRad));
  for (let i = 0; i <= steps; i++) {
    const theta = (i / steps) * Math.PI * 2;
    coords.push([
      centerLng + (Math.cos(theta) * radiusKm) / kmPerDegLng,
      centerLat + (Math.sin(theta) * radiusKm) / kmPerDegLat,
    ]);
  }
  return {
    type: 'FeatureCollection',
    features: [{ type: 'Feature', properties: {}, geometry: { type: 'Polygon', coordinates: [coords] } }],
  };
}

function computeCenterFromPins() {
  const valid = state.pins.filter((p) => typeof p.lat === 'number' && Number.isFinite(p.lat) && typeof p.lng === 'number' && Number.isFinite(p.lng));
  if (valid.length === 0) return DEFAULT_CENTER;
  return [
    valid.reduce((a, p) => a + p.lng, 0) / valid.length,
    valid.reduce((a, p) => a + p.lat, 0) / valid.length,
  ];
}

function syncRadiusOverlay(map) {
  if (!map || !map.isStyleLoaded()) return;
  try {
    const visible = state.showRadius && Number.isFinite(state.radiusKm) && state.radiusKm > 0;
    if (!visible) {
      if (map.getLayer(RADIUS_FILL_ID)) map.setLayoutProperty(RADIUS_FILL_ID, 'visibility', 'none');
      if (map.getLayer(RADIUS_LINE_ID)) map.setLayoutProperty(RADIUS_LINE_ID, 'visibility', 'none');
      return;
    }
    const center = computeCenterFromPins();
    const data = buildRadiusGeoJson(center[0], center[1], state.radiusKm);
    const existing = map.getSource(RADIUS_SOURCE_ID);
    if (existing) existing.setData(data);
    else map.addSource(RADIUS_SOURCE_ID, { type: 'geojson', data });

    const isDark = isDarkActive();
    const fillColor = isDark ? '#DF8A5B' : '#9A4320';
    const lineColor = isDark ? '#F0AD86' : '#9A4320';

    if (!map.getLayer(RADIUS_FILL_ID)) {
      map.addLayer({ id: RADIUS_FILL_ID, type: 'fill', source: RADIUS_SOURCE_ID, paint: { 'fill-color': fillColor, 'fill-opacity': 0.08 } });
    } else {
      map.setPaintProperty(RADIUS_FILL_ID, 'fill-color', fillColor);
      map.setLayoutProperty(RADIUS_FILL_ID, 'visibility', 'visible');
    }
    if (!map.getLayer(RADIUS_LINE_ID)) {
      map.addLayer({
        id: RADIUS_LINE_ID,
        type: 'line',
        source: RADIUS_SOURCE_ID,
        paint: { 'line-color': lineColor, 'line-width': 2, 'line-opacity': 0.65, 'line-dasharray': [4, 3] },
      });
    } else {
      map.setPaintProperty(RADIUS_LINE_ID, 'line-color', lineColor);
      map.setLayoutProperty(RADIUS_LINE_ID, 'visibility', 'visible');
    }
  } catch {}
}

// Exact port of applyExtremeDetailLibertyPalette from leadpulse-app/components/admin/finder/LeadFinderMap.tsx
function applyExtremeDetailLibertyPalette(map, isDark, show3d, showPois) {
  if (!map || !map.getStyle()?.layers) return;
  setLayoutSafe(map, 'building-3d', 'visibility', show3d ? 'visible' : 'none');
  for (const id of POI_LAYER_IDS) setLayoutSafe(map, id, 'visibility', showPois ? 'visible' : 'none');

  const pathWidthExpr = ['interpolate', ['exponential', 1.2], ['zoom'], 14, 0.85, 17, 1.85, 20, 3.0];
  const minorWidthExpr = ['interpolate', ['exponential', 1.2], ['zoom'], 13.5, 0, 14, 2.5, 17, 9, 20, 18];
  const majorWidthExpr = ['interpolate', ['exponential', 1.2], ['zoom'], 5, 0, 7, 1, 15, 7.5, 18, 17, 20, 27];
  const majorCasingWidthExpr = ['interpolate', ['exponential', 1.2], ['zoom'], 5, 0.4, 7, 2, 15, 9.5, 18, 19.5, 20, 30];

  setPaintSafe(map, 'road_area_pattern', 'fill-opacity', 0);

  if (!isDark) {
    setPaintSafe(map, 'natural_earth', 'raster-opacity', ['interpolate', ['exponential', 1.5], ['zoom'], 0, 0.35, 6, 0.08]);
    setPaintSafe(map, 'background', 'background-color', '#edf1f4');
    setPaintSafe(map, 'landuse_residential', 'fill-color', '#eaedf1');
    setPaintSafe(map, 'landuse_hospital', 'fill-color', '#f8e2e4');
    setPaintSafe(map, 'landuse_school', 'fill-color', '#f5eedc');
    setPaintSafe(map, 'landcover_sand', 'fill-color', '#f4ebd0');
    setPaintSafe(map, 'landcover_ice', 'fill-color', '#e4eff5');
    setPaintSafe(map, 'landcover_wetland', 'fill-opacity', 0.35);
    setPaintSafe(map, 'aeroway_fill', 'fill-color', '#dfe4ea');
    setPaintSafe(map, 'aeroway_runway', 'line-color', '#cfd6de');
    setPaintSafe(map, 'aeroway_taxiway', 'line-color', '#d5dce4');

    setPaintSafe(map, 'park', 'fill-color', '#b9f0cf');
    setPaintSafe(map, 'park', 'fill-opacity', 1);
    setPaintSafe(map, 'park', 'fill-outline-color', '#78c99d');
    setPaintSafe(map, 'park_outline', 'line-color', '#73c497');
    setPaintSafe(map, 'park_outline', 'line-width', 1.1);
    setPaintSafe(map, 'park_outline', 'line-dasharray', [1, 0]);
    setPaintSafe(map, 'landcover_grass', 'fill-color', '#c3f2d5');
    setPaintSafe(map, 'landcover_grass', 'fill-opacity', 0.72);
    setPaintSafe(map, 'landcover_wood', 'fill-color', '#a9e6c1');
    setPaintSafe(map, 'landcover_wood', 'fill-opacity', 0.65);
    setPaintSafe(map, 'landuse_pitch', 'fill-color', '#a5e5be');
    setPaintSafe(map, 'landuse_track', 'fill-color', '#d8eadf');
    setPaintSafe(map, 'landuse_cemetery', 'fill-color', '#c8ebd5');

    setPaintSafe(map, 'water', 'fill-color', '#8fd0f7');
    setPaintSafe(map, 'waterway_river', 'line-color', '#7fc7f4');
    setPaintSafe(map, 'waterway_other', 'line-color', '#84cbf5');
    setPaintSafe(map, 'waterway_tunnel', 'line-color', '#a8dcf9');

    setPaintSafe(map, 'building', 'fill-color', '#dfe5ec');
    setPaintSafe(map, 'building', 'fill-outline-color', '#cdd5de');
    setPaintSafe(map, 'building-3d', 'fill-extrusion-color', '#dce3ec');
    setPaintSafe(map, 'building-3d', 'fill-extrusion-opacity', 0.55);
    setPaintSafe(map, 'building-3d', 'fill-extrusion-vertical-gradient', true);

    for (const id of ['road_path_pedestrian', 'bridge_path_pedestrian', 'tunnel_path_pedestrian']) {
      setPaintSafe(map, id, 'line-color', '#ffffff');
      setPaintSafe(map, id, 'line-dasharray', [2, 1.4]);
      setPaintSafe(map, id, 'line-width', pathWidthExpr);
    }
    setPaintSafe(map, 'bridge_path_pedestrian_casing', 'line-color', '#8fc4a5');

    for (const id of [
      'road_major_rail', 'road_transit_rail', 'bridge_major_rail', 'bridge_transit_rail',
      'tunnel_major_rail', 'tunnel_transit_rail', 'road_major_rail_hatching', 'road_transit_rail_hatching',
      'bridge_major_rail_hatching', 'bridge_transit_rail_hatching', 'tunnel_major_rail_hatching', 'tunnel_transit_rail_hatching',
    ]) {
      setPaintSafe(map, id, 'line-color', '#b2bdc9');
    }

    for (const id of ['road_minor', 'road_service_track', 'bridge_street', 'tunnel_minor', 'tunnel_service_track']) {
      setPaintSafe(map, id, 'line-color', ['interpolate', ['linear'], ['zoom'], 14.5, '#ffffff', 16.8, '#b8c2ce']);
      setPaintSafe(map, id, 'line-width', minorWidthExpr);
    }
    for (const id of [
      'road_secondary_tertiary', 'road_trunk_primary', 'bridge_secondary_tertiary',
      'bridge_trunk_primary', 'tunnel_secondary_tertiary', 'tunnel_trunk_primary',
    ]) {
      setPaintSafe(map, id, 'line-color', ['interpolate', ['linear'], ['zoom'], 14.5, '#ffffff', 16.6, '#a2aebc']);
      setPaintSafe(map, id, 'line-width', majorWidthExpr);
    }
    for (const id of ['road_minor_casing', 'road_service_track_casing', 'bridge_street_casing', 'tunnel_street_casing']) {
      setPaintSafe(map, id, 'line-color', ['interpolate', ['linear'], ['zoom'], 14.5, '#d4dce4', 16.8, '#8996a5']);
    }
    for (const id of [
      'road_secondary_tertiary_casing', 'road_trunk_primary_casing', 'bridge_secondary_tertiary_casing',
      'bridge_trunk_primary_casing', 'tunnel_secondary_tertiary_casing', 'tunnel_trunk_primary_casing',
    ]) {
      setPaintSafe(map, id, 'line-color', ['interpolate', ['linear'], ['zoom'], 14.5, '#c2cedb', 16.6, '#7e8c9c']);
      setPaintSafe(map, id, 'line-width', majorCasingWidthExpr);
    }
    for (const id of [
      'road_motorway', 'road_motorway_link', 'road_link', 'bridge_motorway',
      'bridge_motorway_link', 'bridge_link', 'tunnel_motorway', 'tunnel_motorway_link', 'tunnel_link',
    ]) {
      setPaintSafe(map, id, 'line-color', '#94b0d6');
    }
    for (const id of [
      'road_motorway_casing', 'road_motorway_link_casing', 'road_link_casing', 'bridge_motorway_casing',
      'bridge_motorway_link_casing', 'bridge_link_casing', 'tunnel_motorway_casing', 'tunnel_motorway_link_casing', 'tunnel_link_casing',
    ]) {
      setPaintSafe(map, id, 'line-color', '#6687b2');
    }
    setPaintSafe(map, 'boundary_2', 'line-color', '#8e9aa8');
    setPaintSafe(map, 'boundary_3', 'line-color', '#aab5c2');
    setPaintSafe(map, 'boundary_disputed', 'line-color', '#8e9aa8');

    for (const id of ['poi_r1', 'poi_r7', 'poi_r20']) {
      setPaintSafe(map, id, 'text-color', [
        'match', ['get', 'class'],
        ['park', 'garden', 'cemetery', 'golf', 'playground', 'pitch'], '#1f6e3d',
        ['museum', 'attraction', 'monument', 'castle', 'theatre', 'cinema', 'artwork', 'gallery'], '#6a3da8',
        ['restaurant', 'cafe', 'bar', 'fast_food', 'bakery', 'ice_cream'], '#a34f14',
        ['hospital', 'clinic', 'doctors', 'dentist', 'pharmacy'], '#a52a2a',
        ['school', 'college', 'university', 'library'], '#3f51b5',
        ['shop', 'grocery', 'supermarket', 'mall', 'clothes'], '#1967a6',
        '#3c4043',
      ]);
      setPaintSafe(map, id, 'text-halo-color', '#ffffff');
      setPaintSafe(map, id, 'text-halo-width', 1.4);
      setLayoutSafe(map, id, 'text-size', 12);
    }
    setPaintSafe(map, 'poi_transit', 'text-color', '#174ea6');
    setPaintSafe(map, 'poi_transit', 'text-halo-color', '#ffffff');
    setPaintSafe(map, 'poi_transit', 'text-halo-width', 1.4);
    setPaintSafe(map, 'airport', 'text-color', '#174ea6');
    setPaintSafe(map, 'airport', 'text-halo-color', '#ffffff');

    for (const id of ['highway-name-major', 'highway-name-minor']) {
      setPaintSafe(map, id, 'text-color', ['interpolate', ['linear'], ['zoom'], 15.2, '#3c4043', 16.4, '#ffffff']);
      setPaintSafe(map, id, 'text-halo-color', ['interpolate', ['linear'], ['zoom'], 15.2, '#ffffff', 16.4, '#667484']);
      setPaintSafe(map, id, 'text-halo-width', 1.35);
      setLayoutSafe(map, id, 'text-size', ['interpolate', ['linear'], ['zoom'], 13, 11.5, 16, 12.5, 19, 14]);
    }
    setPaintSafe(map, 'highway-name-path', 'text-color', '#2d6a45');
    setPaintSafe(map, 'highway-name-path', 'text-halo-color', '#e9fbf0');
    for (const id of ['water_name_point_label', 'water_name_line_label', 'waterway_line_label']) {
      setPaintSafe(map, id, 'text-color', '#145a86');
      setPaintSafe(map, id, 'text-halo-color', '#e3f4fe');
    }
    for (const id of ['label_city', 'label_city_capital', 'label_state', 'label_country_1', 'label_country_2', 'label_country_3']) {
      setPaintSafe(map, id, 'text-color', '#202124');
      setPaintSafe(map, id, 'text-halo-color', '#ffffff');
    }
    for (const id of ['label_town', 'label_village', 'label_other']) {
      setPaintSafe(map, id, 'text-color', '#3c4043');
      setPaintSafe(map, id, 'text-halo-color', '#ffffff');
    }
    return;
  }

  // ===== DARK MODE — 100% IDENTICAL EXTREME DETAIL =====
  setPaintSafe(map, 'natural_earth', 'raster-opacity', 0);
  setPaintSafe(map, 'background', 'background-color', '#181d22');
  setPaintSafe(map, 'landuse_residential', 'fill-color', '#1e242a');
  setPaintSafe(map, 'landuse_hospital', 'fill-color', '#312126');
  setPaintSafe(map, 'landuse_school', 'fill-color', '#2c291f');
  setPaintSafe(map, 'landcover_sand', 'fill-color', '#2b281e');
  setPaintSafe(map, 'landcover_ice', 'fill-color', '#213038');
  setPaintSafe(map, 'landcover_wetland', 'fill-opacity', 0);
  setPaintSafe(map, 'aeroway_fill', 'fill-color', '#232a32');
  setPaintSafe(map, 'aeroway_runway', 'line-color', '#323c47');
  setPaintSafe(map, 'aeroway_taxiway', 'line-color', '#2a333d');

  setPaintSafe(map, 'park', 'fill-color', '#1c3f2f');
  setPaintSafe(map, 'park', 'fill-opacity', 1);
  setPaintSafe(map, 'park', 'fill-outline-color', '#2c6148');
  setPaintSafe(map, 'park_outline', 'line-color', '#2c6148');
  setPaintSafe(map, 'park_outline', 'line-width', 1.1);
  setPaintSafe(map, 'park_outline', 'line-dasharray', [1, 0]);
  setPaintSafe(map, 'landcover_grass', 'fill-color', '#1a382a');
  setPaintSafe(map, 'landcover_grass', 'fill-opacity', 0.85);
  setPaintSafe(map, 'landcover_wood', 'fill-color', '#163125');
  setPaintSafe(map, 'landcover_wood', 'fill-opacity', 0.85);
  setPaintSafe(map, 'landuse_pitch', 'fill-color', '#214d39');
  setPaintSafe(map, 'landuse_track', 'fill-color', '#1e3c2f');
  setPaintSafe(map, 'landuse_cemetery', 'fill-color', '#1b3529');

  setPaintSafe(map, 'water', 'fill-color', '#142c47');
  setPaintSafe(map, 'waterway_river', 'line-color', '#1d3c60');
  setPaintSafe(map, 'waterway_other', 'line-color', '#1b395c');
  setPaintSafe(map, 'waterway_tunnel', 'line-color', '#16304d');

  setPaintSafe(map, 'building', 'fill-color', '#232a32');
  setPaintSafe(map, 'building', 'fill-outline-color', '#1b2128');
  setPaintSafe(map, 'building-3d', 'fill-extrusion-color', '#2b3440');
  setPaintSafe(map, 'building-3d', 'fill-extrusion-opacity', 0.78);
  setPaintSafe(map, 'building-3d', 'fill-extrusion-vertical-gradient', true);

  for (const id of ['road_path_pedestrian', 'bridge_path_pedestrian', 'tunnel_path_pedestrian']) {
    setPaintSafe(map, id, 'line-color', '#415763');
    setPaintSafe(map, id, 'line-dasharray', [2, 1.5]);
    setPaintSafe(map, id, 'line-width', pathWidthExpr);
  }
  setPaintSafe(map, 'bridge_path_pedestrian_casing', 'line-color', '#1c2b24');

  for (const id of [
    'road_major_rail', 'road_transit_rail', 'bridge_major_rail', 'bridge_transit_rail',
    'tunnel_major_rail', 'tunnel_transit_rail', 'road_major_rail_hatching', 'road_transit_rail_hatching',
    'bridge_major_rail_hatching', 'bridge_transit_rail_hatching', 'tunnel_major_rail_hatching', 'tunnel_transit_rail_hatching',
  ]) {
    setPaintSafe(map, id, 'line-color', '#36414e');
  }

  for (const id of ['road_minor', 'road_service_track', 'bridge_street', 'tunnel_minor', 'tunnel_service_track']) {
    setPaintSafe(map, id, 'line-color', ['interpolate', ['linear'], ['zoom'], 14.5, '#2d353e', 16.8, '#39434f']);
    setPaintSafe(map, id, 'line-width', minorWidthExpr);
  }
  for (const id of [
    'road_secondary_tertiary', 'road_trunk_primary', 'bridge_secondary_tertiary',
    'bridge_trunk_primary', 'tunnel_secondary_tertiary', 'tunnel_trunk_primary',
  ]) {
    setPaintSafe(map, id, 'line-color', ['interpolate', ['linear'], ['zoom'], 14.5, '#3b4552', 16.6, '#4b5766']);
    setPaintSafe(map, id, 'line-width', majorWidthExpr);
  }
  for (const id of [
    'road_minor_casing', 'road_service_track_casing', 'bridge_street_casing', 'tunnel_street_casing',
    'road_secondary_tertiary_casing', 'road_trunk_primary_casing', 'bridge_secondary_tertiary_casing',
    'bridge_trunk_primary_casing', 'tunnel_secondary_tertiary_casing', 'tunnel_trunk_primary_casing',
  ]) {
    setPaintSafe(map, id, 'line-color', '#1a2027');
  }
  for (const id of [
    'road_secondary_tertiary_casing', 'road_trunk_primary_casing', 'bridge_secondary_tertiary_casing',
    'bridge_trunk_primary_casing', 'tunnel_secondary_tertiary_casing', 'tunnel_trunk_primary_casing',
  ]) {
    setPaintSafe(map, id, 'line-width', majorCasingWidthExpr);
  }
  for (const id of [
    'road_motorway', 'road_motorway_link', 'road_link', 'bridge_motorway',
    'bridge_motorway_link', 'bridge_link', 'tunnel_motorway', 'tunnel_motorway_link', 'tunnel_link',
  ]) {
    setPaintSafe(map, id, 'line-color', '#476b94');
  }
  for (const id of [
    'road_motorway_casing', 'road_motorway_link_casing', 'road_link_casing', 'bridge_motorway_casing',
    'bridge_motorway_link_casing', 'bridge_link_casing', 'tunnel_motorway_casing', 'tunnel_motorway_link_casing', 'tunnel_link_casing',
  ]) {
    setPaintSafe(map, id, 'line-color', '#24364d');
  }
  setPaintSafe(map, 'boundary_2', 'line-color', '#5a6675');
  setPaintSafe(map, 'boundary_3', 'line-color', '#434d5a');
  setPaintSafe(map, 'boundary_disputed', 'line-color', '#5a6675');

  for (const id of ['poi_r1', 'poi_r7', 'poi_r20']) {
    setPaintSafe(map, id, 'text-color', [
      'match', ['get', 'class'],
      ['park', 'garden', 'cemetery', 'golf', 'playground', 'pitch'], '#7ee0a8',
      ['museum', 'attraction', 'monument', 'castle', 'theatre', 'cinema', 'artwork', 'gallery'], '#c7a6ff',
      ['restaurant', 'cafe', 'bar', 'fast_food', 'bakery', 'ice_cream'], '#ffbd7a',
      ['hospital', 'clinic', 'doctors', 'dentist', 'pharmacy'], '#ff9e9e',
      ['school', 'college', 'university', 'library'], '#a8b9ff',
      ['shop', 'grocery', 'supermarket', 'mall', 'clothes'], '#84c7ff',
      '#d0d8e0',
    ]);
    setPaintSafe(map, id, 'text-halo-color', '#14191f');
    setPaintSafe(map, id, 'text-halo-width', 1.45);
    setLayoutSafe(map, id, 'text-size', 12);
  }
  setPaintSafe(map, 'poi_transit', 'text-color', '#86c5ff');
  setPaintSafe(map, 'poi_transit', 'text-halo-color', '#14191f');
  setPaintSafe(map, 'poi_transit', 'text-halo-width', 1.45);
  setPaintSafe(map, 'airport', 'text-color', '#86c5ff');
  setPaintSafe(map, 'airport', 'text-halo-color', '#14191f');

  for (const id of ['highway-name-major', 'highway-name-minor']) {
    setPaintSafe(map, id, 'text-color', ['interpolate', ['linear'], ['zoom'], 15.2, '#c8d1da', 16.4, '#f1f5f9']);
    setPaintSafe(map, id, 'text-halo-color', '#171c22');
    setPaintSafe(map, id, 'text-halo-width', 1.4);
    setLayoutSafe(map, id, 'text-size', ['interpolate', ['linear'], ['zoom'], 13, 11.5, 16, 12.5, 19, 14]);
  }
  setPaintSafe(map, 'highway-name-path', 'text-color', '#8ad6ac');
  setPaintSafe(map, 'highway-name-path', 'text-halo-color', '#162b21');
  for (const id of ['water_name_point_label', 'water_name_line_label', 'waterway_line_label']) {
    setPaintSafe(map, id, 'text-color', '#7ab8f0');
    setPaintSafe(map, id, 'text-halo-color', '#112236');
  }
  for (const id of ['label_city', 'label_city_capital', 'label_state', 'label_country_1', 'label_country_2', 'label_country_3']) {
    setPaintSafe(map, id, 'text-color', '#f1f5f9');
    setPaintSafe(map, id, 'text-halo-color', '#14191f');
  }
  for (const id of ['label_town', 'label_village', 'label_other']) {
    setPaintSafe(map, id, 'text-color', '#cfd7e0');
    setPaintSafe(map, id, 'text-halo-color', '#151a21');
  }
  setPaintSafe(map, 'road_one_way_arrow', 'icon-opacity', 0.45);
  setPaintSafe(map, 'road_one_way_arrow_opposite', 'icon-opacity', 0.45);
}

function createTeardropPin(color, label, isHot, isSelected) {
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = `lp-map-teardrop${isHot ? ' lp-pin-hot' : ''}${isSelected ? ' lp-pin-selected' : ''}`;
  btn.setAttribute('aria-label', label);
  btn.innerHTML = `<svg width="28" height="36" viewBox="0 0 28 36" fill="none" aria-hidden="true">
    <path d="M14 1.5C7.1 1.5 1.5 7.1 1.5 14C1.5 23.1 14 34.5 14 34.5C14 34.5 26.5 23.1 26.5 14C26.5 7.1 20.9 1.5 14 1.5Z" fill="${color}" stroke="${isSelected ? '#22c55e' : '#ffffff'}" stroke-width="${isSelected ? '3' : '2'}"/>
    <circle cx="14" cy="14" r="5" fill="#ffffff" fill-opacity="0.96"/>
  </svg>`;
  return btn;
}

function loadMapLibreBundle() {
  if (!document.getElementById('lp-maplibre-css')) {
    const link = document.createElement('link');
    link.id = 'lp-maplibre-css';
    link.rel = 'stylesheet';
    link.href = MAPLIBRE_CSS_URL;
    document.head.appendChild(link);
  }
  if (window.maplibregl) return Promise.resolve(window.maplibregl);
  return new Promise((resolve, reject) => {
    let s = document.getElementById('lp-maplibre-js');
    if (s) {
      s.addEventListener('load', () => resolve(window.maplibregl), { once: true });
      s.addEventListener('error', () => reject(new Error('MapLibre script failed to load')), { once: true });
      return;
    }
    s = document.createElement('script');
    s.id = 'lp-maplibre-js';
    s.src = MAPLIBRE_JS_URL;
    s.async = true;
    s.onload = () => resolve(window.maplibregl);
    s.onerror = () => reject(new Error('MapLibre script failed to load'));
    document.head.appendChild(s);
  });
}

function syncToolbarUi() {
  if (!state.shell) return;
  const dark = isDarkActive();
  state.shell.classList.toggle('lp-maplibre-dark', dark);
  state.shell.classList.toggle('lp-maplibre-light', !dark);

  const validCount = state.pins.filter((p) => typeof p.lat === 'number' && typeof p.lng === 'number').length;
  const countEl = state.shell.querySelector('[data-map-count]');
  if (countEl) countEl.textContent = String(validCount);

  const themeGroup = state.shell.querySelector('[data-map-theme-group]');
  if (themeGroup) themeGroup.classList.toggle('hidden', state.layerMode !== 'street');

  const btnLight = state.shell.querySelector('[data-map-theme="light"]');
  const btnDark = state.shell.querySelector('[data-map-theme="dark"]');
  if (btnLight) {
    btnLight.classList.toggle('is-active', !dark);
    btnLight.setAttribute('aria-pressed', String(!dark));
  }
  if (btnDark) {
    btnDark.classList.toggle('is-active', dark);
    btnDark.setAttribute('aria-pressed', String(dark));
  }

  const attrib = state.shell.querySelector('[data-map-attrib]');
  if (attrib) attrib.textContent = state.layerMode === 'satellite' ? 'Imagery © Esri' : '© OpenFreeMap · © OpenStreetMap contributors';

  const thumb = state.shell.querySelector('[data-map-layers-btn]');
  if (thumb) {
    thumb.classList.toggle('lp-map-thumb-sat', state.layerMode === 'street');
    thumb.classList.toggle('lp-map-thumb-street', state.layerMode === 'satellite');
    thumb.setAttribute('aria-expanded', String(state.layersOpen));
  }
  const pop = state.shell.querySelector('[data-map-layers-pop]');
  if (pop) pop.classList.toggle('hidden', !state.layersOpen);

  const chipMap = state.shell.querySelector('[data-map-layer="street"]');
  const chipSat = state.shell.querySelector('[data-map-layer="satellite"]');
  if (chipMap) chipMap.classList.toggle('is-active', state.layerMode === 'street');
  if (chipSat) chipSat.classList.toggle('is-active', state.layerMode === 'satellite');

  const streetOpts = state.shell.querySelector('[data-map-street-opts]');
  if (streetOpts) streetOpts.classList.toggle('hidden', state.layerMode !== 'street');

  const btn3d = state.shell.querySelector('[data-map-3d]');
  if (btn3d) {
    btn3d.classList.toggle('is-active', state.is3d);
    btn3d.setAttribute('aria-pressed', String(state.is3d));
    const lbl = btn3d.querySelector('span');
    if (lbl) lbl.textContent = state.is3d ? '3D' : '2D';
  }
}

function renderMarkers() {
  const map = state.map;
  const maplibregl = state.maplibregl;
  if (!state.mapReady || !map || !maplibregl) return;

  for (const m of state.markers) m.remove();
  state.markers = [];

  const valid = state.pins.filter((p) => typeof p.lat === 'number' && Number.isFinite(p.lat) && typeof p.lng === 'number' && Number.isFinite(p.lng));
  const bounds = new maplibregl.LngLatBounds();

  for (const p of valid) {
    bounds.extend([p.lng, p.lat]);
    const score = Number(p.score ?? p.icpScore ?? 55);
    const isHot = score >= 70;
    const isSaved = state.savedIds.has(p.id) || Boolean(p.promotedContactId);
    const tierColor = isHot ? '#ea4335' : score >= 45 ? '#e37400' : '#1a73e8';

    const pinEl = createTeardropPin(tierColor, `${p.name} (ICP ${score})`, isHot, isSaved);
    const gmapsUrl = `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(`${p.lat},${p.lng}`)}`;

    const safePhone = p.phone && /[0-9+]/.test(p.phone)
      ? `<a href="tel:${escapePopupHtml(p.phone.replace(/[^0-9+]/g, ''))}" class="lp-map-popup-phone">${escapePopupHtml(p.phone)}</a>`
      : '';
    const safeWebsite = p.website && /^https?:\/\//i.test(p.website)
      ? `<a href="${escapePopupHtml(p.website)}" target="_blank" rel="noopener noreferrer" class="lp-map-popup-link">Website ↗</a>`
      : '';
    const tagsList = Array.isArray(p.signalTags) ? p.signalTags : (p.tag ? [p.tag] : []);
    const tagsHtml = tagsList.length > 0
      ? `<div class="lp-map-popup-tags">${tagsList.slice(0, 3).map((t) => `<span class="lp-map-tag">${escapePopupHtml(t)}</span>`).join('')}</div>`
      : '';

    const popupRoot = document.createElement('div');
    popupRoot.className = 'lp-map-popup';
    popupRoot.innerHTML = `
      <div class="lp-map-popup-head">
        <strong>${escapePopupHtml(p.name)}</strong>
        <span class="lp-map-score" style="background:${tierColor}">${score}</span>
      </div>
      ${p.address ? `<div class="lp-map-popup-meta">${escapePopupHtml(p.address)}</div>` : ''}
      ${safePhone ? `<div class="lp-map-popup-meta">${safePhone}</div>` : ''}
      ${tagsHtml}
      <div class="lp-map-popup-actions">
        ${safeWebsite}
        <a href="${gmapsUrl}" target="_blank" rel="noopener noreferrer" class="lp-map-popup-link">Google Maps ↗</a>
      </div>
    `;

    if (state.onSaveProspect) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = `lp-map-select-btn${isSaved ? ' is-selected' : ''}`;
      btn.textContent = isSaved ? '✓ Saved to CRM' : '+ Save to CRM';
      btn.disabled = isSaved;
      btn.addEventListener('click', async () => {
        btn.disabled = true;
        btn.textContent = 'Saving...';
        await state.onSaveProspect(p);
        btn.classList.add('is-selected');
        btn.textContent = '✓ Saved to CRM';
      });
      popupRoot.appendChild(btn);
    }

    const popup = new maplibregl.Popup({ offset: [0, -32], closeButton: true, focusAfterOpen: false }).setDOMContent(popupRoot);
    const marker = new maplibregl.Marker({ element: pinEl, anchor: 'bottom' }).setLngLat([p.lng, p.lat]).setPopup(popup).addTo(map);
    state.markers.push(marker);
  }

  if (valid.length === 1) {
    map.flyTo({ center: [valid[0].lng, valid[0].lat], zoom: 14.5, duration: 500 });
  } else if (valid.length > 1) {
    map.fitBounds(bounds, { padding: 64, maxZoom: 14.5, duration: 500 });
  }
  syncRadiusOverlay(map);
  syncToolbarUi();
}

function updateHud(map) {
  const hud = state.shell?.querySelector('[data-map-hud]');
  if (!hud || !map) return;
  const c = map.getCenter();
  const radiusText = state.showRadius ? ` · ${state.radiusKm} km ring` : '';
  hud.textContent = `${c.lat.toFixed(4)}, ${c.lng.toFixed(4)} · z${map.getZoom().toFixed(1)}${radiusText}`;
}

function buildShell(root) {
  root.innerHTML = `
    <div class="lp-map-shell ${isDarkActive() ? 'lp-maplibre-dark' : 'lp-maplibre-light'}">
      <div class="lp-map-topbar">
        <div class="lp-map-meta-row">
          <span>Showing <strong data-map-count>0</strong> mapped prospects</span>
          <span class="lp-map-dot-sep">·</span>
          <span class="lp-map-legend">
            <span><i class="lp-leg-dot" style="background:#ea4335"></i>ICP 70+</span>
            <span><i class="lp-leg-dot" style="background:#e37400"></i>45–69</span>
            <span><i class="lp-leg-dot" style="background:#1a73e8"></i>&lt;45</span>
          </span>
        </div>
        <div class="lp-map-topbar-right">
          <div class="lp-map-theme-toggle" data-map-theme-group role="group" aria-label="Map theme">
            <button type="button" data-map-theme="light" aria-pressed="true">
              <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="4"/><path d="M12 2v2"/><path d="M12 20v2"/><path d="m4.93 4.93 1.41 1.41"/><path d="m17.66 17.66 1.41 1.41"/><path d="M2 12h2"/><path d="M20 12h2"/><path d="m6.34 17.66-1.41 1.41"/><path d="m19.07 4.93-1.41 1.41"/></svg>
              Light
            </button>
            <button type="button" data-map-theme="dark" aria-pressed="false">
              <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 3a6 6 0 0 0 9 9 9 9 0 1 1-9-9Z"/></svg>
              Dark
            </button>
          </div>
          <span class="lp-map-attrib" data-map-attrib>© OpenFreeMap · © OpenStreetMap contributors</span>
        </div>
      </div>

      <div class="lp-map-stage">
        <div class="lp-map-canvas" data-map-canvas></div>

        <!-- Top-left Jump-to-Location search -->
        <div class="lp-map-search-wrap">
          <form class="lp-map-search-box" data-map-search-form>
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" style="opacity:.65;flex-shrink:0;"><circle cx="11" cy="11" r="8"/><path d="m21 21-4.3-4.3"/></svg>
            <input type="text" data-map-search-input placeholder="Jump to city or street..." aria-label="Jump to location on map" />
            <button type="button" data-map-search-clear class="lp-map-search-clear hidden" aria-label="Clear map search">✕</button>
          </form>
          <div class="lp-map-search-dropdown hidden" data-map-search-results></div>
        </div>

        <!-- Top-right controls: 2D/3D, Fit Pins, Fullscreen -->
        <div class="lp-map-tools">
          <button type="button" class="lp-map-tool-btn" data-map-3d aria-pressed="false" title="Tilt to 3D buildings view">
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M21 8a2 2 0 0 0-1-1.73l-7-4a2 2 0 0 0-2 0l-7 4A2 2 0 0 0 3 8v8a2 2 0 0 0 1 1.73l7 4a2 2 0 0 0 2 0l7-4A2 2 0 0 0 21 16Z"/><path d="m3.3 7 8.7 5 8.7-5"/><path d="M12 22V12"/></svg>
            <span>2D</span>
          </button>
          <button type="button" class="lp-map-tool-btn lp-map-tool-icon" data-map-fit title="Fit all mapped prospects" aria-label="Fit all mapped prospects">
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="10"/><line x1="22" x2="18" y1="12" y2="12"/><line x1="6" x2="2" y1="12" y2="12"/><line x1="12" x2="12" y1="6" y2="2"/><line x1="12" x2="12" y1="22" y2="18"/></svg>
          </button>
          <button type="button" class="lp-map-tool-btn lp-map-tool-icon" data-map-fs title="Fullscreen map" aria-label="Fullscreen map">
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="15 3 21 3 21 9"/><polyline points="9 21 3 21 3 15"/><line x1="21" x2="14" y1="3" y2="10"/><line x1="3" x2="10" y1="21" y2="14"/></svg>
          </button>
        </div>

        <!-- Bottom-left Google-Maps-style Layers card -->
        <div class="lp-map-layers-wrap">
          <button type="button" data-map-layers-btn class="lp-map-layers-thumb lp-map-thumb-sat" aria-expanded="false" aria-label="Map layers and overlays">
            <span class="lp-map-layers-label">
              <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m12.83 2.18a2 2 0 0 0-1.66 0L2.6 6.08a1 1 0 0 0 0 1.83l8.58 3.91a2 2 0 0 0 1.66 0l8.58-3.9a1 1 0 0 0 0-1.83Z"/><path d="m22 17.65-9.17 4.16a2 2 0 0 1-1.66 0L2 17.65"/><path d="m22 12.65-9.17 4.16a2 2 0 0 1-1.66 0L2 12.65"/></svg>
              Layers
            </span>
          </button>

          <div class="lp-map-layers-popover hidden" data-map-layers-pop>
            <div class="lp-map-layers-head">
              <span>Map Details</span>
              <button type="button" data-map-layers-close aria-label="Close layers menu">✕</button>
            </div>
            <div class="lp-map-layer-grid">
              <button type="button" class="lp-layer-chip is-active" data-map-layer="street">Map</button>
              <button type="button" class="lp-layer-chip" data-map-layer="satellite">Satellite</button>
            </div>
            <div class="lp-map-layer-opts" data-map-street-opts>
              <label><span>3D Buildings</span><input type="checkbox" data-map-opt="3d" checked /></label>
              <label><span>POIs &amp; Transit</span><input type="checkbox" data-map-opt="pois" checked /></label>
              <label><span>Radius (20 km)</span><input type="checkbox" data-map-opt="radius" checked /></label>
            </div>
          </div>
        </div>

        <!-- Bottom-center GIS readout HUD -->
        <div class="lp-map-hud" data-map-hud>41.8781, -87.6298 · z12.0 · 20 km ring</div>
      </div>
    </div>
  `;

  state.shell = root.querySelector('.lp-map-shell');
  state.canvas = root.querySelector('[data-map-canvas]');

  // Map Light/Dark toggle buttons
  root.querySelectorAll('[data-map-theme]').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.mapOverride = btn.getAttribute('data-map-theme');
      syncToolbarUi();
      if (state.map && state.map.isStyleLoaded() && state.layerMode === 'street') {
        applyExtremeDetailLibertyPalette(state.map, isDarkActive(), state.show3dBuildings, state.showPois);
      }
      syncRadiusOverlay(state.map);
    });
  });

  // Layers menu toggle
  root.querySelector('[data-map-layers-btn]')?.addEventListener('click', () => {
    state.layersOpen = !state.layersOpen;
    syncToolbarUi();
  });
  root.querySelector('[data-map-layers-close]')?.addEventListener('click', () => {
    state.layersOpen = false;
    syncToolbarUi();
  });

  // Street <-> Satellite swap
  root.querySelectorAll('[data-map-layer]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const next = btn.getAttribute('data-map-layer');
      if (next === state.layerMode) return;
      state.layerMode = next;
      state.appliedStyleKey = next;
      syncToolbarUi();
      if (state.map) {
        try {
          state.map.setStyle(next === 'satellite' ? SATELLITE_HYBRID_STYLE : LIBERTY_STYLE_URL, { diff: false });
        } catch {}
      }
    });
  });

  // Overlay checkboxes
  root.querySelector('[data-map-opt="3d"]')?.addEventListener('change', (e) => {
    state.show3dBuildings = e.target.checked;
    if (state.map && state.layerMode === 'street') applyExtremeDetailLibertyPalette(state.map, isDarkActive(), state.show3dBuildings, state.showPois);
  });
  root.querySelector('[data-map-opt="pois"]')?.addEventListener('change', (e) => {
    state.showPois = e.target.checked;
    if (state.map && state.layerMode === 'street') applyExtremeDetailLibertyPalette(state.map, isDarkActive(), state.show3dBuildings, state.showPois);
  });
  root.querySelector('[data-map-opt="radius"]')?.addEventListener('change', (e) => {
    state.showRadius = e.target.checked;
    syncRadiusOverlay(state.map);
    updateHud(state.map);
  });

  // 2D / 3D toggle
  root.querySelector('[data-map-3d]')?.addEventListener('click', () => {
    state.is3d = !state.is3d;
    syncToolbarUi();
    if (!state.map) return;
    if (state.is3d) {
      state.show3dBuildings = true;
      state.map.easeTo({ pitch: 54, bearing: -16, zoom: Math.max(state.map.getZoom(), 15), duration: 650 });
    } else {
      state.map.easeTo({ pitch: 0, bearing: 0, duration: 550 });
    }
  });

  // Fit pins
  root.querySelector('[data-map-fit]')?.addEventListener('click', () => {
    const map = state.map;
    const maplibregl = state.maplibregl;
    if (!map || !maplibregl) return;
    const valid = state.pins.filter((p) => typeof p.lat === 'number' && Number.isFinite(p.lat) && typeof p.lng === 'number' && Number.isFinite(p.lng));
    if (valid.length === 0) {
      map.flyTo({ center: DEFAULT_CENTER, zoom: 12, pitch: 0, bearing: 0, duration: 500 });
      state.is3d = false;
      syncToolbarUi();
      return;
    }
    if (valid.length === 1) {
      map.flyTo({ center: [valid[0].lng, valid[0].lat], zoom: 15, duration: 500 });
      return;
    }
    const b = new maplibregl.LngLatBounds();
    for (const p of valid) b.extend([p.lng, p.lat]);
    map.fitBounds(b, { padding: 64, maxZoom: 15, duration: 550 });
  });

  // Fullscreen
  root.querySelector('[data-map-fs]')?.addEventListener('click', async () => {
    try {
      if (document.fullscreenElement) await document.exitFullscreen();
      else await state.shell?.requestFullscreen();
    } catch {
      state.isFullscreen = !state.isFullscreen;
      state.shell?.classList.toggle('is-fullscreen', state.isFullscreen);
      requestAnimationFrame(() => state.map?.resize());
    }
  });

  // Jump-to-location Nominatim search
  const sForm = root.querySelector('[data-map-search-form]');
  const sInput = root.querySelector('[data-map-search-input]');
  const sClear = root.querySelector('[data-map-search-clear]');
  const sDrop = root.querySelector('[data-map-search-results]');

  sInput?.addEventListener('input', () => {
    const hasVal = Boolean(sInput.value.trim());
    sClear?.classList.toggle('hidden', !hasVal);
    if (!hasVal) sDrop?.classList.add('hidden');
  });
  sClear?.addEventListener('click', () => {
    if (sInput) sInput.value = '';
    sClear.classList.add('hidden');
    sDrop?.classList.add('hidden');
    state.searchMarker?.remove();
    state.searchMarker = null;
  });
  sForm?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const q = sInput?.value.trim();
    if (!q || !sDrop) return;
    sDrop.classList.remove('hidden');
    sDrop.innerHTML = `<div class="lp-map-search-empty">Searching places...</div>`;
    try {
      const res = await fetch(`https://nominatim.openstreetmap.org/search?format=json&limit=5&q=${encodeURIComponent(q)}`, {
        headers: { Accept: 'application/json' },
      });
      const data = await res.json();
      if (!Array.isArray(data) || data.length === 0) {
        sDrop.innerHTML = `<div class="lp-map-search-empty">No matching places found.</div>`;
        return;
      }
      sDrop.innerHTML = data
        .map((r) => `<button type="button" class="lp-map-search-item" data-lat="${r.lat}" data-lon="${r.lon}" data-name="${escapePopupHtml(r.display_name)}">${escapePopupHtml(r.display_name)}</button>`)
        .join('');
      sDrop.querySelectorAll('.lp-map-search-item').forEach((itemBtn) => {
        itemBtn.addEventListener('click', () => {
          const lat = Number(itemBtn.dataset.lat);
          const lon = Number(itemBtn.dataset.lon);
          if (!state.map || !state.maplibregl || !Number.isFinite(lat) || !Number.isFinite(lon)) return;
          state.searchMarker?.remove();
          const dot = document.createElement('div');
          dot.className = 'lp-map-search-dot';
          state.searchMarker = new state.maplibregl.Marker({ element: dot }).setLngLat([lon, lat]).addTo(state.map);
          state.map.flyTo({ center: [lon, lat], zoom: 14.5, duration: 750 });
          if (sInput) sInput.value = (itemBtn.dataset.name || '').split(',')[0];
          sDrop.classList.add('hidden');
        });
      });
    } catch {
      sDrop.innerHTML = `<div class="lp-map-search-empty">Location lookup failed.</div>`;
    }
  });

  // Sync automatically when the global Light / Dark toggle flips
  window.addEventListener('leadpulse-theme-change', () => {
    state.mapOverride = null;
    syncToolbarUi();
    if (state.map && state.map.isStyleLoaded() && state.layerMode === 'street') {
      applyExtremeDetailLibertyPalette(state.map, isDarkActive(), state.show3dBuildings, state.showPois);
    }
    syncRadiusOverlay(state.map);
  });

  document.addEventListener('fullscreenchange', () => {
    state.isFullscreen = Boolean(document.fullscreenElement);
    state.shell?.classList.toggle('is-fullscreen', state.isFullscreen);
    requestAnimationFrame(() => state.map?.resize());
  });
}

async function ensureMapInitialized() {
  if (state.initialized || state.loading || !state.canvas) return;
  state.loading = true;
  try {
    const maplibregl = await loadMapLibreBundle();
    if (!maplibregl || !state.canvas) return;
    if (typeof maplibregl.setWorkerUrl === 'function') {
      maplibregl.setWorkerUrl(MAPLIBRE_WORKER_URL);
    }
    state.maplibregl = maplibregl;
    state.appliedStyleKey = state.layerMode;

    const map = new maplibregl.Map({
      container: state.canvas,
      style: state.layerMode === 'satellite' ? SATELLITE_HYBRID_STYLE : LIBERTY_STYLE_URL,
      center: DEFAULT_CENTER,
      zoom: 12,
      maxZoom: 20,
      maxPitch: 65,
      attributionControl: { compact: true },
    });

    map.addControl(new maplibregl.NavigationControl({ showCompass: true, visualizePitch: true }), 'bottom-right');
    map.addControl(new maplibregl.ScaleControl({ maxWidth: 96, unit: 'metric' }), 'bottom-right');

    map.on('styleimagemissing', (e) => {
      if (e.id && !map.hasImage(e.id)) {
        map.addImage(e.id, { width: 1, height: 1, data: new Uint8Array([0, 0, 0, 0]) });
      }
    });

    map.on('style.load', () => {
      if (state.layerMode === 'street') {
        applyExtremeDetailLibertyPalette(map, isDarkActive(), state.show3dBuildings, state.showPois);
      }
      if (map.isStyleLoaded()) syncRadiusOverlay(map);
      else map.once('idle', () => syncRadiusOverlay(map));
    });

    map.on('error', () => {
      // Never break the finder view on transient tile/style errors
    });

    map.on('moveend', () => updateHud(map));

    map.on('load', () => {
      state.mapReady = true;
      renderMarkers();
      updateHud(map);
    });

    state.map = map;
    state.initialized = true;
    requestAnimationFrame(() => map.resize());

    if (typeof ResizeObserver !== 'undefined') {
      state.resizeObserver = new ResizeObserver(() => map.resize());
      state.resizeObserver.observe(state.canvas);
    }
  } catch {
    if (state.canvas) {
      state.canvas.innerHTML = `<div class="lp-map-error">Could not initialize the interactive vector map (WebGL unavailable).</div>`;
    }
  } finally {
    state.loading = false;
  }
}

export function initFinderMap({ onSaveProspect } = {}) {
  const root = document.getElementById('finder-map-root');
  if (!root || state.root === root) return;
  state.root = root;
  state.onSaveProspect = onSaveProspect || null;
  buildShell(root);
}

export function updateFinderMapPins(pins, savedIds) {
  state.pins = Array.isArray(pins) ? pins : [];
  state.savedIds = savedIds instanceof Set ? savedIds : new Set();
  syncToolbarUi();
  if (state.mapReady) renderMarkers();
}

export function notifyFinderMapVisible() {
  if (!state.root) initFinderMap({});
  if (!state.initialized) {
    void ensureMapInitialized();
  } else {
    requestAnimationFrame(() => state.map?.resize());
  }
}
