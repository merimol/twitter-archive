"use strict";
/*
 * Twitter Archive 独立版 v2 — ログイン後の画面はスペース「meri's Twitter archive」と同じデザイン・仕様。
 *
 * 暗号形式（v1 / encrypt.html と共通。変更しない）:
 *   manifest.json（平文）: { version, kdf:{salt,iterations,...}, cipher:{...}, shards:[{name,kind,file,...}] }
 *   各シャード data/<name>.enc.json: { v:1, comp:"gzip"|"none", iv:<base64>, data:<base64> }
 *   鍵 = PBKDF2-HMAC-SHA256(password, salt, iterations) で導出した AES-256-GCM 鍵
 *   AAD = シャード名（UTF-8）。平文は JSON 文字列（comp:"gzip" は暗号化前に gzip）。
 * 鍵と復号済みデータはメモリだけに置き、保存しない。★と表示状態だけ localStorage。
 */

const STARS_KEY = "archive-stars-v1";
const STARS_SEEDED_KEY = "archive-stars-seeded-v1";
const UI_STATE_KEY = "archive-ui-v2";

const ACCOUNT_COLORS = {
  merimo_: "#1b6ca8",
  MeriNakamura: "#3b93da",
  NMeri2nd: "#e07ba9",
  tokeleteskert: "#43a06c",
  nizhidao_ma: "#e8a33d",
};
const WEEKDAYS = ["日", "月", "火", "水", "木", "金", "土"];
const DAYS_IN_MONTH = [31, 29, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
const HEAT = [0, 35, 52, 69, 86, 100];
const CLOUD_COLORS = ["#3a9a8c", "#29a8e0", "#e07ba9", "#43a06c", "#e8a33d", "#5b8fd6", "#8a6fc9", "#e0655a"];
const SHARE_SVG = '<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 3v12"/><path d="m7 8 5-5 5 5"/><path d="M5 15v4a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2v-4"/></svg>';

const now = new Date();
const state = {
  view: "date",
  month: now.getMonth() + 1,
  day: now.getDate(),
  calYear: now.getFullYear(),
  order: "desc",
  account: null,
  favOnly: false,
  query: null,
  calendarOpen: false,
  favSort: "fav",
  favAccount: null,
  favShown: 8,
  favOrder: "starred",
  likesAccount: null,
  likesQuery: null,
  likesShown: 8,
  searchShown: 12,
  wordsAccount: "",
  wordsYear: "",
  highlightOn: true,
};

const data = {
  manifest: null,
  key: null,
  meta: null,
  shardCache: new Map(),
  shardInflight: new Map(),
  tweets: null,        // 全ツイート（正規化済み）
  tweetsByMonthDay: null,
  tweetById: new Map(),
  daylio: null,
  calendar: null,
  stats: null,
  likes: null,
};
const loaders = {};
let renderSeq = 0;
let highlightTimer = null;
let randomTweet = null;

const $ = (id) => document.getElementById(id);
const pad = (n) => String(n).padStart(2, "0");
const fmt = (n) => Number(n).toLocaleString("ja-JP");
function esc(s) {
  return String(s ?? "").replace(/[&<>"']/g, (c) =>
    ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}
function weekdayOf(year, month, day) {
  const d = new Date(year, month - 1, day);
  if (d.getMonth() !== month - 1 || d.getDate() !== day) return "";
  return WEEKDAYS[d.getDay()];
}
function accountColor(a) { return ACCOUNT_COLORS[a] || "#8b98a0"; }
function avatar(account, size, extraClass) {
  const egg = Math.round(size * 0.74);
  return `<span aria-hidden="true" class="avatar ${extraClass || ""}" style="width:${size}px;height:${size}px;background-color:${accountColor(account)}">` +
    `<svg viewBox="0 0 40 40" width="${egg}" height="${egg}"><path d="M20 4.5c5.4 0 10.3 8.8 10.3 16.3 0 6-4.6 10.7-10.3 10.7S9.7 26.8 9.7 20.8C9.7 13.3 14.6 4.5 20 4.5z" fill="#ffffff"/></svg></span>`;
}
function yearsDesc() {
  const ys = data.meta?.years?.length ? [...data.meta.years] : [];
  return ys.sort((a, b) => b - a);
}
function accountsList() {
  return (data.meta?.accounts || []).map((a) => a.key);
}

/* ---------- 表示状態の保持（日付・検索語は同日中のみ） ---------- */
function saveUiState() {
  try {
    localStorage.setItem(UI_STATE_KEY, JSON.stringify({
      view: state.view, month: state.month, day: state.day, calYear: state.calYear,
      order: state.order, account: state.account, favOnly: state.favOnly,
      favSort: state.favSort, favAccount: state.favAccount, favOrder: state.favOrder,
      likesAccount: state.likesAccount, wordsAccount: state.wordsAccount,
      wordsYear: state.wordsYear, query: state.query,
      savedDate: `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`,
    }));
  } catch { /* 保存できなくても本体は動く */ }
}
function restoreUiState() {
  try {
    const saved = JSON.parse(localStorage.getItem(UI_STATE_KEY) || "null");
    if (!saved) return;
    const today = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
    const sameDay = saved.savedDate === today;
    if (["date", "fav", "favorites", "daylio", "words", "likes"].includes(saved.view)) state.view = saved.view;
    if (sameDay) {
      if (saved.month >= 1 && saved.month <= 12) state.month = saved.month;
      if (saved.day >= 1 && saved.day <= 31) state.day = Math.min(saved.day, DAYS_IN_MONTH[state.month - 1]);
      if (saved.query) state.query = saved.query;
    }
    if (saved.calYear) state.calYear = saved.calYear;
    if (saved.order) state.order = saved.order;
    state.account = saved.account || null;
    state.favOnly = Boolean(saved.favOnly);
    if (saved.favSort) state.favSort = saved.favSort;
    state.favAccount = saved.favAccount || null;
    if (saved.favOrder) state.favOrder = saved.favOrder;
    state.likesAccount = saved.likesAccount || null;
    state.wordsAccount = saved.wordsAccount || "";
    state.wordsYear = saved.wordsYear || "";
  } catch { /* 壊れていたら初期状態 */ }
}

/* ---------- 復号（v1と同一） ---------- */
function b64ToBytes(b64) {
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return bytes;
}
async function gunzip(bytes) {
  if (typeof DecompressionStream === "undefined") {
    throw new Error("このブラウザは gzip 展開に対応していません。Safariを最新版に更新してください。");
  }
  const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream("gzip"));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}
async function deriveKey(password, kdf) {
  const material = await crypto.subtle.importKey(
    "raw", new TextEncoder().encode(password), "PBKDF2", false, ["deriveKey"]);
  return crypto.subtle.deriveKey(
    { name: "PBKDF2", hash: kdf.hash || "SHA-256", salt: b64ToBytes(kdf.salt), iterations: kdf.iterations },
    material, { name: "AES-GCM", length: 256 }, false, ["decrypt"]);
}
function shardInfo(name) {
  return data.manifest.shards.find((s) => s.name === name) || null;
}
function shardsOfKind(kind) {
  return data.manifest.shards.filter((s) => s.kind === kind);
}
async function loadShard(name) {
  if (data.shardCache.has(name)) return data.shardCache.get(name);
  if (data.shardInflight.has(name)) return data.shardInflight.get(name);
  const info = shardInfo(name);
  if (!info) throw new Error(`シャード ${name} がありません`);
  const promise = (async () => {
    const res = await fetch(info.file, { credentials: "same-origin" });
    if (!res.ok) throw new Error(`${info.file} を取得できませんでした（${res.status}）`);
    const enc = await res.json();
    let plain;
    try {
      plain = new Uint8Array(await crypto.subtle.decrypt(
        { name: "AES-GCM", iv: b64ToBytes(enc.iv), additionalData: new TextEncoder().encode(name) },
        data.key, b64ToBytes(enc.data)));
    } catch {
      throw new Error("復号に失敗しました。パスワードが違うか、データが壊れています。");
    }
    if (enc.comp === "gzip") plain = await gunzip(plain);
    const parsed = JSON.parse(new TextDecoder().decode(plain));
    data.shardCache.set(name, parsed);
    return parsed;
  })();
  data.shardInflight.set(name, promise);
  try { return await promise; } finally { data.shardInflight.delete(name); }
}

/* ---------- データ読み込み ---------- */
function normalizeTweet(t) {
  const [y, m, d] = String(t.date || "").split("-").map(Number);
  return {
    id: String(t.id), account: t.account, date: t.date, time: t.time || "",
    text: t.text || "", fav: t.fav ?? null, rt: t.rt ?? null,
    deleted: Boolean(t.deleted), year: y, month: m, day: d,
  };
}
function ensure(name, loader) {
  if (!loaders[name]) {
    loaders[name] = loader().catch((err) => { delete loaders[name]; throw err; });
  }
  return loaders[name];
}
function ensureTweets() {
  return ensure("tweets", async () => {
    const infos = shardsOfKind("tweets").sort((a, b) => (a.year || 0) - (b.year || 0));
    const shards = await Promise.all(infos.map((i) => loadShard(i.name)));
    const all = [];
    for (const shard of shards) for (const t of shard.tweets || []) all.push(normalizeTweet(t));
    data.tweets = all;
    data.tweetsByMonthDay = new Map();
    for (const t of all) {
      data.tweetById.set(t.id, t);
      const key = `${pad(t.month)}-${pad(t.day)}`;
      if (!data.tweetsByMonthDay.has(key)) data.tweetsByMonthDay.set(key, []);
      data.tweetsByMonthDay.get(key).push(t);
    }
    return all;
  });
}
function ensureDaylio() {
  return ensure("daylio", async () => {
    const shard = await loadShard("daylio");
    data.daylio = shard.entries || [];
    return data.daylio;
  });
}
function ensureCalendar() {
  return ensure("calendar", async () => {
    data.calendar = await loadShard("calendar");
    return data.calendar;
  });
}
function ensureStats() {
  return ensure("stats", async () => {
    data.stats = await loadShard("stats");
    return data.stats;
  });
}
function ensureLikes() {
  return ensure("likes", async () => {
    const infos = shardsOfKind("likes");
    const shards = await Promise.all(infos.map((i) => loadShard(i.name)));
    const all = [];
    for (const shard of shards) {
      for (const l of shard.likes || []) {
        const [y, m, d] = String(l.date || "").split("-").map(Number);
        all.push({ id: String(l.id), account: l.account, author: l.author || null,
          date: l.date, time: l.time || "", seq: l.seq,
          text: l.text || "", year: y, month: m, day: d });
      }
    }
    // スペースと同じエクスポート順（seq昇順）。旧シャードは投稿日時の新しい順。
    if (all.every((l) => typeof l.seq === "number")) all.sort((a, b) => a.seq - b.seq);
    else all.sort((a, b) => String(b.date).localeCompare(String(a.date)) ||
      String(b.time).localeCompare(String(a.time)));
    data.likes = all;
    return all;
  });
}

/* ---------- ★（localStorageのみ） ---------- */
function loadStars() {
  try {
    const parsed = JSON.parse(localStorage.getItem(STARS_KEY) || "{}");
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch { return {}; }
}
function saveStars(stars) { localStorage.setItem(STARS_KEY, JSON.stringify(stars)); }
function isStarred(id) {
  return Object.prototype.hasOwnProperty.call(loadStars(), String(id));
}
function seedInitialStars() {
  if (localStorage.getItem(STARS_SEEDED_KEY)) return;
  const initial = data.meta?.initialFavorites;
  if (Array.isArray(initial) && initial.length) {
    const stars = loadStars();
    for (const item of initial) {
      const entry = typeof item === "object" && item !== null ? item : { id: item };
      const id = String(entry.id);
      if (!stars[id]) {
        stars[id] = { id, account: entry.account ?? null, date: entry.date ?? null,
          time: entry.time ?? null, text: entry.text ?? "", fav: entry.fav ?? null,
          rt: entry.rt ?? null, starredAt: entry.starredAt ?? null };
      }
    }
    saveStars(stars);
  }
  localStorage.setItem(STARS_SEEDED_KEY, "1");
}
function toggleStar(tweet) {
  const stars = loadStars();
  const id = String(tweet.id);
  if (stars[id]) delete stars[id];
  else {
    stars[id] = { id, account: tweet.account ?? null, date: tweet.date ?? null,
      time: tweet.time ?? null, text: tweet.text ?? "", fav: tweet.fav ?? null,
      rt: tweet.rt ?? null, starredAt: new Date().toISOString() };
  }
  saveStars(stars);
}
function findTweet(id) {
  return data.tweetById.get(String(id)) ||
    (loadStars()[String(id)] ? normalizeTweet(loadStars()[String(id)]) : null) ||
    (randomTweet && randomTweet.id === String(id) ? randomTweet : null);
}
function exportStars() {
  const payload = { version: 1, exportedAt: new Date().toISOString(), stars: loadStars() };
  const blob = new Blob([JSON.stringify(payload, null, 2)], { type: "application/json" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = `archive-stars-${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}.json`;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 5000);
}
async function importStars(file) {
  const parsed = JSON.parse(await file.text());
  const incoming = parsed?.stars && typeof parsed.stars === "object" ? parsed.stars : parsed;
  if (!incoming || typeof incoming !== "object" || Array.isArray(incoming)) {
    throw new Error("形式が違います");
  }
  const stars = loadStars();
  for (const [id, entry] of Object.entries(incoming)) {
    stars[id] = { ...(typeof entry === "object" && entry ? entry : {}), id: String(id) };
  }
  saveStars(stars);
  localStorage.setItem(STARS_SEEDED_KEY, "1");
}

/* ---------- ツイート行 ---------- */
function tweetTextHtml(text, highlight) {
  const parts = String(text).split(/(https?:\/\/[^\s]+|@[A-Za-z0-9_]{1,15})/g);
  return parts.map((part) => {
    if (/^https?:\/\//.test(part)) {
      return `<a href="${esc(part)}" target="_blank" rel="noreferrer">${esc(part)}</a>`;
    }
    if (/^@[A-Za-z0-9_]{1,15}$/.test(part)) {
      return `<a href="https://x.com/${esc(part.slice(1))}" target="_blank" rel="noreferrer">${esc(part)}</a>`;
    }
    if (!highlight) return esc(part);
    const needle = highlight.toLowerCase();
    let out = "", rest = part;
    while (true) {
      const idx = rest.toLowerCase().indexOf(needle);
      if (idx < 0) { out += esc(rest); break; }
      out += esc(rest.slice(0, idx)) +
        `<mark class="hl${state.highlightOn ? "" : " off"}">${esc(rest.slice(idx, idx + needle.length))}</mark>`;
      rest = rest.slice(idx + needle.length);
    }
    return out;
  }).join("");
}
function tweetRow(t, opts = {}) {
  const starred = isStarred(t.id);
  const posted = `posted at ${t.time}・${t.year}/${pad(t.month)}/${pad(t.day)}`;
  return `<li class="tweet${t.deleted ? " deleted" : ""}">${avatar(t.account, 40)}` +
    `<div class="tweet-body"><p class="tweet-text"${opts.highlight ? ' data-highlight-text="1"' : ""}>` +
    (opts.rank ? `<span class="rank">${opts.rank}</span>` : "") +
    tweetTextHtml(t.text, opts.highlight) + "</p>" +
    `<div class="tweet-meta">` +
    `<a class="acct" href="https://x.com/${esc(t.account)}" target="_blank" rel="noreferrer">@${esc(t.account)}</a>` +
    `<span>${posted}</span>` +
    (t.fav != null ? `<span class="num">♥ ${fmt(t.fav)}</span>` : "") +
    (t.rt > 0 ? `<span class="num">↻ ${fmt(t.rt)}</span>` : "") +
    `<span class="tweet-actions">` +
    `<button type="button" class="icon-btn${starred ? " starred" : ""}" data-star="${esc(t.id)}" aria-label="${starred ? "お気に入りから外す" : "お気に入りに追加"}" aria-pressed="${starred}">${starred ? "★" : "☆"}</button>` +
    `<button type="button" class="icon-btn share" data-share="${esc(t.id)}" aria-label="画像で共有">${SHARE_SVG}</button>` +
    `</span></div></div></li>`;
}

/* ---------- 絞り込みアコーディオン ---------- */
function accountCountsFrom(tweets) {
  const counts = {};
  for (const t of tweets) counts[t.account] = (counts[t.account] || 0) + 1;
  const order = accountsList();
  return Object.keys(counts)
    .sort((a, b) => (order.indexOf(a) - order.indexOf(b)) || a.localeCompare(b))
    .map((a) => ({ account: a, count: counts[a] }));
}
function filterAccordion(counts, selected, kind, extraHtml) {
  const total = counts.reduce((s, c) => s + c.count, 0);
  const chips = `<button type="button" class="chip${selected === null ? " active" : ""}" data-filter="${kind}" data-account="" aria-pressed="${selected === null}">すべて · ${fmt(total)}</button>` +
    counts.map((c) =>
      `<button type="button" class="chip${selected === c.account ? " active" : ""}" data-filter="${kind}" data-account="${esc(c.account)}" aria-pressed="${selected === c.account}">` +
      `<span class="dot" style="background-color:${accountColor(c.account)}"></span>@${esc(c.account)} · ${fmt(c.count)}</button>`).join("");
  return `<details class="acc filter-acc"><summary><span class="acc-label">絞り込み</span>` +
    `<span class="acc-value">${selected ? "@" + esc(selected) : "すべてのアカウント"}</span>` +
    `<span class="chev">▼</span></summary>` +
    `<div class="acc-body"><nav class="chips" aria-label="アカウントで絞り込む">${chips}</nav>` +
    (extraHtml || "") + "</div></details>";
}

/* ---------- カレンダー ---------- */
function monthCounts(year, month) {
  const days = new Date(year, month, 0).getDate();
  const md = data.calendar?.years?.[String(year)]?.months?.[String(month)];
  const counts = {};
  let max = 0;
  for (let d = 1; d <= days; d++) {
    counts[d] = md?.days?.[d - 1] || 0;
    if (counts[d] > max) max = counts[d];
  }
  return { counts, max: md?.max || max, days };
}
function calendarHtml() {
  const year = state.calYear, month = state.month;
  const mc = monthCounts(year, month);
  const offset = (new Date(year, month - 1, 1).getDay() + 6) % 7;
  const cells = [];
  for (let i = 0; i < offset; i++) cells.push(null);
  for (let d = 1; d <= mc.days; d++) cells.push(d);
  while (cells.length % 7 !== 0) cells.push(null);
  const weekHead = ["月", "火", "水", "木", "金", "土", "日"].map((w) =>
    `<span class="${w === "日" ? "sun" : w === "土" ? "sat" : "wd"}">${w}</span>`).join("");
  const yearOpts = yearsDesc().map((yr) =>
    `<option value="${yr}"${yr === year ? " selected" : ""}>${yr}年</option>`).join("");
  const grid = cells.map((d) => {
    if (d === null) return "<span></span>";
    const count = mc.counts[d] || 0;
    const level = count > 0 && mc.max > 0 ? Math.ceil(Math.min(count, mc.max) / mc.max * 5) : 0;
    const heat = HEAT[level] || 0;
    const dark = level >= 4;
    const selected = d === state.day;
    const isToday = year === now.getFullYear() && month === now.getMonth() + 1 && d === now.getDate();
    return `<button type="button" class="cal-cell${count > 0 ? " has" : ""}${dark ? " dark" : ""}${selected ? " selected" : ""}"` +
      (heat > 0 ? ` style="background-color:color-mix(in srgb, var(--teal) ${heat}%, var(--surface))"` : "") +
      ` data-cal-day="${d}" aria-label="${month}月${d}日 ${count}件${isToday ? "（今日）" : ""}"` +
      (selected ? ' aria-current="date"' : "") + ">" +
      `<span class="dnum">${d}</span><span class="dcount">${count}</span>` +
      (isToday ? '<span class="today-dot" aria-hidden="true"></span>' : "") + "</button>";
  }).join("");
  const legend = HEAT.slice(1).map((h) =>
    `<span class="sw" aria-hidden="true" style="background-color:color-mix(in srgb, var(--teal) ${h}%, var(--surface))"></span>`).join("");
  return `<section class="card"><div class="cal-head">` +
    `<button type="button" class="cal-nav" data-cal-step="-1" aria-label="前の月">‹</button>` +
    `<div class="cal-title"><select class="select select-sm" data-cal-year aria-label="年">${yearOpts}</select>` +
    `<h3>${month}月</h3></div>` +
    `<button type="button" class="cal-nav" data-cal-step="1" aria-label="次の月">›</button></div>` +
    `<div class="cal-week">${weekHead}</div><div class="cal-grid">${grid}</div>` +
    `<div class="cal-legend"><span class="scale" aria-label="色の濃さはその月のツイート数の多さ">少${legend}多</span></div></section>`;
}
async function renderCalendars() {
  try {
    await ensureCalendar();
    $("side-cal").innerHTML = calendarHtml();
    $("mobile-cal").innerHTML = calendarHtml();
  } catch (err) {
    const html = `<section class="card"><p class="loading-note">${esc(err.message)}</p></section>`;
    $("side-cal").innerHTML = html;
    $("mobile-cal").innerHTML = html;
  }
}

/* ---------- 日付表示（同月日・全年代） ---------- */
async function dateViewHtml() {
  const [all, daylio] = await Promise.all([ensureTweets(), ensureDaylio()]);
  const key = `${pad(state.month)}-${pad(state.day)}`;
  const dayTweets = data.tweetsByMonthDay.get(key) || [];
  const daylioForDay = daylio.filter((e) => String(e.date).slice(5) === key);
  const counts = accountCountsFrom(dayTweets);
  const years = yearsDesc();
  const ordered = state.order === "desc" ? years : years.slice().reverse();
  const favOnlyHtml = `<label class="favonly"><input type="checkbox" id="fav-only"${state.favOnly ? " checked" : ""}><span><span class="amber">★</span> お気に入りのみ表示</span></label>`;
  const sections = ordered.map((year) => {
    const yearTweets = dayTweets.filter((t) => t.year === year)
      .sort((a, b) => String(b.time).localeCompare(String(a.time)));
    const tweets = yearTweets.filter((t) => {
      if (state.account && t.account !== state.account) return false;
      if (state.favOnly && !isStarred(t.id)) return false;
      return true;
    });
    const wd = weekdayOf(year, state.month, state.day);
    const diff = now.getFullYear() - year;
    const diffLabel = diff === 0 ? "今年" : diff > 0 ? `${diff}年前` : "";
    const entries = daylioForDay.filter((e) => Number(String(e.date).slice(0, 4)) === year);
    let daylioHtml = "";
    if (entries.length > 0) {
      const first = entries[0];
      daylioHtml = `<details class="acc daylio-acc"><summary><span class="dlabel">Daylio</span>` +
        `<span class="dmeta">気分 ${esc(first.mood)} · ${esc(first.time)}` +
        (entries.length > 1 ? ` ほか${entries.length - 1}件` : "") + `</span><span class="chev">▼</span></summary>` +
        `<ul class="daylio-list">` + entries.map((e) =>
          `<li><div class="mood-row"><span class="mood-badge">${esc(e.mood)}</span><span class="mood-word">気分</span>` +
          `<span class="mood-time">${esc(e.time)} の記録</span></div>` +
          `<div class="act-chips">${(e.activities || []).map((a) => `<span>${esc(a)}</span>`).join("")}</div>` +
          (e.note ? `<p class="daylio-note">${esc(e.note)}</p>` : "") + "</li>").join("") + "</ul></details>";
    }
    return `<section class="year-sec" id="year-${year}"><details class="year"${yearTweets.length > 0 ? " open" : ""}>` +
      `<summary><h2>${year}年${pad(state.month)}月${pad(state.day)}日${wd ? `(${wd})` : ""}</h2>` +
      `<span class="ycount">${yearTweets.length}${yearTweets.length === 1 ? " tweet" : " tweets"}${diffLabel ? ` · ${diffLabel}` : ""}</span>` +
      `<span class="chev">▼</span></summary>${daylioHtml}` +
      (tweets.length > 0
        ? "<ul>" + tweets.map((t) => tweetRow(t)).join("") + "</ul>"
        : `<p class="year-empty">${state.favOnly ? "この年のお気に入りはありません。" : "この年のツイートはありません。"}</p>`) +
      "</details></section>";
  }).join("");
  const total = data.meta?.counts?.tweets ?? all.length;
  return `<div class="pad-x head-row"><div class="head-left"><h1 class="title">${state.month}月${state.day}日の記録</h1>` +
    `<button type="button" class="textlink order-btn${state.order === "asc" ? " asc" : ""}" id="order-toggle" aria-label="表示順を切り替える">` +
    (state.order === "desc" ? "新しい順" : "古い順") +
    `<svg aria-hidden="true" viewBox="0 0 8 6"><path d="M0 0h8L4 6z"/></svg></button></div>` +
    `<p class="meta-note">全${fmt(dayTweets.length)} tweets${daylioForDay.length > 0 ? ` · Daylio ${daylioForDay.length}件` : ""}</p></div>` +
    `<div class="pad-x filter-slot">${filterAccordion(counts, state.account, "date", favOnlyHtml)}</div>` +
    `<div class="years">${sections}</div>` +
    `<p class="archive-foot">アーカイブ全${fmt(total)}件から</p>`;
}

/* ---------- 検索 ---------- */
async function searchViewHtml() {
  const all = await ensureTweets();
  const q = state.query;
  const needle = q.toLowerCase();
  const matched = all.filter((t) => t.text.toLowerCase().includes(needle));
  const counts = accountCountsFrom(matched);
  const results = matched
    .filter((t) => !state.account || t.account === state.account)
    .sort((a, b) => String(b.date).localeCompare(String(a.date)) ||
      String(b.time).localeCompare(String(a.time)));
  const head = `<div class="pad-x filter-slot">${filterAccordion(counts, state.account, "date", "")}</div>`;
  if (results.length === 0) {
    return head + `<p class="empty">「${esc(q)}」に一致するツイートはありませんでした。</p>`;
  }
  const shown = results.slice(0, state.searchShown);
  const groups = [], byKey = {};
  for (const t of shown) {
    const k = t.date;
    if (!byKey[k]) { byKey[k] = { year: t.year, month: t.month, day: t.day, items: [] }; groups.push(byKey[k]); }
    byKey[k].items.push(t);
  }
  const body = groups.map((g) => {
    const wd = weekdayOf(g.year, g.month, g.day);
    return `<section class="group-sec"><div class="group-head">` +
      `<button type="button" data-open-date="${g.month}-${g.day}">${g.year}年${pad(g.month)}月${pad(g.day)}日${wd ? `(${wd})` : ""}</button>` +
      `<span class="gcount">${g.items.length} tweets</span></div><ul>` +
      g.items.map((t) => tweetRow(t, { highlight: q })).join("") + "</ul></section>";
  }).join("");
  const more = results.length > shown.length
    ? `<div class="loadmore"><button type="button" data-loadmore="search">もっと見る（残り${fmt(results.length - shown.length)}件）</button></div>`
    : "";
  return head + `<p class="pad-x search-head">「${esc(q)}」の検索結果 · 全${fmt(results.length)}件` +
    (results.length > shown.length ? `（${fmt(shown.length)}件を表示中）` : "") + "</p>" + body + more;
}

/* ---------- fav順 / ★ / いいね ---------- */
async function favViewHtml() {
  const all = await ensureTweets();
  const withFav = all.filter((t) => t.fav != null);
  let sorted = withFav.slice().sort((a, b) =>
    state.favSort === "fav" ? (b.fav - a.fav) || ((b.rt || 0) - (a.rt || 0))
                            : ((b.rt || 0) - (a.rt || 0)) || (b.fav - a.fav));
  if (state.favAccount) sorted = sorted.filter((t) => t.account === state.favAccount);
  const shown = sorted.slice(0, state.favShown);
  const total = data.meta?.counts?.tweets ?? all.length;
  const noFavAccounts = accountsList().filter((a) =>
    !withFav.some((t) => t.account === a));
  const chips = [["fav", "♥ fav順"], ["rt", "↻ RT順"]].map(([v, label]) =>
    `<button type="button" class="sort-chip${state.favSort === v ? " active" : ""}" data-fav-sort="${v}" aria-pressed="${state.favSort === v}">${label}</button>`).join("");
  return `<div class="pad-x head-row"><h1 class="title">${state.favSort === "fav" ? "fav順" : "RT順"}</h1>` +
    `<div class="sort-chips" role="group" aria-label="並び順">${chips}</div></div>` +
    `<p class="pad-x note-line">fav数が残っている${fmt(withFav.length)}件（全${fmt(total)}件中）での順位です。` +
    (noFavAccounts.length ? `${noFavAccounts.map((a) => "@" + esc(a)).join(" と ")} の旧形式データにはfav数がありません。` : "") + "</p>" +
    `<div class="pad-x filter-slot">${filterAccordion(accountCountsFrom(withFav), state.favAccount, "fav", "")}</div>` +
    `<ul class="pad-x">${shown.map((t, i) => tweetRow(t, { rank: i + 1 })).join("")}</ul>` +
    (sorted.length > shown.length
      ? `<div class="loadmore"><button type="button" data-loadmore="fav">もっと見る（残り${fmt(sorted.length - shown.length)}件）</button></div>`
      : "");
}

function favoritesViewHtml() {
  let list = Object.values(loadStars()).map(normalizeTweet);
  if (state.favOrder === "desc") list.sort((a, b) => String(b.date).localeCompare(String(a.date)));
  else if (state.favOrder === "asc") list.sort((a, b) => String(a.date).localeCompare(String(b.date)));
  else {
    const stars = loadStars();
    list.sort((a, b) => String(stars[b.id]?.starredAt || "").localeCompare(String(stars[a.id]?.starredAt || "")));
  }
  const opts = [["starred", "追加した順"], ["desc", "新しいツイート順"], ["asc", "古いツイート順"]].map(([v, label]) =>
    `<option value="${v}"${state.favOrder === v ? " selected" : ""}>${label}</option>`).join("");
  return `<div class="pad-x head-row"><h1 class="title"><span class="amber">★</span> お気に入り</h1>` +
    `<label class="order-label">並び順<select class="select select-sm" id="fav-order" aria-label="お気に入りの並び順">${opts}</select></label></div>` +
    `<p class="pad-x note-line">全${fmt(list.length)}件</p>` +
    (list.length === 0
      ? `<p class="empty">まだお気に入りはありません。ツイートの日付の横の☆を押すと、ここに溜まります。</p>`
      : `<ul class="pad-x">${list.map((t) => tweetRow(t)).join("")}</ul>`) +
    `<div class="pad-x note-line stars-io">` +
    `<button type="button" class="textlink" id="stars-export">★をJSONに書き出す</button>` +
    `<label class="textlink" for="stars-import">JSONを読み込む</label>` +
    `<input type="file" id="stars-import" accept="application/json,.json" hidden>` +
    `<span id="stars-status" role="status" aria-live="polite"></span></div>`;
}

async function likesViewHtml() {
  const all = await ensureLikes();
  const counts = accountCountsFrom(all);
  let list = all.filter((l) => {
    if (state.likesAccount && l.account !== state.likesAccount) return false;
    if (state.likesQuery && !l.text.toLowerCase().includes(state.likesQuery.toLowerCase())) return false;
    return true;
  });
  const shown = list.slice(0, state.likesShown);
  const total = data.meta?.counts?.likes ?? all.length;
  const rows = shown.map((l) =>
    `<li class="tweet">${avatar(l.account, 40)}<div class="tweet-body">` +
    `<p class="tweet-text">${tweetTextHtml(l.text, state.likesQuery || null)}</p>` +
    `<div class="tweet-meta"><span><span class="rose" aria-hidden="true">♥</span>${l.author ? " @" + esc(l.author) : ""}</span>` +
    `<a href="https://x.com/i/status/${esc(l.id)}" target="_blank" rel="noreferrer">元のツイート</a></div></div></li>`).join("");
  return `<div class="pad-x head-row"><h1 class="title"><span class="rose" aria-hidden="true">♥</span> いいね</h1>` +
    `<p class="meta-note">全${fmt(total)}件</p></div>` +
    `<div class="pad-x filter-slot">${filterAccordion(counts, state.likesAccount, "likes", "")}` +
    `<div class="searchform" style="margin-top:8px">` +
    `<label class="sr-only" for="likes-search-input">いいね検索</label>` +
    `<input id="likes-search-input" type="search" placeholder="いいね検索" class="searchinput" value="${esc(state.likesQuery || "")}">` +
    `<button type="button" class="btn-teal" id="likes-search-btn">検索</button>` +
    (state.likesQuery ? `<button type="button" class="btn-white" id="likes-clear">戻る</button>` : "") +
    "</div>" +
    (state.likesQuery ? `<p class="note-line" style="padding-top:8px">「${esc(state.likesQuery)}」${fmt(list.length)}件</p>` : "") +
    "</div>" +
    (list.length === 0
      ? `<p class="empty">${state.likesQuery ? "見つかりませんでした。" : "いいねの記録はありません。"}</p>`
      : `<ul class="pad-x">${rows}</ul>` +
        (list.length > shown.length
          ? `<div class="loadmore"><button type="button" data-loadmore="likes">もっと見る（残り${fmt(list.length - shown.length)}件）</button></div>`
          : ""));
}

/* ---------- 頻出ワード ---------- */
function currentWords() {
  const fw = data.stats?.frequentWords || {};
  if (state.wordsAccount && state.wordsYear)
    return fw.byAccountYear?.[state.wordsAccount]?.[String(state.wordsYear)] || [];
  if (state.wordsAccount) return fw.byAccount?.[state.wordsAccount] || [];
  if (state.wordsYear) return fw.byYear?.[String(state.wordsYear)] || [];
  return fw.overall || [];
}
async function wordsViewHtml() {
  await ensureStats();
  const words = currentWords();
  const max = words[0]?.count || 1;
  const acctOpts = `<option value="">すべて</option>` + accountsList().map((a) =>
    `<option value="${esc(a)}"${state.wordsAccount === a ? " selected" : ""}>@${esc(a)}</option>`).join("");
  const yearOpts = `<option value="">全期間</option>` + yearsDesc().slice().reverse().map((yr) =>
    `<option value="${yr}"${String(state.wordsYear) === String(yr) ? " selected" : ""}>${yr}年</option>`).join("");
  const cloud = words.slice(0, 80).map((w, i) => {
    const size = Math.round(13 + Math.sqrt(w.count / max) * 33);
    const rot = i % 7 === 5 ? "rotate(-4deg)" : i % 11 === 7 ? "rotate(3deg)" : "";
    return `<button type="button" data-word="${esc(w.word)}" aria-label="${esc(w.word)}（${fmt(w.count)}回）を検索" style="font-size:${size}px;color:${CLOUD_COLORS[i % CLOUD_COLORS.length]}${rot ? `;transform:${rot}` : ""}">${esc(w.word)}</button>`;
  }).join("");
  const list = words.slice(0, 30).map((w, i) =>
    `<li><span class="no">${i + 1}</span><button type="button" data-word="${esc(w.word)}">${esc(w.word)}</button><span class="cnt">${fmt(w.count)}</span></li>`).join("");
  const total = data.meta?.counts?.tweets;
  const bothNote = state.wordsAccount && state.wordsYear && words.length === 0
    ? `<p class="note-line" style="padding-top:8px">この組み合わせのツイートはありません。</p>` : "";
  return `<div class="view-pad"><div class="words-head"><h1 class="title">頻出ワード</h1>` +
    `<button type="button" class="btn-share-img" id="words-share">画像で共有</button></div>` +
    `<div class="words-filters"><label>アカウント<select class="select select-sm" id="words-account" aria-label="アカウント">${acctOpts}</select></label>` +
    `<label>年<select class="select select-sm" id="words-year" aria-label="年">${yearOpts}</select></label></div>${bothNote}` +
    `<p class="note-line" style="padding:12px 0 8px">${total ? fmt(total) + "件のツイートから。" : ""}言葉を押すと検索できます。</p>` +
    `<div class="cloud">${cloud}</div><ol class="word-list">${list}</ol></div>`;
}

/* ---------- Daylio評価 ---------- */
function barRow(label, value, max, display) {
  const pct = max > 0 ? Math.max(2, value / max * 100) : 0;
  return `<div class="bar-row"><span class="blabel">${esc(label)}</span>` +
    `<span class="btrack"><span class="bfill" style="width:${pct}%"></span></span>` +
    `<span class="bval">${esc(display)}</span></div>`;
}
function tweetsOnDate(dateStr) {
  const [y, m, d] = dateStr.split("-").map(Number);
  return data.calendar?.years?.[String(y)]?.months?.[String(m)]?.days?.[d - 1] || 0;
}
async function daylioViewHtml() {
  const [entries] = await Promise.all([ensureDaylio(), ensureCalendar()]);
  const valid = entries.filter((e) => Number(String(e.date).slice(0, 4)) >= 2000);
  const total = entries.length;
  const moods = valid.map((e) => Number(e.mood)).filter((n) => !Number.isNaN(n));
  const avg = moods.length ? moods.reduce((s, n) => s + n, 0) / moods.length : 0;
  // 相関（気分 × その日のツイート数）
  const pairs = valid.map((e) => [Number(e.mood), tweetsOnDate(e.date)])
    .filter(([m]) => !Number.isNaN(m));
  let r = 0;
  if (pairs.length > 1) {
    const mx = pairs.reduce((s, p) => s + p[0], 0) / pairs.length;
    const my = pairs.reduce((s, p) => s + p[1], 0) / pairs.length;
    let num = 0, dx = 0, dy = 0;
    for (const [x, y] of pairs) { num += (x - mx) * (y - my); dx += (x - mx) ** 2; dy += (y - my) ** 2; }
    r = dx && dy ? num / Math.sqrt(dx * dy) : 0;
  }
  const best = valid.slice().sort((a, b) =>
    (Number(b.mood) - Number(a.mood)) || (tweetsOnDate(b.date) - tweetsOnDate(a.date)))[0];
  const distMap = {};
  for (const e of valid) distMap[e.mood] = (distMap[e.mood] || 0) + 1;
  const dist = Object.entries(distMap).sort((a, b) => Number(b[0]) - Number(a[0]));
  const maxDist = Math.max(0, ...dist.map(([, c]) => c));
  const byYearMap = {};
  for (const e of valid) {
    const y = String(e.date).slice(0, 4);
    (byYearMap[y] ||= []).push(Number(e.mood));
  }
  const byYear = Object.entries(byYearMap).sort((a, b) => a[0].localeCompare(b[0]))
    .map(([y, ms]) => [y, ms.reduce((s, n) => s + n, 0) / ms.length, ms.length]);
  const maxYearAvg = Math.max(0, ...byYear.map((x) => x[1]));
  const bands = dist.map(([mood]) => {
    const es = valid.filter((e) => String(e.mood) === String(mood));
    const avgTweets = es.reduce((s, e) => s + tweetsOnDate(e.date), 0) / es.length;
    const notePct = Math.round(100 * es.filter((e) => e.note).length / es.length);
    return [mood, avgTweets, es.length, notePct];
  });
  const maxBand = Math.max(0, ...bands.map((b) => b[1]));
  const actMap = {};
  for (const e of valid) for (const a of e.activities || []) {
    (actMap[a] ||= []).push(Number(e.mood));
  }
  const acts = Object.entries(actMap)
    .map(([a, ms]) => [a, ms.reduce((s, n) => s + n, 0) / ms.length, ms.length])
    .filter((x) => x[2] >= 30)
    .sort((a, b) => b[1] - a[1]);
  const maxMood = Math.max(0, ...moods);
  const wdMap = WEEKDAYS.map(() => []);
  for (const e of valid) {
    const [y, m, d] = e.date.split("-").map(Number);
    wdMap[new Date(y, m - 1, d).getDay()].push(Number(e.mood));
  }
  const weekdays = wdMap.map((ms, i) =>
    [`${WEEKDAYS[i]}曜`, ms.length ? ms.reduce((s, n) => s + n, 0) / ms.length : 0, ms.length]);
  const relText = Math.abs(r) < 0.1 ? "ほとんど関係が見られません"
    : Math.abs(r) < 0.3 ? "弱い関係が見られます" : "関係が見られます";
  return `<div class="view-pad"><h1 class="title">Daylioとツイートの評価</h1>` +
    `<dl class="stats3 insight-stats">` +
    `<div><dt>記録</dt><dd>${fmt(total)}件</dd></div>` +
    `<div><dt>平均気分</dt><dd>${avg.toFixed(2)}</dd></div>` +
    `<div><dt>気分×ツイート数</dt><dd>r=${r.toFixed(2)}</dd></div></dl>` +
    `<p class="insight-text">気分の良し悪しとツイート数には、${relText}（相関係数 ${r.toFixed(2)}）。` +
    (best ? `いちばん気分が高かった記録日は${esc(best.date)}（気分${esc(best.mood)}、その日のツイート${tweetsOnDate(best.date)}件）です。` : "") + "</p>" +
    `<h2 class="sec">気分の分布</h2><div class="bars">` +
    dist.map(([mood, c]) => barRow(`気分 ${mood}`, c, maxDist, `${fmt(c)}件`)).join("") + "</div>" +
    `<h2 class="sec">年ごとの平均気分</h2><div class="bars">` +
    byYear.map(([y, a, c]) => barRow(`${y}年`, a, maxYearAvg, `${a.toFixed(2)}（${fmt(c)}件）`)).join("") + "</div>" +
    `<h2 class="sec">気分とその日のツイート数</h2><div class="bars">` +
    bands.map(([mood, a, c]) => barRow(`気分${mood}`, a, maxBand, `${a.toFixed(1)}件/日（${fmt(c)}日）`)).join("") + "</div>" +
    `<p class="insight-note">メモを書いた割合：${bands.map(([mood, , , p]) => `${mood} ${p}%`).join(" · ")}</p>` +
    `<h2 class="sec">活動ごとの平均気分</h2><div class="bars">` +
    acts.slice(0, 6).map(([a, avgM, c]) => barRow(a, avgM, maxMood, `${avgM.toFixed(2)}（${fmt(c)}件）`)).join("") + "</div>" +
    (acts.length > 3
      ? `<p class="insight-note">低い方：${acts.slice(-3).reverse().map(([a, avgM]) => `${esc(a)} ${avgM.toFixed(2)}`).join(" · ")}</p>` : "") +
    `<h2 class="sec">曜日ごとの平均気分</h2><div class="bars">` +
    weekdays.map(([label, a, c]) => barRow(label, a, maxMood, `${a.toFixed(2)}（${fmt(c)}件）`)).join("") + "</div></div>";
}

/* ---------- ナビ / 日付操作 / 描画 ---------- */
function starCount() { return Object.keys(loadStars()).length; }
function renderNav() {
  const searching = state.query !== null;
  const items = [["date", "日付", "日付の記録"], ["fav", "fav", "fav順"],
    ["favorites", "★", `★ お気に入り ${starCount()}件`]];
  $("main-nav").innerHTML = items.map(([view, label, aria], i) => {
    const active = state.view === view && !searching;
    return (i > 0 ? '<span class="sep" aria-hidden="true">|</span>' : "") +
      `<button type="button" class="textlink${active ? " active" : ""}" data-view="${view}" aria-label="${aria}" aria-pressed="${active}">${label}</button>`;
  }).join("") + '<span class="sep" aria-hidden="true">|</span>' +
    '<button type="button" class="textlink" id="random-open" aria-label="ランダム1件">ランダム</button>';
  const foot = [["daylio", "Daylio評価"], ["words", "頻出ワード"], ["likes", "いいね"]];
  $("foot-nav").innerHTML = foot.map(([view, label], i) => {
    const active = state.view === view && !searching;
    return (i > 0 ? '<span class="sep" aria-hidden="true">|</span>' : "") +
      `<button type="button" class="textlink${active ? " active" : ""}" data-view="${view}" aria-pressed="${active}">${label}</button>`;
  }).join("");
  document.querySelectorAll("[data-clear-search]").forEach((b) => { b.hidden = !searching; });
}
function renderDateControls() {
  const slot = $("date-controls");
  if (state.view !== "date" || state.query !== null) { slot.innerHTML = ""; return; }
  let monthOpts = "", dayOpts = "";
  for (let m = 1; m <= 12; m++) monthOpts += `<option value="${m}"${m === state.month ? " selected" : ""}>${m}月</option>`;
  for (let d = 1; d <= DAYS_IN_MONTH[state.month - 1]; d++) dayOpts += `<option value="${d}"${d === state.day ? " selected" : ""}>${d}日</option>`;
  slot.innerHTML = `<div class="datecontrols">` +
    `<button type="button" class="btn-teal" id="prev-day">‹ 前の日</button>` +
    `<div class="center"><label class="sr-only" for="month-select">月</label>` +
    `<select id="month-select" class="select" aria-label="月">${monthOpts}</select>` +
    `<label class="sr-only" for="day-select">日</label>` +
    `<select id="day-select" class="select" aria-label="日">${dayOpts}</select>` +
    `<button type="button" class="btn-white" id="today-btn">今日</button></div>` +
    `<button type="button" class="btn-teal" id="next-day">次の日 ›</button></div>`;
}
async function renderContent() {
  const seq = ++renderSeq;
  const content = $("content");
  content.innerHTML = `<p class="loading-note">読み込み中…</p>`;
  try {
    let html;
    if (state.view === "fav") html = await favViewHtml();
    else if (state.view === "favorites") html = favoritesViewHtml();
    else if (state.view === "words") html = await wordsViewHtml();
    else if (state.view === "daylio") html = await daylioViewHtml();
    else if (state.view === "likes") html = await likesViewHtml();
    else if (state.query !== null) html = await searchViewHtml();
    else html = await dateViewHtml();
    if (seq !== renderSeq) return;
    content.innerHTML = html;
    if (state.query !== null && state.view === "date") armHighlightFade();
  } catch (err) {
    if (seq !== renderSeq) return;
    content.innerHTML = `<p class="empty">${esc(err.message)}</p>`;
  }
}
function renderAll() {
  saveUiState();
  renderNav();
  renderDateControls();
  renderContent();
  renderCalendars();
}
function goDate(month, day) {
  state.month = month;
  state.day = Math.min(day, DAYS_IN_MONTH[month - 1]);
  state.view = "date";
  state.query = null;
  syncSearchInputs("");
  renderAll();
}
function shiftDay(delta) {
  const d = new Date(2024, state.month - 1, state.day + delta);
  goDate(d.getMonth() + 1, d.getDate());
}
function syncSearchInputs(v) {
  document.querySelectorAll("[data-search-input]").forEach((i) => { i.value = v; });
}
function armHighlightFade() {
  if (highlightTimer) clearTimeout(highlightTimer);
  highlightTimer = setTimeout(() => {
    state.highlightOn = false;
    document.querySelectorAll("mark.hl").forEach((m) => m.classList.add("off"));
  }, 3500);
}
function doSearch(q) {
  q = (q || "").trim();
  state.query = q ? q : null;
  state.view = "date";
  state.searchShown = 12;
  state.highlightOn = true;
  syncSearchInputs(q);
  renderAll();
}

/* ---------- 画像共有 ---------- */
function shareCanvas(canvas, filename) {
  canvas.toBlob((blob) => {
    if (!blob) return;
    const file = new File([blob], filename, { type: "image/png" });
    if (navigator.canShare && navigator.canShare({ files: [file] })) {
      navigator.share({ files: [file] }).catch(() => {});
      return;
    }
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url; a.download = filename; a.click();
    setTimeout(() => URL.revokeObjectURL(url), 4000);
  }, "image/png");
}
function shareTweetImage(t) {
  const W = 1080, padX = 72;
  const font = '"Hiragino Kaku Gothic ProN","Hiragino Sans","Yu Gothic",Meiryo,sans-serif';
  const measure = document.createElement("canvas").getContext("2d");
  measure.font = `44px ${font}`;
  const lines = [];
  let line = "";
  for (const ch of String(t.text)) {
    if (measure.measureText(line + ch).width > W - padX * 2 && line) { lines.push(line); line = ch; }
    else line += ch;
  }
  if (line) lines.push(line);
  const H = 210 + lines.length * 64 + 150;
  const canvas = document.createElement("canvas");
  canvas.width = W; canvas.height = H;
  const g = canvas.getContext("2d");
  g.fillStyle = "#ffffff"; g.fillRect(0, 0, W, H);
  g.fillStyle = accountColor(t.account);
  g.beginPath(); g.roundRect(padX, 56, 128, 128, 16); g.fill();
  g.fillStyle = "#ffffff";
  g.beginPath(); g.ellipse(padX + 64, 126, 34, 44, 0, 0, Math.PI * 2); g.fill();
  g.fillStyle = "#3a3f44"; g.font = `bold 40px ${font}`; g.textAlign = "left";
  g.fillText(`@${t.account}`, padX + 156, 116);
  g.fillStyle = "#8b98a0"; g.font = `32px ${font}`;
  g.fillText(`${t.year}/${pad(t.month)}/${pad(t.day)} ${t.time}`, padX + 156, 166);
  g.fillStyle = "#3a3f44"; g.font = `44px ${font}`;
  lines.forEach((l, i) => g.fillText(l, padX, 210 + 52 + i * 64));
  g.fillStyle = "#8b98a0"; g.font = `32px ${font}`;
  g.fillText(`♥ ${t.fav ?? 0}${t.rt > 0 ? `　↻ ${t.rt}` : ""}`, padX, H - 64);
  shareCanvas(canvas, "tweet.png");
}
function shareWordsImage() {
  const words = currentWords();
  const W = 1400, H = 1000;
  const canvas = document.createElement("canvas");
  canvas.width = W; canvas.height = H;
  const g = canvas.getContext("2d");
  const font = '"Hiragino Kaku Gothic ProN","Hiragino Sans","Yu Gothic",Meiryo,sans-serif';
  g.fillStyle = "#d9edf7"; g.fillRect(0, 0, W, H);
  g.fillStyle = "#3a9a8c"; g.font = `bold 44px ${font}`; g.textAlign = "center";
  const title = "頻出ワード" + (state.wordsYear ? `（${state.wordsYear}年）` : "") +
    (state.wordsAccount ? ` @${state.wordsAccount}` : "");
  g.fillText(title, W / 2, 84);
  const max = words[0]?.count || 1;
  const items = words.slice(0, 80).map((w, i) => {
    const size = Math.round((13 + Math.sqrt(w.count / max) * 33) * 1.9);
    g.font = `bold ${size}px ${font}`;
    return { word: w.word, size, width: g.measureText(w.word).width, color: CLOUD_COLORS[i % CLOUD_COLORS.length] };
  });
  const rows = [];
  let row = [], rowWidth = 0;
  for (const item of items) {
    if (rowWidth + item.width + 28 > W - 120 && row.length > 0) { rows.push(row); row = []; rowWidth = 0; }
    row.push(item); rowWidth += item.width + 28;
  }
  if (row.length) rows.push(row);
  let yy = 170;
  for (const r of rows) {
    const totalWidth = r.reduce((s, i) => s + i.width, 0) + 28 * (r.length - 1);
    let x = (W - totalWidth) / 2;
    const rowH = Math.max(...r.map((i) => i.size)) * 1.35;
    if (yy + rowH > H - 40) break;
    for (const item of r) {
      g.font = `bold ${item.size}px ${font}`;
      g.fillStyle = item.color; g.textAlign = "left";
      g.fillText(item.word, x, yy + item.size);
      x += item.width + 28;
    }
    yy += rowH;
  }
  shareCanvas(canvas, "word-cloud.png");
}

/* ---------- ランダム ---------- */
async function pickRandom() {
  const all = await ensureTweets();
  randomTweet = all[Math.floor(Math.random() * all.length)];
  renderSheet();
}
function renderSheet() {
  const slot = $("sheet-slot");
  if (!randomTweet) { slot.innerHTML = ""; return; }
  slot.innerHTML = `<div class="sheet-back" id="sheet-back" role="dialog" aria-modal="true" aria-label="ランダムなツイート">` +
    `<div class="sheet"><div class="handle"></div>` +
    `<div class="sheet-head"><h2>ランダムな1件</h2>` +
    `<button type="button" class="sheet-close" id="sheet-close" aria-label="閉じる">✕</button></div>` +
    `<ul>${tweetRow(randomTweet)}</ul>` +
    `<div class="sheet-actions"><button type="button" class="primary" id="sheet-more">もう1件</button>` +
    `<button type="button" class="secondary" id="sheet-date">この日を見る</button></div></div></div>`;
}
function closeSheet() { randomTweet = null; renderSheet(); }

/* ---------- ロック / アンロック ---------- */
function setGateStatus(message, isError = false) {
  const el = $("gate-status");
  el.textContent = message || "";
  el.classList.toggle("error", Boolean(isError));
}
async function unlock(password) {
  const res = await fetch("data/manifest.json", { credentials: "same-origin" });
  if (!res.ok) throw new Error(`data/manifest.json を取得できませんでした（${res.status}）`);
  data.manifest = await res.json();
  data.key = await deriveKey(password, data.manifest.kdf);
  data.meta = await loadShard("meta"); // 復号成功をもってパスワード正解とする
}
async function afterUnlock() {
  seedInitialStars();
  restoreUiState();
  $("gate").hidden = true;
  $("app").hidden = false;
  const counts = data.meta?.counts || {};
  const years = yearsDesc();
  document.querySelectorAll("[data-total-tweets]").forEach((el) => {
    el.textContent = counts.tweets ? `全${fmt(counts.tweets)} tweets` : "";
  });
  $("stat-tweets").textContent = counts.tweets ? fmt(counts.tweets) : "-";
  $("stat-years").textContent = years.length ? `${years[years.length - 1]}〜${years[0]}` : "-";
  $("stat-daylio").innerHTML = counts.daylio ? `${fmt(counts.daylio)}<span class="unit">件</span>` : "-";
  $("profile-avatar").innerHTML = avatar("MeriNakamura", 56, "avatar-profile");
  if (state.query) syncSearchInputs(state.query);
  renderAll();
  window.scrollTo(0, 0);
  // Archives（年別件数）は stats から
  try {
    const stats = await ensureStats();
    const yearStats = (stats.yearStats || []).slice().sort((a, b) => b.year - a.year);
    $("archives-list").innerHTML = yearStats.map((ys) =>
      `<li><span class="sw"></span><span class="yr">${ys.year}年</span><span class="cnt">${fmt(ys.count)}</span></li>`).join("");
  } catch { /* サイドバーだけ空のまま */ }
}
function lock() {
  data.key = null;
  data.meta = null;
  data.manifest = null;
  data.shardCache.clear();
  data.tweets = null;
  data.tweetsByMonthDay = null;
  data.tweetById.clear();
  data.daylio = null;
  data.calendar = null;
  data.stats = null;
  data.likes = null;
  for (const k of Object.keys(loaders)) delete loaders[k];
  randomTweet = null;
  renderSheet();
  $("gate-pass").value = "";
  $("app").hidden = true;
  $("gate").hidden = false;
  setGateStatus("ロックしました。");
  window.scrollTo(0, 0);
}
let unlocking = false;
async function tryUnlock() {
  if (unlocking) return;
  const password = $("gate-pass").value;
  if (!password) { setGateStatus("パスワードを入力してください。", true); return; }
  unlocking = true;
  $("gate-open-btn").disabled = true;
  setGateStatus("復号中…（数秒かかります）");
  try {
    await unlock(password);
    setGateStatus("");
    await afterUnlock();
  } catch (err) {
    data.key = null;
    data.shardCache.clear();
    setGateStatus(err.message.includes("復号に失敗") ? "パスワードが違います。" : err.message, true);
  } finally {
    unlocking = false;
    $("gate-open-btn").disabled = false;
  }
}

/* ---------- イベント ---------- */
function init() {
  // パスワード入口: フォーム送信に頼らずボタン／Enterで開く
  $("gate-open-btn").addEventListener("click", tryUnlock);
  $("gate-form").addEventListener("submit", (e) => { e.preventDefault(); tryUnlock(); });
  for (const id of ["gate-user", "gate-pass"]) {
    $(id).addEventListener("keydown", (e) => {
      if (e.key === "Enter") { e.preventDefault(); tryUnlock(); }
    });
  }
  $("lock-btn").addEventListener("click", lock);

  // 検索（ボタン／Enter。フォーム送信は使わない）
  document.querySelectorAll("[data-search-form]").forEach((box) => {
    const input = box.querySelector("[data-search-input]");
    box.querySelector("[data-search-btn]").addEventListener("click", () => doSearch(input.value));
    input.addEventListener("keydown", (e) => {
      if (e.key === "Enter") { e.preventDefault(); doSearch(input.value); }
    });
  });
  document.querySelectorAll("[data-clear-search]").forEach((b) => {
    b.addEventListener("click", () => doSearch(""));
  });
  $("cal-toggle").addEventListener("click", function () {
    state.calendarOpen = !state.calendarOpen;
    $("mobile-cal").hidden = !state.calendarOpen;
    this.setAttribute("aria-expanded", String(state.calendarOpen));
    this.textContent = "カレンダー " + (state.calendarOpen ? "▴" : "▾");
    if (state.calendarOpen) renderCalendars();
  });

  document.addEventListener("click", (e) => {
    const el = e.target.closest("[data-view],[data-filter],[data-star],[data-share],[data-cal-day],[data-cal-step],[data-fav-sort],[data-loadmore],[data-word],[data-open-date],#prev-day,#next-day,#today-btn,#order-toggle,#random-open,#sheet-close,#sheet-more,#sheet-date,#sheet-back,#likes-clear,#likes-search-btn,#words-share,#stars-export,[data-highlight-text]");
    if (!el) return;
    if (el.id === "sheet-back" && e.target !== el) return;
    if (el.hasAttribute("data-highlight-text")) {
      state.highlightOn = true;
      document.querySelectorAll("mark.hl").forEach((m) => m.classList.remove("off"));
      armHighlightFade();
      return;
    }
    if (el.hasAttribute("data-view")) {
      state.view = el.getAttribute("data-view");
      state.query = null;
      syncSearchInputs("");
      renderAll();
      window.scrollTo(0, 0);
    } else if (el.hasAttribute("data-filter")) {
      const kind = el.getAttribute("data-filter");
      const acct = el.getAttribute("data-account") || null;
      if (kind === "date") state.account = acct;
      else if (kind === "fav") { state.favAccount = acct; state.favShown = 8; }
      else if (kind === "likes") { state.likesAccount = acct; state.likesShown = 8; }
      renderAll();
      const acc = document.querySelector(".filter-acc");
      if (acc) acc.open = true;
    } else if (el.hasAttribute("data-star")) {
      const t = findTweet(el.getAttribute("data-star"));
      if (t) {
        toggleStar(t);
        renderNav();
        renderContent();
        if (randomTweet) renderSheet();
      }
    } else if (el.hasAttribute("data-share")) {
      const t = findTweet(el.getAttribute("data-share")) || randomTweet;
      if (t) shareTweetImage(t);
    } else if (el.hasAttribute("data-cal-day")) {
      state.calendarOpen = false;
      $("mobile-cal").hidden = true;
      const toggle = $("cal-toggle");
      toggle.setAttribute("aria-expanded", "false");
      toggle.textContent = "カレンダー ▾";
      goDate(state.month, Number(el.getAttribute("data-cal-day")));
    } else if (el.hasAttribute("data-cal-step")) {
      const delta = Number(el.getAttribute("data-cal-step"));
      let m = state.month + delta, yr = state.calYear;
      if (m < 1) { m = 12; yr--; }
      if (m > 12) { m = 1; yr++; }
      const years = yearsDesc();
      const maxY = years[0] || now.getFullYear();
      const minY = years[years.length - 1] || 2009;
      state.month = m;
      state.calYear = Math.min(maxY, Math.max(minY, yr));
      if (state.day > DAYS_IN_MONTH[m - 1]) state.day = DAYS_IN_MONTH[m - 1];
      renderAll();
    } else if (el.hasAttribute("data-fav-sort")) {
      state.favSort = el.getAttribute("data-fav-sort");
      state.favShown = 8;
      renderAll();
    } else if (el.hasAttribute("data-loadmore")) {
      const which = el.getAttribute("data-loadmore");
      if (which === "fav") state.favShown += 8;
      else if (which === "likes") state.likesShown += 8;
      else if (which === "search") state.searchShown += 12;
      renderAll();
    } else if (el.hasAttribute("data-word")) {
      doSearch(el.getAttribute("data-word"));
      window.scrollTo(0, 0);
    } else if (el.hasAttribute("data-open-date")) {
      const [m, d] = el.getAttribute("data-open-date").split("-").map(Number);
      goDate(m, d);
    } else if (el.id === "prev-day") shiftDay(-1);
    else if (el.id === "next-day") shiftDay(1);
    else if (el.id === "today-btn") goDate(now.getMonth() + 1, now.getDate());
    else if (el.id === "order-toggle") {
      state.order = state.order === "desc" ? "asc" : "desc";
      renderAll();
    } else if (el.id === "random-open") pickRandom();
    else if (el.id === "sheet-close" || el.id === "sheet-back") closeSheet();
    else if (el.id === "sheet-more") pickRandom();
    else if (el.id === "sheet-date") {
      const rt = randomTweet;
      closeSheet();
      if (rt) goDate(rt.month, rt.day);
    } else if (el.id === "likes-search-btn") {
      const v = $("likes-search-input").value.trim();
      state.likesQuery = v ? v : null;
      state.likesShown = 8;
      renderAll();
    } else if (el.id === "likes-clear") {
      state.likesQuery = null; state.likesShown = 8; renderAll();
    } else if (el.id === "words-share") shareWordsImage();
    else if (el.id === "stars-export") {
      exportStars();
      const s = $("stars-status");
      if (s) s.textContent = "書き出しました。";
    }
  });

  document.addEventListener("change", async (e) => {
    const el = e.target;
    if (el.id === "month-select") goDate(Number(el.value), state.day);
    else if (el.id === "day-select") goDate(state.month, Number(el.value));
    else if (el.hasAttribute && el.hasAttribute("data-cal-year")) {
      state.calYear = Number(el.value);
      saveUiState();
      renderCalendars();
    } else if (el.id === "fav-only") {
      state.favOnly = el.checked;
      renderAll();
      const acc = document.querySelector(".filter-acc");
      if (acc) acc.open = true;
    } else if (el.id === "fav-order") {
      state.favOrder = el.value;
      renderAll();
    } else if (el.id === "words-account") {
      state.wordsAccount = el.value;
      renderAll();
    } else if (el.id === "words-year") {
      state.wordsYear = el.value;
      renderAll();
    } else if (el.id === "stars-import") {
      const file = el.files?.[0];
      if (file) {
        try {
          await importStars(file);
          renderNav();
          renderContent();
        } catch (err) {
          const s = $("stars-status");
          if (s) s.textContent = `読み込めませんでした: ${err.message}`;
        }
      }
      el.value = "";
    }
  });
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && randomTweet) closeSheet();
    if (e.key === "Enter" && e.target.id === "likes-search-input") {
      e.preventDefault();
      const v = e.target.value.trim();
      state.likesQuery = v ? v : null;
      state.likesShown = 8;
      renderAll();
    }
    // 矢印キーで日送り（入力中は除く）
    if (state.view === "date" && state.query === null && !$("app").hidden &&
        !/INPUT|SELECT|TEXTAREA/.test(document.activeElement?.tagName || "")) {
      if (e.key === "ArrowLeft") shiftDay(-1);
      else if (e.key === "ArrowRight") shiftDay(1);
    }
  });

  // スワイプで日送り（日付表示のみ）
  let touchX = null, touchY = null;
  document.addEventListener("touchstart", (e) => {
    touchX = e.touches[0].clientX; touchY = e.touches[0].clientY;
  }, { passive: true });
  document.addEventListener("touchend", (e) => {
    if (touchX === null || state.view !== "date" || state.query !== null) return;
    const dx = e.changedTouches[0].clientX - touchX;
    const dy = e.changedTouches[0].clientY - touchY;
    touchX = null;
    if (Math.abs(dx) > 70 && Math.abs(dx) > Math.abs(dy) * 2) shiftDay(dx < 0 ? 1 : -1);
  }, { passive: true });

  // 浮遊スクロールボタン
  const floatBtn = $("float-btn");
  const onScroll = () => {
    const atTop = window.scrollY <= 4;
    floatBtn.classList.toggle("at-top", atTop);
    floatBtn.setAttribute("aria-label", atTop ? "最下部へ移動" : "トップに戻る");
  };
  window.addEventListener("scroll", onScroll, { passive: true });
  floatBtn.addEventListener("click", () => {
    const atTop = window.scrollY <= 4;
    window.scrollTo({ top: atTop ? document.documentElement.scrollHeight : 0, behavior: "smooth" });
  });

  if ("serviceWorker" in navigator) {
    navigator.serviceWorker.register("sw.js").catch(() => {
      // オフライン対応が効かないだけで本体は動く
    });
  }
}

document.addEventListener("DOMContentLoaded", init);
