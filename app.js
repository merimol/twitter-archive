"use strict";
/*
 * Archive — 静的暗号化PWA本体
 *
 * 暗号形式（encrypt.html / tools と共通。変更したら3か所そろえること）:
 *   manifest.json（平文）: { version, kdf:{salt,iterations,...}, cipher:{...}, shards:[{name,kind,file,...}] }
 *   各シャード data/<name>.enc.json: { v:1, comp:"gzip"|"none", iv:<base64>, data:<base64> }
 *   鍵 = PBKDF2-HMAC-SHA256(password, salt, iterations) で導出した AES-256-GCM 鍵
 *   AAD = シャード名（UTF-8）。シャードの入れ替えを検知するため。
 *   平文は JSON 文字列を UTF-8 化し、comp:"gzip" のときは暗号化前に gzip 圧縮する。
 * 鍵と復号済みデータはメモリだけに置き、保存しない。★だけ localStorage。
 */

const STARS_KEY = "archive-stars-v1";
const STARS_SEEDED_KEY = "archive-stars-seeded-v1";
const RESULT_LIMIT = 200;

const state = {
  manifest: null,
  key: null,
  meta: null,
  shardCache: new Map(), // name -> parsed object
  shardInflight: new Map(),
  selectedDate: null, // "YYYY-MM-DD"
  calendarMonth: null, // "YYYY-MM"
  searchCancelled: false,
};

const $ = (id) => document.getElementById(id);

function esc(value) {
  return String(value ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function setStatus(id, message, isError = false) {
  const el = $(id);
  el.textContent = message || "";
  el.classList.toggle("error", Boolean(isError));
}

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
    "raw", new TextEncoder().encode(password), "PBKDF2", false, ["deriveKey"]
  );
  return crypto.subtle.deriveKey(
    {
      name: "PBKDF2",
      hash: kdf.hash || "SHA-256",
      salt: b64ToBytes(kdf.salt),
      iterations: kdf.iterations,
    },
    material,
    { name: "AES-GCM", length: 256 },
    false,
    ["decrypt"]
  );
}

function shardInfo(name) {
  return state.manifest.shards.find((s) => s.name === name) || null;
}

function shardsOfKind(kind) {
  return state.manifest.shards.filter((s) => s.kind === kind);
}

async function loadShard(name) {
  if (state.shardCache.has(name)) return state.shardCache.get(name);
  if (state.shardInflight.has(name)) return state.shardInflight.get(name);
  const info = shardInfo(name);
  if (!info) throw new Error(`シャード ${name} がありません`);
  const promise = (async () => {
    const res = await fetch(info.file, { credentials: "same-origin" });
    if (!res.ok) throw new Error(`${info.file} を取得できませんでした（${res.status}）`);
    const enc = await res.json();
    let plain;
    try {
      plain = new Uint8Array(await crypto.subtle.decrypt(
        {
          name: "AES-GCM",
          iv: b64ToBytes(enc.iv),
          additionalData: new TextEncoder().encode(name),
        },
        state.key,
        b64ToBytes(enc.data)
      ));
    } catch {
      throw new Error("復号に失敗しました。パスワードが違うか、データが壊れています。");
    }
    if (enc.comp === "gzip") plain = await gunzip(plain);
    const parsed = JSON.parse(new TextDecoder().decode(plain));
    state.shardCache.set(name, parsed);
    return parsed;
  })();
  state.shardInflight.set(name, promise);
  try {
    return await promise;
  } finally {
    state.shardInflight.delete(name);
  }
}

/* ---------- ★ (localStorageのみ) ---------- */

function loadStars() {
  try {
    const raw = localStorage.getItem(STARS_KEY);
    const parsed = raw ? JSON.parse(raw) : {};
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    return {};
  }
}

function saveStars(stars) {
  localStorage.setItem(STARS_KEY, JSON.stringify(stars));
}

function isStarred(id) {
  return Object.prototype.hasOwnProperty.call(loadStars(), String(id));
}

