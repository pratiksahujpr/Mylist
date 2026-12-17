// Fetches scores (ESPN's free public score feeds) and a few headlines (Google News) for every
// topic in topics.json, writes data/feed.json, and sends push notifications for finished
// matches and new headlines. Runs in GitHub Actions every 30 minutes (.github/workflows/update.yml).
import { readFile, writeFile, mkdir } from "node:fs/promises";

const ROOT = new URL("..", import.meta.url);
const path = (p) => new URL(p, ROOT);
const readJson = async (p, fallback) => {
  try { return JSON.parse(await readFile(path(p), "utf8")); } catch { return fallback; }
};

const topics = await readJson("topics.json", []);
const config = await readJson("config.json", {});
const state = await readJson("data/state.json", {});
state.seen ??= {}; state.pending ??= []; state.notify ??= {}; state.matches ??= {};

const TZ = config.timezone || "Asia/Kolkata";
const DAYS_BACK = config.scoresDaysBack ?? 3;
const DAYS_AHEAD = config.scoresDaysAhead ?? 4;
const MAX_RESULTS = config.maxResults ?? 4;
const MAX_UPCOMING = config.maxUpcoming ?? 2;
const NEWS_DAYS = config.newsFromLastDays || 3;
const DEBUG = !!process.env.DEBUG;

const UA = {
  "User-Agent": "Mozilla/5.0 (Linux; Android 14) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Mobile Safari/537.36",
  "Accept": "application/json, text/plain, */*",
};
async function getJson(url) {
  const r = await fetch(url, { headers: UA });
  if (!r.ok) throw new Error(`HTTP ${r.status} for ${url}`);
  return r.json();
}
const ymd = (d) => new Intl.DateTimeFormat("en-CA", { timeZone: "UTC" }).format(d).replace(/-/g, "");
const dayMs = 86400000;

// ---------- scores ----------
// Turn any ESPN event shape (scoreboard or header feed) into one simple match object.
function normalize(e, leagueName = "") {
  const comp = e.competitions?.[0] || {};
  const rawTeams = e.competitors || comp.competitors || [];
  const st = e.fullStatus?.type || e.status?.type || comp.status?.type || {};
  let stateStr = st.state || (typeof e.status === "string" ? e.status : "") || "";
  stateStr = String(stateStr).toLowerCase();
  if (!["pre", "in", "post"].includes(stateStr)) stateStr = st.completed ? "post" : "pre";
  const teams = rawTeams.map((c) => {
    const t = c.team || c;
    const score = typeof c.score === "object" ? (c.score?.displayValue ?? c.score?.value) : c.score;
    return {
      name: t.displayName || t.name || t.shortDisplayName || "",
      short: t.abbreviation || t.shortDisplayName || "",
      score: score == null ? "" : String(score),
      winner: c.winner === true,
      home: c.homeAway === "home",
    };
  }).filter((t) => t.name);
  // home team first for football; keep feed order otherwise
  if (teams.some((t) => t.home)) teams.sort((a, b) => (b.home ? 1 : 0) - (a.home ? 1 : 0));
  return {
    id: String(e.id || e.uid || e.name),
    date: Date.parse(e.date || comp.date || "") || 0,
    state: stateStr,
    status: e.summary || st.shortDetail || st.detail || st.description || "",
    title: [e.description || comp.description || comp.type?.abbreviation || "", leagueName].filter(Boolean).join(" · "),
    league: leagueName,
    teams,
  };
}

async function soccerLeague(slug) {
  const now = Date.now();
  const base = `https://site.api.espn.com/apis/site/v2/sports/soccer/${slug}/scoreboard`;
  const hosts = [base, base.replace("site.api.espn.com", "site.web.api.espn.com")];
  const tries = [];
  // 1) one request for the whole date range
  for (const h of hosts) tries.push(async () => [await getJson(`${h}?dates=${ymd(new Date(now - DAYS_BACK * dayMs))}-${ymd(new Date(now + DAYS_AHEAD * dayMs))}`)]);
  // 2) one request per day
  tries.push(async () => {
    const out = [];
    for (let d = -DAYS_BACK; d <= DAYS_AHEAD; d++) {
      try { out.push(await getJson(`${base}?dates=${ymd(new Date(now + d * dayMs))}`)); } catch {}
    }
    if (!out.length) throw new Error("per-day requests all failed");
    return out;
  });
  // 3) plain scoreboard (current matchday)
  for (const h of hosts) tries.push(async () => [await getJson(h)]);

  let lastErr;
  for (const t of tries) {
    try {
      const js = await t();
      const name = js.find((j) => j.leagues?.[0]?.name)?.leagues[0].name || "";
      const events = js.flatMap((j) => j.events || []);
      if (DEBUG) console.log(`[debug] ${slug}: ${events.length} events`, JSON.stringify(events[0])?.slice(0, 800));
      return events.map((e) => normalize(e, name));
    } catch (e) { lastErr = e; }
  }
  throw lastErr;
}

