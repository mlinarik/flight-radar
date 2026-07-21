# ✈️ Flight Radar

A tiny local web app that shows aircraft flying near you on a live map, using the
[OpenSky Network REST API](https://openskynetwork.github.io/opensky-api/rest.html).

- Uses your browser's geolocation to center on you (falls back to JFK if denied).
- Draws a radius circle and plots live aircraft as rotating plane icons.
- Click a plane for callsign, country, altitude, speed, and heading.
- Auto-refreshes every ~12 seconds.

A small Node/Express backend proxies OpenSky (to avoid CORS, cache responses, and
keep any API credentials off the client).

## Run with Docker

```bash
docker compose up --build
```

Then open http://localhost:3000 and allow location access.

To stop: `Ctrl+C`, then `docker compose down`.

## Run without Docker

Requires Node.js 20+ (for built-in `fetch`).

```bash
npm install
npm start
```

## API credentials (optional but recommended)

Anonymous OpenSky access works but has a small daily request budget and can return
`429 Too Many Requests`. For a larger quota, create an API client at
<https://opensky-network.org> (My Account → API Client), then:

```bash
cp .env.example .env
# edit .env and fill in OPENSKY_CLIENT_ID / OPENSKY_CLIENT_SECRET
docker compose up --build
```

The backend requests an OAuth2 token automatically when credentials are present.

## How it works

- `GET /api/flights?lat=..&lon=..&radius=<km>` converts your location + radius into a
  bounding box and calls OpenSky `/states/all`, then normalizes the state vectors.
- Responses are cached for ~8s server-side so frequent polling doesn't burn quota.

## Notes

- Coverage depends on OpenSky's crowd-sourced receivers; some areas (especially over
  oceans) have sparse data.
- Altitudes/speeds are shown in metric and imperial.