function toggleStar(tweet) {
  const stars = loadStars();
  const id = String(tweet.id);
  if (stars[id]) {
    delete stars[id];
  } else {
    stars[id] = {
      id,
      account: tweet.account ?? null,
      date: tweet.date ?? null,
      time: tweet.time ?? null,
      text: tweet.text ?? "",
      fav: tweet.fav ?? null,
      starredAt: new Date().toISOString(),
    };
  }
  saveStars(stars);
  refreshStarButtons(id);
  if (!$("panel-stars").hidden) renderStars();
}

function refreshStarButtons(id) {
  const starred = isStarred(id);
  document.querySelectorAll(`.star-button[data-tweet-id="${CSS.escape(String(id))}"]`)
    .forEach((btn) => {
      btn.classList.toggle("is-starred", starred);
      btn.textContent = starred ? "★" : "☆";
      btn.setAttribute("aria-pressed", String(starred));
      btn.setAttribute("aria-label", starred ? "★を外す" : "★を付ける");
    });
}

function seedInitialStars() {
  // 初回だけ、meta.initialFavorites（既存の★）を取り込む。以後は端末側が正。
  if (localStorage.getItem(STARS_SEEDED_KEY)) return;
  const initial = state.meta?.initialFavorites;
  if (Array.isArray(initial) && initial.length) {
    const stars = loadStars();
    for (const item of initial) {
      const entry = typeof item === "object" && item !== null ? item : { id: item };
      const id = String(entry.id);
      if (!stars[id]) {
        stars[id] = {
          id,
          account: entry.account ?? null,
          date: entry.date ?? null,
          time: entry.time ?? null,
          text: entry.text ?? "",
          fav: entry.fav ?? null,
          starredAt: entry.starredAt ?? null,
        };
      }
    }
    saveStars(stars);
  }
  localStorage.setItem(STARS_SEEDED_KEY, "1");
}

/* ---------- 表示部品 ---------- */

function accountLabel(accountKey) {
  const accounts = state.meta?.accounts || [];
  const found = accounts.find((a) => a.key === accountKey);
  return found ? (found.label || found.key) : (accountKey || "");
}

function tweetHtml(tweet) {
  const starred = isStarred(tweet.id);
  const metaBits = [];
  if (tweet.date) metaBits.push(esc(tweet.date) + (tweet.time ? ` ${esc(tweet.time)}` : ""));
  if (tweet.account) metaBits.push(esc(accountLabel(tweet.account)));
  if (tweet.author) metaBits.push(esc(tweet.author));
  const fav = tweet.fav != null ? `<span>♥ ${esc(tweet.fav)}</span>` : "";
  const rt = tweet.rt != null ? `<span>RT ${esc(tweet.rt)}</span>` : "";
  return `<article class="tweet">
    <div class="tweet-meta">${metaBits.map((b) => `<span>${b}</span>`).join("")}</div>
    <p class="tweet-text">${esc(tweet.text)}</p>
    <div class="tweet-footer">${fav}${rt}
      <button type="button" class="star-button${starred ? " is-starred" : ""}"
        data-tweet-id="${esc(tweet.id)}" aria-pressed="${starred}"
        aria-label="${starred ? "★を外す" : "★を付ける"}">${starred ? "★" : "☆"}</button>
    </div>
  </article>`;
}

function bindStarButtons(container, tweetsById) {
  container.querySelectorAll(".star-button").forEach((btn) => {
    btn.addEventListener("click", () => {
      const tweet = tweetsById.get(btn.dataset.tweetId);
      if (tweet) toggleStar(tweet);
    });
  });
}

function renderTweetList(container, tweets, emptyMessage) {
  if (!tweets.length) {
    container.innerHTML = `<p class="empty-note">${esc(emptyMessage)}</p>`;
    return;
  }
  const shown = tweets.slice(0, RESULT_LIMIT);
  container.innerHTML = shown.map(tweetHtml).join("") +
    (tweets.length > shown.length
      ? `<p class="empty-note">先頭${shown.length}件を表示しています（全${tweets.length}件）。</p>`
      : "");
  bindStarButtons(container, new Map(shown.map((t) => [String(t.id), t])));
}

