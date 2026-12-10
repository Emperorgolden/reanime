/**
 * Golden Re:Anime — Standalone Re:Anime (https://reanime.cz/) extension for AnymeX / Sora
 * Runtime: Bare JavaScriptCore / QuickJS (no DOM, no Node.js APIs, uses fetchv2)
 */

const REANIME_BASE = "https://reanime.cz";
const FLIXCLOUD_BASE = "https://flixcloud.cc";
const MAX_EPISODE_PAGES = 60; // up to 3,000 episodes (50/page)

const DEFAULT_HEADERS = {
    "User-Agent": "Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1",
    "Accept": "application/json, text/plain, */*",
    "Referer": REANIME_BASE + "/",
    "Origin": REANIME_BASE
};

// Lightweight in-memory TTL cache (metadata & episode lists only; never cache expiring download tokens)
const _cache = {};

function getCached(key) {
    const entry = _cache[key];
    if (!entry) return null;
    if (Date.now() > entry.expiresAt) {
        delete _cache[key];
        return null;
    }
    return entry.value;
}

function setCached(key, value, ttlMs) {
    _cache[key] = {
        value: value,
        expiresAt: Date.now() + ttlMs
    };
}

function logInfo(msg) {
    if (typeof console !== "undefined" && console.log) {
        console.log("[Golden Re:Anime] " + msg);
    }
}

function logError(msg) {
    if (typeof console !== "undefined" && console.error) {
        console.error("[Golden Re:Anime] " + msg);
    }
}

/**
 * Runtime-compatible fetch wrapper for Sora/AnymeX (fetchv2) with standard fetch fallback.
 */
async function soraFetch(url, options) {
    const opts = options || {};
    const headers = opts.headers || DEFAULT_HEADERS;
    const method = opts.method || "GET";
    const body = opts.body !== undefined ? opts.body : null;

    let raw;
    let lastErr = null;
    for (let attempt = 0; attempt < 2; attempt++) {
        try {
            if (typeof fetchv2 === "function") {
                raw = await fetchv2(url, headers, method, body);
            } else if (typeof fetch === "function") {
                const fetchOpts = { method: method, headers: headers };
                if (body !== null && method !== "GET" && method !== "HEAD") {
                    fetchOpts.body = body;
                }
                raw = await fetch(url, fetchOpts);
            } else {
                throw new Error("Neither fetchv2 nor fetch is available in this runtime");
            }
            lastErr = null;
            break;
        } catch (err) {
            lastErr = err;
            if (attempt === 1) throw err;
        }
    }
    if (lastErr) throw lastErr;

    if (raw === null || raw === undefined) {
        return {
            ok: false,
            status: 0,
            text: async function () { return ""; },
            json: async function () { return null; }
        };
    }

    if (typeof raw === "string") {
        return {
            ok: true,
            status: 200,
            text: async function () { return raw; },
            json: async function () { return JSON.parse(raw); }
        };
    }

    const status = typeof raw.status === "number" ? raw.status : 200;
    const ok = typeof raw.ok === "boolean" ? raw.ok : (status >= 200 && status < 300);

    return {
        ok: ok,
        status: status,
        text: async function () {
            if (typeof raw.text === "function") {
                return await raw.text();
            }
            if (raw._data !== undefined) {
                return typeof raw._data === "string" ? raw._data : JSON.stringify(raw._data);
            }
            if (raw.body !== undefined) {
                return typeof raw.body === "string" ? raw.body : JSON.stringify(raw.body);
            }
            if (raw.data !== undefined) {
                return typeof raw.data === "string" ? raw.data : JSON.stringify(raw.data);
            }
            return "";
        },
        json: async function () {
            if (typeof raw.json === "function") {
                return await raw.json();
            }
            const txt = await this.text();
            return JSON.parse(txt);
        }
    };
}

/**
 * Decode SvelteKit devalue-serialized `data` array from `__data.json` endpoints.
 */
