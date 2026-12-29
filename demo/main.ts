// npm run dev, then http://localhost:8797/?key=YOUR_API_KEY
// Everything is on `window`: try weather.setTime(…) or layer.setParameter("wind_gusts") in the console.
import * as maplibregl from "maplibre-gl";
import "maplibre-gl/dist/maplibre-gl.css";
import { WeatherData, WeatherLayer, WindParticleLayer } from "../src";

const apiKey = new URLSearchParams(location.search).get("key");
if (!apiKey) throw new Error("Add ?key=YOUR_API_KEY to the URL");

const map = new maplibregl.Map({
  container: "map",
  style: `https://styles.maptoolkit.net/maptoolkit/maptoolkit.summer.json?api_key=${apiKey}`,
  center: [12, 48],
  zoom: 4,
  attributionControl: { customAttribution: '<a href="https://www.dwd.de/">Deutscher Wetterdienst</a>' },
});
const weather = new WeatherData({ apiKey });
const layer = new WeatherLayer({ id: "weather", weather, parameter: "temperature" });
const particles = new WindParticleLayer({ id: "wind-particles", weather });

map.on("load", () => {
  // below the labels of the map
  const firstSymbol = map.getStyle().layers.find((l) => l.type === "symbol")?.id;
  map.addLayer(layer, firstSymbol);
  map.addLayer(particles, firstSymbol);
});

Object.assign(window, { map, weather, layer, particles });
