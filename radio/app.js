const MIN = 60 * 1000;
const PRODUCT = "reecehaigh.com radio";
const VERSION = "1.0";

// Base URL for every Plex API / media request. "/plex" is a same-origin
// Cloudflare Worker (see ../radio-worker/) that proxies to the Plex server and
// rewrites the CORS header Plex otherwise pins to https://app.plex.tv — which
// is what stops this page, served from https://reecehaigh.com, from calling a
// Plex server directly in the browser. Because the Worker resolves the server
// itself (preferring the Relay node), the client-side discovery below is
// skipped while this is set. Set to "" to fall back to direct discovery.
const PLEX_BASE_URL = "/plex";

// iOS Safari's address/tab bar shows and hides as you scroll, and CSS vh/dvh
// units don't reliably track that across iOS Safari versions — visualViewport
// (or innerHeight as a fallback) does. Drives the --vh custom property that
// .screen's height is calculated from.
function setViewportHeight() {
  const h = window.visualViewport ? window.visualViewport.height : window.innerHeight;
  document.documentElement.style.setProperty("--vh", `${h * 0.01}px`);
}
setViewportHeight();
window.addEventListener("resize", setViewportHeight);
window.addEventListener("orientationchange", setViewportHeight);
if (window.visualViewport) {
  window.visualViewport.addEventListener("resize", setViewportHeight);
}

const store = {
  get clientId() {
    let id = localStorage.getItem("plex_client_id");
    if (!id) {
      id = crypto.randomUUID();
      localStorage.setItem("plex_client_id", id);
    }
    return id;
  },
  get token() { return localStorage.getItem("plex_token"); },
  set token(v) { v ? localStorage.setItem("plex_token", v) : localStorage.removeItem("plex_token"); },
  get server() {
    const raw = localStorage.getItem("plex_server");
    return raw ? JSON.parse(raw) : null;
  },
  set server(v) { v ? localStorage.setItem("plex_server", JSON.stringify(v)) : localStorage.removeItem("plex_server"); },
  get musicSectionKey() { return localStorage.getItem("plex_music_section"); },
  set musicSectionKey(v) { v ? localStorage.setItem("plex_music_section", v) : localStorage.removeItem("plex_music_section"); },
  get theme() { const v = localStorage.getItem("plex_theme"); return v === "light" || v === "auto" ? v : "dark"; },
  set theme(v) { localStorage.setItem("plex_theme", v); },
  get accentMode() { return localStorage.getItem("plex_accent") === "amber" ? "amber" : "art"; },
  set accentMode(v) { localStorage.setItem("plex_accent", v); },
  get crossfadeSeconds() { const v = parseInt(localStorage.getItem("plex_crossfade_s"), 10); return v >= 2 && v <= 12 ? v : 8; },
  set crossfadeSeconds(v) { localStorage.setItem("plex_crossfade_s", String(v)); },
  get skipBack() { const v = parseInt(localStorage.getItem("plex_skip_back"), 10); return [10, 15, 30].includes(v) ? v : 15; },
  set skipBack(v) { localStorage.setItem("plex_skip_back", String(v)); },
  get skipFwd() { const v = parseInt(localStorage.getItem("plex_skip_fwd"), 10); return [15, 30, 45, 60].includes(v) ? v : 30; },
  set skipFwd(v) { localStorage.setItem("plex_skip_fwd", String(v)); },
  get bookRate() { const v = parseFloat(localStorage.getItem("plex_book_rate")); return v >= 0.5 && v <= 3 ? v : 1; },
  set bookRate(v) { localStorage.setItem("plex_book_rate", String(v)); },
  get shuffle() { return localStorage.getItem("plex_shuffle") === "1"; },
  set shuffle(v) { localStorage.setItem("plex_shuffle", v ? "1" : "0"); },
  get repeatMode() { return localStorage.getItem("plex_repeat") || "off"; },
  set repeatMode(v) { localStorage.setItem("plex_repeat", v); },
  get radioMode() { return localStorage.getItem("plex_radio") === "1"; },
  set radioMode(v) { localStorage.setItem("plex_radio", v ? "1" : "0"); },
  // Defaults on — most people want smooth transitions once the feature exists.
  get crossfade() { return localStorage.getItem("plex_crossfade") !== "0"; },
  set crossfade(v) { localStorage.setItem("plex_crossfade", v ? "1" : "0"); },
  get volume() {
    const v = parseFloat(localStorage.getItem("plex_volume"));
    return isFinite(v) ? v : 1;
  },
  set volume(v) { localStorage.setItem("plex_volume", String(v)); },
  // The in-progress queue/track/position — restored on reopen so a killed
  // background tab (very common for an iOS PWA) or a plain refresh doesn't
  // throw away what was playing.
  get playbackState() {
    const raw = localStorage.getItem("plex_playback_state");
    if (!raw) return null;
    try { return JSON.parse(raw); } catch (e) { return null; }
  },
  set playbackState(v) {
    if (!v) { localStorage.removeItem("plex_playback_state"); return; }
    // A big "All Tracks" queue serialized every few seconds can occasionally
    // blow the localStorage quota — that's fine, resuming is a nice-to-have,
    // not worth surfacing an error over.
    try { localStorage.setItem("plex_playback_state", JSON.stringify(v)); } catch (e) { /* ignore */ }
  },
};

// ---------- Plex OAuth ----------

async function plexLogin(statusEl) {
  // Open the popup synchronously on the click, before any await, so
  // browsers don't treat it as an unrequested popup and block it.
  const popup = window.open("", "plex-auth", "width=480,height=700");

  const headers = {
    "Accept": "application/json",
    "X-Plex-Product": PRODUCT,
    "X-Plex-Version": VERSION,
    "X-Plex-Client-Identifier": store.clientId,
  };

  statusEl.textContent = "Requesting sign-in code…";
  const pinRes = await fetch("https://plex.tv/api/v2/pins", {
    method: "POST",
    headers: { ...headers, "Content-Type": "application/x-www-form-urlencoded" },
    body: "strong=true",
  });
  const pin = await pinRes.json();

  const authUrl = `https://app.plex.tv/auth#?clientID=${encodeURIComponent(store.clientId)}` +
    `&code=${encodeURIComponent(pin.code)}` +
    `&context[device][product]=${encodeURIComponent(PRODUCT)}`;

  if (popup && !popup.closed) {
    popup.location.href = authUrl;
  } else {
    window.open(authUrl, "plex-auth", "width=480,height=700");
  }
  statusEl.textContent = "Waiting for you to sign in…";

  const token = await new Promise((resolve, reject) => {
    const start = Date.now();
    const interval = setInterval(async () => {
      if (Date.now() - start > 3 * 60 * 1000) {
        clearInterval(interval);
        reject(new Error("Sign-in timed out"));
        return;
      }
      try {
        const r = await fetch(`https://plex.tv/api/v2/pins/${pin.id}`, { headers });
        const data = await r.json();
        if (data.authToken) {
          clearInterval(interval);
          resolve(data.authToken);
        }
      } catch (e) { /* keep polling */ }
    }, 2000);
  });

  if (popup && !popup.closed) popup.close();
  store.token = token;
  return token;
}

// ---------- Plex API ----------

// Builds the error for a failed request. The proxy's 502 explains *why* in its
// body, and the sign-in screen shows `details`, so keep a short piece of it.
async function plexError(res, path) {
  let body = "";
  try { body = (await res.text()).trim().slice(0, 400); } catch (e) { /* no body */ }
  const err = new Error(`Plex request failed: ${path} (${res.status})`);
  if (body && !body.startsWith("<")) err.details = body.split("\n");
  return err;
}

class PlexAPI {
  constructor(baseUrl, token) {
    this.baseUrl = baseUrl.replace(/\/$/, "");
    this.token = token;
    // Session-only (in-memory) cache for library-wide reads. Nothing is written
    // to browser storage, so it disappears when the tab is closed.
    this._cache = new Map(); // key -> { at, value: Promise }
    // Music libraries that "All music libraries" (sectionKey "all") covers. Set at
    // sign-in; audiobook libraries are left out of it on purpose.
    this.musicKeys = [];
  }

  // Runs fn for one library, or for every library in "all" mode, flattening the lists.
  _over(sectionKey, fn) {
    if (sectionKey !== "all") return fn(sectionKey);
    return Promise.all(this.musicKeys.map(fn)).then(lists => lists.flat());
  }

  // Returns the cached value for `key` while it is younger than ttlMs; otherwise
  // runs fn. The promise itself is stored, so simultaneous callers share one
  // request, and a failed request is not cached.
  cached(key, ttlMs, fn) {
    const hit = this._cache.get(key);
    if (hit && Date.now() - hit.at < ttlMs) return hit.value;
    const value = fn();
    this._cache.set(key, { at: Date.now(), value });
    value.catch(() => { if (this._cache.get(key)?.value === value) this._cache.delete(key); });
    return value;
  }

  invalidate(prefix) {
    for (const k of [...this._cache.keys()]) if (k.startsWith(prefix)) this._cache.delete(k);
  }

  // After a track's rating changes, update every cached copy of it so views
  // built from the cache (Favorites, albums, search) stay correct without a refetch.
  patchCached(ratingKey, fields) {
    for (const { value } of this._cache.values()) {
      value.then((v) => {
        if (Array.isArray(v)) v.forEach((item) => { if (item && item.ratingKey === ratingKey) Object.assign(item, fields); });
      }).catch(() => {});
    }
  }

  async get(path) {
    const sep = path.includes("?") ? "&" : "?";
    const res = await fetch(`${this.baseUrl}${path}${sep}X-Plex-Token=${this.token}`, {
      headers: { Accept: "application/json" },
    });
    if (!res.ok) throw await plexError(res, path);
    const data = await res.json();
    return data.MediaContainer;
  }

  async request(method, path) {
    const sep = path.includes("?") ? "&" : "?";
    const res = await fetch(`${this.baseUrl}${path}${sep}X-Plex-Token=${this.token}`, {
      method,
      headers: { Accept: "application/json" },
    });
    if (!res.ok) throw await plexError(res, path);
    const text = await res.text();
    if (!text) return null;
    try { return JSON.parse(text).MediaContainer; } catch (e) { return null; }
  }

  async getRawText(path) {
    const sep = path.includes("?") ? "&" : "?";
    const res = await fetch(`${this.baseUrl}${path}${sep}X-Plex-Token=${this.token}`);
    if (!res.ok) throw await plexError(res, path);
    return res.text();
  }

  thumbUrl(thumbPath, size = 300) {
    if (!thumbPath) return "";
    const url = encodeURIComponent(thumbPath);
    return `${this.baseUrl}/photo/:/transcode?width=${size}&height=${size}&minSize=1&upscale=1&url=${url}&X-Plex-Token=${this.token}`;
  }

  streamUrl(part) {
    return `${this.baseUrl}${part.key}?X-Plex-Token=${this.token}`;
  }

  transcodeUrl(track) {
    const path = encodeURIComponent(`/library/metadata/${track.ratingKey}`);
    return `${this.baseUrl}/music/:/transcode/universal/start.mp3?path=${path}` +
      `&mediaIndex=0&partIndex=0&protocol=http&fastSeek=1&directPlay=0&directStream=0&audioBoost=100` +
      `&X-Plex-Client-Identifier=${store.clientId}&X-Plex-Product=${encodeURIComponent(PRODUCT)}` +
      `&X-Plex-Token=${this.token}`;
  }

  getMusicSections() {
    return this.get("/library/sections").then(c =>
      (c.Directory || []).filter(d => d.type === "artist")
    );
  }

  getArtists(sectionKey) {
    return this.cached(`artists:${sectionKey}`, 10 * MIN, () =>
      this._over(sectionKey, k => this.get(`/library/sections/${k}/all`).then(c => c.Metadata || [])));
  }

  // One request for every album, instead of one getChildren() per artist.
  getAllAlbums(sectionKey) {
    return this.cached(`albums:${sectionKey}`, 10 * MIN, () =>
      this._over(sectionKey, k => this.get(`/library/sections/${k}/all?type=9`).then(c => c.Metadata || [])));
  }

  getRecentlyAdded(sectionKey) {
    return this.cached(`recentAdded:${sectionKey}`, 2 * MIN, () =>
      this._over(sectionKey, k => this.get(`/library/sections/${k}/recentlyAdded`).then(c => c.Metadata || []))
        .then(items => sectionKey === "all" ? items.sort((a, b) => (b.addedAt || 0) - (a.addedAt || 0)) : items));
  }

  // Albums ordered by last play. Plex puts never-played albums last, so those
  // are filtered out client-side rather than relying on a filter query.
  getRecentlyPlayed(sectionKey) {
    return this.cached(`recentPlayed:${sectionKey}`, 30 * 1000, () =>
      this._over(sectionKey, k => this.get(`/library/sections/${k}/all?type=9&sort=lastViewedAt:desc&X-Plex-Container-Start=0&X-Plex-Container-Size=40`)
        .then(c => c.Metadata || []))
        .then(items => items.filter(a => a.lastViewedAt).sort((a, b) => b.lastViewedAt - a.lastViewedAt).slice(0, 20)));
  }

  getPlaylists() {
    return this.cached("playlists", 5 * MIN, () =>
      this.get("/playlists?playlistType=audio").then(c =>
        (c.Metadata || []).filter(p => p.playlistType === "audio")));
  }

  // Artists, albums and tracks matching `query`, as three parallel searches.
  async searchAll(sectionKey, query) {
    const q = encodeURIComponent(query);
    const one = (type, size) =>
      this._over(sectionKey, k =>
        this.get(`/library/sections/${k}/search?query=${q}&type=${type}&X-Plex-Container-Start=0&X-Plex-Container-Size=${size}`)
          .then(c => c.Metadata || []).catch(() => []));
    const [artists, albums, tracks] = await Promise.all([one(8, 12), one(9, 12), one(10, 25)]);
    return { artists, albums, tracks };
  }

  // The most recently played track (seed for the Sonic Mix), or null.
  async getLastPlayedTrack(sectionKey) {
    const lists = await this._over(sectionKey, k =>
      this.get(`/library/sections/${k}/all?type=10&sort=lastViewedAt:desc&X-Plex-Container-Start=0&X-Plex-Container-Size=1`)
        .then(c => c.Metadata || []));
    const t = lists.filter(x => x.lastViewedAt).sort((a, b) => b.lastViewedAt - a.lastViewedAt)[0];
    return t || null;
  }

  getAllLeaves(ratingKey) {
    return this.get(`/library/metadata/${ratingKey}/allLeaves`).then(c => c.Metadata || []);
  }

  getPlaylistItems(ratingKey) {
    return this.get(`/playlists/${ratingKey}/items`).then(c => c.Metadata || []);
  }

  // Playlist item URIs are addressed as server://<machineIdentifier>/... rather
  // than by plain ratingKey — cached since it's the same for every call in a
  // session and each lookup is one more round trip before the action completes.
  async getMachineIdentifier() {
    if (!this._machineId) {
      const c = await this.get("/");
      this._machineId = c.machineIdentifier;
    }
    return this._machineId;
  }

  async createPlaylist(title, ratingKey) {
    const machineId = await this.getMachineIdentifier();
    const uri = encodeURIComponent(`server://${machineId}/com.plexapp.plugins.library/library/metadata/${ratingKey}`);
    const c = await this.request("POST", `/playlists?type=audio&smart=0&title=${encodeURIComponent(title)}&uri=${uri}`);
    this.invalidate("playlists");
    return c?.Metadata?.[0];
  }

  async renamePlaylist(playlistRatingKey, title) {
    await this.request("PUT", `/playlists/${playlistRatingKey}?title=${encodeURIComponent(title)}`);
    this.invalidate("playlists");
  }

  async deletePlaylist(playlistRatingKey) {
    await this.request("DELETE", `/playlists/${playlistRatingKey}`);
    this.invalidate("playlists");
  }

  // playlistItemID (not ratingKey) identifies one entry, so a track that is in
  // the playlist twice can be removed individually.
  async removeFromPlaylist(playlistRatingKey, playlistItemID) {
    await this.request("DELETE", `/playlists/${playlistRatingKey}/items/${playlistItemID}`);
    this.invalidate("playlists");
  }

  // Creates a playlist from many tracks. Keys go in the URI, so they are sent in
  // chunks to keep each request a sensible length.
  async createPlaylistFromTracks(title, ratingKeys) {
    const chunks = [];
    for (let i = 0; i < ratingKeys.length; i += 50) chunks.push(ratingKeys.slice(i, i + 50));
    const playlist = await this.createPlaylist(title, chunks[0].join(","));
    for (const chunk of chunks.slice(1)) await this.addToPlaylist(playlist.ratingKey, chunk.join(","));
    return playlist;
  }