function formatDateJa(dateStr) {
  const [y, m, d] = dateStr.split("-").map(Number);
  const dow = ["日", "月", "火", "水", "木", "金", "土"][new Date(y, m - 1, d).getDay()];
  return `${y}年${m}月${d}日（${dow}）`;
}

function shiftDate(dateStr, days) {
  const [y, m, d] = dateStr.split("-").map(Number);
  const dt = new Date(y, m - 1, d + days);
  return toDateStr(dt);
}

function toDateStr(dt) {
  const pad = (n) => String(n).padStart(2, "0");
  return `${dt.getFullYear()}-${pad(dt.getMonth() + 1)}-${pad(dt.getDate())}`;
}

function todayStr() {
  return toDateStr(new Date());
}

/* ---------- 日付表示 ---------- */

async function tweetsForYear(year) {
  const infos = shardsOfKind("tweets").filter((s) => s.year === year);
  const all = [];
  for (const info of infos) {
    const shard = await loadShard(info.name);
    all.push(...(shard.tweets || []));
  }
  return all;
}

async function showDate(dateStr, target = "date") {
  state.selectedDate = dateStr;
  $("date-picker").value = dateStr;
  const heading = target === "date" ? $("date-heading") : null;
  const container = target === "date" ? $("date-results") : $("calendar-day-results");
  if (heading) heading.textContent = formatDateJa(dateStr);
  container.innerHTML = `<p class="empty-note">読み込み中…</p>`;
  try {
    const year = Number(dateStr.slice(0, 4));
    const tweets = (await tweetsForYear(year))
      .filter((t) => t.date === dateStr)
      .sort((a, b) => String(a.time || "").localeCompare(String(b.time || "")));
    if (target === "calendar") {
      container.innerHTML = `<h3 class="panel-heading">${esc(formatDateJa(dateStr))}（${tweets.length}件）</h3><div id="calendar-day-list"></div>`;
      renderTweetList($("calendar-day-list"), tweets, "この日の投稿はありません。");
    } else {
      heading.textContent = `${formatDateJa(dateStr)}（${tweets.length}件）`;
      renderTweetList(container, tweets, "この日の投稿はありません。");
    }
  } catch (err) {
    container.innerHTML = `<p class="empty-note">${esc(err.message)}</p>`;
  }
}

/* ---------- カレンダー ---------- */

