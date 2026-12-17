// Fetches Google News for every topic in topics.json, writes data/feed.json,
// and sends a push notification to your phone when new stories appear.
// Runs inside GitHub Actions (see .github/workflows/update.yml); also runnable locally: `node scripts/update.mjs`.
import { readFile, writeFile, mkdir } from "node:fs/promises";
import { existsSync } from "node:fs";

const ROOT = new URL("..", import.meta.url);
const path = (p) => new URL(p, ROOT);
const readJson = async (p, fallback) => {
  try { return JSON.parse(await readFile(path(p), "utf8")); } catch { return fallback; }
};

const topics = await readJson("topics.json", []);
const config = await readJson("config.json", {});
const state = await readJson("data/state.json", { seen: {}, pending: [], notify: {} });
state.seen ??= {}; state.pending ??= []; state.notify ??= {};

const TZ = config.timezone || "Asia/Kolkata";
const PER_TOPIC = config.itemsPerTopic || 8;
const DAYS = config.newsFromLastDays || 3;

// ---------- RSS helpers ----------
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

export function parseRss(xml) {
  const out = [];
  for (const m of xml.matchAll(/<item>([\s\S]*?)<\/item>/gi)) {
    const it = m[1];
    const source = tag(it, "source");
    let title = tag(it, "title");
    if (source && title.endsWith(" - " + source)) title = title.slice(0, -(source.length + 3));
    const url = tag(it, "link");
    const date = Date.parse(tag(it, "pubDate")) || 0;
    if (title && /^https:\/\//.test(url)) out.push({ title, source, url, date });
  }
  return out;
}

async function fetchTopic(t) {
  const q = `${t.query} when:${DAYS}d`;
  const url = `https://news.google.com/rss/search?q=${encodeURIComponent(q)}&hl=en-IN&gl=IN&ceid=IN:en`;
  const res = await fetch(url, { headers: { "User-Agent": "Mozilla/5.0 (my-feed updater)" } });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const items = parseRss(await res.text()).sort((a, b) => b.date - a.date);
  const seenTitles = new Set();
  return items.filter((i) => {
    const k = i.title.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
    if (seenTitles.has(k)) return false;
    seenTitles.add(k); return true;
  }).slice(0, PER_TOPIC);
}

// ---------- fetch everything ----------
const previous = await readJson("data/feed.json", { topics: [] });
const feed = { updatedAt: Date.now(), topics: [] };
const fresh = [];

for (const t of topics) {
  let items, error = "";
  try { items = await fetchTopic(t); }
  catch (e) {
    error = "Could not fetch right now.";
    items = previous.topics.find((p) => p.id === t.id)?.items || [];
    console.warn(`! ${t.name}: ${e.message}`);
  }
  feed.topics.push({ id: t.id, name: t.name, color: t.color || "#ff5a4e", items, error });

  const firstTime = !state.seen[t.id];
  const seen = new Set(state.seen[t.id] || []);
  const isNew = items.filter((i) => !seen.has(i.url));
  if (!firstTime && !error) isNew.forEach((i) => fresh.push({ topic: t.name, title: i.title }));
  // remember what we've shown (bounded)
  state.seen[t.id] = [...items.map((i) => i.url), ...(state.seen[t.id] || [])].filter((v, i, a) => a.indexOf(v) === i).slice(0, 200);
  console.log(`${t.name}: ${items.length} items, ${firstTime ? "first run" : isNew.length + " new"}`);
}

state.pending = [...fresh, ...state.pending].slice(0, 30);

// ---------- notifications ----------
const hourNow = +new Intl.DateTimeFormat("en-GB", { timeZone: TZ, hour: "numeric", hourCycle: "h23" }).format(new Date());
const today = new Intl.DateTimeFormat("en-CA", { timeZone: TZ }).format(new Date());
const n = config.notify || {};
const quiet = n.quietHoursStart != null && (n.quietHoursStart > n.quietHoursEnd
  ? hourNow >= n.quietHoursStart || hourNow < n.quietHoursEnd
  : hourNow >= n.quietHoursStart && hourNow < n.quietHoursEnd);
if (state.notify.day !== today) state.notify = { day: today, count: 0, lastAt: state.notify.lastAt || 0 };
const gapOk = Date.now() - (state.notify.lastAt || 0) >= (n.minMinutesBetween ?? 60) * 60000;
const underCap = state.notify.count < (n.maxPerDay ?? 10);

const { VAPID_PUBLIC_KEY, VAPID_PRIVATE_KEY, PUSH_SUBSCRIPTIONS } = process.env;
const subs = parseSubs(PUSH_SUBSCRIPTIONS);

if (n.enabled !== false && state.pending.length && !quiet && gapOk && underCap && VAPID_PUBLIC_KEY && VAPID_PRIVATE_KEY && subs.length) {
  const { default: webpush } = await import("web-push");
  webpush.setVapidDetails("mailto:my-feed@users.noreply.github.com", VAPID_PUBLIC_KEY, VAPID_PRIVATE_KEY);
  const p = state.pending;
  const byTopic = [...new Set(p.map((x) => x.topic))];
  const payload = JSON.stringify({
    title: p.length === 1 ? p[0].topic : `${p.length} new updates · ${byTopic.slice(0, 3).join(", ")}${byTopic.length > 3 ? "…" : ""}`,
    body: p.slice(0, 4).map((x) => (p.length === 1 ? x.title : `${x.topic}: ${x.title}`)).join("\n"),
    tag: "my-feed",
  });
  let sent = 0;
  for (const s of subs) {
    try { await webpush.sendNotification(s, payload, { TTL: 6 * 3600 }); sent++; }
    catch (e) {
      console.warn(`! push failed (${e.statusCode || e.message})` +
        (e.statusCode === 404 || e.statusCode === 410 ? " – this phone's subscription expired; re-enable notifications in the app and update the PUSH_SUBSCRIPTIONS secret." : ""));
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
  catch {
    return raw.split(/\n+/).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter((s) => s && s.endpoint);
  }
}

// ---------- save ----------
if (!existsSync(path("data/"))) await mkdir(path("data/"), { recursive: true });
// feed.json is rewritten every run so the app can show when it last checked.
// (The regular commits also keep GitHub from pausing the schedule after 60 quiet days.)
await writeFile(path("data/feed.json"), JSON.stringify(feed, null, 1));
await writeFile(path("data/state.json"), JSON.stringify(state, null, 1));