  // Adds many tracks in chunks, keeping each request URL a sensible length.
  async addManyToPlaylist(playlistRatingKey, ratingKeys) {
    for (let i = 0; i < ratingKeys.length; i += 50) {
      await this.addToPlaylist(playlistRatingKey, ratingKeys.slice(i, i + 50).join(","));
    }
  }

  async addToPlaylist(playlistRatingKey, ratingKey) {
    const machineId = await this.getMachineIdentifier();
    const uri = encodeURIComponent(`server://${machineId}/com.plexapp.plugins.library/library/metadata/${ratingKey}`);
    await this.request("PUT", `/playlists/${playlistRatingKey}/items?uri=${uri}`);
    this.invalidate("playlists");
  }

  // Plex's rating scale is 0-10 (half-star increments) with no dedicated
  // "favorite" flag — every Plex client, Plexamp included, uses a rating of
  // 10 (5 stars) as its "favorite" signal, and -1 to clear it back to unrated.
  async rate(ratingKey, rating) {
    await this.request("PUT", `/:/rate?key=${ratingKey}&identifier=com.plexapp.plugins.library&rating=${rating}`);
    this.patchCached(String(ratingKey), { userRating: rating === -1 ? undefined : rating });
  }

  getFacet(sectionKey, facet, type) {
    return this.cached(`facet:${sectionKey}:${facet}:${type}`, 10 * MIN, () =>
      this.get(`/library/sections/${sectionKey}/${facet}?type=${type}`).then(c => c.Directory || []));
  }

  getFilteredItems(sectionKey, filterField, tagKey, resultType) {
    return this.get(`/library/sections/${sectionKey}/all?type=${resultType}&${filterField}=${tagKey}`).then(c => c.Metadata || []);
  }

  getTrackCount(sectionKey) {
    return this.cached(`trackCount:${sectionKey}`, 10 * MIN, () =>
      this._over(sectionKey, k => this.get(`/library/sections/${k}/all?type=10&X-Plex-Container-Start=0&X-Plex-Container-Size=0`)
        .then(c => c.totalSize ?? 0)).then(n => Array.isArray(n) ? n.reduce((a, b) => a + b, 0) : n));
  }

  getAllTracks(sectionKey) {
    return this.cached(`tracks:${sectionKey}`, 10 * MIN, () =>
      this._over(sectionKey, k => this.get(`/library/sections/${k}/all?type=10`).then(c => c.Metadata || [])));
  }

  getFolder(sectionKey, parentId) {
    const q = parentId ? `?parent=${parentId}` : "";
    return this.get(`/library/sections/${sectionKey}/folder${q}`).then(c => c.Metadata || []);
  }

  getSonicallySimilar(ratingKey, limit = 20) {
    return this.get(`/library/metadata/${ratingKey}/nearest?type=10&limit=${limit}`).then(c => c.Metadata || []);
  }

  reportScrobble(ratingKey) {
    // Marks a track as played (view count / recently-played history in Plex
    // itself) — fire-and-forget, matches what Plexamp and the official
    // clients do once a track has mostly finished playing.
    const url = `${this.baseUrl}/:/scrobble?key=${ratingKey}&identifier=com.plexapp.plugins.library&X-Plex-Token=${this.token}`;
    fetch(url).catch(() => {});
    this.invalidate("recentPlayed:"); // so Home shows this album next time
  }

  // Saves the playback position to Plex (viewOffset), so a book resumes on any device.
  reportTimeline(track, ms, state) {
    const rk = track.ratingKey;
    const url = `${this.baseUrl}/:/timeline?ratingKey=${rk}&key=${encodeURIComponent(`/library/metadata/${rk}`)}` +
      `&identifier=com.plexapp.plugins.library&state=${state}&time=${ms}&duration=${track.duration || 0}` +
      `&X-Plex-Client-Identifier=${store.clientId}&X-Plex-Product=${encodeURIComponent(PRODUCT)}&X-Plex-Token=${this.token}`;
    fetch(url).catch(() => {});
  }

  getChildren(ratingKey) {
    return this.cached(`children:${ratingKey}`, 5 * MIN, () =>
      this.get(`/library/metadata/${ratingKey}/children`).then(c => c.Metadata || []));
  }

  search(sectionKey, query) {
    return this.get(`/library/sections/${sectionKey}/search?query=${encodeURIComponent(query)}&type=10`)
      .then(c => c.Metadata || []);
  }
}

// ---------- Server discovery ----------

// Plex re-picks which relay node a token gets assigned to on each fresh
// /api/v2/resources lookup, and some relay nodes reject a token outright
// (raw connection failure, not even a clean 401) — seen in practice for a
// token from a share accepted only minutes earlier, while a long-established
// token sails through the same node fine. Re-querying resources from scratch
// a few times gives a real chance of landing on a relay node that accepts
// this token, rather than giving up after whatever assignment came first.
async function discoverServer(token, onAttempt) {
  const attempts = 3;
  let lastErr;
  for (let i = 0; i < attempts; i++) {
    if (onAttempt) onAttempt(i + 1, attempts);
    try {
      return await discoverServerOnce(token);
    } catch (e) {
      lastErr = e;
      if (i < attempts - 1) await new Promise(r => setTimeout(r, 1500));
    }
  }
  throw lastErr;
}

async function discoverServerOnce(token) {
  const res = await fetch("https://plex.tv/api/v2/resources?includeHttps=1&includeRelay=1", {
    headers: {
      Accept: "application/json",
      "X-Plex-Token": token,
      "X-Plex-Client-Identifier": store.clientId,
      // Identify as a full client — plex.tv is more consistent about handing
      // back the relay connection and the complete connection list when the
      // request carries the same product/version as the sign-in call.
      "X-Plex-Product": PRODUCT,
      "X-Plex-Version": VERSION,
    },
  });
  const resources = await res.json();
  const servers = resources.filter(r => (r.provides || "").includes("server"));

  // Plex running with `network_mode: host` alongside other Docker projects
  // reports every bridge-network gateway (172.16.0.0/12) to plex.tv as a
  // "local" connection. None are ever reachable from a real client, and each
  // dead address otherwise burns a full probe timeout — drop them outright.
  const isDockerBridgeIP = (uri) => {
    const m = uri.match(/https?:\/\/(\d+)-(\d+)-\d+-\d+\./);
    if (!m) return false;
    const a = parseInt(m[1], 10), b = parseInt(m[2], 10);
    return a === 172 && b >= 16 && b <= 31;
  };

  // Priority tiers: LAN first (fastest at home), then a direct remote
  // connection, then Plex Relay last — relay is bandwidth-capped and resets
  // sustained audio streams, but it's the only path that works for a remote
  // listener when the server has a dynamic public IP and no port forwarding.
  // Relay nodes are also slow to first byte and rotate per lookup, so give
  // them a longer timeout.
  const tierOf = (c) => c.relay ? 2 : (c.local ? 0 : 1);
  const timeoutFor = (c) => c.relay ? 12000 : 6000;

  const probe = async (uri, ms) => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), ms);
    try {
      const r = await fetch(`${uri}/identity?X-Plex-Token=${token}`, { signal: controller.signal });
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      return true;
    } finally {
      clearTimeout(timer);
    }
  };

  const failures = [];
  for (const server of servers) {
    // De-dupe by URI and drop the Docker bridge noise before probing.
    const seen = new Set();
    const conns = (server.connections || []).filter((c) => {
      if (!c.uri || seen.has(c.uri) || isDockerBridgeIP(c.uri)) return false;
      seen.add(c.uri);
      return true;
    });
    if (!conns.some((c) => c.relay)) {
      failures.push(`${server.name} → plex.tv offered no relay connection for this token`);
    }

    // One tier at a time; every candidate in a tier is probed in parallel so
    // a single dead address can't hold up a live one behind it.
    for (const tier of [0, 1, 2]) {
      const group = conns.filter((c) => tierOf(c) === tier);
      if (!group.length) continue;
      const results = await Promise.allSettled(
        group.map((c) => probe(c.uri, timeoutFor(c)).then(() => c))
      );
      const hit = results.find((r) => r.status === "fulfilled");
      if (hit) {
        const c = hit.value;
        console.log(`Plex: using ${c.uri}`, { local: !!c.local, relay: !!c.relay });
        return { name: server.name, uri: c.uri, relay: !!c.relay };
      }
      results.forEach((r, i) => {
        const e = r.reason;
        const why = e && (e.name === "AbortError" || e.name === "TimeoutError")
          ? "timed out"
          : (e && e.message) || String(e);
        failures.push(`${group[i].uri} → ${why}`);
      });
    }
  }
  console.warn("Plex server discovery failed for these connections:", failures);
  const err = new Error(
    servers.length
      ? `Could not reach any Plex server (${failures.length} attempted). If you're not on ` +
        `the server's home network, the owner needs Plex Relay enabled or a reachable remote connection.`
      : "Your Plex account has no shared servers — check the share invite was accepted"
  );
  err.details = failures;
  throw err;
}

// ---------- App state ----------

let api = null;
let musicSectionKey = null;
let sectionTitles = new Map(); // library key -> title

// Audiobook libraries are recognised by name. Their tracks get speed + skip
// controls, resume position and progress saved to Plex; they stay out of
// "All music libraries" and the mixes.
const isBookTitle = (t) => /audiobook/i.test(t || "");
function isBookTrack(t) {
  if (!t) return false;
  const key = t.librarySectionID != null ? String(t.librarySectionID) : musicSectionKey;
  return isBookTitle(sectionTitles.get(String(key)));
}
let queue = [];       // current list of tracks, natural order
let order = [];       // playback order — indices into `queue`
let orderPos = -1;    // position within `order`
let shuffleOn = store.shuffle;
let repeatMode = store.repeatMode; // "off" | "all" | "one"
let scrobbledCurrent = false; // whether the current track has already been reported played to Plex
let radioOn = store.radioMode;
// iOS Safari ignores HTMLMediaElement.volume (always reads back 1), so a
// crossfade there would just play both tracks at full volume together.
const VOLUME_CONTROLLABLE = (() => {
  const a = new Audio();
  a.volume = 0.5;
  return a.volume === 0.5;
})();
let crossfadeOn = store.crossfade && VOLUME_CONTROLLABLE;
if (!VOLUME_CONTROLLABLE) document.querySelectorAll(".np-volume").forEach((n) => n.classList.add("hidden"));
let folderStack = [{ parentId: null, label: "Folders" }];

const LIBRARY_CATEGORIES = [
  { id: "genre-artist", label: "Artist Genres", noun: "genres", facet: "genre", facetType: 8, filterField: "genre", resultType: 8 },
  { id: "genre-album", label: "Album Genres", noun: "genres", facet: "genre", facetType: 9, filterField: "genre", resultType: 9 },
  { id: "style", label: "Styles", noun: "styles", facet: "style", facetType: 9, filterField: "style", resultType: 9 },
  { id: "mood", label: "Moods", noun: "moods", facet: "mood", facetType: 9, filterField: "mood", resultType: 9 },
  { id: "label", label: "Record Labels", noun: "labels", facet: "studio", facetType: 9, filterField: "studio", resultType: 9 },
];

const el = (id) => document.getElementById(id);

// ---------- Theme ----------
// The same two lines run in <head> before first paint to avoid a flash.
const lightQuery = window.matchMedia("(prefers-color-scheme: light)");
function resolvedTheme() {
  return store.theme === "light" || (store.theme === "auto" && lightQuery.matches) ? "light" : "dark";
}
function applyTheme() {
  const theme = resolvedTheme();
  document.documentElement.dataset.theme = theme;
  const meta = document.querySelector('meta[name="theme-color"]');
  if (meta) meta.content = theme === "light" ? "#f6f6f7" : "#09090b";
  if (typeof lastArtUrl !== "undefined" && lastArtUrl) applyArtColors(lastArtUrl); // accent lightness depends on theme
}
lightQuery.addEventListener("change", () => { if (store.theme === "auto") applyTheme(); });

// Inline SVG icons from the sprite at the top of index.html (stroke follows
// currentColor, so colour/active state is plain CSS).
const icon = (name) => `<svg class="ico" aria-hidden="true"><use href="#i-${name}"/></svg>`;
const TRACK_ACTIONS = `
      <button class="more-btn" title="More" aria-label="More actions" aria-haspopup="menu">${icon("more")}</button>
      <button class="favorite-btn" title="Favorite" aria-label="Favorite">${icon("star")}</button>`;

// Paints the filled part of a range slider (see the --pct rule in style.css).
function paintRange(input) {
  const max = parseFloat(input.max) || 100;
  input.style.setProperty("--pct", `${(input.value / max) * 100}%`);
}
document.addEventListener("input", (e) => {
  if (e.target.type === "range") paintRange(e.target);
});

