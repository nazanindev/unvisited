# unvisited

Live at https://nazanindev.github.io/unvisited/

[![The page zoomed out on the Hercules galaxy cluster](screenshot.jpg)](https://nazanindev.github.io/unvisited/#241.2900,17.7300,11.2)

Zoomed out on the Hercules galaxy cluster. The strip on the right places each catalogued object in the frame by how long ago its light left.

One galaxy at a time, picked at random from the Sloan Digital Sky Survey catalog and shown in DESI Legacy Imaging Surveys pictures. Click any other galaxy in the frame to go to it. Stars and quasars can be clicked too. Drag to move across the sky, scroll to zoom, press space for another random galaxy.

It is a static page with no build step and no backend. The browser talks to two public services directly:

- SDSS SkyServer (DR18) for the catalog: galaxies, stars and quasars with position, brightness, size, redshift and Galaxy Zoo vote counts.
- The Legacy Surveys map tiles for the picture (layer `ls-dr9`), drawn on a canvas as a zoomable map.

The strip on the right orders every catalogued object in the frame by how long ago its light left. The up and down arrows step through the frame along it.

The picture is shown with extra contrast and a blurred copy screened on top for glow. Both are CSS filters in `style.css`.

Zooming in past the photograph's detail limit keeps going. A WebGL shader (`art.js`) takes one native-resolution cutout of the area and splits each spot's light into generated points, more and fainter ones the deeper you zoom, placed by a hash of sky position. Catalogued stars stay single sharp points and catalogued disk galaxies get spiral arms at the measured tilt and angle. None of that detail is observed, and the page says so on screen while it is showing. At the far end of the zoom the page passes through to the nearest catalogued galaxy farther back.

The list of visited objects is kept in the browser's localStorage.

## Run it

```
python3 -m http.server 8765
```

Then open http://127.0.0.1:8765/. To publish, serve the four files from any static host.

## Notes

- Random picks are limited to RA 130 to 230, Dec 2 to 58, where both surveys have coverage.
- The Legacy Surveys catalog endpoints do not allow browser requests, which is why the catalog comes from SDSS.
- Light travel time and size use a flat cosmology with H0 = 67.7 and matter density 0.31.