function decodeDevalue(dataArr, rootIndex) {
    if (!Array.isArray(dataArr) || dataArr.length === 0) return null;
    const cache = {};

    function resolve(idx, depth) {
        if (typeof idx !== "number") return idx;
        if (idx === -1) return null;
        if (idx === -2) return undefined;
        if (idx < 0 || idx >= dataArr.length) return null;
        if (depth > 40) return null;
        if (cache[idx] !== undefined) return cache[idx];

        const raw = dataArr[idx];
        if (raw === null || typeof raw !== "object") {
            return raw;
        }

        if (Array.isArray(raw)) {
            const outArr = [];
            cache[idx] = outArr;
            for (let i = 0; i < raw.length; i++) {
                outArr.push(resolve(raw[i], depth + 1));
            }
            return outArr;
        }

        const outObj = {};
        cache[idx] = outObj;
        const keys = Object.keys(raw);
        for (let i = 0; i < keys.length; i++) {
            const k = keys[i];
            outObj[k] = resolve(raw[k], depth + 1);
        }
        return outObj;
    }

    return resolve(typeof rootIndex === "number" ? rootIndex : 0, 0);
}

function stripHtml(str) {
    if (!str || typeof str !== "string") return "";
    return str
        .replace(/<br\s*\/?>/gi, "\n")
        .replace(/<[^>]*>/g, "")
        .replace(/&amp;/g, "&")
        .replace(/&lt;/g, "<")
        .replace(/&gt;/g, ">")
        .replace(/&quot;/g, "\"")
        .replace(/&#39;/g, "'")
        .replace(/&nbsp;/g, " ")
        .replace(/\n{3,}/g, "\n\n")
        .trim();
}

function extractAnimeId(url) {
    if (!url || typeof url !== "string") return "";
    const animeMatch = url.match(/\/anime\/([^/?#]+)/i);
    if (animeMatch && animeMatch[1]) return animeMatch[1];
    const watchMatch = url.match(/\/watch\/([^/?#]+)/i);
    if (watchMatch && watchMatch[1]) return watchMatch[1];
    return url.replace(/^\/+|\/+$/g, "").split("?")[0].split("#")[0];
}

function parseWatchParams(url) {
    const animeId = extractAnimeId(url);
    let ep = "1";
    let lang = "";

    if (typeof url === "string") {
        const qIdx = url.indexOf("?");
        if (qIdx !== -1) {
            const query = url.slice(qIdx + 1).split("#")[0];
            const parts = query.split("&");
            for (let i = 0; i < parts.length; i++) {
                const kv = parts[i].split("=");
                if (kv.length < 2) continue;
                const k = decodeURIComponent(kv[0]).toLowerCase();
                const v = decodeURIComponent(kv.slice(1).join("=")).trim();
                if (k === "ep" && v) ep = v;
                if (k === "lang" && v) lang = v.toLowerCase();
            }
        }
    }
    return { animeId: animeId, ep: ep, lang: lang };
}

function pickTitle(titleObj) {
    if (!titleObj) return "Unknown";
    if (typeof titleObj === "string") return titleObj;
    return titleObj.english || titleObj.romaji || titleObj.native || "Unknown";
}

function pickPoster(coverObj) {
    if (!coverObj) return "";
    if (typeof coverObj === "string") return coverObj;
    return coverObj.extra_large || coverObj.large || coverObj.medium || "";
}

/**
 * Fetch decoded anime object from https://reanime.cz/anime/<animeId>/__data.json
 */
async function fetchAnimeData(animeId) {
    if (!animeId) return null;
    const cacheKey = "anime:" + animeId;
    const cached = getCached(cacheKey);
    if (cached) return cached;

    const url = REANIME_BASE + "/anime/" + encodeURIComponent(animeId) + "/__data.json";
    const res = await soraFetch(url, { headers: DEFAULT_HEADERS });
    if (!res.ok) {
        logError("Details fetch failed (" + res.status + ") for " + animeId);
        return null;
    }

    const payload = await res.json();
    if (!payload || !Array.isArray(payload.nodes)) return null;

    for (let i = payload.nodes.length - 1; i >= 0; i--) {
        const node = payload.nodes[i];
        if (node && node.type === "data" && Array.isArray(node.data)) {
            const decoded = decodeDevalue(node.data, 0);
            if (decoded && decoded.anime) {
                setCached(cacheKey, decoded.anime, 30 * 60 * 1000);
                return decoded.anime;
            }
        }
    }
    return null;
}

/**
 * 1. Search Re:Anime
 * @param {string} keyword
 * @returns {Promise<string>} JSON string of [{ title, image, href }]
 */
async function searchResults(keyword) {
    try {
        const q = typeof keyword === "string" ? keyword.trim() : "";
        if (!q) return JSON.stringify([]);

        const cacheKey = "search:" + q.toLowerCase();
        const cached = getCached(cacheKey);
        if (cached) return JSON.stringify(cached);

        logInfo("Searching: " + q);
        const url = REANIME_BASE + "/api/v1/search?q=" + encodeURIComponent(q);
        const res = await soraFetch(url, { headers: DEFAULT_HEADERS });
        if (!res.ok) {
            logError("Search HTTP " + res.status);
            return JSON.stringify([]);
        }

        const data = await res.json();
        const rawList = data && Array.isArray(data.results) ? data.results : [];
        const results = [];

        for (let i = 0; i < rawList.length; i++) {
            const item = rawList[i];
            if (!item || !item.anime_id) continue;
            results.push({
                title: pickTitle(item.title),
                image: pickPoster(item.cover_image),
                href: REANIME_BASE + "/anime/" + item.anime_id
            });
        }

        setCached(cacheKey, results, 5 * 60 * 1000);
        logInfo("Search returned " + results.length + " results");
        return JSON.stringify(results);
    } catch (err) {
        logError("searchResults error: " + (err && err.message ? err.message : String(err)));
        return JSON.stringify([]);
    }
}

/**
 * 2. Extract Anime Details
 * @param {string} url
 * @returns {Promise<string>} JSON string of [{ description, aliases, airdate }]
 */
async function extractDetails(url) {
    try {
        const animeId = extractAnimeId(url);
        if (!animeId) {
            return JSON.stringify([{ description: "Invalid anime URL", aliases: "", airdate: "Unknown" }]);
        }

        const anime = await fetchAnimeData(animeId);
        if (!anime) {
            return JSON.stringify([{ description: "No description available", aliases: "", airdate: "Unknown" }]);
        }

        const description = stripHtml(anime.description) || "No description available";

        const aliasSet = {};
        const aliasList = [];
        function addAlias(val) {
            if (typeof val !== "string") return;
            const trimmed = val.trim();
            if (!trimmed || aliasSet[trimmed.toLowerCase()]) return;
            aliasSet[trimmed.toLowerCase()] = true;
            aliasList.push(trimmed);
        }

        if (anime.title) {
            addAlias(anime.title.english);
            addAlias(anime.title.romaji);
            addAlias(anime.title.native);
        }
        if (Array.isArray(anime.synonyms)) {
            for (let i = 0; i < anime.synonyms.length; i++) {
                addAlias(anime.synonyms[i]);
            }
        }

        let airdate = "Unknown";
        if (anime.start_date && typeof anime.start_date === "object") {
            const y = anime.start_date.year;
            const m = anime.start_date.month;
            const d = anime.start_date.day;
            if (y && m && d) {
                airdate = String(y) + "-" + String(m).padStart(2, "0") + "-" + String(d).padStart(2, "0");
            } else if (y && m) {
                airdate = String(y) + "-" + String(m).padStart(2, "0");
            } else if (y) {
                airdate = String(y);
            }
        } else if (anime.start_date) {
            airdate = String(anime.start_date);
        } else if (anime.season && anime.season_year) {
            airdate = String(anime.season) + " " + String(anime.season_year);
        } else if (anime.season_year) {
            airdate = String(anime.season_year);
        }

        return JSON.stringify([{
            description: description,
            aliases: aliasList.join(", "),
            airdate: airdate
        }]);
    } catch (err) {
        logError("extractDetails error: " + (err && err.message ? err.message : String(err)));
        return JSON.stringify([{ description: "Error loading details", aliases: "", airdate: "Unknown" }]);
    }
}

/**
 * 3. Extract Episodes (with full pagination)
 * @param {string} url
 * @returns {Promise<string>} JSON string of [{ href, number }]
 */
async function extractEpisodes(url) {
    try {
        const animeId = extractAnimeId(url);
        if (!animeId) return JSON.stringify([]);

        const cacheKey = "episodes:" + animeId;
        const cached = getCached(cacheKey);
        if (cached) return JSON.stringify(cached);

        const limit = 50;
        let offset = 0;
        const seenNumbers = {};
        const episodes = [];

        for (let page = 0; page < MAX_EPISODE_PAGES; page++) {
            const epUrl = REANIME_BASE + "/api/v1/anime/" + encodeURIComponent(animeId) +
                "/episodes?limit=" + limit + "&offset=" + offset;
            const res = await soraFetch(epUrl, { headers: DEFAULT_HEADERS });
            if (!res.ok) {
                logError("Episodes page offset=" + offset + " HTTP " + res.status);
                break;
            }

            const payload = await res.json();
            const list = payload && Array.isArray(payload.data) ? payload.data : [];
            if (list.length === 0) break;

            for (let i = 0; i < list.length; i++) {
                const ep = list[i];
                if (!ep) continue;
                const rawNum = ep.episode_number !== undefined && ep.episode_number !== null
                    ? ep.episode_number
                    : (offset + i + 1);
                const num = Number(rawNum);
                const epKey = String(rawNum);
                if (seenNumbers[epKey]) continue;
                seenNumbers[epKey] = true;

                // Prefer DUB in canonical episode link when dubbed is available; extractStreamUrl returns all DUB & SUB servers
                const preferredLang = ep.dubbed ? "dub" : "sub";
                episodes.push({
                    href: REANIME_BASE + "/watch/" + animeId + "?ep=" + encodeURIComponent(epKey) + "&lang=" + preferredLang,
                    number: isNaN(num) ? (offset + i + 1) : num
                });
            }

            if (list.length < limit) break;
            offset += limit;
        }

        episodes.sort(function (a, b) {
            return a.number - b.number;
        });

        setCached(cacheKey, episodes, 10 * 60 * 1000);
        logInfo("Extracted " + episodes.length + " episodes for " + animeId);
        return JSON.stringify(episodes);
    } catch (err) {
        logError("extractEpisodes error: " + (err && err.message ? err.message : String(err)));
        return JSON.stringify([]);
    }
}

/**
 * Extract accessId and query string from a FlixCloud embed URL
 */
function parseFlixCloudUrl(embedUrl) {
    if (!embedUrl || typeof embedUrl !== "string") return null;
    const m = embedUrl.match(/flixcloud\.cc\/(?:e|d)\/([a-zA-Z0-9_-]+)(\?[^#]*)?/i);
    if (!m || !m[1]) return null;
    return {
        accessId: m[1],
        query: m[2] || ""
    };
}

/**
 * Extract subtitles and audio_type from FlixCloud /e/<accessId> HTML
 */
async function fetchFlixCloudEmbedMeta(accessId, query) {
    const out = { subtitles: [], audioType: "" };
    try {
        const embedUrl = FLIXCLOUD_BASE + "/e/" + accessId + (query || "");
        const res = await soraFetch(embedUrl, {
            headers: {
                "User-Agent": DEFAULT_HEADERS["User-Agent"],
                "Accept": "text/html,application/xhtml+xml,*/*",
                "Referer": REANIME_BASE + "/"
            }
        });
        if (!res.ok) return out;
        const html = await res.text();
        if (!html) return out;

        const audioMatch = html.match(/audio_type:\s*"([^"]+)"/);
        if (audioMatch && audioMatch[1]) {
            out.audioType = audioMatch[1].toLowerCase();
        }

        const subsIdx = html.indexOf("subtitles:[");
        if (subsIdx !== -1) {
            const start = html.indexOf("[", subsIdx);
            let depth = 0;
            let inStr = false;
            let esc = false;
            let end = -1;
            for (let i = start; i < html.length; i++) {
                const ch = html[i];
                if (esc) { esc = false; continue; }
                if (ch === "\\") { esc = true; continue; }
                if (ch === "\"") { inStr = !inStr; continue; }
                if (inStr) continue;
                if (ch === "[") depth++;
                else if (ch === "]") {
                    depth--;
                    if (depth === 0) {
                        end = i + 1;
                        break;
                    }
                }
            }
            if (end > start) {
                const rawArr = html.slice(start, end);
                // Convert unquoted JS object keys to valid JSON keys safely
                const jsonArr = rawArr
                    .replace(/([{,]\s*)([a-zA-Z_][a-zA-Z0-9_]*)\s*:/g, "$1\"$2\":");
                try {
                    const parsed = JSON.parse(jsonArr);
                    if (Array.isArray(parsed)) {
                        for (let i = 0; i < parsed.length; i++) {
                            const s = parsed[i];
                            if (s && typeof s.url === "string" && s.url.indexOf("http") === 0) {
                                out.subtitles.push({
                                    url: s.url,
                                    language: s.language || "Unknown",
                                    label: s.language || "Unknown",
                                    format: s.format || "srt",
                                    default: Boolean(s.default)
                                });
                            }
                        }
                    }
                } catch (_e) {
                    // Fallback regex extraction per subtitle object
                    const itemRe = /\{[^{}]*url:"(https?:[^"]+)"[^{}]*\}/g;
                    let m;
                    while ((m = itemRe.exec(rawArr)) !== null) {
                        const chunk = m[0];
                        const langM = chunk.match(/language:"([^"]+)"/);
                        const fmtM = chunk.match(/format:"([^"]+)"/);
                        const defM = chunk.match(/default:(true|false)/);
                        out.subtitles.push({
                            url: m[1],
                            language: langM ? langM[1] : "Unknown",
                            label: langM ? langM[1] : "Unknown",
                            format: fmtM ? fmtM[1] : "srt",
                            default: defM ? defM[1] === "true" : false
                        });
                    }
                }
            }
        }
    } catch (err) {
        logError("fetchFlixCloudEmbedMeta error: " + (err && err.message ? err.message : String(err)));
    }
    return out;
}

/**
 * Resolve FlixCloud direct playable stream via /d/<accessId>/__data.json
 * (Note: /e/<accessId> HLS playlists are encrypted via custom WASM; /d/ yields direct MKV/MP4 stream URLs)
 */
async function resolveFlixCloudServer(server, perCallCache) {
    try {
        const parsed = parseFlixCloudUrl(server.url);
        if (!parsed) return null;

        let cachedInfo = perCallCache ? perCallCache[parsed.accessId] : null;
        if (!cachedInfo) {
            const dataUrl = FLIXCLOUD_BASE + "/d/" + parsed.accessId + "/__data.json";
            const res = await soraFetch(dataUrl, {
                headers: {
                    "User-Agent": DEFAULT_HEADERS["User-Agent"],
                    "Accept": "application/json",
                    "Referer": FLIXCLOUD_BASE + "/"
                }
            });
            if (!res.ok) {
                logError("FlixCloud /d/ HTTP " + res.status + " for " + parsed.accessId);
                return null;
            }

            const payload = await res.json();
            if (!payload || !Array.isArray(payload.nodes)) return null;

            let decoded = null;
            for (let i = payload.nodes.length - 1; i >= 0; i--) {
                const node = payload.nodes[i];
                if (node && node.type === "data" && Array.isArray(node.data)) {
                    const candidate = decodeDevalue(node.data, 0);
                    if (candidate && candidate.video && candidate.download) {
                        decoded = candidate;
                        break;
                    }
                }
            }
            if (!decoded || !decoded.video || !decoded.download) return null;
            if (decoded.download.disabled || !decoded.download.base || !decoded.download.token || !decoded.video.fileId) {
                return null;
            }

            const base = String(decoded.download.base).replace(/\/+$/, "");
            const streamUrl = base + "/download/" + decoded.video.fileId + "?token=" + encodeURIComponent(decoded.download.token);
            if (streamUrl.indexOf("http") !== 0) return null;

            const embedMeta = await fetchFlixCloudEmbedMeta(parsed.accessId, parsed.query);
            cachedInfo = {
                streamUrl: streamUrl,
                resolution: decoded.video.resolution ? String(decoded.video.resolution) : "",
                embedMeta: embedMeta
            };
            if (perCallCache) {
                perCallCache[parsed.accessId] = cachedInfo;
            }
        }

        const serverLang = typeof server.lang === "string" ? server.lang.toLowerCase() : "";
        let audioRank = 2; // 0 = DUB, 1 = SUB, 2 = UNKNOWN
        let audioLabel = "UNKNOWN";

        if (serverLang === "dub") {
            audioRank = 0;
            audioLabel = "English DUB";
        } else if (serverLang === "sub") {
            audioRank = 1;
            audioLabel = "English SUB";
        }

        const resLabel = cachedInfo.resolution;
        const serverName = server.name ? String(server.name) : ("Server " + parsed.accessId.slice(0, 4));
        const hardsubTag = server.hardsub ? " (Hardsub)" : "";

        const titleParts = ["Golden Re:Anime", audioLabel];
        if (resLabel) titleParts.push(resLabel);
        titleParts.push(serverName + hardsubTag);

        const streamHeaders = {
            "Referer": FLIXCLOUD_BASE + "/",
            "Origin": FLIXCLOUD_BASE
        };

        const subs = cachedInfo.embedMeta.subtitles || [];
        let primarySub = null;
        for (let i = 0; i < subs.length; i++) {
            if (subs[i].default || (subs[i].language && subs[i].language.toLowerCase().indexOf("english") !== -1)) {
                primarySub = subs[i].url;
                break;
            }
        }
        if (!primarySub && subs.length > 0) {
            primarySub = subs[0].url;
        }

        const streamObj = {
            title: titleParts.join(" | "),
            streamUrl: cachedInfo.streamUrl,
            headers: streamHeaders
        };
        if (primarySub) {
            streamObj.subtitle = primarySub;
        }

        return {
            stream: streamObj,
            audioRank: audioRank,
            serverLang: serverLang,
            subtitles: subs,
            primarySubtitle: primarySub
        };
    } catch (err) {
        logError("resolveFlixCloudServer error: " + (err && err.message ? err.message : String(err)));
        return null;
    }
}

/**
 * 4. Extract Stream URL & Subtitles
 * @param {string} url
 * @returns {Promise<string>} JSON string { streams, subtitle, subtitleHeaders, subtitles, subtitlesHeaders, allSubtitles }
 */
async function extractStreamUrl(url) {
    const emptyResult = {
        streams: [],
        subtitle: null,
        subtitleHeaders: {},
        subtitles: [],
        subtitlesHeaders: {},
        allSubtitles: []
    };

    try {
        const params = parseWatchParams(url);
        if (!params.animeId) return JSON.stringify(emptyResult);

        logInfo("Resolving streams for " + params.animeId + " ep=" + params.ep + (params.lang ? " lang=" + params.lang : ""));

        const anime = await fetchAnimeData(params.animeId);
        let servers = [];

        // Primary Re:Anime server lookup: /api/flix/<anilistId || 0>/<ep>?mal=... or ?tmdb=...&season=...
        if (anime) {
            const anilistId = anime.anilist_id || 0;
            const qp = [];
            if (anime.mal_id) {
                qp.push("mal=" + encodeURIComponent(String(anime.mal_id)));
            } else if (anime.themoviedb_id) {
                qp.push("tmdb=" + encodeURIComponent(String(anime.themoviedb_id)));
                const seasonNum = (anime.external_seasons && anime.external_seasons.tmdb)
                    ? anime.external_seasons.tmdb
                    : 1;
                qp.push("season=" + encodeURIComponent(String(seasonNum)));
            }

            const flixUrl = REANIME_BASE + "/api/flix/" + encodeURIComponent(String(anilistId)) +
                "/" + encodeURIComponent(String(params.ep)) +
                (qp.length > 0 ? "?" + qp.join("&") : "");

            const flixRes = await soraFetch(flixUrl, { headers: DEFAULT_HEADERS });
            if (flixRes.ok) {
                const flixData = await flixRes.json();
                if (flixData && flixData.success && Array.isArray(flixData.servers)) {
                    for (let i = 0; i < flixData.servers.length; i++) {
                        const rawSrv = flixData.servers[i];
                        if (!rawSrv) continue;
                        const link = rawSrv.dataLink || rawSrv.url || "";
                        if (!link) continue;
                        servers.push({
                            name: rawSrv.serverName || rawSrv.name || ("Server " + (i + 1)),
                            url: link,
                            lang: rawSrv.dataType || rawSrv.lang || "",
                            hardsub: Boolean(rawSrv.hardsub)
                        });
                    }
                }
            }
        }

        // Fallback: /api/v1/watch/<animeId>?ep=<ep>&tz=UTC
        if (servers.length === 0) {
            const watchApiUrl = REANIME_BASE + "/api/v1/watch/" + encodeURIComponent(params.animeId) +
                "?ep=" + encodeURIComponent(String(params.ep)) + "&tz=UTC";
            const watchRes = await soraFetch(watchApiUrl, { headers: DEFAULT_HEADERS });
            if (watchRes.ok) {
                const watchData = await watchRes.json();
                if (watchData && Array.isArray(watchData.episode_links)) {
                    for (let i = 0; i < watchData.episode_links.length; i++) {
                        const lnk = watchData.episode_links[i];
                        if (lnk && lnk.url) {
                            servers.push({
                                name: lnk.server || lnk.name || ("Server " + (i + 1)),
                                url: lnk.url,
                                lang: lnk.lang || "",
                                hardsub: Boolean(lnk.hardsub)
                            });
                        }
                    }
                }
            }
        }

        if (servers.length === 0) {
            logError("No servers returned for " + params.animeId + " ep=" + params.ep);
            return JSON.stringify(emptyResult);
        }

        // Deduplicate servers by accessId + lang before resolving
        const dedupedServers = [];
        const seenServers = {};
        for (let i = 0; i < servers.length; i++) {
            const s = servers[i];
            if (!s || !s.url) continue;
            const p = parseFlixCloudUrl(s.url);
            const key = (p ? p.accessId : s.url) + "|" + (s.lang || "");
            if (seenServers[key]) continue;
            seenServers[key] = true;
            dedupedServers.push(s);
        }

        const perCallCache = {};
        const resolvedEntries = [];
        for (let i = 0; i < dedupedServers.length; i++) {
            const resolved = await resolveFlixCloudServer(dedupedServers[i], perCallCache);
            if (resolved) {
                resolvedEntries.push(resolved);
            }
        }

        if (resolvedEntries.length === 0) {
            logError("All server resolutions failed for " + params.animeId + " ep=" + params.ep);
            return JSON.stringify(emptyResult);
        }

        // Order streams: English DUB first (audioRank 0), then English SUB (1), then UNKNOWN (2)
        resolvedEntries.sort(function (a, b) {
            return a.audioRank - b.audioRank;
        });

        const streams = [];
        const allSubtitles = [];
        const seenSubUrls = {};
        let primarySubtitle = null;

        for (let i = 0; i < resolvedEntries.length; i++) {
            const entry = resolvedEntries[i];
            streams.push(entry.stream);
            if (!primarySubtitle && entry.primarySubtitle) {
                primarySubtitle = entry.primarySubtitle;
            }
            for (let j = 0; j < entry.subtitles.length; j++) {
                const sub = entry.subtitles[j];
                if (!sub || !sub.url || seenSubUrls[sub.url]) continue;
                seenSubUrls[sub.url] = true;
                allSubtitles.push(sub);
            }
        }

        const subHeaders = {
            "Referer": FLIXCLOUD_BASE + "/"
        };

        logInfo("Resolved " + streams.length + " streams and " + allSubtitles.length + " subtitle tracks");

        return JSON.stringify({
            streams: streams,
            subtitle: primarySubtitle,
            subtitleHeaders: primarySubtitle ? subHeaders : {},
            subtitles: allSubtitles,
            subtitlesHeaders: allSubtitles.length > 0 ? subHeaders : {},
            allSubtitles: allSubtitles
        });
    } catch (err) {
        logError("extractStreamUrl error: " + (err && err.message ? err.message : String(err)));
        return JSON.stringify(emptyResult);
    }
}