// Plex metadata (titles, tags, search text) comes from file tags and is
// interpolated into innerHTML templates throughout, so it must be escaped.
const esc = (v) => String(v ?? "").replace(/[&<>"']/g, (c) =>
  ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

// Two <audio> elements so the next track can be preloaded — and, with
// crossfade on, faded in — while the current one is still playing. `audio`
// always points at whichever element is presently audible/current; `standby`
// is the other one, used to buffer (and optionally fade in) the upcoming
// track ahead of time. A hard-cut transition (manual skip, initial track
// load) just reuses `audio` in place and clears out `standby`.
const audioA = el("audio");
const audioB = el("audio-b");
audioA.preload = "auto";
audioB.preload = "auto";
let audio = audioA;
let standby = audioB;
let userVolume = store.volume;
audioA.volume = userVolume;
function setActiveElement(elx) {
  audio = elx;
  standby = elx === audioA ? audioB : audioA;
}

function formatTime(sec) {
  if (!isFinite(sec)) return "0:00";
  const m = Math.floor(sec / 60);
  const s = Math.floor(sec % 60).toString().padStart(2, "0");
  return `${m}:${s}`;
}

function fmtDuration(ms) {
  return formatTime((ms || 0) / 1000);
}

// ---------- Rendering ----------

const favBadge = (item) => isFavorited(item) ? `<span class="fav-badge" title="Favorite">${icon("star-fill")}</span>` : "";

function renderArtistCard(artist) {
  const div = document.createElement("div");
  div.className = "card artist";
  div.innerHTML = `
    ${favBadge(artist)}
    <img loading="lazy" src="${api.thumbUrl(artist.thumb)}" alt="">
    <div class="card-title">${esc(artist.title)}</div>
  `;
  div.onclick = () => showArtist(artist);
  return div;
}

function renderPlaylistCard(playlist) {
  const div = document.createElement("div");
  div.className = "card";
  const count = playlist.leafCount != null ? `${playlist.leafCount} track${playlist.leafCount === 1 ? "" : "s"}` : "";
  div.innerHTML = `
    <img loading="lazy" src="${api.thumbUrl(playlist.composite || playlist.thumb)}" alt="">
    <div class="card-title">${esc(playlist.title)}</div>
    <div class="card-sub">${count}</div>
  `;
  div.onclick = () => showPlaylistDetail(playlist);
  return div;
}

function renderAlbumCard(album) {
  const div = document.createElement("div");
  div.className = "card";
  div.innerHTML = `
    ${favBadge(album)}
    <img loading="lazy" src="${api.thumbUrl(album.thumb)}" alt="">
    <div class="card-title">${esc(album.title)}</div>
    <div class="card-sub">${esc(album.parentTitle)}</div>
  `;
  div.onclick = () => showAlbum(album);
  return div;
}

// Albums and artists carry a Plex rating just like tracks (10 = favorite). A
// list entry may not have it (e.g. an album opened from a track), so look it up.
async function loadRating(item) {
  if (item.userRating !== undefined || item._ratingLoaded) return;
  item._ratingLoaded = true;
  const c = await api.get(`/library/metadata/${item.ratingKey}`);
  const m = (c.Metadata || [])[0];
  if (m && m.userRating !== undefined) item.userRating = m.userRating;
}

function favoriteHeroButton(item) {
  const b = document.createElement("button");
  b.className = "btn-secondary btn-icon fav-hero";
  b.title = "Favorite";
  b.setAttribute("aria-label", "Favorite");
  paintFavoriteButton(b, item);
  b.onclick = () => toggleFavorite(item, b);
  loadRating(item).then(() => paintFavoriteButton(b, item)).catch(() => {});
  return b;
}

// Play / Shuffle buttons for albums, artists and playlists. `getTracks` may be
// async (artists fetch every track on demand). Play starts in order and turns
// shuffle off; Shuffle turns shuffle on and starts at a random track.
function heroActions(getTracks, { menu } = {}) {
  const wrap = document.createElement("div");
  wrap._book = false; // set by showAlbum once it knows the album is a book
  wrap.className = "hero-actions";
  wrap.innerHTML = `
    <button class="btn-primary" data-act="play">${icon("play")}<span>Play</span></button>
    <button class="btn-secondary" data-act="shuffle">${icon("shuffle")}<span>Shuffle</span></button>`;
  wrap.onclick = async (e) => {
    const btn = e.target.closest("button");
    if (!btn || !btn.dataset.act) return; // extra buttons (e.g. the playlist menu) handle themselves
    const shuffle = btn.dataset.act === "shuffle";
    try {
      const tracks = await getTracks();
      if (!tracks || !tracks.length) return showToast("Nothing to play");
      setShuffle(shuffle);
      const start = shuffle ? Math.floor(Math.random() * tracks.length) : (wrap._book ? bookResumeIndex(tracks) : 0);
      playQueue(tracks, start);
    } catch (err) {
      showToast("Couldn't load tracks");
    }
  };
  if (menu) {
    const more = document.createElement("button");
    more.className = "btn-secondary btn-icon";
    more.title = "More";
    more.setAttribute("aria-label", "More actions");
    more.setAttribute("aria-haspopup", "menu");
    more.innerHTML = icon("more");
    more.onclick = async () => {
      try {
        const tracks = await getTracks();
        if (!tracks || !tracks.length) return showToast("Nothing here yet");
        showMenu(more, [
          { label: "Play next", icon: "play-next", onClick: () => playNextMany(tracks) },
          { label: "Add to queue", icon: "plus", onClick: () => addManyToQueue(tracks) },
          { label: "Add to playlist…", icon: "playlist-add", onClick: () => openPlaylistPicker(tracks) },
          ...menu(tracks),
        ]);
      } catch (e) {
        showToast("Couldn't load tracks");
      }
    };
    wrap.appendChild(more);
  }
  return wrap;
}

// "1 hr 12 min" / "47 min"
function fmtLong(ms) {
  const mins = Math.round((ms || 0) / 60000);
  const h = Math.floor(mins / 60), m = mins % 60;
  return h ? `${h} hr${m ? ` ${m} min` : ""}` : `${m} min`;
}

// ---------- Back navigation ----------
// Each page registers a function that can draw it again. Opening a page from
// another pushes the one we left (and its scroll position), so Back returns to
// where you actually came from — e.g. artist -> album -> Back lands on the artist.

const navHistory = [];
let currentPage = null;
let goingBack = false;

function enterPage(render, kind) {
  render.kind = kind;
  // live search redraws replace each other instead of piling up
  const samePage = kind && currentPage && currentPage.kind === kind;
  if (!goingBack && currentPage && !samePage) {
    navHistory.push({ render: currentPage, scroll: el("content").scrollTop });
    if (navHistory.length > 40) navHistory.shift();
  }
  currentPage = render;
}

async function goBack(fallback) {
  const entry = navHistory.pop();
  if (!entry) return fallback();
  goingBack = true;
  let drawing;
  try { drawing = entry.render(); } finally { goingBack = false; }
  await drawing;
  el("content").scrollTop = entry.scroll;
}

function resetHistory() {
  navHistory.length = 0;
  currentPage = null;
}

function switchView(view) {
  document.querySelectorAll(".view").forEach(v => v.classList.add("hidden"));
  document.querySelectorAll(".nav-btn").forEach(b => b.classList.remove("active"));
  el(`view-${view}`).classList.remove("hidden");
  const btn = document.querySelector(`.nav-btn[data-view="${view}"]`);
  if (btn) btn.classList.add("active");
}

async function showHome() {
  enterPage(() => showHome());
  switchView("home");
  const container = el("view-home");
  const bookLib = musicSectionKey !== "all" && isBookTitle(sectionTitles.get(String(musicSectionKey)));
  container.innerHTML = `
    ${bookLib ? "" : `<div class="section-heading">Mixes</div><div class="shelf" id="home-mixes"></div>`}
    <div id="home-played" class="hidden">
      <div class="section-heading">${bookLib ? "Continue listening" : "Recently Played"}</div>
      <div class="shelf" id="home-played-shelf"></div>
    </div>
    <div class="section-heading">Recently Added</div>
    <div class="grid" id="home-grid"></div>`;
  const grid = el("home-grid");
  if (!bookLib) MIXES.forEach(m => el("home-mixes").appendChild(renderMixCard(m)));
  // Recently played is a nice-to-have: if the request fails or nothing has been
  // played yet, the section just stays hidden.
  api.getRecentlyPlayed(musicSectionKey).then((albums) => {
    if (!albums.length || container.classList.contains("hidden")) return;
    const shelf = el("home-played-shelf");
    shelf.innerHTML = "";
    albums.forEach(a => shelf.appendChild(renderAlbumCard(a)));
    el("home-played").classList.remove("hidden");
  }).catch(() => {});
  const items = await api.getRecentlyAdded(musicSectionKey);
  items.slice(0, 24).forEach(item => grid.appendChild(renderAlbumCard(item)));
}

// ---------- Artists / Albums: sort, filter, A–Z jump ----------

const cmp = (a, b) => String(a).localeCompare(String(b), undefined, { sensitivity: "base" });
const nameKey = (it) => (it.titleSort || it.title || "");
const BROWSE = {
  artists: {
    title: "Artists",
    card: (a) => renderArtistCard(a),
    sorts: [
      { id: "name", label: "A–Z", alpha: true, key: nameKey, fn: (a, b) => cmp(nameKey(a), nameKey(b)) },
      { id: "name-desc", label: "Z–A", alpha: true, key: nameKey, fn: (a, b) => cmp(nameKey(b), nameKey(a)) },
      { id: "added", label: "Recently added", fn: (a, b) => (b.addedAt || 0) - (a.addedAt || 0) },
    ],
    prefs: { sort: "name", genre: "", q: "" },
  },
  albums: {
    title: "Albums",
    card: (a) => renderAlbumCard(a),
    sorts: [
      { id: "year-desc", label: "Year (newest)", fn: (a, b) => (b.originallyAvailableAt || String(b.year || "")).localeCompare(a.originallyAvailableAt || String(a.year || "")) },
      { id: "year-asc", label: "Year (oldest)", fn: (a, b) => (a.originallyAvailableAt || String(a.year || "")).localeCompare(b.originallyAvailableAt || String(b.year || "")) },
      { id: "added", label: "Recently added", fn: (a, b) => (b.addedAt || 0) - (a.addedAt || 0) },
      { id: "name", label: "A–Z", alpha: true, key: nameKey, fn: (a, b) => cmp(nameKey(a), nameKey(b)) },
      { id: "artist", label: "Artist A–Z", alpha: true, key: (a) => a.parentTitle || "", fn: (a, b) => cmp(a.parentTitle || "", b.parentTitle || "") || cmp(nameKey(a), nameKey(b)) },
      { id: "played", label: "Recently played", fn: (a, b) => (b.lastViewedAt || 0) - (a.lastViewedAt || 0) },
    ],
    prefs: { sort: "year-desc", genre: "", q: "" },
  },
};

function letterOf(text) {
  const c = String(text).trim().charAt(0).toUpperCase();
  return /[A-Z]/.test(c) ? c : "#";
}

// Sort / genre / text-filter bar, an A–Z jump strip (for name-based sorts) and
// the card grid. Everything works on the already-loaded list, no extra requests.
function renderBrowse(kind, items, container) {
  const cfg = BROWSE[kind];
  const prefs = cfg.prefs;
  const genres = [...new Set(items.flatMap(it => (it.Genre || []).map(g => g.tag)))].sort(cmp);
  container.innerHTML = `
    <div class="section-heading">${cfg.title}</div>
    <div class="browse-bar">
      <input class="browse-filter" type="search" placeholder="Filter ${kind}…" aria-label="Filter ${kind}">
      <select class="browse-sort" aria-label="Sort">${cfg.sorts.map(s => `<option value="${s.id}">${esc(s.label)}</option>`).join("")}</select>
      ${genres.length ? `<select class="browse-genre" aria-label="Genre"><option value="">All genres</option>${genres.map(g => `<option>${esc(g)}</option>`).join("")}</select>` : ""}
      <span class="browse-count"></span>
    </div>
    <div class="az-bar hidden"></div>
    <div class="grid"></div>`;
  const q = container.querySelector(".browse-filter");
  const sortSel = container.querySelector(".browse-sort");
  const genreSel = container.querySelector(".browse-genre");
  const grid = container.querySelector(".grid");
  const az = container.querySelector(".az-bar");
  const count = container.querySelector(".browse-count");
  q.value = prefs.q;
  sortSel.value = prefs.sort;
  if (genreSel) genreSel.value = genres.includes(prefs.genre) ? prefs.genre : "";

  function apply() {
    const sort = cfg.sorts.find(s => s.id === prefs.sort) || cfg.sorts[0];
    const needle = prefs.q.trim().toLowerCase();
    const list = items
      .filter(it => !needle || `${it.title} ${it.parentTitle || ""}`.toLowerCase().includes(needle))
      .filter(it => !prefs.genre || (it.Genre || []).some(g => g.tag === prefs.genre))
      .sort(sort.fn);
    grid.innerHTML = "";
    const present = new Set();
    list.forEach((it) => {
      const card = cfg.card(it);
      if (sort.alpha) { const L = letterOf(sort.key(it)); card.dataset.letter = L; present.add(L); }
      grid.appendChild(card);
    });
    count.textContent = list.length === items.length ? `${items.length}` : `${list.length} of ${items.length}`;
    if (!list.length) grid.innerHTML = `<p style="color:var(--text-dim)">Nothing matches.</p>`;
    // A–Z strip only makes sense when the order is alphabetical
    az.classList.toggle("hidden", !sort.alpha || !list.length);
    az.innerHTML = "";
    if (sort.alpha) {
      const letters = ["#", ..."ABCDEFGHIJKLMNOPQRSTUVWXYZ"];
      letters.forEach((L) => {
        const b = document.createElement("button");
        b.textContent = L;
        b.disabled = !present.has(L);
        b.onclick = () => grid.querySelector(`[data-letter="${L}"]`)?.scrollIntoView({ block: "start", behavior: "smooth" });
        az.appendChild(b);
      });
    }
  }
  let t;
  q.oninput = () => { clearTimeout(t); t = setTimeout(() => { prefs.q = q.value; apply(); }, 150); };
  sortSel.onchange = () => { prefs.sort = sortSel.value; apply(); };
  if (genreSel) genreSel.onchange = () => { prefs.genre = genreSel.value; apply(); };
  apply();
}

async function showArtists() {
  enterPage(() => showArtists());
  switchView("artists");
  const container = el("view-artists");
  container.innerHTML = `<div class="section-heading">Artists</div><p style="color:var(--text-dim)">Loading…</p>`;
  renderBrowse("artists", await api.getArtists(musicSectionKey), container);
}

async function showAlbums() {
  enterPage(() => showAlbums());
  switchView("albums");
  const container = el("view-albums");
  container.innerHTML = `<div class="section-heading">Albums</div><p style="color:var(--text-dim)">Loading…</p>`;
  renderBrowse("albums", await api.getAllAlbums(musicSectionKey), container);
}

async function showArtist(artist) {
  enterPage(() => showArtist(artist));
  switchView("albums");
  const container = el("view-albums");
  container.innerHTML = `
    <button class="back-btn" id="artist-back">&larr; Back</button>
    <div class="section-heading">${esc(artist.title)}</div>
    <div class="sub dim" id="artist-stats" style="margin:-0.6em 0 0.8em"></div>
    <div id="artist-actions"></div>
    <div class="grid" id="artist-albums-grid"></div>
  `;
  el("artist-back").onclick = () => goBack(showArtists);
  const artistActions = heroActions(() => api.getAllLeaves(artist.ratingKey), { menu: () => [] });
  artistActions.appendChild(favoriteHeroButton(artist));
  el("artist-actions").appendChild(artistActions);
  const grid = el("artist-albums-grid");
  const albums = await api.getChildren(artist.ratingKey);
  el("artist-stats").textContent = `${albums.length} album${albums.length === 1 ? "" : "s"}`;
  albums
    .sort((a, b) => (a.originallyAvailableAt || "").localeCompare(b.originallyAvailableAt || ""))
    .forEach(al => grid.appendChild(renderAlbumCard(al)));
}

async function showAlbum(album) {
  enterPage(() => showAlbum(album));
  switchView("album-detail");
  const container = el("view-album-detail");
  container.innerHTML = `
    <button class="back-btn" id="album-back">&larr; Back</button>
    <div class="album-header">
      <img src="${api.thumbUrl(album.thumb, 400)}" alt="">
      <div>
        <h2>${esc(album.title)}</h2>
        <div class="sub">${esc(album.parentTitle)}${album.year ? " · " + esc(album.year) : ""}</div>
        <div class="sub dim" id="album-stats"></div>
        <div id="album-actions"></div>
      </div>
    </div>
    <div id="track-list"></div>
  `;
  el("album-back").onclick = () => goBack(showAlbums);
  const albumActions = heroActions(() => api.getChildren(album.ratingKey), {
    menu: (tracks) => tracks[0] && tracks[0].grandparentRatingKey
      ? [{ divider: true }, { label: "Go to artist", icon: "artist", onClick: () => goToArtist(tracks[0]) }]
      : [],
  });
  albumActions.appendChild(favoriteHeroButton(album));
  el("album-actions").appendChild(albumActions);

  const tracks = await api.getChildren(album.ratingKey);
  el("album-stats").textContent = `${tracks.length} track${tracks.length === 1 ? "" : "s"} · ${fmtLong(tracks.reduce((n, t) => n + (t.duration || 0), 0))}`;
  const list = el("track-list");
  tracks.forEach((track, i) => {
    const row = document.createElement("div");
    row.className = "track-row";
    row.dataset.ratingKey = track.ratingKey;
    row.innerHTML = `
      <div class="idx">${track.index || i + 1}</div>
      <div class="title">${esc(track.title)}</div>
      <div class="dur">${fmtDuration(track.duration)}</div>
${TRACK_ACTIONS}
    `;
    row.onclick = () => playQueue(tracks, i);
    wireAddToQueueButton(row, track);
    wireAddToPlaylistButton(row, track);
    wireFavoriteButton(row, track);
    decorateChapterRow(row, track);
    list.appendChild(row);
  });
  // Books: the Play button continues where you left off and Shuffle makes no sense.
  if (tracks.some(isBookTrack)) {
    const actions = el("album-actions").firstElementChild;
    if (actions) {
      actions._book = true;
      const started = tracks.some(t => t.viewOffset > 0 || t.viewCount);
      actions.querySelector('[data-act="play"] span').textContent = started ? "Continue" : "Start";
      actions.querySelector('[data-act="shuffle"]').classList.add("hidden");
    }
  }
}

// Finished chapters dim; partly played ones get a thin progress bar.
function decorateChapterRow(row, track) {
  if (!isBookTrack(track)) return;
  if (track.viewCount) row.classList.add("done");
  else if (track.viewOffset > 0 && track.duration) {
    const bar = document.createElement("div");
    bar.className = "chapter-progress";
    bar.style.setProperty("--p", `${Math.min(100, (track.viewOffset / track.duration) * 100)}%`);
    row.appendChild(bar);
  }
}

async function showPlaylists() {
  enterPage(() => showPlaylists());
  switchView("playlists");
  const container = el("view-playlists");
  container.innerHTML = `<div class="section-heading">Playlists</div><div class="grid" id="playlists-grid"></div>`;
  const grid = el("playlists-grid");
  const playlists = await api.getPlaylists();
  if (!playlists.length) {
    grid.outerHTML = `<p style="color:var(--text-dim)">No playlists yet.</p>`;
    return;
  }
  playlists
    .sort((a, b) => a.title.localeCompare(b.title))
    .forEach(p => grid.appendChild(renderPlaylistCard(p)));
}

async function showPlaylistDetail(playlist) {
  enterPage(() => showPlaylistDetail(playlist));
  switchView("playlist-detail");
  const container = el("view-playlist-detail");
  container.innerHTML = `
    <button class="back-btn" id="playlist-back">&larr; Back</button>
    <div class="section-heading" id="playlist-title">${esc(playlist.title)}</div>
    <div id="playlist-actions"></div>
    <div id="playlist-track-list"></div>
  `;
  el("playlist-back").onclick = () => goBack(showPlaylists);
  const actions = heroActions(() => api.getPlaylistItems(playlist.ratingKey));
  const more = document.createElement("button");
  more.className = "btn-secondary btn-icon";
  more.title = "Playlist options";
  more.setAttribute("aria-label", "Playlist options");
  more.setAttribute("aria-haspopup", "menu");
  more.innerHTML = icon("more");
  more.onclick = () => showMenu(more, [
    { label: "Rename…", icon: "edit", onClick: () => renamePlaylist(playlist) },
    { label: "Delete playlist…", icon: "trash", onClick: () => deletePlaylist(playlist) },
  ]);
  actions.appendChild(more);
  el("playlist-actions").appendChild(actions);

  const tracks = await api.getPlaylistItems(playlist.ratingKey);
  const list = el("playlist-track-list");
  const renumber = () => list.querySelectorAll(".track-row .idx").forEach((n, i) => { n.textContent = i + 1; });
  tracks.forEach((track) => {
    const row = document.createElement("div");
    row.className = "track-row";
    row.dataset.ratingKey = track.ratingKey;
    row.innerHTML = `
      <div class="idx">${list.children.length + 1}</div>
      <div class="title">${esc(track.title)} <span style="color:var(--text-dim)">— ${esc(track.grandparentTitle)}</span></div>
      <div class="dur">${fmtDuration(track.duration)}</div>
${TRACK_ACTIONS}
    `;
    // indexOf (not a captured index) so it stays right after tracks are removed
    row.onclick = () => playQueue(tracks, tracks.indexOf(track));
    wireAddToQueueButton(row, track, {
      onRemove: async () => {
        try {
          await api.removeFromPlaylist(playlist.ratingKey, track.playlistItemID);
          tracks.splice(tracks.indexOf(track), 1);
          row.remove();
          renumber();
          showToast(`Removed "${track.title}" from ${playlist.title}`);
        } catch (e) {
          showToast("Couldn't remove track");
        }
      },
    });
    wireFavoriteButton(row, track);
    list.appendChild(row);
  });
  if (!tracks.length) list.innerHTML = `<p style="color:var(--text-dim)">This playlist is empty.</p>`;
}

async function renamePlaylist(playlist) {
  const name = await showDialog({ title: "Rename playlist", input: true, value: playlist.title, confirmLabel: "Rename" });
  if (!name || name === playlist.title) return;
  try {
    await api.renamePlaylist(playlist.ratingKey, name);
    playlist.title = name;
    const h = el("playlist-title");
    if (h) h.textContent = name;
    showToast("Playlist renamed");
  } catch (e) {
    showToast("Couldn't rename playlist");
  }
}

async function deletePlaylist(playlist) {
  const ok = await showDialog({
    title: "Delete playlist?",
    message: `"${playlist.title}" will be deleted from Plex. The tracks in it stay in your library.`,
    confirmLabel: "Delete",
    danger: true,
  });
  if (!ok) return;
  try {
    await api.deletePlaylist(playlist.ratingKey);
    showToast("Playlist deleted");
    showPlaylists();
  } catch (e) {
    showToast("Couldn't delete playlist");
  }
}

async function saveQueueAsPlaylist() {
  const keys = [...new Set(order.map(i => queue[i]?.ratingKey).filter(Boolean))];
  if (!keys.length) return showToast("The queue is empty");
  const name = await showDialog({
    title: "Save queue as playlist",
    message: `${keys.length} track${keys.length === 1 ? "" : "s"}`,
    input: true,
    value: "My queue",
    confirmLabel: "Save",
  });
  if (!name) return;
  try {
    await api.createPlaylistFromTracks(name, keys);
    showToast(`Saved playlist "${name}"`);
  } catch (e) {
    showToast("Couldn't save playlist");
  }
}

function renderSimpleRow(title, sub, onClick) {
  const row = document.createElement("div");
  row.className = "simple-row";
  row.innerHTML = `
    <div>
      <div class="row-title">${esc(title)}</div>
      ${sub ? `<div class="row-sub">${esc(sub)}</div>` : ""}
    </div>
    <div class="row-chevron">${icon("chevron-right")}</div>
  `;
  row.onclick = onClick;
  return row;
}

async function showLibrary() {
  enterPage(() => showLibrary());
  switchView("library");
  const container = el("view-library");
  container.innerHTML = `<div class="section-heading">Library</div><div id="library-rows"></div>`;
  const rows = el("library-rows");
  if (musicSectionKey === "all") {
    rows.innerHTML = `<p style="color:var(--text-dim)">Genres, moods, labels and folders belong to one library. Pick a single library in the dropdown to browse them.</p>`;
    return;
  }

  LIBRARY_CATEGORIES.forEach(async (cat) => {
    const row = renderSimpleRow(cat.label, "…", () => showTagList(cat));
    rows.appendChild(row);
    try {
      const tags = await api.getFacet(musicSectionKey, cat.facet, cat.facetType);
      row.querySelector(".row-sub").textContent = `${tags.length} ${cat.noun}`;
    } catch (e) {
      row.querySelector(".row-sub").textContent = "unavailable";
    }
  });

  const foldersRow = renderSimpleRow("Folders", "…", () => {
    folderStack = [{ parentId: null, label: "Folders" }];
    showFolder();
  });
  rows.appendChild(foldersRow);
  api.getFolder(musicSectionKey).then(items => {
    foldersRow.querySelector(".row-sub").textContent = `${items.length} folders`;
  });

  const tracksRow = renderSimpleRow("All Tracks", "…", () => showAllTracks());
  rows.appendChild(tracksRow);
  api.getTrackCount(musicSectionKey).then(count => {
    tracksRow.querySelector(".row-sub").textContent = `${count} tracks`;
  });
}

async function showTagList(category) {
  enterPage(() => showTagList(category));
  switchView("tag-list");
  const container = el("view-tag-list");
  container.innerHTML = `
    <button class="back-btn" id="tag-list-back">&larr; Back</button>
    <div class="section-heading">${esc(category.label)}</div>
    <div id="tag-list-rows"></div>
  `;
  el("tag-list-back").onclick = () => goBack(showLibrary);
  const rows = el("tag-list-rows");
  const tags = await api.getFacet(musicSectionKey, category.facet, category.facetType);
  tags
    .sort((a, b) => a.title.localeCompare(b.title))
    .forEach(tag => rows.appendChild(renderSimpleRow(tag.title, "", () => showTagDetail(category, tag))));
}

async function showTagDetail(category, tag) {
  enterPage(() => showTagDetail(category, tag));
  switchView("tag-detail");
  const container = el("view-tag-detail");
  container.innerHTML = `
    <button class="back-btn" id="tag-detail-back">&larr; Back</button>
    <div class="section-heading">${esc(tag.title)}</div>
    <div class="grid" id="tag-detail-grid"></div>
  `;
  el("tag-detail-back").onclick = () => goBack(() => showTagList(category));
  const grid = el("tag-detail-grid");
  const items = await api.getFilteredItems(musicSectionKey, category.filterField, tag.key, category.resultType);
  items.forEach(item => {
    grid.appendChild(category.resultType === 8 ? renderArtistCard(item) : renderAlbumCard(item));
  });
}

async function showAllTracks() {
  enterPage(() => showAllTracks());
  switchView("all-tracks");
  const container = el("view-all-tracks");
  container.innerHTML = `<div class="section-heading">All Tracks</div><div id="all-tracks-list"></div>`;
  const list = el("all-tracks-list");
  const tracks = await api.getAllTracks(musicSectionKey);
  tracks.forEach((track, i) => {
    const row = document.createElement("div");
    row.className = "track-row";
    row.dataset.ratingKey = track.ratingKey;
    row.innerHTML = `
      <div class="idx">♪</div>
      <div class="title">${esc(track.title)} <span style="color:var(--text-dim)">— ${esc(track.grandparentTitle)}</span></div>
      <div class="dur">${fmtDuration(track.duration)}</div>
${TRACK_ACTIONS}
    `;
    row.onclick = () => playQueue(tracks, i);
    wireAddToQueueButton(row, track);
    wireAddToPlaylistButton(row, track);
    wireFavoriteButton(row, track);
    list.appendChild(row);
  });
}

async function showFolder() {
  enterPage(() => showFolder(), "folder");
  switchView("folder");
  const current = folderStack[folderStack.length - 1];
  const container = el("view-folder");
  const canGoBack = folderStack.length > 1;
  container.innerHTML = `
    ${canGoBack ? `<button class="back-btn" id="folder-back">&larr; Back</button>` : ""}
    <div class="section-heading">${esc(current.label)}</div>
    <div id="folder-rows"></div>
  `;
  if (canGoBack) {
    el("folder-back").onclick = () => {
      folderStack.pop();
      showFolder();
    };
  }
  const rows = el("folder-rows");
  const items = await api.getFolder(musicSectionKey, current.parentId);
  const tracks = items.filter(i => i.type === "track");

  items.forEach(item => {
    if (item.type === "track") {
      const idx = tracks.indexOf(item);
      const row = document.createElement("div");
      row.className = "track-row";
      row.dataset.ratingKey = item.ratingKey;
      row.innerHTML = `
        <div class="idx">♪</div>
        <div class="title">${esc(item.title)}</div>
        <div class="dur">${fmtDuration(item.duration)}</div>
${TRACK_ACTIONS}
      `;
      row.onclick = () => playQueue(tracks, idx);
      wireAddToQueueButton(row, item);
      wireAddToPlaylistButton(row, item);
      wireFavoriteButton(row, item);
      rows.appendChild(row);
    } else {
      const match = (item.key || "").match(/parent=(\d+)/);
      const parentId = match ? match[1] : null;
      rows.appendChild(renderSimpleRow(item.title, "", () => {
        folderStack.push({ parentId, label: item.title });
        showFolder();
      }));
    }
  });
}

let searchSeq = 0;
function trackSearchRow(track, results, i) {
  const row = document.createElement("div");
  row.className = "track-row";
  row.dataset.ratingKey = track.ratingKey;
  row.innerHTML = `
      <div class="idx">♪</div>
      <div class="title">${esc(track.title)} <span style="color:var(--text-dim)">— ${esc(track.grandparentTitle)}</span></div>
      <div class="dur">${fmtDuration(track.duration)}</div>
${TRACK_ACTIONS}
    `;
  row.onclick = () => playQueue(results, i);
  wireAddToQueueButton(row, track);
  wireFavoriteButton(row, track);
  return row;
}

async function showSearchResults(query) {
  enterPage(() => showSearchResults(query), "search");
  const seq = ++searchSeq;
  switchView("search");
  const container = el("view-search");
  container.innerHTML = `<div class="section-heading">Results for "${esc(query)}"</div><div id="search-body"><p style="color:var(--text-dim)">Searching…</p></div>`;
  const { artists, albums, tracks } = await api.searchAll(musicSectionKey, query);
  if (seq !== searchSeq) return; // a newer search superseded this one
  const body = el("search-body");
  body.innerHTML = "";
  if (!artists.length && !albums.length && !tracks.length) {
    body.innerHTML = `<p style="color:var(--text-dim)">Nothing found.</p>`;
    return;
  }
  const shelf = (title, items, render) => {
    if (!items.length) return;
    const h = document.createElement("div");
    h.className = "section-heading sub";
    h.textContent = title;
    const sh = document.createElement("div");
    sh.className = "shelf";
    items.forEach(it => sh.appendChild(render(it)));
    body.append(h, sh);
  };
  shelf("Artists", artists, renderArtistCard);
  shelf("Albums", albums, renderAlbumCard);
  if (tracks.length) {
    const h = document.createElement("div");
    h.className = "section-heading sub";
    h.textContent = "Tracks";
    const list = document.createElement("div");
    tracks.forEach((t, i) => list.appendChild(trackSearchRow(t, tracks, i)));
    body.append(h, list);
  }
}

// ---------- Playback ----------

function shuffleArray(arr) {
  const a = [...arr];
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

function buildOrder(length, startIndex) {
  const all = Array.from({ length }, (_, i) => i);
  if (!shuffleOn) return all;
  const rest = all.filter(i => i !== startIndex);
  return [startIndex, ...shuffleArray(rest)];
}

function playQueue(tracks, index) {
  queue = tracks.slice(); // copy: addToQueue() pushes onto `queue`, and `tracks` may be a cached list
  order = buildOrder(tracks.length, index);
  orderPos = shuffleOn ? 0 : index;
  playCurrent();
}

function playCurrent() {
  // Hard cut: reload the currently-active element in place and drop whatever
  // was buffered in the standby element, since queue state just jumped
  // (manual skip, track click, initial load) rather than progressing naturally.
  abortTransition();
  const track = queue[order[orderPos]];
  if (!track) return;
  const part = track.Media?.[0]?.Part?.[0];
  if (!part) return;

  reportBookProgress("stopped"); // the chapter we're leaving (no-op for music)
  audio.pause();
  audio.src = api.streamUrl(part);
  // Books pick up where they were left (not within the first 5s or last 15s).
  if (isBookTrack(track) && track.viewOffset > 5000 && track.viewOffset < (track.duration || 0) - 15000) {
    const at = track.viewOffset / 1000;
    audio.addEventListener("loadedmetadata", () => { audio.currentTime = at; }, { once: true });
  }
  audio.play().catch(() => {});
  syncNowPlayingUI(track);
  highlightPlayingRow(track.ratingKey);
  scrobbledCurrent = false;
  savePlaybackState();
}

function highlightPlayingRow(ratingKey) {
  document.querySelectorAll(".track-row").forEach(r => {
    r.classList.toggle("playing", r.dataset.ratingKey === String(ratingKey));
  });
}

function setPlayIcon(isPlaying) {
  const glyph = icon(isPlaying ? "pause" : "play");
  el("np-play").innerHTML = glyph;
  el("fs-play").innerHTML = glyph;
  el("np-play").setAttribute("aria-label", isPlaying ? "Pause" : "Play");
  el("fs-play").setAttribute("aria-label", isPlaying ? "Pause" : "Play");
}

// ---------- Album-art colours ----------
// Picks a vibrant dominant colour from the (same-origin, so canvas-safe) artwork
// and uses it as the accent in the mini-player and full-screen player, plus a
// faint glow behind the page. Falls back to the default amber for grey/dark art.

const artColorCache = new Map(); // url -> [h, s, l] | null (in memory only)
let artColorToken = 0;

function dominantColor(img) {
  const c = document.createElement("canvas");
  c.width = c.height = 32;
  const ctx = c.getContext("2d", { willReadFrequently: true });
  ctx.drawImage(img, 0, 0, 32, 32);
  const { data } = ctx.getImageData(0, 0, 32, 32);
  const buckets = Array.from({ length: 24 }, () => ({ w: 0, h: 0, s: 0, l: 0 }));
  for (let i = 0; i < data.length; i += 4) {
    if (data[i + 3] < 128) continue;
    const r = data[i] / 255, g = data[i + 1] / 255, b = data[i + 2] / 255;
    const max = Math.max(r, g, b), min = Math.min(r, g, b), d = max - min;
    const l = (max + min) / 2;
    if (d === 0) continue;
    const s = d / (1 - Math.abs(2 * l - 1));
    if (l < 0.12 || l > 0.92 || s < 0.2) continue;
    let h = max === r ? ((g - b) / d) % 6 : max === g ? (b - r) / d + 2 : (r - g) / d + 4;
    h = (h * 60 + 360) % 360;
    const w = s * (1 - Math.abs(l - 0.5) * 1.2);
    const bk = buckets[Math.floor(h / 15)];
    bk.w += w; bk.h += h * w; bk.s += s * w; bk.l += l * w;
  }
  const best = buckets.reduce((a, b) => (b.w > a.w ? b : a));
  if (best.w < 0.5) return null;
  return [best.h / best.w, best.s / best.w, best.l / best.w];
}

let lastArtUrl = null;

function setArtAccent(hsl) {
  const targets = [el("now-playing"), el("now-playing-full")];
  const props = ["--accent", "--accent-hot", "--accent-soft"];
  if (!hsl) {
    targets.forEach(t => props.forEach(p => t.style.removeProperty(p)));
    el("content").style.removeProperty("--glow");
    return;
  }
  const h = Math.round(hsl[0]);
  const sat = Math.round(Math.min(0.92, Math.max(0.5, hsl[1])) * 100);
  // bright accents read well on dark backgrounds; light ones need a darker accent
  const light = document.documentElement.dataset.theme === "light";
  const [lo, hi] = light ? [0.34, 0.44] : [0.58, 0.7];
  const lum = Math.round(Math.min(hi, Math.max(lo, hsl[2])) * 100);
  const vals = [`hsl(${h} ${sat}% ${lum}%)`, `hsl(${h} ${sat}% ${light ? lum - 6 : Math.min(80, lum + 8)}%)`, `hsl(${h} ${sat}% ${lum}% / ${light ? 0.12 : 0.16})`];
  targets.forEach(t => props.forEach((p, i) => t.style.setProperty(p, vals[i])));
  el("content").style.setProperty("--glow", `hsl(${h} ${sat}% 50% / 0.10)`);
}

function applyArtColors(url) {
  const token = ++artColorToken;
  lastArtUrl = url;
  if (!url || store.accentMode === "amber") return setArtAccent(null);
  if (artColorCache.has(url)) return setArtAccent(artColorCache.get(url));
  const img = new Image();
  img.onload = () => {
    let hsl = null;
    try { hsl = dominantColor(img); } catch (e) { /* canvas blocked — keep default */ }
    artColorCache.set(url, hsl);
    if (token === artColorToken) setArtAccent(hsl);
  };
  img.onerror = () => { if (token === artColorToken) setArtAccent(null); };
  img.src = url;
}

// ---------- Audiobook mode: speed, skip, progress ----------

const BOOK_RATES = [0.75, 1, 1.25, 1.5, 1.75, 2];
let lastProgressReport = 0;
let playingTrack = null; // the track currently loaded in `audio` (queue pointers move before playback does)

// playbackRate resets when a new source loads, so defaultPlaybackRate is set too.
function applyRateFor(track) {
  const book = isBookTrack(track);
  const rate = book ? store.bookRate : 1;
  [audioA, audioB].forEach((a) => { a.defaultPlaybackRate = rate; a.playbackRate = rate; });
  el("fs-book-controls").classList.toggle("hidden", !book);
  el("fs-speed").textContent = `${rate}×`;
}
// (openSpeedMenu passes the current track; guard for an empty queue)

function skipBy(seconds) {
  if (!audio.duration) return;
  audio.currentTime = Math.min(audio.duration, Math.max(0, audio.currentTime + seconds));
}

function openSpeedMenu() {
  showMenu(el("fs-speed"), BOOK_RATES.map((r) => ({
    label: `${r}×`,
    icon: "clock",
    active: r === store.bookRate,
    onClick: () => { store.bookRate = r; applyRateFor(playingTrack); },
  })));
}

// Saves position for the current book chapter. `stopped` is sent when a chapter
// ends or the user moves on, so Plex clears or finalises its resume point.
function reportBookProgress(state) {
  const track = playingTrack;
  if (!track || !isBookTrack(track) || !audio.duration) return;
  const ms = Math.round(audio.currentTime * 1000);
  track.viewOffset = ms; // so replaying it this session resumes here too
  api.reportTimeline(track, ms, state);
  lastProgressReport = Date.now();
}

// First chapter in progress, else the first not yet finished, else the start.
function bookResumeIndex(tracks) {
  const inProgress = tracks.findIndex(t => t.viewOffset > 0 && !t.viewCount);
  if (inProgress >= 0) return inProgress;
  const unplayed = tracks.findIndex(t => !t.viewCount);
  return unplayed >= 0 ? unplayed : 0;
}

// A finished chapter: tell Plex it's done and drop its local resume point.
function finishBookChapter(t) {
  if (!t || !isBookTrack(t)) return;
  api.reportTimeline(t, t.duration || 0, "stopped");
  t.viewOffset = undefined;
  t.viewCount = (t.viewCount || 0) + 1;
}

function syncNowPlayingUI(track) {
  playingTrack = track;
  const artist = track.grandparentTitle || track.originalTitle || "";
  const artUrl = api.thumbUrl(track.parentThumb || track.thumb, 80);
  const artUrlLarge = api.thumbUrl(track.parentThumb || track.thumb, 600);

  el("np-title").textContent = track.title;
  el("np-artist").textContent = artist;
  el("np-art").src = artUrl;
  applyArtColors(artUrl);

  el("fs-title").textContent = track.title;
  el("fs-artist").textContent = track.parentTitle ? `${artist} — ${track.parentTitle}` : artist;
  el("fs-art").src = artUrlLarge;
  el("now-playing-full").style.setProperty("--fs-art", `url("${artUrlLarge}")`);

  applyRateFor(track);
  setPlayIcon(true);
  updateMediaSessionMetadata(track, artUrlLarge);
  loadLyricsForTrack(track);
  refreshQueueViewIfOpen();
  paintFsFavoriteToggle(track);
}

// ---------- Lyrics ----------

let currentLyrics = null;   // [{time, text}] for whichever track last loaded successfully
let lastLyricsTrackKey = null;
let lastLyricsLineIndex = -1;

function findLyricsStreamKey(track) {
  const stream = track.Media?.[0]?.Part?.[0]?.Stream?.find(s => s.format === "lrc" || s.codec === "lrc");
  return stream?.key || null;
}

function parseLRC(text) {
  const lines = text.split("\n");
  const timeRe = /\[(\d+):(\d+(?:\.\d+)?)\]/g;
  const result = [];
  for (const line of lines) {
    const matches = [...line.matchAll(timeRe)];
    if (!matches.length) continue; // metadata header lines like [au:...] have no numeric time
    const lyricText = line.replace(timeRe, "").trim();
    for (const m of matches) {
      result.push({ time: parseInt(m[1], 10) * 60 + parseFloat(m[2]), text: lyricText });
    }
  }
  return result.sort((a, b) => a.time - b.time);
}

async function loadLyricsForTrack(track) {
  lastLyricsTrackKey = track.ratingKey;
  currentLyrics = null;
  lastLyricsLineIndex = -1;
  el("fs-lyrics-toggle").classList.add("hidden");
  el("fs-lyrics-lines").innerHTML = "";

  const streamKey = findLyricsStreamKey(track);
  if (!streamKey) {
    if (fsViewMode === "lyrics") showFsView("now-playing");
    return;
  }
  try {
    const text = await api.getRawText(streamKey);
    if (lastLyricsTrackKey !== track.ratingKey) return; // track changed again while this was in flight
    currentLyrics = parseLRC(text);
    el("fs-lyrics-toggle").classList.remove("hidden");
    renderLyricsLines();
  } catch (e) {
    currentLyrics = null;
  }
}

function renderLyricsLines() {
  const container = el("fs-lyrics-lines");
  container.innerHTML = "";
  if (!currentLyrics || !currentLyrics.length) {
    container.innerHTML = `<p style="color:var(--text-dim); text-align:center;">No lyrics for this track.</p>`;
    return;
  }
  currentLyrics.forEach(line => {
    const div = document.createElement("div");
    div.className = "lyrics-line";
    div.textContent = line.text || "♪";
    container.appendChild(div);
  });
}

function updateLyricsHighlight() {
  if (!currentLyrics || !currentLyrics.length || fsViewMode !== "lyrics") return;
  const t = audio.currentTime;
  let idx = -1;
  for (let i = 0; i < currentLyrics.length; i++) {
    if (currentLyrics[i].time <= t) idx = i; else break;
  }
  if (idx === lastLyricsLineIndex) return;
  lastLyricsLineIndex = idx;
  const lines = el("fs-lyrics-lines").children;
  for (let i = 0; i < lines.length; i++) lines[i].classList.toggle("current", i === idx);
  if (idx >= 0 && lines[idx]) lines[idx].scrollIntoView({ block: "center", behavior: "smooth" });
}

// ---------- Full-screen view modes: now-playing / lyrics / queue ----------

let fsViewMode = "now-playing";

function showFsView(mode) {
  fsViewMode = mode;
  el("fs-main-view").classList.toggle("hidden", mode !== "now-playing");
  el("fs-lyrics-view").classList.toggle("hidden", mode !== "lyrics");
  el("fs-queue-view").classList.toggle("hidden", mode !== "queue");
  el("fs-lyrics-toggle").classList.toggle("active", mode === "lyrics");
  el("fs-queue-toggle").classList.toggle("active", mode === "queue");
  if (mode === "lyrics") { lastLyricsLineIndex = -1; updateLyricsHighlight(); }
  if (mode === "queue") renderQueueView();
}

// ---------- Queue management ----------

// Anything that changes what plays *next* (add, play-next, reorder, remove,
// shuffle) must discard the preloaded standby track and any crossfade into it,
// or the old next track would still be the one that gets blended in.
function queueChanged() {
  interruptCrossfade();
  if (preloadedNextTrack || preloadTriggered) {
    standby.pause();
    standby.removeAttribute("src");
    standby.load();
    preloadedNextTrack = null;
    preloadTriggered = false;
  }
  refreshQueueViewIfOpen();
  savePlaybackState();
}

function addToQueue(track) {
  queue.push(track);
  order.push(queue.length - 1);
  showToast(`Added "${track.title}" to queue`);
  queueChanged();
}

function addManyToQueue(tracks) {
  tracks.forEach((t) => { queue.push(t); order.push(queue.length - 1); });
  showToast(`Added ${tracks.length} tracks to queue`);
  queueChanged();
}

function playNextMany(tracks) {
  if (!queue.length) { playQueue(tracks, 0); return; }
  const idx = tracks.map((t) => { queue.push(t); return queue.length - 1; });
  order.splice(orderPos + 1, 0, ...idx);
  showToast(`Playing ${tracks.length} tracks next`);
  queueChanged();
}

function playNext(track) {
  if (!queue.length) { playQueue([track], 0); return; }
  queue.push(track);
  order.splice(orderPos + 1, 0, queue.length - 1);
  showToast(`Playing "${track.title}" next`);
  queueChanged();
}

// ---------- Simple dialog (rename / delete / name a playlist) ----------
// Resolves to the entered text (input dialogs), true (confirm dialogs) or null.

function showDialog(opts) {
  return new Promise((resolve) => {
    const d = el("dialog"), bd = el("dialog-backdrop"), form = el("dialog-form"), input = el("dialog-input");
    el("dialog-title").textContent = opts.title;
    const msg = el("dialog-message");
    msg.textContent = opts.message || "";
    msg.classList.toggle("hidden", !opts.message);
    input.classList.toggle("hidden", !opts.input);
    input.value = opts.value || "";
    const ok = el("dialog-ok");
    ok.textContent = opts.confirmLabel || "OK";
    ok.classList.toggle("danger", !!opts.danger);
    const done = (v) => {
      d.classList.add("hidden");
      bd.classList.add("hidden");
      form.onsubmit = null;
      el("dialog-cancel").onclick = null;
      bd.onclick = null;
      document.removeEventListener("keydown", onKey, true);
      resolve(v);
    };
    const onKey = (e) => { if (e.key === "Escape") { e.stopPropagation(); done(null); } };
    form.onsubmit = (e) => {
      e.preventDefault();
      if (opts.input) { const v = input.value.trim(); if (!v) return; done(v); } else done(true);
    };
    el("dialog-cancel").onclick = () => done(null);
    bd.onclick = () => done(null);
    document.addEventListener("keydown", onKey, true);
    bd.classList.remove("hidden");
    d.classList.remove("hidden");
    (opts.input ? input : ok).focus();
    if (opts.input) input.select();
  });
}

// ---------- Go to album / artist ----------

function goToAlbum(track) {
  if (!track.parentRatingKey) return showToast("Album not available");
  closeNowPlayingFull();
  showAlbum({ ratingKey: track.parentRatingKey, title: track.parentTitle, parentTitle: track.grandparentTitle, thumb: track.parentThumb, year: track.parentYear });
}

function goToArtist(track) {
  if (!track.grandparentRatingKey) return showToast("Artist not available");
  closeNowPlayingFull();
  showArtist({ ratingKey: track.grandparentRatingKey, title: track.grandparentTitle, thumb: track.grandparentThumb });
}

// Menu entries shared by the row menu and the full-screen player's menu.
function trackMenuItems(track, { onRemove } = {}) {
  const items = [
    { label: "Play next", icon: "play-next", onClick: () => playNext(track) },
    { label: "Add to queue", icon: "plus", onClick: () => addToQueue(track) },
    { label: "Add to playlist…", icon: "playlist-add", onClick: () => openPlaylistPicker(track) },
    { label: "Start radio", icon: "radio", onClick: () => startTrackRadio(track) },
  ];
  if (track.parentRatingKey || track.grandparentRatingKey) items.push({ divider: true });
  if (track.parentRatingKey) items.push({ label: "Go to album", icon: "album", onClick: () => goToAlbum(track) });
  if (track.grandparentRatingKey) items.push({ label: "Go to artist", icon: "artist", onClick: () => goToArtist(track) });
  if (onRemove) items.push({ divider: true }, { label: "Remove from playlist", icon: "x", onClick: onRemove });
  return items;
}

// ---------- Popup menu (row actions, sleep timer) ----------

let menuEl = null;
function closeMenu() {
  if (!menuEl) return;
  menuEl.remove();
  menuEl = null;
  document.removeEventListener("pointerdown", onMenuOutside, true);
  document.removeEventListener("keydown", onMenuKey, true);
  window.removeEventListener("resize", closeMenu);
}
function onMenuOutside(e) { if (menuEl && !menuEl.contains(e.target)) closeMenu(); }
function onMenuKey(e) {
  if (!menuEl) return;
  if (e.key === "Escape") { closeMenu(); return; }
  const items = [...menuEl.querySelectorAll(".popup-item")];
  const i = items.indexOf(document.activeElement);
  if (e.key === "ArrowDown") { e.preventDefault(); items[(i + 1) % items.length].focus(); }
  if (e.key === "ArrowUp") { e.preventDefault(); items[(i - 1 + items.length) % items.length].focus(); }
}
// items: [{ label, icon?, onClick, active? } | { divider: true }]
function showMenu(anchor, items) {
  closeMenu();
  const m = document.createElement("div");
  m.className = "popup-menu";
  m.setAttribute("role", "menu");
  items.forEach((it) => {
    if (it.divider) { const d = document.createElement("div"); d.className = "popup-divider"; m.appendChild(d); return; }
    const b = document.createElement("button");
    b.className = "popup-item" + (it.active ? " active" : "");
    b.setAttribute("role", "menuitem");
    b.innerHTML = `${it.icon ? icon(it.icon) : '<span class="ico"></span>'}<span>${esc(it.label)}</span>`;
    b.onclick = (e) => { e.stopPropagation(); closeMenu(); it.onClick(); };
    m.appendChild(b);
  });
  document.body.appendChild(m);
  const r = anchor.getBoundingClientRect();
  const left = Math.min(Math.max(8, r.right - m.offsetWidth), window.innerWidth - m.offsetWidth - 8);
  let top = r.bottom + 6;
  if (top + m.offsetHeight > window.innerHeight - 8) top = Math.max(8, r.top - m.offsetHeight - 6);
  m.style.left = `${left}px`;
  m.style.top = `${top}px`;
  menuEl = m;
  m.querySelector(".popup-item")?.focus();
  setTimeout(() => {
    document.addEventListener("pointerdown", onMenuOutside, true);
    document.addEventListener("keydown", onMenuKey, true);
    window.addEventListener("resize", closeMenu);
  }, 0);
}

// ---------- Smart mixes / track radio ----------

function sample(arr, n) { return shuffleArray(arr).slice(0, n); }

function enableRadioMode() {
  if (radioOn) return;
  radioOn = true;
  store.radioMode = true;
  updateShuffleRepeatUI();
}

// Plays `seed` and then tracks Plex judges sonically similar, and leaves radio
// mode on so the queue keeps extending itself.
async function startTrackRadio(seed) {
  showToast("Building radio…");
  try {
    const similar = await api.getSonicallySimilar(seed.ratingKey, 50);
    if (!similar.length) return showToast("No similar tracks found — Plex needs to have run sonic analysis");
    setShuffle(false);
    enableRadioMode();
    playQueue([seed, ...similar.filter(t => t.ratingKey !== seed.ratingKey)], 0);
    showToast(`Radio from "${seed.title}"`);
  } catch (e) {
    showToast("Couldn't build radio");
  }
}

const MIXES = [
  { id: "sonic", title: "Sonic Mix", sub: "Based on what you played last", icon: "radio", hue: 35 },
  { id: "favorites", title: "Favorites Mix", sub: "Your starred tracks, shuffled", icon: "star", hue: 335 },
  { id: "discover", title: "Discover Mix", sub: "Tracks you haven't played yet", icon: "sparkles", hue: 205 },
  { id: "rediscover", title: "Rediscover Mix", sub: "Old favorites, not heard lately", icon: "clock", hue: 150 },
];

async function playMix(mix) {
  showToast(`Building ${mix.title}…`);
  try {
    if (mix.id === "sonic") {
      const seed = await api.getLastPlayedTrack(musicSectionKey);
      if (!seed) return showToast("Play something first, then this mix has a starting point");
      return startTrackRadio(seed);
    }
    const all = await api.getAllTracks(musicSectionKey);
    const ninetyDays = Date.now() / 1000 - 90 * 24 * 3600;
    const pool =
      mix.id === "favorites" ? all.filter(isFavorited) :
      mix.id === "discover" ? all.filter(t => !t.viewCount) :
      all.filter(t => t.viewCount && t.lastViewedAt && t.lastViewedAt < ninetyDays);
    if (pool.length < 5) return showToast(mix.id === "favorites" ? "Star a few tracks first" : "Not enough tracks for this mix yet");
    setShuffle(false);
    playQueue(sample(pool, 50), 0);
    showToast(`Playing ${mix.title}`);
  } catch (e) {
    showToast("Couldn't build mix");
  }
}

function renderMixCard(mix) {
  const div = document.createElement("div");
  div.className = "card mix";
  div.tabIndex = 0;
  div.innerHTML = `
    <div class="mix-art" style="--h:${mix.hue}">${icon(mix.icon)}</div>
    <div class="card-title">${esc(mix.title)}</div>
    <div class="card-sub">${esc(mix.sub)}</div>`;
  div.onclick = () => playMix(mix);
  div.onkeydown = (e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); playMix(mix); } };
  return div;
}

// ---------- Sleep timer ----------

const sleep = { mode: null, endsAt: 0, timer: null }; // mode: null | "time" | "track"

function sleepActive() { return sleep.mode !== null; }
function cancelSleep() {
  clearTimeout(sleep.timer);
  sleep.mode = null;
  sleep.timer = null;
  el("fs-sleep-toggle").classList.remove("active");
}
function setSleep(mode, minutes) {
  cancelSleep();
  if (!mode) return showToast("Sleep timer off");
  sleep.mode = mode;
  el("fs-sleep-toggle").classList.add("active");
  if (mode === "time") {
    sleep.endsAt = Date.now() + minutes * 60000;
    sleep.timer = setTimeout(sleepFire, minutes * 60000);
    showToast(`Sleep timer: ${minutes} min`);
  } else {
    showToast("Sleep timer: after this track");
  }
}
// Fades out over a few seconds (where volume is controllable), then pauses.
function sleepFire() {
  cancelSleep();
  interruptCrossfade();
  if (audio.paused) return;
  if (!VOLUME_CONTROLLABLE) { audio.pause(); showToast("Sleep timer: stopped"); return; }
  const startVol = audio.volume, t0 = performance.now(), ms = 6000;
  const id = setInterval(() => {
    const p = Math.min(1, (performance.now() - t0) / ms);
    audio.volume = startVol * (1 - p);
    if (p >= 1) {
      clearInterval(id);
      audio.pause();
      audio.volume = userVolume;
      showToast("Sleep timer: stopped");
    }
  }, 100);
}
function openSleepMenu() {
  const items = [];
  if (sleepActive()) {
    const left = sleep.mode === "time" ? `${Math.max(1, Math.ceil((sleep.endsAt - Date.now()) / 60000))} min left` : "after this track";
    items.push({ label: `Cancel timer (${left})`, icon: "x", onClick: () => setSleep(null) }, { divider: true });
  }
  [15, 30, 45, 60].forEach(m => items.push({ label: `${m} minutes`, icon: "moon", onClick: () => setSleep("time", m) }));
  items.push({ label: "End of this track", icon: "moon", onClick: () => setSleep("track") });
  showMenu(el("fs-sleep-toggle"), items);
}

function wireTrackMenu(row, track, opts) {
  const btn = row.querySelector(".more-btn");
  if (!btn) return;
  btn.onclick = (e) => {
    e.stopPropagation();
    showMenu(btn, trackMenuItems(track, opts));
  };
}

// Rows now have a single "more" menu (play next / add to queue / add to
// playlist / radio); the old per-row queue + playlist buttons are gone.
function wireAddToQueueButton(row, track, opts) { wireTrackMenu(row, track, opts); }
function wireAddToPlaylistButton() { /* handled by the row menu */ }

// ---------- Favorites ----------

function isFavorited(track) {
  return (track.userRating || 0) >= 10;
}

function wireFavoriteButton(row, track) {
  const btn = row.querySelector(".favorite-btn");
  if (!btn) return;
  paintFavoriteButton(btn, track);
  btn.onclick = (e) => { e.stopPropagation(); toggleFavorite(track, btn); };
}

function paintFavoriteButton(btn, track) {
  const fav = isFavorited(track);
  btn.innerHTML = icon(fav ? "star-fill" : "star");
  btn.classList.toggle("active", fav);
}

async function toggleFavorite(track, btn) {
  const wasFavorited = isFavorited(track);
  const newRating = wasFavorited ? -1 : 10;
  try {
    await api.rate(track.ratingKey, newRating);
    track.userRating = newRating === -1 ? undefined : newRating;
    if (btn) paintFavoriteButton(btn, track);
    if (el("fs-favorite-toggle") && queue[order[orderPos]]?.ratingKey === track.ratingKey) {
      paintFsFavoriteToggle(track);
    }
    showToast(wasFavorited ? `Removed "${track.title}" from favorites` : `Added "${track.title}" to favorites`);
  } catch (e) {
    showToast("Couldn't update favorite");
  }
}

function paintFsFavoriteToggle(track) {
  const btn = el("fs-favorite-toggle");
  const fav = isFavorited(track);
  btn.innerHTML = icon(fav ? "star-fill" : "star");
  btn.classList.toggle("active", fav);
}

async function showFavorites() {
  enterPage(() => showFavorites());
  switchView("favorites");
  const container = el("view-favorites");
  container.innerHTML = `<div class="section-heading">Favorites</div><div id="favorites-list"><p style="color:var(--text-dim)">Loading…</p></div>`;
  const list = el("favorites-list");
  const [artists, albums, tracks] = await Promise.all([
    api.getArtists(musicSectionKey).then(a => a.filter(isFavorited)).catch(() => []),
    api.getAllAlbums(musicSectionKey).then(a => a.filter(isFavorited)).catch(() => []),
    api.getAllTracks(musicSectionKey).then(t => t.filter(isFavorited)),
  ]);
  list.innerHTML = "";
  if (!artists.length && !albums.length && !tracks.length) {
    list.innerHTML = `<p style="color:var(--text-dim)">No favorites yet — tap the star on any track, album or artist.</p>`;
    return;
  }
  const shelf = (title, items, render) => {
    if (!items.length) return;
    const h = document.createElement("div");
    h.className = "section-heading sub";
    h.textContent = title;
    const sh = document.createElement("div");
    sh.className = "shelf";
    items.forEach(it => sh.appendChild(render(it)));
    list.append(h, sh);
  };
  shelf("Artists", artists, renderArtistCard);
  shelf("Albums", albums, renderAlbumCard);
  if (tracks.length) {
    if (artists.length || albums.length) {
      const h = document.createElement("div");
      h.className = "section-heading sub";
      h.textContent = "Tracks";
      list.appendChild(h);
    }
    tracks.forEach((track, i) => {
      const row = document.createElement("div");
      row.className = "track-row";
      row.dataset.ratingKey = track.ratingKey;
      row.innerHTML = `
      <div class="idx">♪</div>
      <div class="title">${esc(track.title)} <span style="color:var(--text-dim)">— ${esc(track.grandparentTitle)}</span></div>
      <div class="dur">${fmtDuration(track.duration)}</div>
${TRACK_ACTIONS}
    `;
      row.onclick = () => playQueue(tracks, i);
      wireAddToQueueButton(row, track);
      wireFavoriteButton(row, track);
      list.appendChild(row);
    });
  }
}

// ---------- "Add to playlist" picker ----------

let playlistPickerTracks = [];

// Accepts one track or a list (e.g. a whole album).
async function openPlaylistPicker(trackOrTracks) {
  playlistPickerTracks = Array.isArray(trackOrTracks) ? trackOrTracks : [trackOrTracks];
  el("playlist-picker-new-name").value = "";
  el("playlist-picker-backdrop").classList.remove("hidden");
  el("playlist-picker").classList.remove("hidden");
  const list = el("playlist-picker-list");
  list.innerHTML = `<p>Loading playlists…</p>`;
  try {
    const playlists = await api.getPlaylists();
    list.innerHTML = "";
    if (!playlists.length) {
      list.innerHTML = `<p>No playlists yet — create one below.</p>`;
      return;
    }
    playlists
      .sort((a, b) => a.title.localeCompare(b.title))
      .forEach(p => list.appendChild(renderSimpleRow(p.title, "", () => addTrackToExistingPlaylist(p))));
  } catch (e) {
    list.innerHTML = `<p>Couldn't load playlists.</p>`;
  }
}

function closePlaylistPicker() {
  playlistPickerTracks = [];
  el("playlist-picker-backdrop").classList.add("hidden");
  el("playlist-picker").classList.add("hidden");
}

const trackWord = (tracks) => tracks.length === 1 ? `"${tracks[0].title}"` : `${tracks.length} tracks`;

async function addTrackToExistingPlaylist(playlist) {
  const tracks = playlistPickerTracks;
  if (!tracks.length) return;
  closePlaylistPicker();
  try {
    await api.addManyToPlaylist(playlist.ratingKey, tracks.map(t => t.ratingKey));
    showToast(`Added ${trackWord(tracks)} to ${playlist.title}`);
  } catch (e) {
    showToast(`Couldn't add to ${playlist.title}`);
  }
}

async function createPlaylistWithTrack(title) {
  const tracks = playlistPickerTracks;
  if (!tracks.length) return;
  closePlaylistPicker();
  try {
    await api.createPlaylistFromTracks(title, tracks.map(t => t.ratingKey));
    showToast(`Created playlist "${title}" with ${trackWord(tracks)}`);
  } catch (e) {
    showToast(`Couldn't create playlist "${title}"`);
  }
}

el("playlist-picker-backdrop").onclick = closePlaylistPicker;
el("playlist-picker-cancel").onclick = closePlaylistPicker;
el("playlist-picker-new-form").addEventListener("submit", (e) => {
  e.preventDefault();
  const name = el("playlist-picker-new-name").value.trim();
  if (name) createPlaylistWithTrack(name);
});

function refreshQueueViewIfOpen() {
  if (fsViewMode === "queue") renderQueueView();
}

function jumpToQueuePosition(pos) {
  orderPos = pos;
  playCurrent();
}

function moveQueueItem(pos, direction) {
  const target = pos + direction;
  if (target <= orderPos || target >= order.length) return;
  [order[pos], order[target]] = [order[target], order[pos]];
  queueChanged();
}

function removeQueueItem(pos) {
  if (pos <= orderPos) return;
  order.splice(pos, 1);
  queueChanged();
}

function moveQueueItemTo(from, to) {
  if (from <= orderPos || to <= orderPos || to >= order.length || from === to) return;
  const [item] = order.splice(from, 1);
  order.splice(to, 0, item);
  queueChanged();
}

function clearUpNext() {
  order.splice(orderPos + 1);
  queueChanged();
}

// Pointer-based drag (mouse + touch) on a row's grip; arrow keys on the grip
// also move it, for keyboard users.
function wireQueueDrag(list, row, pos) {
  const handle = row.querySelector(".q-handle");
  handle.onkeydown = (e) => {
    if (e.key !== "ArrowUp" && e.key !== "ArrowDown") return;
    e.preventDefault();
    const to = pos + (e.key === "ArrowUp" ? -1 : 1);
    moveQueueItemTo(pos, to);
    list.querySelector(`.q-handle[data-pos="${Math.min(Math.max(to, orderPos + 1), order.length - 1)}"]`)?.focus();
  };
  handle.onpointerdown = (e) => {
    e.preventDefault();
    handle.setPointerCapture(e.pointerId);
    const rows = [...list.querySelectorAll(".queue-row[data-pos]")].filter(r => +r.dataset.pos > orderPos);
    const startY = e.clientY;
    let target = pos;
    row.classList.add("dragging");
    const move = (ev) => {
      row.style.transform = `translateY(${ev.clientY - startY}px)`;
      target = +rows[0].dataset.pos;
      rows.forEach((r) => {
        const b = r.getBoundingClientRect();
        if (r !== row && ev.clientY > b.top + b.height / 2) target = +r.dataset.pos;
      });
      rows.forEach((r) => r.classList.toggle("drop-target", r !== row && +r.dataset.pos === target));
    };
    const end = (ev) => {
      handle.removeEventListener("pointermove", move);
      handle.removeEventListener("pointerup", end);
      handle.removeEventListener("pointercancel", end);
      row.classList.remove("dragging");
      row.style.transform = "";
      rows.forEach((r) => r.classList.remove("drop-target"));
      if (ev.type === "pointerup") moveQueueItemTo(pos, target);
    };
    handle.addEventListener("pointermove", move);
    handle.addEventListener("pointerup", end);
    handle.addEventListener("pointercancel", end);
  };
}

function renderQueueView() {
  const list = el("fs-queue-list");
  list.innerHTML = "";
  if (!order.length) {
    list.innerHTML = `<p style="color:var(--text-dim); text-align:center; padding-top:1em;">Queue is empty.</p>`;
    return;
  }

  const bar = document.createElement("div");
  bar.className = "queue-toolbar";
  bar.innerHTML = `<button class="btn-secondary btn-small">${icon("playlist-add")}<span>Save as playlist</span></button>`;
  bar.querySelector("button").onclick = saveQueueAsPlaylist;
  list.appendChild(bar);

  let sectionShown = { played: false, upNext: false };
  order.forEach((queueIdx, pos) => {
    if (pos < orderPos && !sectionShown.played) {
      sectionShown.played = true;
      const h = document.createElement("div");
      h.className = "queue-section-heading";
      h.textContent = "Played";
      list.appendChild(h);
    }
    if (pos === orderPos) {
      const h = document.createElement("div");
      h.className = "queue-section-heading";
      h.textContent = "Now Playing";
      list.appendChild(h);
    }
    if (pos === orderPos + 1) {
      const h = document.createElement("div");
      h.className = "queue-section-heading";
      h.innerHTML = `<span>Up Next</span><button class="q-clear">Clear</button>`;
      h.querySelector(".q-clear").onclick = clearUpNext;
      list.appendChild(h);
    }

    const track = queue[queueIdx];
    const row = document.createElement("div");
    row.className = "queue-row" + (pos === orderPos ? " current" : "");
    row.dataset.pos = pos;
    const canEdit = pos > orderPos;
    row.innerHTML = `
      <div class="queue-row-main">
        <div class="queue-row-title">${esc(track.title)}</div>
        <div class="queue-row-sub">${esc(track.grandparentTitle)}</div>
      </div>
      <div class="queue-row-actions">
        ${canEdit ? `<button class="q-remove" title="Remove" aria-label="Remove">${icon("x")}</button><button class="q-handle" data-pos="${pos}" title="Drag to reorder" aria-label="Reorder — drag, or use the arrow keys">${icon("grip")}</button>` : ""}
      </div>
    `;
    row.querySelector(".queue-row-main").onclick = () => jumpToQueuePosition(pos);
    if (canEdit) {
      row.querySelector(".q-remove").onclick = () => removeQueueItem(pos);
      wireQueueDrag(list, row, pos);
    }
    list.appendChild(row);
  });
}

// Transcode fallback applies to whichever element hit the error — including
// the standby element while it's silently preloading the next track — so it
// keys off e.target rather than the closed-over `audio` variable.
function onAudioError(e) {
  const el2 = e.target;
  const track = el2 === audio ? queue[order[orderPos]] : (el2 === standby ? preloadedNextTrack : null);
  if (!track || el2.dataset.fallback === "1") return;
  el2.dataset.fallback = "1";
  el2.src = api.transcodeUrl(track);
  if (el2 === audio) el2.play().catch(() => {});
}
// Only reset the flag for a normal stream URL — the transcode URL itself fires
// loadstart, and resetting there would let a failing transcode retry forever.
function onAudioLoadstart(e) {
  if (!(e.target.currentSrc || e.target.src || "").includes("/music/:/transcode/")) e.target.dataset.fallback = "";
}
[audioA, audioB].forEach((elx) => {
  elx.addEventListener("error", onAudioError);
  elx.addEventListener("loadstart", onAudioLoadstart);
});

// ---------- Gapless / crossfade transition engine ----------
//
// `standby` is preloaded with the next track a little before the current one
// finishes. With crossfade off, that just makes the automatic switch instant
// (no re-fetch gap). With crossfade on, the last few seconds fade `audio`'s
// volume down while ramping `standby`'s up, then the two elements swap roles.

let crossfadeSeconds = store.crossfadeSeconds;
const PRELOAD_LEAD_SECONDS = 20;
let preloadTriggered = false;
let crossfadeTriggered = false;
let radioExtendTriggered = false;
let preloadedNextTrack = null;
let crossfadeRAF = null; // interval id while a crossfade is running
let lastPlaybackStateSave = 0;

function resetTransitionState() {
  preloadTriggered = false;
  crossfadeTriggered = false;
  radioExtendTriggered = false;
  preloadedNextTrack = null;
}

function cancelCrossfade() {
  if (crossfadeRAF != null) {
    clearInterval(crossfadeRAF);
    crossfadeRAF = null;
  }
}

// Persists the current queue/track/position so reopening the app (a plain
// refresh, or the far more common case on iOS of the PWA tab getting killed
// in the background) can pick up right where it left off, instead of
// dropping the whole queue.
function savePlaybackState() {
  if (!queue.length || !order.length) return;
  store.playbackState = { queue, order, orderPos, currentTime: audio.currentTime || 0 };
}

function restorePlaybackState() {
  const saved = store.playbackState;
  if (!saved || !saved.queue || !saved.queue.length) return;
  queue = saved.queue;
  order = Array.isArray(saved.order) && saved.order.length === queue.length ? saved.order : queue.map((_, i) => i);
  orderPos = Math.min(Math.max(saved.orderPos || 0, 0), order.length - 1);
  const track = queue[order[orderPos]];
  const part = track?.Media?.[0]?.Part?.[0];
  if (!part) return;

  audio.src = api.streamUrl(part);
  audio.addEventListener("loadedmetadata", () => { audio.currentTime = saved.currentTime || 0; }, { once: true });
  syncNowPlayingUI(track);
  highlightPlayingRow(track.ratingKey);
  setPlayIcon(false); // stays paused until the user presses play — no autoplay on load
}

// Stops any in-flight crossfade/preload and returns both elements to a clean
// "audio is the only one that matters" state — used whenever queue state is
// about to jump around outside the normal end-of-track flow (manual skip,
// rewinding to the previous track, a fresh playQueue()).
// Pause or a seek in the middle of a crossfade: drop the fade and leave the next
// track buffered but silent, so it can start gaplessly when this one ends.
function interruptCrossfade() {
  if (crossfadeRAF == null) return;
  cancelCrossfade();
  audio.volume = userVolume;
  standby.pause();
  standby.currentTime = 0;
  standby.volume = userVolume;
}

function abortTransition() {
  cancelCrossfade();
  audio.volume = userVolume;
  standby.pause();
  standby.removeAttribute("src");
  standby.load();
  resetTransitionState();
}

// What track plays right after the current one, without mutating any state
// — null if the queue would just stop (or radio hasn't extended it yet).
function peekNextTrack() {
  if (orderPos < order.length - 1) return queue[order[orderPos + 1]];
  if (repeatMode === "all" && order.length) return queue[order[0]];
  return null;
}

// Mirrors extendRadioQueue's call site in advance(), but runs proactively —
// before the current track ends — so a next track is already resolvable by
// the time preloading/crossfading needs one.
async function ensureRadioExtension() {
  if (radioExtendTriggered) return;
  if (!(radioOn && repeatMode !== "all" && orderPos === order.length - 1)) return;
  radioExtendTriggered = true;
  const more = await extendRadioQueue();
  if (more.length) {
    const startIndex = queue.length;
    queue = queue.concat(more);
    order = order.concat(more.map((_, i) => startIndex + i));
    refreshQueueViewIfOpen();
  }
}

async function prepareStandby() {
  await ensureRadioExtension();
  const next = peekNextTrack();
  if (!next) return;
  const part = next.Media?.[0]?.Part?.[0];
  if (!part) return;
  preloadedNextTrack = next;
  standby.pause();
  standby.currentTime = 0;
  standby.volume = crossfadeOn ? 0 : userVolume;
  standby.src = api.streamUrl(part);
  standby.load();
}

// Advances queue state (orderPos, with all/off-repeat wraparound) to match
// whatever peekNextTrack() already resolved, and resets the per-track
// transition flags for the track that's now current.
function advanceTransitionState() {
  if (orderPos < order.length - 1) {
    orderPos++;
  } else if (repeatMode === "all") {
    orderPos = 0;
  }
  resetTransitionState();
}

function completeSwap(oldEl) {
  if (!oldEl.ended) finishBookChapter(playingTrack); // crossfaded out before it ended
  oldEl.pause();
  oldEl.removeAttribute("src");
  oldEl.load();
  advanceTransitionState();
  setActiveElement(oldEl === audioA ? audioB : audioA);
  const track = queue[order[orderPos]];
  syncNowPlayingUI(track);
  highlightPlayingRow(track.ratingKey);
  scrobbledCurrent = false;
  savePlaybackState();
}

function beginCrossfade(remaining) {
  if (!preloadedNextTrack || !standby.src) return; // not ready — natural "ended" will fall back to a hard cut
  const oldEl = audio;
  const fadeSeconds = Math.min(crossfadeSeconds, Math.max(remaining, 0.5));
  const startVol = oldEl.volume;
  standby.currentTime = 0;
  standby.volume = 0;
  standby.play().catch(() => {});
  const t0 = performance.now();
  // setInterval rather than requestAnimationFrame: rAF stops entirely when the
  // tab is backgrounded or the screen is locked, which would freeze the fade.
  function tick() {
    const p = Math.min(1, (performance.now() - t0) / (fadeSeconds * 1000));
    oldEl.volume = startVol * (1 - p);
    standby.volume = userVolume * p;
    if (p >= 1) {
      cancelCrossfade();
      completeSwap(oldEl);
    }
  }
  crossfadeRAF = setInterval(tick, 100);
}

function onActiveTimeUpdate() {
  const track = queue[order[orderPos]];
  const dur = (track?.duration ? track.duration / 1000 : audio.duration) || 0;
  if (!dur || !isFinite(dur) || repeatMode === "one") return;
  const remaining = dur - audio.currentTime;
  if (sleep.mode === "track") return; // let this track run out; nothing to preload

  if (!preloadTriggered && remaining <= PRELOAD_LEAD_SECONDS) {
    preloadTriggered = true;
    prepareStandby();
  }
  if (crossfadeOn && !crossfadeTriggered && remaining <= crossfadeSeconds && !isBookTrack(track)) {
    crossfadeTriggered = true;
    beginCrossfade(remaining);
  }
}

function onActiveEnded() {
  cancelCrossfade();
  finishBookChapter(playingTrack);
  if (sleep.mode === "track") {
    cancelSleep();
    audio.pause();
    showToast("Sleep timer: stopped");
    return;
  }
  if (repeatMode === "one") {
    scrobbledCurrent = false;
    audio.currentTime = 0;
    audio.play().catch(() => {});
    return;
  }
  // If the next track is already buffered in standby (gapless preload, or
  // crossfade that didn't get enough lead time to finish), swap to it
  // instantly instead of re-fetching via playCurrent().
  const next = peekNextTrack();
  if (next && preloadedNextTrack && preloadedNextTrack.ratingKey === next.ratingKey) {
    const oldEl = audio;
    // Gapless (standby idle, not yet started): start it fresh. Crossfade cut
    // short by the real media ending before the fade animation finished:
    // standby's already mid-playback, so just bring it up to full volume
    // rather than restarting it from zero.
    if (standby.paused) standby.currentTime = 0;
    standby.volume = userVolume;
    standby.play().catch(() => {});
    completeSwap(oldEl);
    return;
  }
  advance(true);
}

[audioA, audioB].forEach((elx) => {
  elx.addEventListener("seeking", (e) => { if (e.target === audio) interruptCrossfade(); });
  elx.addEventListener("ended", (e) => { if (e.target === audio) onActiveEnded(); });
  elx.addEventListener("play", (e) => {
    if (e.target !== audio) return;
    setPlayIcon(true);
    if ("mediaSession" in navigator) navigator.mediaSession.playbackState = "playing";
  });
  elx.addEventListener("pause", (e) => {
    if (e.target !== audio) return;
    if (!audio.ended) { interruptCrossfade(); reportBookProgress("paused"); }
    setPlayIcon(false);
    if ("mediaSession" in navigator) navigator.mediaSession.playbackState = "paused";
    savePlaybackState();
  });
});

// Progress bar / lock-screen position, scrobbling, and lyrics all read off
// whichever element is currently active. Also drives preloading and the
// crossfade trigger via onActiveTimeUpdate.
[audioA, audioB].forEach((elx) => elx.addEventListener("timeupdate", (e) => {
  if (e.target !== audio) return;
  onActiveTimeUpdate();
  if (!audio.duration) return;
  const pct = (audio.currentTime / audio.duration) * 100;
  if (Date.now() - lastProgressReport > 20000) reportBookProgress("playing");
  el("np-seek").value = pct;
  el("fs-seek").value = pct;
  paintRange(el("np-seek"));
  paintRange(el("fs-seek"));
  el("np-time-current").textContent = formatTime(audio.currentTime);
  el("np-time-total").textContent = formatTime(audio.duration);
  el("fs-time-current").textContent = formatTime(audio.currentTime);
  el("fs-time-total").textContent = formatTime(audio.duration);

  if ("mediaSession" in navigator && "setPositionState" in navigator.mediaSession) {
    try {
      navigator.mediaSession.setPositionState({
        duration: audio.duration,
        playbackRate: audio.playbackRate,
        position: audio.currentTime,
      });
    } catch (e) { /* ignore — some browsers reject edge-case values */ }
  }

  if (!scrobbledCurrent && pct >= 90) {
    const track = queue[order[orderPos]];
    if (track) {
      scrobbledCurrent = true;
      api.reportScrobble(track.ratingKey);
    }
  }

  updateLyricsHighlight();

  // Cheap enough to just throttle by wall-clock time rather than track a
  // separate counter — keeps the saved resume position roughly current
  // without hitting localStorage on every timeupdate tick.
  const now = Date.now();
  if (now - lastPlaybackStateSave > 5000) {
    lastPlaybackStateSave = now;
    savePlaybackState();
  }
}));

// Fetches more tracks to keep an endless "radio" queue going once the
// current queue runs out — sonically-similar tracks to whatever just played
// if Plex's analysis has data for it, falling back to a random sample of
// the library so radio mode never just silently dies.
async function extendRadioQueue() {
  const lastTrack = queue[order[order.length - 1]];
  if (!lastTrack) return [];
  try {
    const similar = await api.getSonicallySimilar(lastTrack.ratingKey, 20);
    const fresh = similar.filter(t => !queue.some(q => q.ratingKey === t.ratingKey));
    if (fresh.length) return fresh;
  } catch (e) { /* fall through to the random fallback below */ }
  try {
    const all = await api.getAllTracks(musicSectionKey);
    const fresh = all.filter(t => !queue.some(q => q.ratingKey === t.ratingKey));
    return shuffleArray(fresh).slice(0, 20);
  } catch (e) {
    return [];
  }
}

// `auto` is true when called from the "ended" event (respects repeat-one);
// manual skips via the next button always move forward regardless of it.
async function advance(auto) {
  if (auto && repeatMode === "one") {
    audio.currentTime = 0;
    audio.play().catch(() => {});
    return;
  }
  abortTransition();
  if (orderPos < order.length - 1) {
    orderPos++;
    playCurrent();
  } else if (repeatMode === "all") {
    orderPos = 0;
    playCurrent();
  } else if (radioOn) {
    const more = await extendRadioQueue();
    if (more.length) {
      const startIndex = queue.length;
      queue = queue.concat(more);
      const newIndices = more.map((_, i) => startIndex + i);
      order = order.concat(newIndices);
      orderPos++;
      playCurrent();
      showToast("Radio: playing similar tracks");
    } else {
      showToast("Radio ran out of tracks to suggest");
      setPlayIcon(false);
      if ("mediaSession" in navigator) navigator.mediaSession.playbackState = "paused";
    }
  } else {
    setPlayIcon(false);
    if ("mediaSession" in navigator) navigator.mediaSession.playbackState = "paused";
  }
}

function prevTrack() {
  if (audio.currentTime > 3) {
    abortTransition();
    audio.currentTime = 0;
    return;
  }
  if (orderPos > 0) {
    orderPos--;
    playCurrent();
  } else {
    abortTransition();
    audio.currentTime = 0;
  }
}

function togglePlay() { audio.paused ? audio.play().catch(() => {}) : audio.pause(); }

function setShuffle(on) {
  shuffleOn = on;
  store.shuffle = on;
  if (queue.length) {
    const currentIndex = order[orderPos];
    if (on) {
      const rest = queue.map((_, i) => i).filter(i => i !== currentIndex);
      order = [currentIndex, ...shuffleArray(rest)];
      orderPos = 0;
    } else {
      order = queue.map((_, i) => i);
      orderPos = currentIndex;
    }
  }
  updateShuffleRepeatUI();
  if (queue.length) queueChanged();
}

function cycleRepeat() {
  repeatMode = repeatMode === "off" ? "all" : repeatMode === "all" ? "one" : "off";
  store.repeatMode = repeatMode;
  updateShuffleRepeatUI();
}

function toggleRadio() {
  radioOn = !radioOn;
  store.radioMode = radioOn;
  updateShuffleRepeatUI();
  if (radioOn) showToast("Radio mode on — keeps playing similar tracks");
}

function toggleCrossfade() {
  if (!VOLUME_CONTROLLABLE) { showToast("Crossfade isn't supported on this device"); return; }
  crossfadeOn = !crossfadeOn;
  store.crossfade = crossfadeOn;
  updateShuffleRepeatUI();
  showToast(crossfadeOn ? "Crossfade on" : "Crossfade off");
}

function updateShuffleRepeatUI() {
  [el("np-shuffle"), el("fs-shuffle")].forEach(btn => btn.classList.toggle("active", shuffleOn));
  [el("np-repeat"), el("fs-repeat")].forEach(btn => {
    btn.classList.toggle("active", repeatMode !== "off");
    btn.classList.toggle("repeat-one", repeatMode === "one");
  });
  [el("np-radio"), el("fs-radio")].forEach(btn => btn.classList.toggle("active", radioOn));
  [el("np-crossfade"), el("fs-crossfade")].forEach(btn => btn.classList.toggle("active", crossfadeOn));
}

function openNowPlayingFull() { el("now-playing-full").classList.remove("hidden"); }
function closeNowPlayingFull() { el("now-playing-full").classList.add("hidden"); }

el("np-play").onclick = togglePlay;
el("np-next").onclick = () => advance(false);
el("np-prev").onclick = prevTrack;
el("np-shuffle").onclick = () => setShuffle(!shuffleOn);
el("np-repeat").onclick = cycleRepeat;
el("np-radio").onclick = toggleRadio;
el("np-crossfade").onclick = toggleCrossfade;
el("np-seek").oninput = (e) => {
  if (audio.duration) audio.currentTime = (e.target.value / 100) * audio.duration;
};
function setVolume(v) {
  userVolume = Math.min(1, Math.max(0, v));
  store.volume = userVolume;
  audio.volume = userVolume;
  el("np-volume").value = userVolume * 100;
  paintRange(el("np-volume"));
}
el("np-volume").value = userVolume * 100;
paintRange(el("np-volume"));
el("np-volume").oninput = (e) => setVolume(e.target.value / 100);

// Tapping anywhere on the mini-player opens the full-screen view, except the
// actual controls (buttons/sliders) — a much larger, more forgiving target
// than just the album art, especially on a phone.
el("now-playing").addEventListener("click", (e) => {
  if (e.target.closest("button, input")) return;
  openNowPlayingFull();
});

el("fs-play").onclick = togglePlay;
el("fs-next").onclick = () => advance(false);
el("fs-prev").onclick = prevTrack;
el("fs-shuffle").onclick = () => setShuffle(!shuffleOn);
el("fs-repeat").onclick = cycleRepeat;
el("fs-radio").onclick = toggleRadio;
el("fs-crossfade").onclick = toggleCrossfade;
el("fs-seek").oninput = (e) => {
  if (audio.duration) audio.currentTime = (e.target.value / 100) * audio.duration;
};
el("fs-collapse").onclick = closeNowPlayingFull;
el("fs-lyrics-toggle").onclick = () => showFsView(fsViewMode === "lyrics" ? "now-playing" : "lyrics");
el("fs-sleep-toggle").onclick = openSleepMenu;
el("fs-back15").onclick = () => skipBy(-store.skipBack);
el("fs-fwd30").onclick = () => skipBy(store.skipFwd);
function updateSkipLabels() {
  el("fs-back15").querySelector("span").textContent = store.skipBack;
  el("fs-back15").setAttribute("aria-label", `Back ${store.skipBack} seconds`);
  el("fs-fwd30").querySelector("span").textContent = store.skipFwd;
  el("fs-fwd30").setAttribute("aria-label", `Forward ${store.skipFwd} seconds`);
}
updateSkipLabels();
el("fs-speed").onclick = openSpeedMenu;
el("fs-more-toggle").onclick = () => {
  const track = queue[order[orderPos]];
  if (track) showMenu(el("fs-more-toggle"), trackMenuItems(track));
};
el("fs-queue-toggle").onclick = () => showFsView(fsViewMode === "queue" ? "now-playing" : "queue");
el("fs-favorite-toggle").onclick = () => {
  const track = queue[order[orderPos]];
  if (track) toggleFavorite(track, null);
};

updateShuffleRepeatUI();

// ---------- Media Session (lock-screen / hardware media key controls) ----------

function updateMediaSessionMetadata(track, artUrl) {
  if (!("mediaSession" in navigator)) return;
  navigator.mediaSession.metadata = new MediaMetadata({
    title: track.title,
    artist: track.grandparentTitle || track.originalTitle || "",
    album: track.parentTitle || "",
    artwork: [{ src: artUrl, sizes: "600x600", type: "image/jpeg" }],
  });
}

if ("mediaSession" in navigator) {
  navigator.mediaSession.setActionHandler("play", () => audio.play());
  navigator.mediaSession.setActionHandler("pause", () => audio.pause());
  navigator.mediaSession.setActionHandler("seekbackward", (d) => skipBy(-(d.seekOffset || store.skipBack)));
  navigator.mediaSession.setActionHandler("seekforward", (d) => skipBy(d.seekOffset || store.skipFwd));
  navigator.mediaSession.setActionHandler("stop", () => { audio.pause(); audio.currentTime = 0; });
  navigator.mediaSession.setActionHandler("previoustrack", prevTrack);
  navigator.mediaSession.setActionHandler("nexttrack", () => advance(false));
  navigator.mediaSession.setActionHandler("seekto", (details) => {
    if (details.seekTime != null) audio.currentTime = details.seekTime;
  });
}

// ---------- Settings ----------

function settingRow(label, hint, control) {
  const row = document.createElement("div");
  row.className = "setting-row";
  const text = document.createElement("div");
  text.className = "setting-text";
  text.innerHTML = `<div class="setting-label">${esc(label)}</div>${hint ? `<div class="setting-hint">${esc(hint)}</div>` : ""}`;
  row.append(text, control);
  return row;
}

function segmented(options, value, onChange) {
  const wrap = document.createElement("div");
  wrap.className = "segmented";
  wrap.setAttribute("role", "radiogroup");
  options.forEach((o) => {
    const b = document.createElement("button");
    b.type = "button";
    b.textContent = o.label;
    b.setAttribute("role", "radio");
    b.setAttribute("aria-checked", String(o.value === value));
    b.classList.toggle("on", o.value === value);
    b.onclick = () => {
      wrap.querySelectorAll("button").forEach((x) => { x.classList.toggle("on", x === b); x.setAttribute("aria-checked", String(x === b)); });
      onChange(o.value);
    };
    wrap.appendChild(b);
  });
  return wrap;
}

function switchControl(checked, onChange, disabled) {
  const label = document.createElement("label");
  label.className = "switch";
  label.innerHTML = `<input type="checkbox" ${checked ? "checked" : ""} ${disabled ? "disabled" : ""}><span class="slider"></span>`;
  label.querySelector("input").onchange = (e) => onChange(e.target.checked);
  return label;
}

function selectControl(options, value, onChange) {
  const sel = document.createElement("select");
  sel.className = "setting-select";
  options.forEach((o) => {
    const op = document.createElement("option");
    op.value = String(o.value);
    op.textContent = o.label;
    sel.appendChild(op);
  });
  sel.value = String(value);
  sel.onchange = () => onChange(sel.value);
  return sel;
}

function settingGroup(title, rows) {
  const g = document.createElement("section");
  g.className = "setting-group";
  const h = document.createElement("h3");
  h.textContent = title;
  g.appendChild(h);
  rows.forEach((r) => g.appendChild(r));
  return g;
}

async function showSettings() {
  enterPage(() => showSettings());
  switchView("settings");
  const container = el("view-settings");
  container.innerHTML = `<div class="section-heading">Settings</div><div id="settings-body"></div>`;
  const body = el("settings-body");

  // Playback
  const fadeLen = selectControl([2, 4, 6, 8, 10, 12].map(n => ({ value: n, label: `${n} seconds` })), store.crossfadeSeconds, (v) => {
    store.crossfadeSeconds = parseInt(v, 10);
    crossfadeSeconds = store.crossfadeSeconds;
  });
  fadeLen.disabled = !crossfadeOn;
  const fadeSwitch = switchControl(crossfadeOn, (on) => {
    if (on !== crossfadeOn) toggleCrossfade();
    fadeLen.disabled = !crossfadeOn;
  }, !VOLUME_CONTROLLABLE);
  body.appendChild(settingGroup("Playback", [
    settingRow("Crossfade", VOLUME_CONTROLLABLE ? "Blend the end of a track into the next one." : "Not supported on this device (iPhone and iPad can't fade volume).", fadeSwitch),
    settingRow("Crossfade length", "", fadeLen),
    settingRow("Skip back", "Used by audiobooks and lock-screen controls.", selectControl([10, 15, 30].map(n => ({ value: n, label: `${n} seconds` })), store.skipBack, (v) => { store.skipBack = parseInt(v, 10); updateSkipLabels(); })),
    settingRow("Skip forward", "", selectControl([15, 30, 45, 60].map(n => ({ value: n, label: `${n} seconds` })), store.skipFwd, (v) => { store.skipFwd = parseInt(v, 10); updateSkipLabels(); })),
    settingRow("Audiobook speed", "Applies to audiobook libraries only.", selectControl(BOOK_RATES.map(r => ({ value: r, label: `${r}×` })), store.bookRate, (v) => { store.bookRate = parseFloat(v); if (playingTrack) applyRateFor(playingTrack); })),
  ]));

  // Appearance
  body.appendChild(settingGroup("Appearance", [
    settingRow("Theme", "", segmented([{ value: "dark", label: "Dark" }, { value: "light", label: "Light" }, { value: "auto", label: "Auto" }], store.theme, (v) => { store.theme = v; applyTheme(); })),
    settingRow("Accent colour", "Take the highlight colour from the album artwork, or keep amber.", segmented([{ value: "art", label: "Artwork" }, { value: "amber", label: "Amber" }], store.accentMode, (v) => { store.accentMode = v; applyArtColors(lastArtUrl); })),
  ]));

  // Account
  const who = document.createElement("span");
  who.className = "setting-value";
  who.textContent = "…";
  fetch("https://plex.tv/api/v2/user", { headers: { Accept: "application/json", "X-Plex-Token": store.token, "X-Plex-Client-Identifier": store.clientId, "X-Plex-Product": PRODUCT } })
    .then(r => r.json()).then(u => { who.textContent = u.username || u.title || u.email || "unknown"; })
    .catch(() => { who.textContent = "unavailable"; });
  const server = document.createElement("span");
  server.className = "setting-value";
  server.textContent = el("server-info").textContent || "—";
  const signOut = document.createElement("button");
  signOut.className = "btn-secondary btn-small";
  signOut.textContent = "Sign out";
  signOut.onclick = () => el("logout-btn").click();
  const shortcuts = document.createElement("button");
  shortcuts.className = "btn-secondary btn-small";
  shortcuts.textContent = "Show";
  shortcuts.onclick = openShortcuts;
  body.appendChild(settingGroup("Account", [
    settingRow("Signed in as", "", who),
    settingRow("Server", `${sectionTitles.size} music librar${sectionTitles.size === 1 ? "y" : "ies"} available`, server),
    settingRow("Keyboard shortcuts", "Also available any time with the ? key.", shortcuts),
    settingRow("Sign out of this device", "Clears the saved Plex sign-in from this browser.", signOut),
  ]));

  const note = document.createElement("p");
  note.className = "setting-note";
  note.textContent = "These settings are saved in this browser only. Your music library is never stored on this device.";
  body.appendChild(note);
}

// ---------- Navigation wiring ----------

document.querySelectorAll(".nav-btn").forEach(btn => {
  btn.onclick = () => {
    const view = btn.dataset.view;
    resetHistory();
    if (view === "home") showHome();
    if (view === "artists") showArtists();
    if (view === "albums") showAlbums();
    if (view === "playlists") showPlaylists();
    if (view === "favorites") showFavorites();
    if (view === "library") showLibrary();
    if (view === "settings") showSettings();
    closeSidebar();
  };
});

function openSidebar() {
  el("sidebar").classList.add("open");
  el("sidebar-backdrop").classList.remove("hidden");
}
function closeSidebar() {
  el("sidebar").classList.remove("open");
  el("sidebar-backdrop").classList.add("hidden");
}
el("menu-toggle").onclick = openSidebar;
el("sidebar-backdrop").onclick = closeSidebar;

function showToast(message, duration = 2500) {
  const toast = el("toast");
  toast.textContent = message;
  toast.classList.remove("hidden");
  clearTimeout(showToast._timer);
  showToast._timer = setTimeout(() => toast.classList.add("hidden"), duration);
}

// Tap the logo 7 times quickly — works on both the sidebar and mobile-bar
// version, since the mobile-bar one is what most people actually see day to day.
let logoTapCount = 0;
let logoTapResetTimer = null;
function handleLogoTap() {
  logoTapCount++;
  clearTimeout(logoTapResetTimer);
  logoTapResetTimer = setTimeout(() => { logoTapCount = 0; }, 2500);
  if (logoTapCount >= 7) {
    logoTapCount = 0;
    document.body.classList.add("disco");
    showToast("disco mode activated", 4000);
    setTimeout(() => document.body.classList.remove("disco"), 4000);
  }
}
el("sidebar-logo").addEventListener("click", handleLogoTap);
document.querySelector("#mobile-bar h1").addEventListener("click", handleLogoTap);

// Search as you type on wide screens. On phones the search box lives inside the
// slide-out menu, which would cover the results, so there it runs on Enter.
let searchDebounce;
el("search-input").addEventListener("input", (e) => {
  clearTimeout(searchDebounce);
  const q = e.target.value.trim();
  if (q.length < 2 || window.matchMedia("(max-width: 700px)").matches) return;
  searchDebounce = setTimeout(() => showSearchResults(q), 250);
});
el("search-input").addEventListener("keydown", (e) => {
  if (e.key === "Enter" && e.target.value.trim()) {
    clearTimeout(searchDebounce);
    closeSidebar();
    showSearchResults(e.target.value.trim());
  }
});

// ---------- Keyboard shortcuts (desktop) ----------
// Press ? for the list. Ignored while typing in a field. Hardware media keys are
// handled by the browser through the Media Session handlers above (they work with
// the tab in the background); the "Media…" cases below cover browsers that deliver
// them as ordinary key events instead.

let preMuteVolume = null;
function toggleMute() {
  if (userVolume > 0) { preMuteVolume = userVolume; setVolume(0); showToast("Muted"); }
  else { setVolume(preMuteVolume || 1); showToast("Unmuted"); }
}

function openShortcuts() {
  el("shortcuts-backdrop").classList.remove("hidden");
  el("shortcuts").classList.remove("hidden");
  el("shortcuts-close").focus();
}
function closeShortcuts() {
  el("shortcuts-backdrop").classList.add("hidden");
  el("shortcuts").classList.add("hidden");
}
el("shortcuts-close").onclick = closeShortcuts;
el("shortcuts-backdrop").onclick = closeShortcuts;

document.addEventListener("keydown", (e) => {
  if (e.key === "Escape" && !el("shortcuts").classList.contains("hidden")) { closeShortcuts(); return; }
  const target = document.activeElement;
  if (target && (target.tagName === "INPUT" || target.tagName === "TEXTAREA" || target.tagName === "SELECT" || target.isContentEditable)) return;
  if (e.metaKey || e.ctrlKey || e.altKey) return;
  switch (e.key) {
    case " ":
    case "MediaPlayPause":
      e.preventDefault();
      togglePlay();
      break;
    case "MediaTrackNext":
      advance(false);
      break;
    case "MediaTrackPrevious":
      prevTrack();
      break;
    case "MediaStop":
      audio.pause();
      break;
    case "ArrowRight":
      e.preventDefault();
      if (e.shiftKey) advance(false);
      else if (audio.duration) audio.currentTime = Math.min(audio.duration, audio.currentTime + 5);
      break;
    case "ArrowLeft":
      e.preventDefault();
      if (e.shiftKey) prevTrack();
      else audio.currentTime = Math.max(0, audio.currentTime - 5);
      break;
    case "ArrowUp":
      e.preventDefault();
      setVolume(userVolume + 0.05);
      break;
    case "ArrowDown":
      e.preventDefault();
      setVolume(userVolume - 0.05);
      break;
    case "m": case "M": toggleMute(); break;
    case "s": case "S": setShuffle(!shuffleOn); break;
    case "r": case "R": cycleRepeat(); break;
    case "f": case "F": if (playingTrack) toggleFavorite(playingTrack, null); break;
    case "q": case "Q": openNowPlayingFull(); showFsView(fsViewMode === "queue" ? "now-playing" : "queue"); break;
    case "/": e.preventDefault(); el("search-input").focus(); break;
    case "?": e.preventDefault(); openShortcuts(); break;
    case "Escape": closeNowPlayingFull(); break;
  }
});

el("logout-btn").onclick = () => {
  store.token = null;
  store.server = null;
  store.musicSectionKey = null;
  store.playbackState = null;
  location.reload();
};

// iOS Safari rarely fires beforeunload when a PWA tab is backgrounded/killed
// — visibilitychange is what actually catches that case in practice.
window.addEventListener("beforeunload", savePlaybackState);
document.addEventListener("visibilitychange", () => {
  if (document.hidden) { savePlaybackState(); if (!audio.paused) reportBookProgress("playing"); }
});

// Views fetch from Plex without individual try/catch; surface failures instead
// of leaving a blank view with only a console error.
window.addEventListener("unhandledrejection", (e) => {
  console.error(e.reason);
  showToast("Couldn't reach Plex — try again");
});

// ---------- Boot ----------

async function boot(isRetry = false) {
  let token = store.token;
  if (!token) return showLogin();

  try {
    let server;
    if (PLEX_BASE_URL) {
      // The proxy does its own server discovery — just point at it.
      server = { name: "Plex (via proxy)", uri: PLEX_BASE_URL, relay: false };
    } else {
      server = store.server;
      // server.relay is only present on connections picked up after the relay-
      // avoidance fix — re-discover once for anyone with an older cached entry.
      if (!server || server.relay === undefined) {
        server = await discoverServer(token, (attempt, total) => {
          if (attempt > 1) showLogin(`Connecting to your server… (attempt ${attempt}/${total})`);
        });
        store.server = server;
      }
    }
    api = new PlexAPI(server.uri, token);

    const sections = await api.getMusicSections();
    if (!sections.length) throw new Error("No music library found on this server");
    sectionTitles = new Map(sections.map(s => [String(s.key), s.title]));
    api.musicKeys = sections.filter(s => !isBookTitle(s.title)).map(s => s.key);
    const canMerge = api.musicKeys.length > 1;

    let sectionKey = store.musicSectionKey;
    const valid = (k) => sections.some(s => s.key === k) || (k === "all" && canMerge);
    if (!sectionKey || !valid(sectionKey)) {
      sectionKey = sections[0].key;
      store.musicSectionKey = sectionKey;
    }
    musicSectionKey = sectionKey;

    const select = el("library-select");
    select.innerHTML = "";
    if (canMerge) {
      const all = document.createElement("option");
      all.value = "all";
      all.textContent = "All music libraries";
      if (sectionKey === "all") all.selected = true;
      select.appendChild(all);
    }
    sections.forEach(s => {
      const opt = document.createElement("option");
      opt.value = s.key;
      opt.textContent = s.title;
      if (s.key === sectionKey) opt.selected = true;
      select.appendChild(opt);
    });
    select.onchange = () => {
      musicSectionKey = select.value;
      store.musicSectionKey = musicSectionKey;
      resetHistory();
      showHome();
    };

    el("server-info").textContent = server.relay ? `${server.name} (via relay)` : server.name;
    el("login-screen").classList.add("hidden");
    el("app").classList.remove("hidden");
    showHome();
    restorePlaybackState();
  } catch (err) {
    console.error(err);
    if (/\(401\)/.test(err.message)) {
      // Token rejected (expired / revoked) — a stored one would loop here forever.
      store.token = null;
      err = new Error("Your Plex session expired — please sign in again.");
    }
    // "No servers" is almost always the wrong Plex account (or an unaccepted
    // share), so say which account this token belongs to.
    if (err.details && err.details.some(d => /no servers/.test(d))) {
      try {
        const r = await fetch("https://plex.tv/api/v2/user", {
          headers: { Accept: "application/json", "X-Plex-Token": token, "X-Plex-Client-Identifier": store.clientId, "X-Plex-Product": PRODUCT },
        });
        const u = await r.json();
        const who = u.username || u.title || u.email;
        if (who) err.details.push(`Signed in to Plex as: ${who}${u.email && u.email !== who ? ` (${u.email})` : ""}`);
      } catch (e) { /* diagnostics only */ }
    }
    const hadCachedServer = !!store.server;
    store.server = null;
    // A cached connection can go stale between sessions — dynamic public IP,
    // relay node rotation, or the listener simply left the home network. Re-run
    // discovery from scratch once before falling back to the sign-in screen.
    if (!PLEX_BASE_URL && hadCachedServer && !isRetry) {
      showLogin("Reconnecting to your server…");
      return boot(true);
    }
    showLogin(err.message, err.details);
  }
}

function showLogin(message, details) {
  el("app").classList.add("hidden");
  el("login-screen").classList.remove("hidden");
  if (message) el("login-status").textContent = message;
  const detailsEl = el("login-details");
  if (details && details.length) {
    detailsEl.textContent = details.join("\n");
    detailsEl.classList.remove("hidden");
  } else {
    detailsEl.textContent = "";
    detailsEl.classList.add("hidden");
  }
}

el("login-btn").onclick = async () => {
  const status = el("login-status");
  try {
    await plexLogin(status);
    status.textContent = "Connecting to your server…";
    boot();
  } catch (err) {
    status.textContent = err.message;
  }
};

applyTheme();
boot();
