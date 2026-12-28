# @chieftools/mapchief

Maps, 3D maps, geocoding and routing for the web, by [Map Chief](https://docs.chief.tools/developers/mapchief).
One API key, fully typed.

```sh
npm install @chieftools/mapchief
```

Moving over from `@rijwind/sdk`, or from a version before 0.12? Follow
[Move from Rijwind to Map Chief](https://docs.chief.tools/developers/mapchief/moving-from-rijwind).
Your API key stays the same.

## Show a map

```ts
import { Map, MapStyle, config } from '@chieftools/mapchief';
import '@chieftools/mapchief/style.css';

config.apiKey = 'rw_live_…';

const map = new Map({
    container: 'map',
    style: MapStyle.STREETS, // STREETS · LIGHT · DARK · GRAYSCALE · WHITE · BLACK · OUTDOOR · SATELLITE · HYBRID
    center: [4.9041, 52.3676],
    zoom: 10,
});
```

`STREETS` is the default; `LIGHT`/`DARK`/`GRAYSCALE`/`WHITE`/`BLACK` are its
colour variants. `OUTDOOR` adds hillshade + contour lines (see below).
`SATELLITE` is satellite imagery (high-resolution aerial at street zoom
wherever a country is covered — the Netherlands today, more as they are
added; new countries come from the tile token's `imagery` list, no SDK update
needed); `HYBRID` layers roads + labels over it. All ride the same map
session — no extra cost for imagery, terrain, or contours.

`Map` extends [MapLibre GL JS](https://maplibre.org/), so every MapLibre
method, event, and option works unchanged — markers, popups, layers, the
lot. On top, it opens a basemap **tile session** and keeps it fresh in the
background, so a long-open map keeps working. You're billed once per visitor
per 24 hours, not per tile. You never handle signed URLs or tokens.

A session follows the visitor through the tab: a reload, the next page, or a
second map costs nothing extra. For that, the SDK keeps a random id in the
browser's session storage, which is gone when the tab closes. Set
`config.keepSession = false` to store nothing; every page load is then a new
session.

Tear-down is just MapLibre's `remove()` — the tile session is cleaned up
with it:

```ts
map.remove();
```

### Label language

Labels are in English by default (local name where there is no English one).
Set `language` for another one (same fallback), or `'local'` for native names,
and switch at runtime with `setLanguage` — no flicker:

```ts
const map = new Map({ container: 'map', language: 'en' });
map.setLanguage('local'); // or 'en', 'de', 'fr', …
```

Supported codes are in `SUPPORTED_LANGUAGES`. Set a default for every map with
`config.language = 'local'` (or any code). Static maps keep native names unless
you pass `language` to `staticMapUrl`.

### Outdoor map

`MapStyle.OUTDOOR` is Streets with shaded relief (hillshade) and elevation
**contour lines** — for cycling, hiking, and the outdoors:

```ts
const map = new Map({ container: 'map', style: MapStyle.OUTDOOR, center: [6.87, 45.92], zoom: 12 });
```

Contours are generated in the browser from the terrain data and ride the same
tile session, so they add no extra quota cost. You can also toggle the pieces
on any style with the `terrain` (hillshade) and `contours` options, or raise
tilted 3D terrain at runtime with `map.setTerrain3D(true)`.

### 3D buildings

Where coverage exists (the Netherlands, Germany, Poland, Switzerland and
Luxembourg today; newly covered countries arrive through the tile token,
without an SDK update), the map shows **3D buildings with real roof shapes** —
measured models, not extruded boxes. They're **on by default** on the Streets
colour family (`OUTDOOR` goes without — pass `buildings: true` to opt in
there): pan into a covered city at street zoom (14+) and tilt the map. A flat
map shows and loads none, also with `buildings: true`. Free within the map
session.

```ts
// on by default — nothing to enable. Opt out:
const map = new Map({ container: 'map', buildings: false });

// or toggle / tune at runtime:
map.setBuildings(false);
map.setBuildings({ color: '#334155' });
```

Works together with tilted 3D terrain (`setTerrain3D(true)`): the buildings
stand on it. The credit for the building data on screen is added to the map
automatically.

### Custom styles

Pass your own MapLibre style URL or object instead of a `MapStyle`. Anywhere
the tile source should point at the basemap, use the `{{TILE_URL}}`
placeholder — the SDK substitutes the live session for you:

```ts
const map = new Map({ container: 'map', style: 'https://example.com/my-style.json' });
```

### 3D maps (WebGPU) — preview

`@chieftools/mapchief/gl` draws the map with Map Chief's own WebGPU map
engine: a lit 3D world with terrain, 3D buildings, trees, sun and shadows.
Browsers without WebGPU get the regular `Map` instead, automatically. Full
guide: [3D maps](https://docs.chief.tools/developers/mapchief/3d-maps).

```ts
import { createMap, config, MapStyle } from '@chieftools/mapchief/gl';
import '@chieftools/mapchief/style.css'; // used by the fallback

config.apiKey = 'rw_live_…';
const { renderer, map } = await createMap({
    container: 'map',
    style: MapStyle.STREETS,
    center: [4.8926, 52.3731],
    zoom: 16,
    pitch: 60,
});
// renderer === 'mapchief-gl' where WebGPU runs, 'maplibre' everywhere else.
```

- **Same style names:** every `MapStyle` (Streets/Light, Dark, Grayscale,
  White, Black, Outdoor, Satellite, Hybrid) has a 3D version. Switch with
  `map.setStyle('dark')` (a name, not a URL) — within the Streets family the
  change is usually instant (Dark fades in as night falls). As in MapLibre,
  `setStyle` drops your own sources, layers, images and feature state and
  fires `style.load` again (add your layers there); `load` fires once.
  Listeners, markers, popups and controls stay.
- **Same billing:** one unit per map session, from the same unit pool. Every
  `setStyle` switch and a fallback to the regular `Map` (below) stay in that
  session.
- **Labels:** English by default with a local fallback, as on `Map`;
  `language: 'local'` for native names. At runtime:
  `map.setStyle(name, { language: 'de' })` (`null` = native names) — a
  `setStyle` like any other, so your layers come back from `style.load`.
- **Fallback to the regular `Map`:** a custom style, the MapLibre
  options `hash`, `maxBounds`, `transformRequest`, a projection other than
  mercator, or `engine: 'maplibre'`. If the engine loses
  the GPU for good after it started, a regular `Map` takes its place in the
  same container and `onFallback(map, reason)` is called. `engine:
  'mapchief-gl'` turns both off: start-up rejects instead of falling back, and
  a later GPU loss only fires `error` with `fatal: true`.
- **Download:** the engine comes along as its own package
  (`@chieftools/mapchief-engine`), so you run exactly the version your lockfile
  pins and nothing is fetched as code at runtime. Your bundler gives it its own chunk (about 1.7 MB
  compressed), loaded only when `createMap()` runs in a browser that can use
  it. MapLibre is a separate chunk too, loaded only when the fallback is
  needed. (With esbuild that takes importing `config` and `MapStyle` from
  `@chieftools/mapchief/gl`, not from `@chieftools/mapchief`.) Sites with a CSP need `script-src 'wasm-unsafe-eval'`, `worker-src
  blob:` and `connect-src https://cdn.map.chief.app https://api.map.chief.app`
  (map data).

**Switch parts of it on or off.** Everything has a default that looks good, and
every part can be set at the start or changed later, on every style:

```ts
const { map } = await createMap({
    container: 'map',
    style: MapStyle.HYBRID,
    buildings: 'textured',            // on Hybrid there are none by default
    terrain3D: { exaggeration: 1.5 }, // higher mountains
    shadows: false,
    lightPreset: 'auto',              // follows the sun
});
map.setBuildings(false);
```

| Option | Default | Later |
|---|---|---|
| `buildings`: `false`, `true` (the style's own look), `'plain'` or `'textured'` (windows, doors; on satellite the photo on the roof) | plain; none on Satellite and Hybrid, where `true` is textured | `setBuildings(…)` |
| `trees` | on, and off with `buildings: false` unless you set it; Satellite and Hybrid have none | `setTrees(…)` |
| `terrain3D`: `false` or `{ exaggeration }` | on | `setTerrain3D(on, exaggeration)` |
| `terrain`: relief shading on flat ground | on Outdoor | |
| `shadows`, `ambientOcclusion` (soft shading in corners) | on | `setShadows(…)`, `setAmbientOcclusion(…)` |
| `streetDetail`: road surfaces, markings, signs and street furniture, close up and per country | on | `setStreetDetail(…)` |
| `contours`: contour lines | on Outdoor | `setOption('contours', …)` |
| `minPitch`, `maxPitch` | 0 and 85 | `setMinPitch(…)`, `setMaxPitch(…)` |
| `lightPreset` | the style's own | `setLightPreset(…)` |
| `flat`: a 2D map, all of the above off and no tilt | `false` | the methods above |

What is off is not loaded and takes no memory. Your own layers and markers stay
when you flip a switch, and the switches stay when you change the style.

For a **2D map**, pass `flat: true`; what you set beside it wins (`flat: true,
maxPitch: 60`). A 2D / 3D button uses the methods:

```ts
const show3D = (on: boolean) =>
    map.setBuildings(on).setTerrain3D(on).setMaxPitch(on ? null : 0);
```

The fallback `Map` takes the same options and has the same methods, so your code
runs on both. It honours `buildings`, `terrain3D` (off unless you ask for it),
`terrain`, `contours` and the tilt limits, and ignores the rest.

**Your MapLibre code runs on it as it is.** Swap `new Map(options)` for
`(await createMap(options)).map` and the rest of your code stays the same:

- the options `bounds` + `fitBoundsOptions`, `minZoom` / `maxZoom`, `minPitch` /
  `maxPitch`, the gesture switches (`dragRotate: false`, `touchPitch: false`, …, `interactive`,
  `cooperativeGestures`) and `attributionControl` (shown by default,
  `{ compact: true }` honoured);
- `addSource` / `addLayer` (GeoJSON — inline or by URL, `generateId`,
  clustering with `getClusterExpansionZoom` / `getClusterChildren` /
  `getClusterLeaves` — and layers in MapLibre's style format), `setData`,
  `setPaintProperty`, `setLayoutProperty`, `setFilter`, the basemap's own
  layers by id, `addImage` / `loadImage` for `icon-image` (`hasImage` /
  `listImages` include the style's own icons, as in MapLibre);
- `setFeatureState`, `queryRenderedFeatures`, `project` / `unproject`, events
  (`map.on('click', 'my-layer', …)`, `style.load`, `idle`, …);
- camera methods (`fitBounds`, `flyTo`, `getZoom`, `zoomIn`, …), interaction
  handlers (`map.touchZoomRotate.disableRotation()`) and a MapLibre-shaped
  `getStyle()`;
- `cooperativeGestures: true` for a map on a page that scrolls: a plain scroll or
  one finger moves the page and shows MapLibre's hint (your `locale` texts), and
  `map.cooperativeGestures` turns it on or off later;
- `map.addControl(...)`, including maplibre-gl's own `NavigationControl`,
  `GeolocateControl` and `FullscreenControl`, and maplibre-gl's own `Popup`
  (tested with maplibre-gl 5.x).

Markers and popups: `new map.Marker()` / `new map.Popup()` work on both maps
(the engine's own, or maplibre-gl's on the fallback `Map`).

**Lens, light and camera:**

```ts
const { renderer, map } = await createMap({
    container: 'map',
    style: MapStyle.OUTDOOR,
    center: [6.8694, 45.9237],
    zoom: 13.5,
    pitch: 65,
    fov: 20,              // vertical field of view in degrees (default 36.87)
    lightPreset: 'dusk',  // 'dawn' | 'day' | 'dusk' | 'night' | 'auto' | 'system'
});
if (renderer === 'mapchief-gl') {
    map.setLightPreset('night', { duration: 2000 }); // eased; 0 = at once
    map.setVerticalFieldOfView(12.29);               // MapLibre's name: the zoom stays
    const eye = map.cameraPosition();                // { lng, lat, altitude } (m above sea level)
    const ground = map.queryTerrainElevation([6.8873, 45.8786]); // m, or null
    const { elevation } = map.getCamera();           // the ground the camera is placed on
}
```

- **Field of view:** `fov` (both maps) and `setVerticalFieldOfView` /
  `getVerticalFieldOfView`, as in MapLibre: the zoom (the scale at the
  centre) stays, so a narrower field moves the camera back. For a telephoto
  from where the camera stands, raise the zoom by
  `Math.log2(Math.tan(oldFov / 2) / Math.tan(newFov / 2))` (radians): a third
  of the default field then shows the middle of the view three times larger,
  from fewer tiles than drawing the map larger and cropping it.
- **Light presets:** every style has dawn, day, dusk and night (Dark and Black
  start at night, the others at day). The preset stays until the next
  `setStyle`, which shows that style's own light unless you pass
  `setStyle(name, { lightPreset })`. Mapbox's
  `setConfigProperty('basemap', 'lightPreset', name)` works too. The fallback
  `Map` has no presets and shows the style as it is.
- **Light by itself:** `lightPreset: 'auto'` (or `setLightPreset('auto')`) shows
  dawn, day, dusk or night by where the sun is now at the map's centre, and moves
  along with the clock and the map. `'system'` is night when the visitor's
  device is in dark mode and day otherwise. Both last across `setStyle` until you
  set one of the four; Dark and Black stay night maps. The event `lightpreset`
  (`e.lightPreset`) tells you when the light changes, to give your own layers
  other colours; `getLightPreset()` is the light now and `getLightMode()` is
  `'auto'`, `'system'` or `'fixed'`. To combine them, or to follow another place,
  use `sunLightPreset(lngLat, date?)`:

  ```ts
  // Night for visitors in dark mode, the sun for everyone else:
  const dark = matchMedia('(prefers-color-scheme: dark)').matches;
  map.setLightPreset(dark ? 'night' : 'auto');
  ```
- **Camera:** `cameraPosition()`, `queryTerrainElevation(lngLat)` and
  `getCamera().elevation`. By default the engine keeps the camera out of the
  terrain and buildings, and keeps its view of the centre clear (the zoom can
  change by itself for a few frames); `cameraCollision: false` or
  `map.setCameraCollision(false)` leaves the camera exactly where you put it,
  for an app that keeps it clear itself.

**TypeScript:** `map` is a union of the two map types, and TypeScript can't
call overloaded methods such as `on` on a union. Type it as
`MapLibreCompatibleMap` (the API both share) to write the code once, and
narrow on `renderer` for what only one map has:

```ts
import { createMap, type MapLibreCompatibleMap } from '@chieftools/mapchief/gl';

const created = await createMap({ container: 'map', center: [4.9, 52.37], zoom: 12 });
const map: MapLibreCompatibleMap = created.map;
map.on('style.load', () => {
    // at start and after every setStyle, which drops your layers
    map.addSource('stops', { type: 'geojson', data: '/stops.geojson' });
    map.addLayer({ id: 'stops', type: 'circle', source: 'stops' });
});
map.on('click', 'stops', (e) => {
    new map.Popup().setLngLat(e.lngLat).setText('A stop').addTo(map);
});
if (created.renderer === 'mapchief-gl') await created.map.setStyle('dark');
```

What differs:

- maplibre-gl's own `Marker` class and `ScaleControl` don't work on the engine
  map (use `new map.Marker()`);
- `setBuildings({ color })`: the engine draws the buildings in its own colours;
- `setTerrain3D(true)` is the real height; on the fallback `Map` it is 1.2 times
  that, unless you give the exaggeration;
- custom layers are WebGPU (`render(pass, args)`), not WebGL;
- labels are drawn in every script (Greek, Cyrillic, Thai, Chinese, Japanese,
  Korean, Hindi, …); Arabic and Hebrew are laid out right to left by the
  engine itself, no RTL plugin needed, so `language: 'local'` shows them where
  `Map` falls back to English;
- the world is drawn once (no world copies when zoomed all the way out).

Not in the engine yet (use the regular `Map`, or `engine: 'maplibre'`): tile URL
templates and TileJSON sources (a TileJSON `url` is accepted but draws
nothing), image sources, heatmaps, `line-gradient`,
`fill-pattern`, box zoom, keyboard navigation, `querySourceFeatures` (throws
with a clear message); `setTerrain` / `setSky` / `setLight` / `setProjection`
are ignored with a warning (use `setLightPreset` for the light).

## Geocoding & routing

The same package exposes a typed REST client. In Node or any backend, import
it from the light entry point (`@chieftools/mapchief/client`) so no map library is
pulled in:

```ts
import { createClient } from '@chieftools/mapchief/client';

const mapchief = createClient({ apiKey: process.env.MAPCHIEF_API_KEY! });

// Forward geocode
const { data, error } = await mapchief.geocode.search({ q: 'Damrak 1, Amsterdam', limit: 5 });
if (!error) {
    for (const f of data.features) console.log(f.properties.name, f.geometry.coordinates);
}
```

In the browser you can use the same methods straight off the main entry:

```ts
import { createClient, config } from '@chieftools/mapchief';
config.apiKey = 'rw_live_…';
const mapchief = createClient(); // picks up config.apiKey
```

Every method returns `{ data, error, response }` — the same shape as
[openapi-fetch](https://openapi-ts.dev/openapi-fetch/), which this wraps.
`data` is typed against the success response; `error` against the error
envelope.

### Route

```ts
const { data } = await mapchief.route({
    locations: [
        { lat: 52.3676, lon: 4.9041 },
        { lat: 52.0907, lon: 5.1214 },
    ],
    costing: 'bicycle',
});

console.log(data?.trip.summary);        // { length, time, ... }
console.log(data?.trip.legs[0].shape);  // encoded polyline (1e-6 precision)
```

### Isochrone

```ts
const { data } = await mapchief.isochrone({
    locations: [{ lat: 52.3676, lon: 4.9041 }],
    costing: 'bicycle',
    contours: [{ time: 5 }, { time: 10 }, { time: 15 }],
    polygons: true,
});
```

### Map matching

Snap a noisy GPS trace to the road network. The trace is capped at 100 points
(use `encodedPolyline` for longer traces).

```ts
const { data } = await mapchief.mapMatching({
    shape: [
        { lat: 52.3676, lon: 4.9041 },
        { lat: 52.3681, lon: 4.9052 },
        { lat: 52.3689, lon: 4.9067 },
    ],
    costing: 'bicycle',
});

console.log(data?.trip.legs[0].shape); // matched, snapped polyline
```

### Optimized route

Find the optimal visiting order over multiple waypoints (the first and last
stay fixed). Capped at 20 locations; billed `N` units per call.

```ts
const { data } = await mapchief.optimizedRoute({
    locations: [
        { lat: 52.3676, lon: 4.9041 }, // start
        { lat: 52.0907, lon: 5.1214 },
        { lat: 51.9244, lon: 4.4777 },
        { lat: 52.3676, lon: 4.9041 }, // end
    ],
    costing: 'auto',
});
```

## Static maps

`staticMapUrl(params)` builds a URL for a server-rendered map image — drop it
straight into an `<img>`. Pure string building (no network, no map library), so
it works in Node and the browser, and is exported from both `@chieftools/mapchief` and
`@chieftools/mapchief/client`.

```ts
import { staticMapUrl, config } from '@chieftools/mapchief';
config.apiKey = 'rw_live_…';

const url = staticMapUrl({
    center: [4.9041, 52.3676],
    zoom: 12,
    size: [800, 500],
    style: 'light', // light | dark | grayscale | white | black
    hidpi: true, // @2x (High-DPI) — costs 2 units
    markers: [{ lon: 4.9041, lat: 52.3676, color: '#ff0000', size: 'l', label: 'A' }],
    circle: { radiusMeters: 1000, fillColor: '#0066ff', fillOpacity: 0.15 },
});
// <img src={url} width={800} height={500} alt="map" />
```

Instead of `center` + `zoom`, give a `bbox: [minLon, minLat, maxLon, maxLat]`, or
set `auto: true` to frame the overlays — the same three viewport modes as Mapbox
and MapTiler. Add `paths` for polylines, `format: 'jpg' | 'webp'`, `padding`, and
`attribution` (a corner, or `false`). Billed 1 unit per image (2 for `@2x`), from
the same pool as every other endpoint.

## Configuration

`config` holds the defaults every `Map` and `createClient` falls back to:

```ts
import { config } from '@chieftools/mapchief';

config.apiKey = 'rw_live_…';
config.baseUrl = 'https://api.map.chief.app'; // default; point at a local instance in dev
config.fetch = customFetch;                 // optional — inject retries, telemetry
```

Per-call options override the globals: `new Map({ apiKey })`,
`createClient({ apiKey, baseUrl })`.

### Tile tokens from your own server (`tokenUrl`)

A map normally asks `/tiles/v1/token` for its tile token with your API key.
To keep the key off the page, give both `new Map` and `createMap` your own
endpoint instead — one that calls `/tiles/v1/token` with the key on your
server and passes the answer through:

```ts
const { map } = await createMap({
    container: 'map',
    tokenUrl: '/api/map-tiles-token',               // no apiKey needed
    terrainTileUrl: '/api/map-terrain/{z}/{x}/{y}', // optional: contour lines on Outdoor
});
```

The map fetches `tokenUrl` with a plain GET and no `Authorization` header
(cookies only to your own origin), appending `session=`. An endpoint on another
origin must authenticate the request by its URL (a signed URL, say) and allow it
with CORS. Billing is unchanged: your server's call to `/tiles/v1/token` bills
the map session.

`setStyle(MapStyle.DARK)` works on both maps `createMap` returns: the
standard map (the 3D map's fallback) loads the hosted style in the same
tile session — label language, Outdoor's hillshade and contours and
buildings included — and the 3D map takes the `MapStyle` as it takes
`setStyle('dark')`. The 3D map also has the standard map's `setLanguage`
and `setBuildings`, so code that switches the language or hides the buildings
runs on either map.

### SDK version

Requests to the Map Chief API carry a `client` parameter with the version of this
package and, for a map, what draws it: `mapchief-js/0.11.0,maplibre/5.24.2`. We
count these per account and day, so we know which versions are still in use before
we change something. No visitor data is stored with them. Your own `tokenUrl` doesn't get
the parameter, and neither do tiles.

## Entry points

| Import | Contains | Pulls in MapLibre? |
| --- | --- | --- |
| `@chieftools/mapchief` | `Map`, `MapStyle`, `config`, REST client + types | yes (browser) |
| `@chieftools/mapchief/client` | REST client + types only | no (Node-safe) |
| `@chieftools/mapchief/gl` | `createMap`, `MapStyle`, `config`: the WebGPU engine with `Map` as fallback | only when the fallback is needed; the engine is its own package |
| `@chieftools/mapchief/style.css` | map stylesheet | — |

## Errors

Every endpoint returns the same envelope on failure:

```ts
{
    error: 'quota_exhausted',                   // stable, machine-readable
    message: 'Monthly request quota exceeded.', // for humans
}
```

Common codes: `missing_key`, `invalid_key`, `revoked_key`,
`origin_blocked`, `quota_exhausted`, `matrix_too_large`,
`isochrone_too_large`. See [the error reference](https://docs.chief.tools/developers/mapchief/errors).

## Raw client

Need an endpoint that isn't wrapped? Drop down to the underlying
openapi-fetch client — it speaks the full OpenAPI surface:

```ts
const { data } = await mapchief.raw.GET('/tiles/v1/token');
```

## Versioning

`0.x.y` while in preview. A new minor version can contain breaking changes until
1.0, and the release notes will say so.

## License

[MIT](LICENSE.md). The 3D engine, `@chieftools/mapchief-engine`, is a separate
package with its own proprietary license. It is shipped compiled only.