let cricketCache = null;
async function cricketHeader() {
  if (cricketCache) return cricketCache;
  const j = await getJson("https://site.api.espn.com/apis/personalized/v2/scoreboard/header?sport=cricket&region=in&tz=Asia/Calcutta&lang=en");
  const leagues = (j.sports || []).flatMap((s) => s.leagues || []);
  console.log(`  cricket series on ESPN now: ${leagues.map((l) => `${l.name} [${l.id}]`).join(" | ") || "none"}`);
  if (DEBUG) console.log(`[debug]`, JSON.stringify(leagues[0]?.events?.[0])?.slice(0, 800));
  cricketCache = {
    leagues: leagues.map((l) => ({ id: String(l.id || ""), name: l.name || l.shortName || "" })),
    matches: leagues.flatMap((l) => (l.events || []).map((e) => normalize(e, l.name || l.shortName || ""))),
  };
  return cricketCache;
}

// All matches of one cricket series (ESPN calls a series a "league"; its id is in the ESPN URL,
// e.g. espn.in/cricket/scores/series/24286 → 24286).
const seriesCache = {};
async function cricketSeries(id, name = "") {
  if (seriesCache[id]) return seriesCache[id];
  const now = Date.now(), range = `${ymd(new Date(now - DAYS_BACK * dayMs))}-${ymd(new Date(now + DAYS_AHEAD * dayMs))}`;
  const urls = [
    `https://site.web.api.espn.com/apis/site/v2/sports/cricket/${id}/scoreboard?lang=en&region=in`,
    `https://site.api.espn.com/apis/site/v2/sports/cricket/${id}/scoreboard`,
    `https://site.web.api.espn.com/apis/site/v2/sports/cricket/${id}/scoreboard?lang=en&region=in&dates=${range}`,
  ];
  let lastErr;
  for (const u of urls) {
    try {
      const j = await getJson(u);
      const lname = j.leagues?.[0]?.name || name;
      const ms = (j.events || []).map((e) => normalize(e, lname));
      if (DEBUG) console.log(`[debug] series ${id}: ${ms.length} events`, JSON.stringify(j.events?.[0])?.slice(0, 800));
      if (ms.length) return (seriesCache[id] = ms);
    } catch (e) { lastErr = e; }
  }
  if (lastErr) console.warn(`  ! series ${id}: ${lastErr.message}`);
  return (seriesCache[id] = []);
}

let soccerHeaderCache = null;
async function soccerHeader() {
  if (soccerHeaderCache) return soccerHeaderCache;
  const j = await getJson("https://site.api.espn.com/apis/personalized/v2/scoreboard/header?sport=soccer&region=in&tz=Asia/Calcutta&lang=en");
  const leagues = (j.sports || []).flatMap((s) => s.leagues || []);
  soccerHeaderCache = leagues.flatMap((l) => (l.events || []).map((e) => normalize(e, l.name || "")));
  return soccerHeaderCache;
}

const isTeam = (m, team) => m.teams.some((t) => [team, team + " Men"].map((x) => x.toLowerCase()).includes(t.name.toLowerCase()));

async function fetchScores(s) {
  let all = [];
  const errors = [];
  if (s.sport === "soccer") {
    for (const slug of s.leagues || []) {
      try { all.push(...(await soccerLeague(slug))); }
      catch (e) { errors.push(e.message); }
    }
    if (s.team) {
      try { all.push(...(await soccerHeader())); } catch (e) { errors.push(e.message); }
      all = all.filter((m) => isTeam(m, s.team));
    }
  } else if (s.sport === "cricket") {
    let header = { leagues: [], matches: [] };
    try { header = await cricketHeader(); } catch (e) { errors.push(e.message); }
    all = [...header.matches];
    // Pull every match of the relevant series, not just the few the live header shows:
    // series listed in topics.json, plus any series on ESPN now whose name fits the topic.
    const word = (s.series || s.team || "").toLowerCase();
    const ids = new Map((s.seriesIds || []).map((id) => [String(id), ""]));
    for (const l of header.leagues) if (l.id && word && l.name.toLowerCase().includes(word)) ids.set(l.id, l.name);
    for (const [id, name] of ids) all.push(...(await cricketSeries(id, name)));
    if (s.series) all = all.filter((m) => m.league.toLowerCase().includes(s.series.toLowerCase()) || ids.has(String(m.leagueId)));
    if (s.team) all = all.filter((m) => isTeam(m, s.team));
    if (!all.length && errors.length) errors.push("no matches found");
    else errors.length = 0;
  }
  // a single-league card doesn't need the league name on every match
  if (s.sport === "soccer" && !s.team) all.forEach((m) => { m.title = m.title.split(" · ").filter((x) => x !== m.league).join(" · "); });
  // de-duplicate, then: live first, recent results (newest first), upcoming (soonest first)
  const byId = new Map(all.map((m) => [m.id, m]));
  all = [...byId.values()];
  const now = Date.now();
  const live = all.filter((m) => m.state === "in");
  const done = all.filter((m) => m.state === "post" && now - m.date < (DAYS_BACK + 1) * dayMs).sort((a, b) => b.date - a.date).slice(0, MAX_RESULTS);
  const next = all.filter((m) => m.state === "pre" && m.date >= now - 6 * 3600e3).sort((a, b) => a.date - b.date).slice(0, MAX_UPCOMING);
  // if every league failed, report it; a partial failure (e.g. an unused league code) is fine
  const failed = errors.length && errors.length >= (s.sport === "soccer" ? (s.leagues || []).length + (s.team ? 1 : 0) : 1);
  if (errors.length) console.warn(`  ! ${errors.join("; ")}`);
  const reason = (errors[0] || "").replace(/ for https?:\/\/\S+/, "").slice(0, 60);
  return { matches: [...live, ...done, ...next], failed, reason };
}

