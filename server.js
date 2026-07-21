import rateLimit from 'express-rate-limit';

import helmet from 'helmet';
const csrf = require('csurf');

const csrfProtection = csrf({ cookie: true });import express from "express";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

const app = express();
app.use(helmet());
const PORT = process.env.PORT || 3000;

// Optional OpenSky OAuth2 client credentials.
// Anonymous access works but has a low daily request budget. Create a client at
// https://opensky-network.org/ (My Account -> API Client) and set these env vars
// to get a much larger quota.
const CLIENT_ID = process.env.OPENSKY_CLIENT_ID;
const CLIENT_SECRET = process.env.OPENSKY_CLIENT_SECRET;

const TOKEN_URL =
  "https://auth.opensky-network.org/auth/realms/opensky-network/protocol/openid-connect/token";
const STATES_URL = "https://opensky-network.org/api/states/all";

// Simple in-memory cache so we don't blow through the OpenSky rate limit when
// the browser polls frequently.
let tokenCache = { token: null, expiresAt: 0 };
const statesCache = new Map(); // key -> { data, expiresAt }
const CACHE_TTL_MS = 8000; // OpenSky data resolution is ~5-10s anyway

// Usage tracking. `remaining` mirrors OpenSky's X-Rate-Limit-Remaining header
// (your daily credit balance). `upstreamRequests` counts calls that actually hit
// OpenSky (cache hits are excluded). `servedFromCache` counts saved calls.
const usage = {
  authenticated: Boolean(CLIENT_ID && CLIENT_SECRET),
  remaining: null,
  upstreamRequests: 0,
  servedFromCache: 0,
  lastRequestAt: null,
  startedAt: new Date().toISOString(),
};

async function getToken() {
  if (!CLIENT_ID || !CLIENT_SECRET) return null;
  if (tokenCache.token && Date.now() < tokenCache.expiresAt) {
    return tokenCache.token;
  }
  const body = new URLSearchParams({
    grant_type: "client_credentials",
    client_id: CLIENT_ID,
    client_secret: CLIENT_SECRET,
  });
  const res = await fetch(TOKEN_URL, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body,
  });
  if (!res.ok) {
    throw new Error(`Token request failed: ${res.status} ${await res.text()}`);
  }
  const json = await res.json();
  tokenCache = {
    token: json.access_token,
    // refresh a bit before actual expiry
    expiresAt: Date.now() + (json.expires_in - 30) * 1000,
  };
  return tokenCache.token;
}

function publicUsage(fromCache) {
  const dailyLimit = usage.authenticated ? 4000 : 400;
  return {
    authenticated: usage.authenticated,
    remaining: usage.remaining, // credits left today (from OpenSky), null until first live call
    dailyLimit, // approximate; OpenSky's documented daily budget
    upstreamRequests: usage.upstreamRequests, // real OpenSky calls this session
    servedFromCache: usage.servedFromCache, // calls avoided by the 8s cache
    lastRequestAt: usage.lastRequestAt,
    servedFromCacheNow: Boolean(fromCache),
  };
}

// GET /api/usage — current session + quota snapshot
app.get("/api/usage", (_req, res) => {
  res.json({ ...publicUsage(false), sessionStartedAt: usage.startedAt });
});

// GET /api/flights?lat=..&lon=..&radius=..(km)
app.post("/api/flights", csrfProtection, async (req, res) => {
  const lat = Number(req.query.lat);
if (lat < -90 || lat > 90) {
  return res.status(400).json({ error: 'Invalid latitude value' });
}
  const lon = Number(req.query.lon);
if (lon < -180 || lon > 180) {
  return res.status(400).json({ error: 'Invalid longitude value' });
}
  const radiusKm = Number(req.query.radius) || 100;
if (radiusKm <= 0) {
  return res.status(400).json({ error: 'Invalid radius value' });
}

  if (!Number.isFinite(lat) || !Number.isFinite(lon)) {
    return res.status(400).json({ error: "lat and lon are required numbers" });
  }

  // Convert a radius in km into a lat/lon bounding box.
  const latDelta = radiusKm / 111; // ~111 km per degree of latitude
  const lonDelta = radiusKm / (111 * Math.cos((lat * Math.PI) / 180) || 1);
  const lamin = lat - latDelta;
  const lamax = lat + latDelta;
  const lomin = lon - lonDelta;
  const lomax = lon + lonDelta;

  const params = new URLSearchParams({
    lamin: lamin.toFixed(4),
    lamax: lamax.toFixed(4),
    lomin: lomin.toFixed(4),
    lomax: lomax.toFixed(4),
  });
  const url = `${STATES_URL}?${params}`;

  const cached = statesCache.get(url);
  if (cached && Date.now() < cached.expiresAt) {
    usage.servedFromCache++;
    return res.json({ ...cached.data, usage: publicUsage(true) });
  }

  try {
    const headers = {};
    const token = await getToken();
    if (token) headers.Authorization = `Bearer ${token}`;

    const upstream = await fetch(url, { headers });
    if (upstream.status === 429) {
      return res
        .status(429)
        .json({ error: "Rate limited by OpenSky. Try again shortly or add API credentials." });
    }
    // Record usage from the response headers (present even on errors).
    usage.upstreamRequests++;
    usage.lastRequestAt = new Date().toISOString();
    const remainingHeader = upstream.headers.get("x-rate-limit-remaining");
    if (remainingHeader != null) usage.remaining = Number(remainingHeader);

    if (!upstream.ok) {
      return res
        .status(502)
        .json({ error: `OpenSky error: ${upstream.status}` });
    }
    const raw = await upstream.json();

    // OpenSky state vector indexes (see REST API docs).
    const flights = (raw.states || []).map((s) => ({
      icao24: s[0],
      callsign: (s[1] || "").trim(),
      originCountry: s[2],
      lon: s[5],
      lat: s[6],
      baroAltitude: s[7], // meters
      onGround: s[8],
      velocity: s[9], // m/s
      heading: s[10], // degrees (true track)
      verticalRate: s[11], // m/s
      geoAltitude: s[13], // meters
    }));

    const payload = {
      time: raw.time,
      center: { lat, lon },
      radiusKm,
      count: flights.length,
      flights: flights.filter((f) => f.lat != null && f.lon != null),
    };

    statesCache.set(url, { data: payload, expiresAt: Date.now() + CACHE_TTL_MS });
    res.json({ ...payload, usage: publicUsage(false) });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Failed to fetch flights", detail: String(err) });
  }
});

app.use(express.static(path.join(__dirname, "public")));

app.listen(PORT, () => {
  console.log(`Flight Radar running at http://localhost:${PORT}`);
  console.log(
    CLIENT_ID
      ? "Using OpenSky API credentials."
      : "Using anonymous OpenSky access (limited quota)."
  );
});
