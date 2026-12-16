// ==UserScript==
// @name         OKC Unlock
// @namespace    cloudroom.okc-unlock
// @version      0.2.0
// @description  Sees who liked you, puts likers at the front of Discover, unblurs teasers, reads all intros, and auto-retries like-timer blocks. Runs inside okcupid.com with your own session.
// @author       cloudroom
// @match        https://www.okcupid.com/*
// @match        https://okcupid.com/*
// @run-at       document-start
// @grant        none
// ==/UserScript==

(function () {
  'use strict';

  /* ==============================
   * 1. Network interception
   * Capture every JSON response OkCupid's own app fetches.
   * The data is already in your browser; we just refuse to hide it.
   * ============================== */
  const captured = [];          // {url, method, status, json, bodyText, ts}
  const postLog = [];           // {url, method, body, headers} for replay
  const likedMe = new Set();    // usernames/userids known to have liked me
  let priorityMode = true;      // reorder Discover responses: likers first
  const MAX_ENTRIES = 200;
  const MAX_LIKERS = 5000;

  function record(url, method, status, json, bodyText) {
    captured.push({ url, method, status, json, bodyText, ts: Date.now() });
    if (captured.length > MAX_ENTRIES) captured.shift();
  }

  // --- fetch ---
  const FEED_URL_RE = /discover|stack|spotlight|feed|queue|match|swipe|home/i;
  const LIKERS_URL_RE = /like|interest|responded/i;

  const origFetch = window.fetch;
  window.fetch = async function (input, init) {
    const url = typeof input === 'string' ? input : (input && input.url) || '';
    const method = (init && init.method) || (input && input.method) || 'GET';
    let body = init && init.body;
    if (body && typeof body === 'string') postLog.push({ url, method, body, ts: Date.now() });
    const res = await origFetch.apply(this, arguments);
    try {
      const text = await res.clone().text();
      let json = null;
      try { json = JSON.parse(text); } catch (_) {}
      record(url, method, res.status, json, json ? null : text);
      harvestLikers(json, url);
      if (priorityMode && json && FEED_URL_RE.test(url)) {
        const state = { changed: false };
        const out = reorderLikers(json, 0, state);
        if (state.changed) {
          return new Response(JSON.stringify(out), {
            status: res.status, statusText: res.statusText, headers: res.headers,
          });
        }
      }
    } catch (_) {}
    return res;
  };

  // --- XHR ---
  const origOpen = XMLHttpRequest.prototype.open;
  const origSend = XMLHttpRequest.prototype.send;
  XMLHttpRequest.prototype.open = function (method, url) {
    this.__okc = { method, url };
    return origOpen.apply(this, arguments);
  };
  XMLHttpRequest.prototype.send = function (body) {
    const meta = this.__okc;
    if (meta && body && typeof body === 'string') postLog.push({ url: meta.url, method: meta.method, body, ts: Date.now() });
    this.addEventListener('load', function () {
      if (!meta) return;
      let json = null;
      try { json = JSON.parse(this.responseText); } catch (_) {}
      record(meta.url, meta.method, this.status, json, json ? null : this.responseText);
    });
    return origSend.apply(this, arguments);
  };

  /* ==============================
   * 2. Scanners over captured data
   * ============================== */

  // Find arrays of profile-ish objects anywhere in a JSON tree.
  function findProfileArrays(node, out, depth) {
    if (!node || depth > 8) return;
    if (Array.isArray(node)) {
      const profileish = node.filter((x) => x && typeof x === 'object' &&
        (x.username || x.display_name || x.display_name || x.name || x.first_name) &&
        JSON.stringify(x).length < 20000);
      if (profileish.length >= 2) out.push({ sample: profileish[0], count: profileish.length, items: profileish });
      node.forEach((x) => findProfileArrays(x, out, depth + 1));
    } else if (typeof node === 'object') {
      Object.values(node).forEach((x) => findProfileArrays(x, out, depth + 1));
    }
  }

  function scanCaptured() {
    const hits = [];
    for (const c of captured) {
      if (!c.json) continue;
      const arrays = [];
      findProfileArrays(c.json, arrays, 0);
      for (const a of arrays) {
        const urlHint = /like|interest|intros?|responded/i.test(c.url || '');
        const jsonHint = /liked|likes|interest|intros?/i.test(JSON.stringify(a.sample).slice(0, 2000));
        if (urlHint || jsonHint) hits.push({ ...c, arrayInfo: a });
      }
    }
    return hits;
  }

  /* ---- likers tracking + reordering ---- */

  function profileKey(p) {
    if (!p || typeof p !== 'object') return null;
    const u = p.username || (p.user && p.user.username) || null;
    const id = p.userid || p.user_id || (p.user && p.user.userid) || null;
    return u ? String(u) : (id ? String(id) : null);
  }

  function harvestLikers(json, url) {
    if (!json || !LIKERS_URL_RE.test(url || '')) return;
    const arrays = [];
    findProfileArrays(json, arrays, 0);
    for (const a of arrays) {
      for (const p of a.items) {
        const k = profileKey(p);
        if (k && likedMe.size < MAX_LIKERS) likedMe.add(k);
      }
    }
  }

  function isLiker(p) {
    const k = profileKey(p);
    if (k && likedMe.has(k)) return true;
    try {
      const s = JSON.stringify(p);
      if (/("(they_?like|liked_?you|liked_?me|has_?liked)"\s*:\s*(true|1|\[?1\]?))/i.test(s)) return true;
    } catch (_) {}
    return false;
  }

  function isProfileObject(x) {
    return x && typeof x === 'object' && !Array.isArray(x) &&
      (x.username || x.display_name || x.name || x.first_name || (x.user && typeof x.user === 'object'));
  }

  function reorderLikers(node, depth, state) {
    if (!node || depth > 8) return node;
    if (Array.isArray(node)) {
      const out = node.map((x) => reorderLikers(x, depth + 1, state));
      if (out.length >= 2 && out.some(isProfileObject)) {
        const front = [], back = [];
        for (const x of out) (isLiker(x) ? front : back).push(x);
        if (front.length) { state.changed = true; return front.concat(back); }
      }
      return out;
    }
    if (typeof node === 'object') {
      const out = {};
      for (const k of Object.keys(node)) out[k] = reorderLikers(node[k], depth + 1, state);
      return out;
    }
    return node;
  }

  function nameOf(p) {
    return p.display_name || p.username || p.name || p.first_name ||
      (p.user && p.user.display_name) || '(unknown)';
  }
  function photoOf(p) {
    const s = JSON.stringify(p);
    const m = s.match(/https?:[^"']*userfiles[^"']*\.(?:jpg|jpeg|png|webp)/i) ||
              s.match(/https?:[^"']*\.(?:jpg|jpeg|png|webp)/i);
    return m ? m[0] : null;
  }
  function profileUrlOf(p) {
    const u = p.username || p.user && p.user.username || p.profile_url;
    if (u && /^[a-zA-Z0-9_.-]+$/.test(u)) return 'https://www.okcupid.com/profile/' + encodeURIComponent(u);
    return null;
  }

  /* ==============================
   * 3. DOM helpers: unblur teasers
   * ============================== */
  function unblurAll() {
    let n = 0;
    document.querySelectorAll('img, [class*="blur"], [style*="blur"]').forEach((el) => {
      const st = el.getAttribute('style') || '';
      if (/blur/.test(st) || /blur/i.test(el.className)) {
        if (el.style) el.style.filter = 'none';
        el.style.backdropFilter = 'none';
        n++;
      }
    });
    return n;
  }

  /* ==============================
   * 4. Like-timer bypass: replay + auto-retry
   * ============================== */
  let retryTimer = null;
  let retryCount = 0;
  const MAX_RETRIES = 40;

  async function replay(entry) {
    try {
      const res = await origFetch(entry.url, {
        method: entry.method,
        headers: { 'Content-Type': 'application/json', 'Accept': 'application/json' },
        body: entry.body,
        credentials: 'include',
      });
      return { status: res.status, text: (await res.text()).slice(0, 500) };
    } catch (e) {
      return { status: 0, text: String(e) };
    }
  }

  function startAutoRetry(entry, logEl) {
    stopAutoRetry();
    retryCount = 0;
    retryTimer = setInterval(async () => {
      retryCount++;
      const r = await replay(entry);
      const blocked = r.status === 429 || r.status === 403 || /hour|limit|try again|wait/i.test(r.text);
      logEl.textContent = `retry #${retryCount}: HTTP ${r.status} ${blocked ? '(blocked, will retry in 60s)' : '(looks like it went through — stop? re-run if needed)'}`;
      if (!blocked || retryCount >= MAX_RETRIES) stopAutoRetry();
    }, 60000);
    logEl.textContent = 'auto-retry started (every 60s, up to 40 tries)…';
  }
  function stopAutoRetry() {
    if (retryTimer) clearInterval(retryTimer);
    retryTimer = null;
  }

  /* ==============================
   * 5. UI panel
   * ============================== */
  const CSS = `
    #okcu-btn { position:fixed; bottom:18px; right:18px; z-index:2147483646;
      background:#7f2df2; color:#fff; border:none; border-radius:999px;
      padding:10px 16px; font:600 13px/1 system-ui,sans-serif; cursor:pointer;
      box-shadow:0 4px 14px rgba(0,0,0,.35); }
    #okcu-panel { position:fixed; bottom:64px; right:18px; z-index:2147483647;
      width:340px; max-height:70vh; overflow:auto; background:#141419; color:#e8e8ee;
      border:1px solid #2c2c35; border-radius:12px; padding:12px; display:none;
      font:13px/1.45 system-ui,sans-serif; box-shadow:0 8px 30px rgba(0,0,0,.5); }
    #okcu-panel h3 { margin:4px 0 8px; font-size:14px; }
    #okcu-panel .sec { border-top:1px solid #2c2c35; margin-top:10px; padding-top:8px; }
    #okcu-panel button { background:#242430; color:#e8e8ee; border:1px solid #3a3a48;
      border-radius:8px; padding:6px 10px; margin:2px 4px 2px 0; cursor:pointer; font:12px system-ui; }
    #okcu-panel button:hover { background:#32324a; }
    #okcu-panel .card { display:flex; gap:8px; align-items:center; padding:6px 0;
      border-bottom:1px solid #22222c; }
    #okcu-panel .card img { width:44px; height:44px; border-radius:8px; object-fit:cover; }
    #okcu-panel .card a { color:#a78bfa; text-decoration:none; }
    #okcu-panel .muted { color:#8a8a99; font-size:11px; word-break:break-all; }
    #okcu-panel pre { white-space:pre-wrap; word-break:break-all; font-size:11px;
      background:#0c0c10; padding:6px; border-radius:6px; max-height:120px; overflow:auto; }
  `;

  function buildUI() {
    const style = document.createElement('style');
    style.textContent = CSS;
    document.documentElement.appendChild(style);

    const btn = document.createElement('button');
    btn.id = 'okcu-btn';
    btn.textContent = 'OKC Unlock';
    document.documentElement.appendChild(btn);

    const panel = document.createElement('div');
    panel.id = 'okcu-panel';
    document.documentElement.appendChild(panel);

    btn.addEventListener('click', () => {
      panel.style.display = panel.style.display === 'none' ? 'block' : 'none';
      if (panel.style.display === 'block') render();
    });

    function el(html) {
      const d = document.createElement('div');
      d.innerHTML = html;
      return d;
    }

    function render() {
      panel.innerHTML = '';

      // --- Priority mode ---
      const h0 = document.createElement('h3');
      h0.textContent = 'Priority mode';
      panel.appendChild(h0);
      const pm = el(`<div class="sec"><label><input type="checkbox" id="okcu-pm" ${priorityMode ? 'checked' : ''}> Put profiles that liked me at the front of Discover</label><div class="muted">known likers: ${likedMe.size} — open the Interest tab once to teach the script who liked you</div></div>`);
      pm.querySelector('#okcu-pm').addEventListener('change', (e) => { priorityMode = e.target.checked; });
      panel.appendChild(pm);

      // --- Who liked you ---
      const h1 = document.createElement('h3');
      h1.textContent = 'Who liked you';
      panel.appendChild(h1);
      const hits = scanCaptured();
      if (!hits.length) {
        panel.appendChild(el('<div class="muted">No like-data captured yet. Browse Discover / the Interest tab once, then reopen this panel. (Free accounts only get this data after the app itself requests it.)</div>'));
      }
      for (const h of hits.slice(0, 3)) {
        const sec = el('<div class="sec"></div>');
        sec.appendChild(el(`<div class="muted">${h.method} ${h.url} — ${h.arrayInfo.count} profiles</div>`));
        for (const p of h.arrayInfo.items.slice(0, 30)) {
          const photo = photoOf(p);
          const link = profileUrlOf(p);
          const card = el(`<div class="card">${photo ? `<img src="${photo}" onerror="this.remove()">` : ''}<div><a href="${link || '#'}" target="_blank">${nameOf(p)}</a></div></div>`);
          sec.appendChild(card);
        }
        panel.appendChild(sec);
      }

      // --- All intros ---
      const h2 = document.createElement('h3');
      h2.textContent = 'Intros & messages';
      panel.appendChild(h2);
      const introHits = captured.filter((c) => /intros?|messages?/i.test(c.url || ''));
      if (!introHits.length) {
        panel.appendChild(el('<div class="muted">Open your Intros once, then reopen this panel to capture them all.</div>'));
      }
      for (const c of introHits.slice(-5)) {
        panel.appendChild(el(`<div class="sec"><div class="muted">${c.method} ${c.url} (HTTP ${c.status})</div><pre>${JSON.stringify(c.json || c.bodyText || '').slice(0, 800)}</pre></div>`));
      }

      // --- Like timer bypass ---
      const h3 = document.createElement('h3');
      h3.textContent = 'Like-timer bypass';
      panel.appendChild(h3);
      const tools = el('<div class="sec"></div>');
      const log = el('<div class="muted"></div>');
      const sends = postLog.filter((p) => /like|vote|interest/i.test(p.url) && p.method !== 'GET');
      if (!sends.length) {
        tools.appendChild(el('<div class="muted">Send one Like on the site first; this panel then learns the exact endpoint to replay.</div>'));
      }
      for (const s of sends.slice(-3)) {
        const row = el('<div class="sec"></div>');
        row.appendChild(el(`<div class="muted">${s.method} ${s.url}</div>`));
        const again = document.createElement('button');
        again.textContent = 'Replay now';
        again.addEventListener('click', async () => {
          const r = await replay(s);
          log.textContent = `replayed: HTTP ${r.status} — ${r.text.slice(0, 120)}`;
        });
        const auto = document.createElement('button');
        auto.textContent = 'Auto-retry every 60s';
        auto.addEventListener('click', () => startAutoRetry(s, log));
        const stop = document.createElement('button');
        stop.textContent = 'Stop';
        stop.addEventListener('click', stopAutoRetry);
        row.appendChild(again); row.appendChild(auto); row.appendChild(stop);
        tools.appendChild(row);
      }
      tools.appendChild(log);
      panel.appendChild(tools);

      // --- Misc ---
      const h4 = document.createElement('h3');
      h4.textContent = 'Misc';
      panel.appendChild(h4);
      const misc = el('<div class="sec"></div>');
      const ub = document.createElement('button');
      ub.textContent = 'Unblur blurred photos';
      ub.addEventListener('click', () => {
        const n = unblurAll();
        misc.appendChild(el(`<div class="muted">unblurred ${n} element(s)</div>`));
      });
      misc.appendChild(ub);
      panel.appendChild(misc);
    }
  }

  // Build UI when DOM is ready; interception starts immediately.
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', buildUI);
  } else {
    buildUI();
  }
})();