// ---------- news (Google News RSS) ----------
const decode = (s = "") => s
  .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1")
  .replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"')
  .replace(/&#39;|&apos;/g, "'").replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(+n))
  .replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCodePoint(parseInt(n, 16)))
  .replace(/&amp;/g, "&").trim();
const tag = (xml, name) => {
  const m = xml.match(new RegExp(`<${name}(?:\\s[^>]*)?>([\\s\\S]*?)</${name}>`, "i"));
  return m ? decode(m[1]) : "";
};
// Skip betting tips, predictions and live-stream guides: they aren't news.
const JUNK = /\b(prediction|predictions|betting|odds|tips|dream11|fantasy|live stream|live streaming|where to watch|how to watch|telecast|auction price & team)\b/i;

async function fetchNews(n) {
  if (!n || !n.query || !(n.max > 0)) return [];
  const q = `${n.query} when:${NEWS_DAYS}d`;
  const url = `https://news.google.com/rss/search?q=${encodeURIComponent(q)}&hl=en-IN&gl=IN&ceid=IN:en`;
  const r = await fetch(url, { headers: UA });
  if (!r.ok) throw new Error(`news HTTP ${r.status}`);
  const xml = await r.text();
  const out = [], keys = new Set();
  for (const m of xml.matchAll(/<item>([\s\S]*?)<\/item>/gi)) {
    const it = m[1], source = tag(it, "source");
    let title = tag(it, "title");
    if (source && title.endsWith(" - " + source)) title = title.slice(0, -(source.length + 3));
    const url = tag(it, "link"), date = Date.parse(tag(it, "pubDate")) || 0;
    const k = title.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim().split(" ").slice(0, 6).join(" ");
    if (!title || !/^https:\/\//.test(url) || JUNK.test(title) || keys.has(k)) continue;
    if (n.mustInclude && !new RegExp(n.mustInclude, "i").test(title)) continue;
    keys.add(k); out.push({ title, source, url, date });
  }
  return out.sort((a, b) => b.date - a.date).slice(0, n.max);
}

// ---------- run ----------
const previous = await readJson("data/feed.json", { topics: [] });
const feed = { updatedAt: Date.now(), topics: [] };
const fresh = [];
const fmtScore = (m) => m.teams.length === 2 ? `${m.teams[0].short || m.teams[0].name} ${m.teams[0].score}–${m.teams[1].score} ${m.teams[1].short || m.teams[1].name}` : m.status;

for (const t of topics) {
  const prev = previous.topics.find((p) => p.id === t.id) || {};
  const out = { id: t.id, name: t.name, color: t.color || "#ff5a4e", hasScores: !!t.scores, matches: [], items: [], error: "" };

  if (t.scores) {
    const r = await fetchScores(t.scores);
    out.matches = r.failed && !r.matches.length ? prev.matches || [] : r.matches;
    if (r.failed) out.error = `Scores couldn't be fetched just now (${r.reason}).`;
    // notify: a match that just finished
    for (const m of r.matches) {
      const key = `${t.id}:${m.id}`, was = state.matches[key];
      if (m.state === "post" && was && was !== "post") {
        const line = m.teams.length === 2 && m.teams.every((x) => x.score !== "")
          ? `${m.teams[0].name} ${m.teams[0].score} – ${m.teams[1].score} ${m.teams[1].name}` : m.status;
        fresh.push({ topic: t.name, title: `Result: ${line}${m.status && m.teams.length === 2 && t.scores.sport === "cricket" ? ` (${m.status})` : ""}` });
      }
      state.matches[key] = m.state;
    }
  }

  try { out.items = await fetchNews(t.news); }
  catch (e) { out.items = prev.items || []; console.warn(`  ! ${t.name} news: ${e.message}`); }
  if (!t.scores) {
    const firstTime = !state.seen[t.id], seen = new Set(state.seen[t.id] || []);
    if (!firstTime) out.items.filter((i) => !seen.has(i.url)).forEach((i) => fresh.push({ topic: t.name, title: i.title }));
    state.seen[t.id] = [...out.items.map((i) => i.url), ...(state.seen[t.id] || [])].filter((v, i, a) => a.indexOf(v) === i).slice(0, 200);
  }

  feed.topics.push(out);
  console.log(`${t.name}: ${out.matches.length} matches (${out.matches.map(fmtScore).join(" | ") || "none"}), ${out.items.length} headlines`);
}

// forget old match states
const keep = new Set(feed.topics.flatMap((t) => t.matches.map((m) => `${t.id}:${m.id}`)));
for (const k of Object.keys(state.matches)) if (!keep.has(k)) delete state.matches[k];

state.pending = [...fresh, ...state.pending].slice(0, 30);

// ---------- notifications ----------
const hourNow = +new Intl.DateTimeFormat("en-GB", { timeZone: TZ, hour: "numeric", hourCycle: "h23" }).format(new Date());
const today = new Intl.DateTimeFormat("en-CA", { timeZone: TZ }).format(new Date());
const n = config.notify || {};
const quiet = n.quietHoursStart != null && (n.quietHoursStart > n.quietHoursEnd
  ? hourNow >= n.quietHoursStart || hourNow < n.quietHoursEnd
  : hourNow >= n.quietHoursStart && hourNow < n.quietHoursEnd);
if (state.notify.day !== today) state.notify = { day: today, count: 0, lastAt: state.notify.lastAt || 0 };
const hasResult = state.pending.some((p) => p.title.startsWith("Result:"));
// results go out on the next run; headlines wait for the minimum gap
const gapOk = hasResult || Date.now() - (state.notify.lastAt || 0) >= (n.minMinutesBetween ?? 60) * 60000;
const underCap = state.notify.count < (n.maxPerDay ?? 10);

const { VAPID_PUBLIC_KEY, VAPID_PRIVATE_KEY, PUSH_SUBSCRIPTIONS } = process.env;
const subs = parseSubs(PUSH_SUBSCRIPTIONS);

if (n.enabled !== false && state.pending.length && !quiet && gapOk && underCap && VAPID_PUBLIC_KEY && VAPID_PRIVATE_KEY && subs.length) {
  const { default: webpush } = await import("web-push");
  webpush.setVapidDetails("mailto:my-feed@users.noreply.github.com", VAPID_PUBLIC_KEY, VAPID_PRIVATE_KEY);
  const p = [...state.pending].sort((a, b) => (b.title.startsWith("Result:") ? 1 : 0) - (a.title.startsWith("Result:") ? 1 : 0));
  const byTopic = [...new Set(p.map((x) => x.topic))];
  const payload = JSON.stringify({
    title: p.length === 1 ? p[0].topic : `${p.length} updates · ${byTopic.slice(0, 3).join(", ")}${byTopic.length > 3 ? "…" : ""}`,
    body: p.slice(0, 4).map((x) => (p.length === 1 ? x.title : `${x.topic}: ${x.title}`)).join("\n"),
    tag: "my-feed",
  });
  let sent = 0;
  for (const s of subs) {
    try { await webpush.sendNotification(s, payload, { TTL: 6 * 3600 }); sent++; }
    catch (e) {
      console.warn(`! push failed (${e.statusCode || e.message})` +
        (e.statusCode === 404 || e.statusCode === 410 ? " – this phone's subscription expired; turn notifications on again in the app and update the PUSH_SUBSCRIPTIONS secret." : ""));
    }
  }
  if (sent) { state.pending = []; state.notify.count++; state.notify.lastAt = Date.now(); }
  console.log(`Notification sent to ${sent}/${subs.length} device(s).`);
} else {
  console.log(`No notification now (pending ${state.pending.length}${quiet ? ", quiet hours" : ""}${!gapOk ? ", too soon" : ""}${!underCap ? ", daily cap" : ""}${!subs.length ? ", no subscription set" : ""}).`);
}

function parseSubs(raw) {
  if (!raw || !raw.trim()) return [];
  try { const v = JSON.parse(raw); return (Array.isArray(v) ? v : [v]).filter((s) => s && s.endpoint); }
  catch { return raw.split(/\n+/).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter((s) => s && s.endpoint); }
}

await mkdir(path("data/"), { recursive: true });
await writeFile(path("data/feed.json"), JSON.stringify(feed, null, 1));
await writeFile(path("data/state.json"), JSON.stringify(state, null, 1));
