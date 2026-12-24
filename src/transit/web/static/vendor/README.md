# Vendored browser libraries

Served from this site so pages make no third-party requests. Files are unmodified
copies of the published packages, except for one import path noted below; update by replacing them with another pinned release.

| Package | Version | Files | Source | Licence |
| --- | --- | --- | --- | --- |
| [MapLibre GL JS](https://maplibre.org/) | 6.14.0 | `maplibre-gl/maplibre-gl.mjs`, `maplibre-gl-worker.mjs`, `maplibre-gl.css` | npm `maplibre-gl@6.14.0`, `dist/` | BSD-3-Clause (`maplibre-gl/LICENSE.txt`) |
| [PMTiles](https://github.com/protomaps/PMTiles) | 4.5.0 | `pmtiles/pmtiles.js` | npm `pmtiles@4.5.0`, `dist/pmtiles.js` | BSD-3-Clause (`pmtiles/LICENSE`) |
| [three.js](https://threejs.org/) | 0.185.0 | `three/three.module.min.js`, `three.core.min.js`, `OrbitControls.js` | npm `three@0.185.0`, `build/` and `examples/jsm/controls/` | MIT (`three/LICENSE`) |

`three/OrbitControls.js` imports `./three.module.min.js` instead of `three`: a bare name
needs an inline import map, which the Content Security Policy does not allow.

Map label fonts in `../map/fonts` are Noto Sans glyph ranges from
[protomaps/basemaps-assets](https://github.com/protomaps/basemaps-assets), under the SIL
Open Font License 1.1 (`../map/fonts/OFL.txt`).