async function renderCalendar(monthStr) {
  state.calendarMonth = monthStr;
  $("month-picker").value = monthStr;
  const [year, month] = monthStr.split("-").map(Number);
  $("calendar-heading").textContent = `${year}年${month}月`;
  const grid = $("calendar-grid");
  grid.innerHTML = `<p class="empty-note">読み込み中…</p>`;
  let calendar;
  try {
    calendar = await loadShard("calendar");
  } catch (err) {
    grid.innerHTML = `<p class="empty-note">${esc(err.message)}</p>`;
    return;
  }
  const monthData = calendar?.years?.[String(year)]?.months?.[String(month)];
  const days = monthData?.days || [];
  const monthMax = monthData?.max || Math.max(0, ...days);
  const firstDow = new Date(year, month - 1, 1).getDay();
  const daysInMonth = new Date(year, month, 0).getDate();
  const today = todayStr();

  let html = ["日", "月", "火", "水", "木", "金", "土"]
    .map((d) => `<div class="calendar-dow">${d}</div>`).join("");
  for (let i = 0; i < firstDow; i++) html += `<div class="calendar-day is-blank"></div>`;
  for (let day = 1; day <= daysInMonth; day++) {
    const count = days[day - 1] || 0;
    const dateStr = `${year}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
    const alpha = monthMax > 0 ? 0.08 + 0.87 * (count / monthMax) : 0;
    const bg = count > 0 ? `background: rgba(var(--heat), ${alpha.toFixed(3)});` : "";
    const classes = ["calendar-day"];
    if (dateStr === state.selectedDate) classes.push("is-selected");
    if (dateStr === today) classes.push("is-today");
    html += `<button type="button" class="${classes.join(" ")}" style="${bg}"
      data-date="${dateStr}" aria-label="${month}月${day}日 ${count}件">
      <span class="day-num">${day}</span>
      <span class="day-count">${count > 0 ? count : ""}</span>
    </button>`;
  }
  grid.innerHTML = html;
  grid.querySelectorAll(".calendar-day[data-date]").forEach((btn) => {
    btn.addEventListener("click", async () => {
      grid.querySelectorAll(".is-selected").forEach((el) => el.classList.remove("is-selected"));
      btn.classList.add("is-selected");
      await showDate(btn.dataset.date, "calendar");
    });
  });
}

function shiftMonth(monthStr, delta) {
  const [y, m] = monthStr.split("-").map(Number);
  const dt = new Date(y, m - 1 + delta, 1);
  return `${dt.getFullYear()}-${String(dt.getMonth() + 1).padStart(2, "0")}`;
}

/* ---------- 検索 ---------- */

function normalizeText(text) {
  return String(text || "").toLowerCase();
}

async function runSearch(query, scope) {
  const q = normalizeText(query.trim());
  const container = $("search-results");
  container.innerHTML = "";
  if (!q) {
    setStatus("search-status", "キーワードを入力してください。");
    return;
  }
  state.searchCancelled = false;
  $("search-cancel").hidden = false;
  const hits = [];
  try {
    if (scope === "tweets") {
      const indexShards = shardsOfKind("search-index")
        .sort((a, b) => (a.year || 0) - (b.year || 0));
      if (indexShards.length) {
        // 軽量索引だけを順次復号して走査する
        for (const [i, info] of indexShards.entries()) {
          if (state.searchCancelled) break;
          setStatus("search-status", `検索中… ${info.year ?? ""}年（${i + 1}/${indexShards.length}）`);
          const shard = await loadShard(info.name);
          for (const entry of shard.entries || []) {
            if (normalizeText(entry.text).includes(q)) hits.push(entry);
          }
        }
      } else {
        const tweetShards = shardsOfKind("tweets").sort((a, b) => (a.year || 0) - (b.year || 0));
        for (const [i, info] of tweetShards.entries()) {
          if (state.searchCancelled) break;
          setStatus("search-status", `検索中… ${info.year ?? ""}年（${i + 1}/${tweetShards.length}）`);
          const shard = await loadShard(info.name);
          for (const tweet of shard.tweets || []) {
            if (normalizeText(tweet.text).includes(q)) hits.push(tweet);
          }
        }
      }
    } else {
      const likeShards = shardsOfKind("likes").sort((a, b) => (a.year || 0) - (b.year || 0));
      for (const [i, info] of likeShards.entries()) {
        if (state.searchCancelled) break;
        setStatus("search-status", `検索中… ${info.year ?? ""}年（${i + 1}/${likeShards.length}）`);
        const shard = await loadShard(info.name);
        for (const like of shard.likes || []) {
          if (normalizeText(like.text).includes(q)) hits.push(like);
        }
      }
    }
  } catch (err) {
    setStatus("search-status", err.message, true);
    return;
  } finally {
    $("search-cancel").hidden = true;
  }
  hits.sort((a, b) => String(b.date || "").localeCompare(String(a.date || "")));
  setStatus("search-status",
    state.searchCancelled ? `中止しました（ここまで${hits.length}件）` : `${hits.length}件見つかりました`);
  renderTweetList(container, hits, "該当するものはありませんでした。");
}

/* ---------- ランキング / 頻出ワード / Daylio（事前計算stats） ---------- */

let statsPromise = null;
function loadStats() {
  if (!statsPromise) statsPromise = loadShard("stats");
  return statsPromise;
}

async function renderRanking() {
  const container = $("ranking-results");
  container.innerHTML = `<p class="empty-note">読み込み中…</p>`;
  try {
    const stats = await loadStats();
    renderTweetList(container, stats.favRanking || [], "ランキングデータがありません。");
  } catch (err) {
    container.innerHTML = `<p class="empty-note">${esc(err.message)}</p>`;
  }
}

function wordListHtml(words) {
  if (!words?.length) return `<p class="empty-note">データがありません。</p>`;
  const max = Math.max(...words.map((w) => w.count || 0), 1);
  return `<ul class="word-list">${words.map((w) => `
    <li><span class="word">${esc(w.word)}</span>
      <span class="bar-track"><span class="bar-fill" style="display:block;width:${Math.round(100 * (w.count || 0) / max)}%"></span></span>
      <span class="count">${esc(w.count)}</span></li>`).join("")}</ul>`;
}

async function renderWords() {
  const container = $("words-results");
  container.innerHTML = `<p class="empty-note">読み込み中…</p>`;
  try {
    const stats = await loadStats();
    const fw = stats.frequentWords || {};
    const select = $("words-scope");
    if (!select.options.length) {
      const options = [["overall", "全体"]];
      for (const key of Object.keys(fw.byAccount || {})) {
        options.push([`account:${key}`, accountLabel(key)]);
      }
      for (const year of Object.keys(fw.byYear || {}).sort()) {
        options.push([`year:${year}`, `${year}年`]);
      }
      select.innerHTML = options
        .map(([v, label]) => `<option value="${esc(v)}">${esc(label)}</option>`).join("");
    }
    const scope = select.value || "overall";
    let words = fw.overall || [];
    if (scope.startsWith("account:")) words = fw.byAccount?.[scope.slice(8)] || [];
    if (scope.startsWith("year:")) words = fw.byYear?.[scope.slice(5)] || [];
    container.innerHTML = wordListHtml(words);
  } catch (err) {
    container.innerHTML = `<p class="empty-note">${esc(err.message)}</p>`;
  }
}

function countTableHtml(title, rows) {
  if (!rows?.length) return "";
  const max = Math.max(...rows.map((r) => r.count || 0), 1);
  return `<h3 class="panel-heading">${esc(title)}</h3>
    <table class="stat-table"><tbody>${rows.map((r) => `
      <tr><td>${esc(r.label)}</td>
        <td class="bar-cell"><div class="bar-track"><div class="bar-fill" style="width:${Math.round(100 * (r.count || 0) / max)}%"></div></div></td>
        <td class="num">${esc(r.count)}</td></tr>`).join("")}
    </tbody></table>`;
}

async function renderDaylio() {
  const summary = $("daylio-summary");
  summary.innerHTML = `<p class="empty-note">読み込み中…</p>`;
  try {
    const stats = await loadStats();
    const d = stats.daylio || {};
    summary.innerHTML =
      (d.total != null ? `<p class="muted">記録 ${esc(d.total)}件</p>` : "") +
      countTableHtml("気分", (d.moodCounts || []).map((m) => ({ label: m.mood, count: m.count }))) +
      countTableHtml("アクティビティ", (d.activityCounts || []).map((a) => ({ label: a.activity, count: a.count }))) +
      countTableHtml("年別", (d.byYear || []).map((y) => ({ label: `${y.year}年`, count: y.count })));
  } catch (err) {
    summary.innerHTML = `<p class="empty-note">${esc(err.message)}</p>`;
  }
  await renderDaylioEntries();
}

async function renderDaylioEntries() {
  const container = $("daylio-results");
  container.innerHTML = `<p class="empty-note">読み込み中…</p>`;
  try {
    const shard = await loadShard("daylio");
    const month = $("daylio-month").value; // "YYYY-MM" or ""
    const entries = (shard.entries || [])
      .filter((e) => !month || String(e.date || "").startsWith(month))
      .sort((a, b) => String(b.date || "").localeCompare(String(a.date || "")));
    if (!entries.length) {
      container.innerHTML = `<p class="empty-note">この期間の記録はありません。</p>`;
      return;
    }
    const shown = entries.slice(0, RESULT_LIMIT);
    container.innerHTML = shown.map((e) => `
      <article class="daylio-entry">
        <div class="tweet-meta">
          <span>${esc(e.date)}${e.time ? ` ${esc(e.time)}` : ""}</span>
          ${e.mood ? `<span class="mood-chip">${esc(e.mood)}</span>` : ""}
          ${(e.activities || []).map((a) => `<span>${esc(a)}</span>`).join("")}
        </div>
        ${e.note ? `<p class="tweet-text">${esc(e.note)}</p>` : ""}
      </article>`).join("") +
      (entries.length > shown.length
        ? `<p class="empty-note">先頭${shown.length}件を表示しています（全${entries.length}件）。</p>` : "");
  } catch (err) {
    container.innerHTML = `<p class="empty-note">${esc(err.message)}</p>`;
  }
}

/* ---------- いいね ---------- */

function setupLikesSelectors() {
  const likeShards = shardsOfKind("likes");
  const accountIndexes = [...new Set(likeShards.map((s) => s.accountIndex ?? 0))].sort((a, b) => a - b);
  const accounts = state.meta?.accounts || [];
  $("likes-account").innerHTML = accountIndexes.map((idx) => {
    const label = accounts[idx] ? (accounts[idx].label || accounts[idx].key) : `アカウント${idx + 1}`;
    return `<option value="${idx}">${esc(label)}</option>`;
  }).join("");
  updateLikesYears();
}

function updateLikesYears() {
  const idx = Number($("likes-account").value || 0);
  const years = [...new Set(
    shardsOfKind("likes").filter((s) => (s.accountIndex ?? 0) === idx).map((s) => s.year)
  )].filter(Boolean).sort((a, b) => b - a);
  $("likes-year").innerHTML = years.map((y) => `<option value="${y}">${y}年</option>`).join("");
}

async function renderLikes() {
  const container = $("likes-results");
  const idx = Number($("likes-account").value || 0);
  const year = Number($("likes-year").value);
  const infos = shardsOfKind("likes")
    .filter((s) => (s.accountIndex ?? 0) === idx && s.year === year);
  if (!infos.length) {
    container.innerHTML = `<p class="empty-note">この組み合わせのデータがありません。</p>`;
    return;
  }
  setStatus("likes-status", "読み込み中…");
  try {
    const likes = [];
    for (const info of infos) {
      const shard = await loadShard(info.name);
      likes.push(...(shard.likes || []));
    }
    likes.sort((a, b) => String(b.date || "").localeCompare(String(a.date || "")));
    setStatus("likes-status", `${likes.length}件`);
    renderTweetList(container, likes, "いいねがありません。");
  } catch (err) {
    setStatus("likes-status", err.message, true);
  }
}

/* ---------- ★画面 ---------- */

function renderStars() {
  const stars = Object.values(loadStars())
    .sort((a, b) => String(b.date || "").localeCompare(String(a.date || "")));
  renderTweetList($("stars-results"), stars, "★はまだありません。投稿の☆を押すとここに入ります。");
}

function exportStars() {
  const payload = {
    version: 1,
    exportedAt: new Date().toISOString(),
    stars: loadStars(),
  };
  const blob = new Blob([JSON.stringify(payload, null, 2)], { type: "application/json" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = `archive-stars-${todayStr()}.json`;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 5000);
  setStatus("stars-status", "書き出しました。ファイルアプリなどに保管してください。");
}

async function importStars(file) {
  try {
    const parsed = JSON.parse(await file.text());
    const incoming = parsed?.stars && typeof parsed.stars === "object" ? parsed.stars : parsed;
    if (!incoming || typeof incoming !== "object" || Array.isArray(incoming)) {
      throw new Error("形式が違います");
    }
    const stars = loadStars();
    let added = 0;
    for (const [id, entry] of Object.entries(incoming)) {
      if (!stars[id]) added++;
      stars[id] = { ...(typeof entry === "object" && entry ? entry : {}), id: String(id) };
    }
    saveStars(stars);
    localStorage.setItem(STARS_SEEDED_KEY, "1");
    renderStars();
    setStatus("stars-status", `読み込みました（${Object.keys(incoming).length}件中 ${added}件が新規）。`);
  } catch (err) {
    setStatus("stars-status", `読み込めませんでした: ${err.message}`, true);
  }
}

/* ---------- ロック / アンロック ---------- */

async function unlock(password) {
  const res = await fetch("data/manifest.json", { credentials: "same-origin" });
  if (!res.ok) throw new Error(`data/manifest.json を取得できませんでした（${res.status}）`);
  state.manifest = await res.json();
  state.key = await deriveKey(password, state.manifest.kdf);
  // meta の復号成功をもってパスワード正解とする
  state.meta = await loadShard("meta");
}

function lock() {
  state.key = null;
  state.meta = null;
  state.manifest = null;
  state.shardCache.clear();
  statsPromise = null;
  $("password").value = "";
  $("app-view").hidden = true;
  $("unlock-view").hidden = false;
  $("lock-button").hidden = true;
  setStatus("unlock-status", "ロックしました。");
}

/* ---------- 初期化 ---------- */

function switchTab(tab) {
  document.querySelectorAll(".tab").forEach((btn) => {
    btn.classList.toggle("is-active", btn.dataset.tab === tab);
  });
  for (const name of ["date", "calendar", "search", "ranking", "words", "daylio", "likes", "stars"]) {
    $(`panel-${name}`).hidden = name !== tab;
  }
  if (tab === "calendar" && state.calendarMonth) renderCalendar(state.calendarMonth);
  if (tab === "ranking") renderRanking();
  if (tab === "words") renderWords();
  if (tab === "daylio") renderDaylio();
  if (tab === "stars") renderStars();
}

async function afterUnlock() {
  seedInitialStars();
  $("unlock-view").hidden = true;
  $("app-view").hidden = false;
  $("lock-button").hidden = false;
  const initialDate = state.meta?.latestDate || todayStr();
  state.selectedDate = initialDate;
  state.calendarMonth = initialDate.slice(0, 7);
  setupLikesSelectors();
  switchTab("date");
  await showDate(initialDate);
}

function init() {
  $("unlock-form").addEventListener("submit", async (event) => {
    event.preventDefault();
    const password = $("password").value;
    if (!password) return;
    $("unlock-button").disabled = true;
    setStatus("unlock-status", "復号中…（数秒かかります）");
    try {
      await unlock(password);
      setStatus("unlock-status", "");
      await afterUnlock();
    } catch (err) {
      state.key = null;
      state.shardCache.clear();
      setStatus("unlock-status",
        err.message.includes("復号に失敗")
          ? "パスワードが違います。"
          : err.message,
        true);
    } finally {
      $("unlock-button").disabled = false;
    }
  });

  $("lock-button").addEventListener("click", lock);

  document.querySelectorAll(".tab").forEach((btn) => {
    btn.addEventListener("click", () => switchTab(btn.dataset.tab));
  });

  $("date-picker").addEventListener("change", (e) => {
    if (e.target.value) showDate(e.target.value);
  });
  $("prev-day").addEventListener("click", () => showDate(shiftDate(state.selectedDate, -1)));
  $("next-day").addEventListener("click", () => showDate(shiftDate(state.selectedDate, 1)));

  $("month-picker").addEventListener("change", (e) => {
    if (e.target.value) renderCalendar(e.target.value);
  });
  $("prev-month").addEventListener("click", () => renderCalendar(shiftMonth(state.calendarMonth, -1)));
  $("next-month").addEventListener("click", () => renderCalendar(shiftMonth(state.calendarMonth, 1)));

  $("search-form").addEventListener("submit", (e) => {
    e.preventDefault();
    runSearch($("search-input").value, $("search-scope").value);
  });
  $("search-cancel").addEventListener("click", () => { state.searchCancelled = true; });

  $("words-scope").addEventListener("change", renderWords);
  $("daylio-month").addEventListener("change", renderDaylioEntries);
  $("daylio-show-all").addEventListener("click", () => {
    $("daylio-month").value = "";
    renderDaylioEntries();
  });

  $("likes-account").addEventListener("change", updateLikesYears);
  $("likes-load").addEventListener("click", renderLikes);

  $("stars-export").addEventListener("click", exportStars);
  $("stars-import").addEventListener("change", (e) => {
    const file = e.target.files?.[0];
    if (file) importStars(file);
    e.target.value = "";
  });

  if ("serviceWorker" in navigator) {
    navigator.serviceWorker.register("sw.js").catch(() => {
      // オフライン対応が効かないだけで本体は動く
    });
  }
}

document.addEventListener("DOMContentLoaded", init);
