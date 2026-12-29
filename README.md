# @maptoolkit/maplibre-weather-layers

[MapLibre GL JS](https://maplibre.org/) custom layers that draw the raster tiles of the Maptoolkit Weather API. Every tile holds six values: `temperature`, `precipitation`, `wind_speed`, `wind_gusts`, `wind_direction` and `weather_code`. Switching between them loads nothing.

The package has no UI. You pass the time and the value to methods.

## Install

```bash
npm install @maptoolkit/maplibre-weather-layers maplibre-gl
```

The [docs](https://docs.maptoolkit.com/plugins/maplibre-weather-layers/) explain all options with examples.

## Usage

```js
import { WeatherData, WeatherLayer, WindParticleLayer } from "@maptoolkit/maplibre-weather-layers";

const weather = new WeatherData({ apiKey: "YOUR_API_KEY" });
const layer = new WeatherLayer({ id: "weather", weather, parameter: "temperature" });

map.on("load", () => {
  map.addLayer(layer);
  map.addLayer(new WindParticleLayer({ id: "wind", weather }));
});

const times = await weather.getTimes(); // Date[]
weather.setTime(times[5]); // all layers of `weather`
layer.setParameter("wind_gusts");
await weather.getValues([16.37, 48.2]); // all values at a place
```

Custom layers cannot add an attribution themselves. Name the source on the map: Deutscher Wetterdienst (`customAttribution` of MapLibre's `AttributionControl`).

## WeatherData

`new WeatherData({ apiKey, baseUrl?, model?, time? })`, one instance for any number of layers and maps. `time` defaults to now.

| Method                     | Description                                                                                                                                                   |
| -------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `getTimes()`               | Promise of the points in time with data: hourly at first, then every 3 hours                                                                                  |
| `setTime(date)`            | Shows any time. Between two steps the values are blended, the weather code is the one of the nearer step. Outside of the steps the first or last one is shown |
| `getTime()`                | The current time                                                                                                                                              |
| `getValues(lngLat, date?)` | Promise of all values at a place for the current time or for `date`, `null` without data                                                                      |
| `preload(from, to)`        | Loads all steps in between for the current view. Await it before an animation                                                                                 |
| `on(type, fn)`, `off(…)`   | `change` (`setTime` was called), `load` (the layers show new data), `error`                                                                                   |

## WeatherLayer

`new WeatherLayer({ id, weather, parameter?, opacity?, colors? })`, with `setParameter()`, `setOpacity()` and `setColors(parameter, stops)`. Stops are `[value, "#rrggbb"]` or `[value, "#rrggbbaa"]`, ascending by value:

```js
layer.setColors("precipitation", [
  [0, "#0000ff00"],
  [10, "#0000ff"],
]);
```

`queryValues(lngLat)` returns all values at a place as the layer shows them now, at once and out of the loaded data. Use it for many places, such as labels. It is `null` outside of the view and until the `load` event.

`weather_code` has no transitions: each stop is the color of one code.

## WindParticleLayer

`new WindParticleLayer({ id, weather, count?, speed?, color?, width?, animate? })`, with `setCount()`, `setSpeed()` and `setColor()`. If the user's system asks for reduced motion, the trails stand still; `animate` overrides that.

The particles are drawn on a canvas of their own above the map, so that the map is not drawn again for each of their frames. They therefore lie above all layers and labels of the map, whatever `beforeId` says, but below markers, popups and controls. An image taken from the canvas of the map does not contain them.

## Good to know

- **Precision:** the tiles hold full °C and m/s, wind above 30 m/s as 31, the direction in steps of 11.25°, precipitation in 32 classes. The layers smooth over 3 × 3 pixels, `getValues()` returns the value of the pixel.
- **Zoom:** tiles are loaded up to zoom 6, where a pixel is about as large as the data's grid of 0.02°. Above that they are enlarged.
- **Time:** tiles are requested with the hour in the path, counted from now, and with an absolute `date`. A server that does not know `date` yet ignores it: its tiles can then be one step ahead of their time for up to 30 minutes after each full hour.
- **Globe** works. With **3D terrain** the layers are not draped over the ground.
- **WebGL context loss:** MapLibre drops custom layers then and says so in the console. Add them again once the restored map has loaded its style.
- **GPU:** `WeatherLayer` draws into a half float texture (`EXT_color_buffer_float` or `EXT_color_buffer_half_float`) and throws without that.
- Safari is not tested yet. It needs `DecompressionStream` (Safari 16.4).

## Development

```bash
npm install
npm run dev
```

Then open <http://localhost:8797/?key=YOUR_API_KEY>. `weather`, `layer`, `particles` and `map` are available in the console. Never commit a key.

`npm run lint`, `npm run typecheck`, `npm test` and `npm run build` are what CI runs.

### Release

Raise the version in a pull request (`npm version minor --no-git-tag-version`). After the merge, push the tag from `main`:

```bash
git tag v0.1.0 && git push origin v0.1.0
```

The workflow `release.yml` checks, builds and publishes to npm.

## License

MIT, see [LICENSE](LICENSE).
