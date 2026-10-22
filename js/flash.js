/* FlashNext flash.js — Scramjet-style page engine, 100% client-side.
 *
 * Architecture (no self-hosted server anywhere):
 *   index.html (static app shell) ─┬─ Flash.attach(div) returns a Frame
 *                                  ├─ transport: vendored libcurl.js
 *                                  │   (libcurl_full.js, WASM inlined). TLS
 *                                  │   terminates INSIDE the browser; raw
 *                                  │   TCP multiplexes over one WebSocket to
 *                                  │   a public WISP relay (community infra —
 *                                  │   you host nothing, relay never sees
 *                                  │   plaintext).
 *                                  └─ Frame renders pages inside a sandboxed
 *                                      blob iframe: fetch → DOMParser rewrite
 *                                      (absolutize URLs, stash scripts and
 *                                      stylesheets, strip CSP/refresh) →
 *                                      srcdoc → injected runtime script
 *                                      bridges clicks, forms, location,
 *                                      history, fetch/XHR/WebSocket/SSE and
 *                                      asset enrichment over postMessage.
 *
 * Scramjet-style public API:
 *   const frame = Flash.attach(divElement);  // div → working page
 *   await frame.goto(url);
 *   frame.reload(); frame.back(); frame.forward();
 *   frame.url; frame.title; frame.favicon; frame.history;
 *   frame.on("navigate"|"urlchange"|"titlechange"|"favicon"
 *          |"progress"|"load"|"error"|"open", fn);
 *   await Flash.init();                      // pre-warm the engine
 *   const res = await Flash.request(url, {method, headers, body});
 *   Flash.onLog(fn); Flash.setStatusWatcher(fn);
 */
(function (global) {
"use strict";

const FLASH_VERSION = "2.0.0";
let _seq = (Math.random() * 1e6) | 0;
function uid(prefix) { return (prefix || "FNX") + "-" + (++_seq) + "-" + ((Math.random() * 1e4) | 0); }

/* ─────────────────────────── small helpers ────────────────────────── */

const STATUS_TEXT = {
  200:"OK",201:"Created",202:"Accepted",203:"Non-Authoritative Info",204:"No Content",205:"Reset Content",
  206:"Partial Content",300:"Multiple Choices",301:"Moved Permanently",302:"Found",303:"See Other",
  304:"Not Modified",307:"Temporary Redirect",308:"Permanent Redirect",400:"Bad Request",401:"Unauthorized",
  403:"Forbidden",404:"Not Found",405:"Method Not Allowed",408:"Request Timeout",410:"Gone",
  418:"I'm a teapot",429:"Too Many Requests",451:"Unavailable For Legal Reasons",500:"Internal Server Error",
  502:"Bad Gateway",503:"Service Unavailable",504:"Gateway Timeout",
};

function stripType(ct) { return String(ct || "").split(";")[0].trim().toLowerCase(); }
function esc(html) {
  return String(html)
    .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
    .replace(/\"/g, "&quot;").replace(/'/g, "&#39;");
}
function decodeBody(u8, contentType) {
  const m = /charset=([\w-]+)/i.exec(String(contentType || ""));
  const cs = m ? m[1].toLowerCase() : "utf-8";
  try { return new TextDecoder(cs, { fatal: false }).decode(u8); } catch (e) {
    return new TextDecoder("utf-8", { fatal: false }).decode(u8);
  }
}
function bytesToBase64(u8) {
  let s = "";
  for (let i = 0; i < u8.length; i += 0x8000) s += String.fromCharCode.apply(null, u8.subarray(i, i + 0x8000));
  return btoa(s);
}
/* ─────────────────────────── Flash core ───────────────────────────── */

const Flash = {
  version: FLASH_VERSION,
  status: "none",        // none | booting | ready | error
  lastBootError: "",
  relay: "",
  relays: [],
  readyFlag: false,
  initPromise: null,
  log: [],
  visited: [],           // recent navigations (flash://history)
  frames: new Map(),     // tabId -> Frame
  _lc: null,
  _session: null,
  _relayIdx: 0,
  _relayCredits: new Map(),
  _scriptCache: new Map(),
  _logWatcher: null,
  _statusWatcher: null,
  _wsRegistry: new Map(),
  _sseRegistry: new Map(),
};

Flash.config = {
  // Community WISP relays (Mercury Workshop hosts the public one first).
  // The site itself is 100% static: TLS ends in WASM inside your browser,
  // the relay is a blind TCP pipe.
  relays: [
    "wss://wisp.mercurywork.shop/",
    "wss://nebulaproxy.io/wisp/",
    "wss://wisp.terbiumon.top/wisp/",
    "wss://definitelyscience.com/wisp/",
  ],
  // Single-file libcurl.js (WASM base64-inlined) is vendored in ./vendor so
  // file:// works with no sibling .wasm fetch. CDNs = fallbacks only.
  libcurlSrc: "./vendor/libcurl_full.js",
  libcurlCDNs: [
    "https://cdn.jsdelivr.net/npm/libcurl.js@0.7.1/libcurl_full.js",
    "https://unpkg.com/libcurl.js@0.7.1/libcurl_full.js",
  ],
  attemptTimeoutMs: 9000,    // per fetch attempt (attempt 2 hops relays at ~45% of this; last attempt = full)
  maxAttempts: 3,
  searchEngineUrl: "https://www.bing.com/search?q=%s",
  newtabUrl: "flash://newtab",
  maxLog: 300,
};
if (global.FLASH_CONFIG) Object.assign(Flash.config, global.FLASH_CONFIG);

/* libcurl.js boot: the single-file build wraps itself as
 * `const libcurl = (...)()`, a global lexical binding, not a window
 * property — only a bare identifier lookup reaches it. */
function getLibcurlRef() {
  if (global.libcurl && global.libcurl.load_wasm) return global.libcurl;
  try {
    if (typeof libcurl !== "undefined" && libcurl && libcurl.load_wasm) {
      global.libcurl = libcurl;
      return libcurl;
    }
  } catch (e) {}
  return null;
}

function loadScript(src, timeoutMs) {
  if (Flash._scriptCache.has(src)) return Flash._scriptCache.get(src);
  const p = new Promise((resolve, reject) => {
    const el = document.createElement("script");
    let done = false;
    const to = setTimeout(() => {
      if (done) return;
      done = true;
      el.remove();
      Flash._scriptCache.delete(src);
      reject(new Error("timed out loading " + src));
    }, timeoutMs || 30000);
    el.src = src;
    el.async = true;
    el.onload = () => { if (!done) { done = true; clearTimeout(to); resolve(); } };
    el.onerror = () => {
      if (done) return;
      done = true;
      el.remove();
      Flash._scriptCache.delete(src);
      reject(new Error("failed loading " + src));
    };
    document.head.appendChild(el);
  });
  Flash._scriptCache.set(src, p);
  return p;
}

async function bootLibcurl() {
  let lc = getLibcurlRef();
  if (lc) return lc;
  const srcs = [Flash.config.libcurlSrc].concat(Flash.config.libcurlCDNs || []);
  let lastErr = null;
  for (const src of srcs) {
    try { await loadScript(src, 30000); } catch (e) { lastErr = e; continue; }
    lc = getLibcurlRef();
    if (lc) { lastErr = null; break; }
    lastErr = new Error("libcurl script ran but global missing: " + src);
  }
  if (!lc) throw lastErr || new Error("libcurl.js global not found");
  if (typeof lc.load_wasm !== "function") throw new Error("unsupported libcurl.js build (no load_wasm)");
  await lc.load_wasm(); // single-file build: URL ignored, awaits WASM readiness
  return lc;
}

function ensureRelay() {
  if (!Flash.relays.length) Flash.relays = Flash.config.relays.slice();
  if (!Flash.relays.length) throw new Error("no WISP relays configured");
  const relay = Flash.relays[Flash._relayIdx % Flash.relays.length];
  if (!Flash._lc) throw new Error("libcurl not booted");
  Flash._lc.transport = "wisp";
  Flash._lc.set_websocket(relay.endsWith("/") ? relay : relay + "/"); // trailing slash required
  Flash.relay = relay;
  return relay;
}

/* Relay benchmarking: probe every configured relay (sequentially — the
 * transport is one shared WebSocket) with a generate_204 ping, order
 * relays by latency, and switch to the winner. Runs in the background
 * right after boot. Yields instantly to real traffic: any request marks
 * _benchAbort and the benchmark stops switching the socket (in-flight
 * streams would be orphaned by a mid-flight switch) and skips reordering. */
Flash.benchRelays = function () {
  if (!Flash._lc || !Flash._session) return Promise.resolve(null);
  if (Flash._bench) return Flash._bench;
  Flash._benchAbort = false;
  Flash._bench = (async () => {
    const probeUrl = "https://www.gstatic.com/generate_204";
    const list = Flash.relays.slice();
    const results = [];
    for (let i = 0; i < list.length && !Flash._benchAbort; i++) {
      while (Flash._inflight > 0 && !Flash._benchAbort) await new Promise((r) => setTimeout(r, 200));
      if (Flash._benchAbort) break;
      const relay = list[i];
      const host = (() => { try { return new URL(relay).host; } catch (e) { return relay; } })();
      const t0 = performance.now();
      try {
        if (relay !== Flash.relay) {
          Flash._lc.set_websocket(relay.endsWith("/") ? relay : relay + "/");
          Flash.relay = relay;          // keep label in sync with the socket
        }
        const resp = await Promise.race([
          Flash._session.fetch(probeUrl, { redirect: "follow" }),
          new Promise((_, rej) => setTimeout(() => rej(new Error("bench timeout")), 6000)),
        ]);
        const ms = Math.round(performance.now() - t0);
        results.push({ relay, ms });
        logEntry({ id: uid("REQ"), kind: "bench", url: host, method: "PING", status: (resp && resp.status) || 204, bytes: 0, ms });
      } catch (e) {
        const ms = Math.round(performance.now() - t0);
        results.push({ relay, ms: Infinity });
        logEntry({ id: uid("REQ"), kind: "bench", url: host, method: "PING", status: 0, bytes: 0, ms, error: "unreachable" });
      }
    }
    if (Flash._benchAbort || !results.length) {
      // Real traffic won: leave relays/rotation exactly as they are — probing
      // may have landed the socket on a non-current relay, so resync index.
      const i = Flash.relays.indexOf(Flash.relay);
      if (i > 0) Flash._relayIdx = i;
      Flash._bench = null;
      return results;
    }
    results.sort((a, b) => a.ms - b.ms);
    // Require >= 2 successful probes before trusting a reorder.
    const settled = results.filter((r) => isFinite(r.ms));
    if (settled.length >= 2) {
      Flash.relays = results.map((r) => r.relay);
      Flash._relayIdx = 0;
      const best = results[0];
      if (best.relay !== Flash.relay) {
        // Upgrade only when idle; never orphan in-flight traffic.
        let waited = 0;
        while (Flash._inflight > 0 && waited < 3000) { await new Promise((r) => setTimeout(r, 200)); waited += 200; }
        if (Flash._inflight === 0 && isFinite(best.ms)) {
          try { Flash._lc.set_websocket(best.relay.endsWith("/") ? best.relay : best.relay + "/"); Flash.relay = best.relay; notifyStatus(); } catch (e) {}
        } else {
          const i = Flash.relays.indexOf(Flash.relay);
          if (i > 0) Flash._relayIdx = i;
          notifyStatus();
        }
      } else {
        notifyStatus();
      }
    }
    Flash._bench = null;
    Flash._benchAbort = false;
    return results;
  })();
  return Flash._bench;
};

Flash.init = function () {
  if (Flash.readyFlag) return Promise.resolve();
  if (!Flash.initPromise) {
    Flash.status = "booting";
    notifyStatus();
    Flash.initPromise = (async () => {
      Flash._lc = await bootLibcurl();
      if (!Flash.relays.length) Flash.relays = Flash.config.relays.slice();
      Flash._relayIdx = (Math.random() * Math.max(1, Flash.relays.length)) | 0;
      Flash._inflight = 0;
      ensureRelay();
      Flash._session = new Flash._lc.HTTPSession({ enable_cookies: true });
      try { Flash._session.set_connections(64, 50, 6); } catch (e) {}
      Flash.status = "ready";
      Flash.readyFlag = true;
      notifyStatus();
      Flash.benchRelays().catch(() => {}); // background: pick the fastest relay
    })().catch((e) => {
      Flash.initPromise = null;   // transient boot failure is retryable
      Flash.status = "error";
      Flash.lastBootError = String((e && e.message) || e);
      notifyStatus();
      throw e;
    });
  }
  return Flash.initPromise;
};

Flash.onLog = (fn) => { Flash._logWatcher = typeof fn === "function" ? fn : null; };
Flash.setStatusWatcher = (fn) => { Flash._statusWatcher = typeof fn === "function" ? fn : null; };
function notifyStatus() { if (Flash._statusWatcher) { try { Flash._statusWatcher(); } catch (e) {} } }

/* Relay health: 2 transport failures in a row rotate to the next relay.
 * Success forgives immediately. HTTP 4xx/5xx never demotes a relay (the
 * relay did its job — the origin answered). */
function pokeRelay(transportFailed) {
  const cur = Flash.relay;
  if (transportFailed) {
    const credits = (Flash._relayCredits.get(cur) || 0) + 1;
    Flash._relayCredits.set(cur, credits);
    if (credits >= 2) {
      Flash._relayCredits.delete(cur);
      Flash._relayIdx++;
      try { ensureRelay(); notifyStatus(); } catch (e) {}
    }
  } else if (Flash._relayCredits.size) {
    Flash._relayCredits.delete(cur);
  }
}

function logEntry(e) {
  e.t = Date.now();
  Flash.log.push(e);
  if (Flash.log.length > Flash.config.maxLog) Flash.log.splice(0, Flash.log.length - Flash.config.maxLog);
  if (Flash._logWatcher) { try { Flash._logWatcher(Object.assign({}, e)); } catch (err) {} }
}

/* ─────────────────────────── request pipeline ─────────────────────── */

/**
 * Fetch through the tunnel (curl over WISP). Resolves:
 *   {status, headers (lowercased map), body (Uint8Array), url, ok, statusText}
 * HTTP 404/500/etc resolve normally — transport failures reject with
 * err.transport = true.
 */
Flash.request = function (url, opts) {
  opts = opts || {};
  // Any real traffic tells the background relay benchmark to yield
  // immediately (see benchRelays — it must not switch the shared WebSocket).
  if (Flash._bench) Flash._benchAbort = true;
  const method = String(opts.method || "GET").toUpperCase();
  const started = performance.now();
  const entry = { id: uid("REQ"), kind: opts.kind || "fetch", url, method, status: 0, bytes: 0, ms: 0 };

  if (!/^https?:\/\//i.test(url)) {
    const e0 = new Error("Flash.request: only http(s) URLs supported, got " + url);
    e0.noLog = true;
    return Promise.reject(e0);
  }

  const REQUEST_HEADERS_OK = ["accept","accept-language","content-type","range","if-none-match","if-modified-since","referer"];

  function finalizeHeaders(userHeaders) {
    if (!userHeaders) return null;
    const out = new Map();
    const add = (k, v) => {
      const lk = String(k).toLowerCase();
      if (REQUEST_HEADERS_OK.includes(lk)) {
        out.set(lk === "referer" ? "Referer" : k, String(v));
      }
    };
    if (userHeaders instanceof Map) userHeaders.forEach((v, k) => add(k, v));
    else if (typeof userHeaders.forEach === "function") userHeaders.forEach((v, k) => add(k, v));
    else if (userHeaders && typeof userHeaders === "object") {
      for (const k of Object.keys(userHeaders)) add(k, userHeaders[k]);
    }
    return out;
  }

  return Flash.init().catch((e) => { throw e; }).then(async () => {
    const headers = finalizeHeaders(opts.headers);
    const buildInit = (h) => {
      const init = { redirect: "follow" };
      if (method !== "GET" && method !== "HEAD") init.method = method;
      if (h && h.size) init.headers = h;
      if (method !== "GET" && method !== "HEAD" && opts.body != null) init.body = opts.body;
      return init;
    };

    // Per-attempt deadline: if nothing answers within the attempt's timeout the
    // stream is treated as orphaned (flaky WISP handshake/relay). Rotate to
    // the next relay and retry — up to maxAttempts total. Later attempts get
    // shorter budgets: a relay that already proved broken doesn't deserve
    // another 9s of patient waiting (attempt 2 hops fast, the last try is
    // generous since it may be hitting a slow-but-alive relay).
    const perAttemptTimeout = (attempt) => {
      if (Array.isArray(Flash.config.attemptTimeouts)) {
        const list = Flash.config.attemptTimeouts.map(Number).filter((n) => n > 0);
        if (list.length) return list[Math.min(attempt - 1, list.length - 1)] * 1000;
      }
      const base = Number(Flash.config.attemptTimeoutMs) || 9000;
      return attempt === 2 ? Math.max(3000, Math.round(base * 0.45)) : base;
    };
    const maxAttempts = Number.isFinite(Flash.config.maxAttempts) && Flash.config.maxAttempts >= 1 ? Flash.config.maxAttempts : 3;
    const withDeadline = (p, attempt) => Promise.race([
      p,
      new Promise((_, rej) => setTimeout(() => {
        const err = new Error("no response within " + Math.round(perAttemptTimeout(attempt) / 1000) + "s");
        err.transport = true;
        rej(err);
      }, perAttemptTimeout(attempt))),
    ]);

    let resp;
    Flash._inflight = (Flash._inflight || 0) + 1;
    try {
      for (let attempt = 1; attempt <= maxAttempts; attempt++) {
        try {
          resp = await withDeadline(Flash._session.fetch(url, buildInit(headers)), attempt);
          break;
        } catch (attemptErr) {
          if (attempt === maxAttempts) throw attemptErr;
          try {
            Flash._relayIdx = (Flash._relayIdx + 1) % Math.max(1, (Flash.relays || []).length);
            ensureRelay();
            notifyStatus();
          } catch (e) {}
          logEntry({ id: uid("REQ"), kind: opts.kind || "fetch", url, method, status: 0, bytes: 0, ms: 0, error: "no response in " + Math.round(perAttemptTimeout(attempt) / 1000) + "s (attempt " + attempt + "), rotating relay" });
        }
      }
      pokeRelay(false);           // success forgives strike credits
    } finally {
      Flash._inflight = Math.max(0, (Flash._inflight || 1) - 1);
    }

    const status = Math.max(0, Number(resp && resp.status) || 0);
    const headersOut = {};
    if (resp && Array.isArray(resp.raw_headers)) {
      for (const h of resp.raw_headers) {
        if (h && h[0] != null) {
          const k = String(h[0]).toLowerCase();
          if (!headersOut[k]) headersOut[k] = String(h[1]);
        }
      }
    } else if (resp && resp.headers && typeof resp.headers.forEach === "function") {
      resp.headers.forEach((v, k) => {
        const kk = String(k).toLowerCase();
        if (!headersOut[kk]) headersOut[kk] = String(v);
      });
    }
    let u8 = new Uint8Array(0);
    try { u8 = new Uint8Array(await resp.arrayBuffer()); } catch (e) {}
    const finalUrl = (resp && typeof resp.url === "string" && /^https?:/i.test(resp.url)) ? resp.url : url;

    entry.status = status;
    entry.bytes = u8.length;
    entry.ms = Math.round(performance.now() - started);
    entry.type = stripType(headersOut["content-type"]);
    entry.url = finalUrl;
    logEntry(entry);

    return {
      status,
      headers: headersOut,
      body: u8,
      url: finalUrl,
      ok: status >= 200 && status < 300,
      statusText: STATUS_TEXT[status] || "",
    };
  }).catch((err) => {
    entry.status = 0;
    entry.error = String((err && err.message) || err);
    entry.ms = Math.round(performance.now() - started);
    logEntry(entry);
    const out = new Error("Flash transport error: " + entry.error);
    out.transport = true;
    throw out;
  });
};

/* ─────────────────────────── URL resolution ───────────────────────── */

const SKIP_SCHEME = /^(?:data:|blob:|javascript:|mailto:|tel:|sms:|about:|flash:|#)/i;

function absUrl(v, base) {
  const t = String(v == null ? "" : v).trim();
  if (!t || SKIP_SCHEME.test(t)) return "";
  try { return new URL(t, base).href; } catch (e) { return ""; }
}
function rewriteSrcset(v, base) {
  return String(v).split(",").map((part) => {
    const seg = part.trim();
    if (!seg) return seg;
    const sp = seg.lastIndexOf(" ");
    const u = sp === -1 ? absUrl(seg, base) : absUrl(seg.slice(0, sp), base);
    if (!u) return seg;
    return u + (sp === -1 ? "" : seg.slice(sp));
  }).join(", ");
}

/**
 * Typing an address → URL / internal page / search query.
 */
Flash.resolveInput = function (raw) {
  const u = String(raw == null ? "" : raw).trim();
  if (!u) return Flash.config.newtabUrl;
  if (/^flash:\/+/i.test(u)) {
    // Only the page name is case-insensitive; the query must survive as-is.
    return "flash://" + u.replace(/^flash:\/+/i, "").replace(/\/+$/, "");
  }
  if (/^(javascript|data|blob|mailto|tel|sms):/i.test(u)) return "";
  if (/^https?:\/\//i.test(u)) { try { return new URL(u).href; } catch (e) { return ""; } }
  if (/^[\w-]+(\.[\w-]+)+(:\d+)?([\/?#].*)?$/i.test(u)) {
    try { return new URL(/^\/\//.test(u) ? "https:" + u : "https://" + u).href; } catch (e) { return ""; }
  }
  if (/^localhost(:\d+)?([\/?#].*)?$/i.test(u)) return "http://" + u;
  try { return String(Flash.config.searchEngineUrl).replace("%s", encodeURIComponent(u)); } catch (e) { return u; }
};

/* ─────────────────────────── page rewriting ───────────────────────── */

const URL_ATTRS = ["href", "src", "action", "data", "poster", "formaction"];

function rewriteCssText(css, base) {
  return String(css)
    .replace(/url\(\s*(['"]?)([^'")]+)\1\s*\)/gi, (m, q, u) => {
      const t = u.trim();
      if (/^(data:|blob:|#|about:)/i.test(t)) return m;
      const a = absUrl(t, base);
      return a ? `url("${a}")` : m;
    })
    .replace(/@import\s+(?!url\()(['"])([^'"]+)\1/gi, (m, q, u) => {
      const a = absUrl(u, base);
      return a ? `@import ${q}${a}${q}` : m;
    });
}

/* Fetch a stylesheet with all its image/font url() targets inlined as
 * data: URLs (sandbox pages have no native network reach). */
async function fetchCssInlined(sheetUrl, referer) {
  const resp = await Flash.request(sheetUrl, { kind: "css", referer });
  if (!resp.ok) return { ok: false, error: "status " + resp.status };
  const sheetBase = resp.url || sheetUrl;
  const text = decodeBody(resp.body, resp.headers["content-type"]);
  const want = new Map();
  const regex = /url\(\s*(['"]?)([^'")]+)\1\s*\)/gi;
  let m;
  const seen = new Set();
  while ((m = regex.exec(text)) && seen.size < 16) {
    const t = m[2].trim();
    if (/^(data:|blob:|#|about:)/i.test(t)) continue;
    const abs = absUrl(t, sheetBase);
    if (!abs || seen.has(abs)) continue;
    seen.add(abs);
    const isFont = /\.(?:woff2?|ttf|otf|eot)(?:[?#]|$)/i.test(abs);
    const isImg = /\.(?:png|jpe?g|gif|webp|svg|ico|avif)(?:[?#]|$)/i.test(abs);
    if (isFont || isImg) want.set(abs, true);
  }
  const inline = new Map();
  await Promise.all(Array.from(want.keys()).map(async (assetUrl) => {
    try {
      const r = await Flash.request(assetUrl, { kind: "asset", referer: sheetBase });
      if (r.ok) {
        const mime = (r.headers["content-type"] || "").split(";")[0] || "application/octet-stream";
        inline.set(assetUrl.toLowerCase(), "data:" + mime + ";base64," + bytesToBase64(r.body));
      }
    } catch (e) {}
  }));
  const finalCss = text.replace(/url\(\s*(['"]?)([^'")]+)\1\s*\)/gi, (mm, q, u) => {
    const d = inline.get(String(u.trim().replace(/^["']|["']$/g, "")).toLowerCase());
    if (d) return `url('${d}')`;
    const a = absUrl(u, sheetBase);
    return a ? `url("${a}")` : mm;
  });
  return { ok: true, text: finalCss };
}

/* Rewrite a proxied HTML document into a srcdoc string. */
function rewritePage(htmlText, baseUrl, tabId) {
  let doc;
  try {
    doc = new DOMParser().parseFromString(String(htmlText), "text/html");
  } catch (e) {
    return String(htmlText);
  }

  // Head directives that would escape the sandbox or leak the real URL.
  doc.querySelectorAll("meta[http-equiv]").forEach((m) => {
    const v = (m.getAttribute("http-equiv") || "").toLowerCase();
    if (v === "refresh" || v === "content-security-policy" || v === "report-to" || v === "x-frame-options") m.remove();
  });
  doc.querySelectorAll("base").forEach((n) => n.remove());

  doc.querySelectorAll("link[rel]").forEach((l) => {
    const rels = (l.getAttribute("rel") || "").toLowerCase().trim().split(/\s+/);
    const hrefAttr = l.getAttribute("href") || "";
    if (!hrefAttr) return;
    if (rels.includes("stylesheet")) {
      const abs = absUrl(hrefAttr, baseUrl);
      if (!abs) { l.remove(); return; }
      let visible = true;
      const media = l.getAttribute("media");
      if (media) {
        try { visible = window.matchMedia(media).matches || media === "all"; } catch (e) { visible = false; }
      }
      if (!visible) { l.remove(); return; }
      l.setAttribute("data-flash-href", abs);
      l.removeAttribute("href");
      l.removeAttribute("integrity");
      l.removeAttribute("nonce");
    } else if (rels.some((r) => ["preconnect", "dns-prefetch", "prerender", "prefetch", "modulepreload"].includes(r))) {
      l.remove();
    } else if (rels.some((r) => r.includes("icon")) && !/^data:/i.test(hrefAttr)) {
      const abs = absUrl(hrefAttr, baseUrl);
      if (abs) l.setAttribute("href", abs);
    }
  });

  doc.querySelectorAll("noscript").forEach((n) => n.remove());

  for (const el of Array.from(doc.querySelectorAll("*"))) {
    const tag = el.tagName.toLowerCase();

    if (tag === "style") {
      if (el.textContent) el.textContent = rewriteCssText(el.textContent, baseUrl);
      continue;
    }
    if (el.hasAttribute("style")) {
      try { el.setAttribute("style", rewriteCssText(el.getAttribute("style"), baseUrl)); } catch (e) {}
    }

    if (tag !== "a" && tag !== "area" && tag !== "script" && tag !== "link") {
      for (const attr of ["srcset", "poster", "formaction", "action", "data", "src"]) {
        if (!el.hasAttribute(attr)) continue;
        const v = el.getAttribute(attr);
        if (!v) continue;
        if (attr === "srcset") el.setAttribute("srcset", rewriteSrcset(v, baseUrl));
        else { const abs = absUrl(v, baseUrl); if (abs) el.setAttribute(attr, abs); }
      }
    }

    if ((tag === "a" || tag === "area") && el.hasAttribute("href")) {
      const abs = absUrl(el.getAttribute("href"), baseUrl);
      if (abs) el.setAttribute("href", abs);
      if (el.getAttribute("target") === "_top") el.setAttribute("target", "_self");
    }

    // Scripts: external ones stashed; inline ones emptied into a data
    // attribute. The injected runtime replays them in document order via
    // the fetchbridge (nothing native ever executes from the raw doc).
    if (tag === "script") {
      el.removeAttribute("integrity");
      el.removeAttribute("nonce");
      el.removeAttribute("crossorigin");
      const type = (el.getAttribute("type") || "").toLowerCase();
      const isModule = type === "module";
      const executable = !type || /javascript|ecmascript/i.test(type) || isModule;
      if (!executable) continue;
      if (isModule) el.setAttribute("data-flash-type", "module");
      if (el.hasAttribute("src")) {
        const abs = absUrl(el.getAttribute("src"), baseUrl);
        if (abs) {
          el.setAttribute("data-flash-src", abs);
          el.removeAttribute("src");
        } else el.remove();
      } else if (el.textContent && el.textContent.trim()) {
        el.setAttribute("data-flash-inline", el.textContent);
        el.setAttribute("type", "x-flash/deferred");
        el.textContent = "";
      }
    }
  }

  // The runtime script goes FIRST — every page-owned script loses the race.
  try {
    const rt = doc.createElement("script");
    rt.textContent = buildRuntime({ baseUrl, tabId: tabId || 0 });
    doc.documentElement.insertBefore(rt, doc.documentElement.firstChild);
  } catch (e) {}
  try {
    const base = doc.createElement("base");
    base.setAttribute("href", baseUrl);
    if (doc.head) doc.head.insertBefore(base, doc.head.firstElementChild || doc.head.firstChild);
  } catch (e) {}

  return "<!DOCTYPE html>\n" + doc.documentElement.outerHTML;
}

/* ─────────────────────────── runtime string ───────────────────────── */

function buildRuntime(ctx) {
  const base = JSON.stringify(ctx.baseUrl);
  const tab = JSON.stringify(ctx.tabId || 0);
  return [
    "(function(){",
    '"use strict";',
    'if(window.__flashInjected)return;window.__flashInjected=true;',
    "var BASE=" + base + ",TAB=" + tab + ";",
    /* sandboxed without allow-same-origin: document.cookie throws a
     * SecurityError; shadow it with a harmless no-op instead */
    "try{Object.defineProperty(document,'cookie',{get:function(){return ''},set:function(){},configurable:true})}catch(e){}",
    "var DTOK=Math.random().toString(36).slice(2,10);var ec=0;",
    "function post(type,data){try{parent.postMessage({__flash:1,tab:TAB,type:type,data:data||{}},\"*\")}catch(e){}}",
    /* the srcdoc base is about:srcdoc — useless for new URL(rel, base) in page
     * code; expose the real target as document.baseURI instead */
    "try{Object.defineProperty(document,'baseURI',{configurable:true,get:function(){return BASE}})}catch(e){}",
    /* ...and for code that builds URLs from location.href (an invalid base),
     * let the URL constructor fall back to the real target URL */
    "try{(function(){var U=window.URL;function U2(u,b){try{return b===undefined?new U(u,BASE):new U(u,b)}catch(x){return new U(u,BASE)}}U2.createObjectURL=U.createObjectURL.bind(U);U2.revokeObjectURL=U.revokeObjectURL.bind(U);try{U2.canParse=U.canParse;}catch(x){}U2.prototype=U.prototype;window.URL=U2;})()}catch(e){}",
    "function abs(u){try{return new URL(String(u),BASE).href}catch(e){return String(u)}}",
    "function isHttp(u){return /^https?:/.test(String(u))}",
    "function nav(u){var a=abs(u);if(isHttp(a)){post(\"navigate\",{url:a});return true}return false}",

    /* clicks, middle click, form submits (capture: page handlers run later) */
    'document.addEventListener("click",function(e){',
    ' var a=e.target&&e.target.closest?e.target.closest("a[href],area[href]"):null;if(!a||!e.isTrusted)return;',
    ' var h=a.getAttribute("href");if(!h||h.charAt(0)==="#")return;',
    ' if(/^(mailto:|tel:|sms:)/i.test(h))return;',
    ' if(/^(blob:|data:)/i.test(h))return;', // native download / inline data
    ' if(/^flash:/i.test(h)){e.preventDefault();e.stopPropagation();post("navigate",{url:h});return}',
    ' e.preventDefault();e.stopPropagation();',
    ' var absHref=abs(h); if(!isHttp(absHref))return;',
    ' if(a.getAttribute("target")==="_blank"||e.ctrlKey||e.metaKey||e.shiftKey)post("open",{url:absHref});',
    ' else post("navigate",{url:absHref});',
    "},true);",
    'document.addEventListener("auxclick",function(e){',
    ' if(e.button!==1)return;',
    ' var a=e.target&&e.target.closest?e.target.closest("a[href]"):null;if(!a)return;',
    ' var h=a.getAttribute("href");if(!h||h.charAt(0)==="#")return;',
    ' if(/^(mailto:|tel:|sms:|blob:|data:)/i.test(h))return;',
    ' e.preventDefault();e.stopPropagation();post("open",{url:abs(h)});',
    "},true);",
    'document.addEventListener("submit",function(e){',
    ' var f=e.target;if(!f||f.tagName!=="FORM")return;e.preventDefault();e.stopPropagation();',
    ' try{',
    '  var m=(f.getAttribute("method")||"GET").toUpperCase();',
    '  var action=f.getAttribute("action")||BASE;',
    '  var a=abs(action);',
    '  var fd=new FormData(f);var parts=[];',
    '  fd.forEach(function(v,k){if(typeof v==="string")parts.push(encodeURIComponent(k)+"="+encodeURIComponent(v))});',
    '  var qs=parts.join("&");',
    '  if(/^flash:/i.test(action)){post("navigate",{url:action+(action.indexOf("?")>-1?"&":"?")+qs});return;}',
    '  if(m==="GET"){var sep=a.indexOf("?")>-1?"&":"?";var g=a+sep+qs;if(isHttp(g))post("navigate",{url:g});}',
    '  else if(isHttp(a)){var hs=new Map();hs.set("Content-Type","application/x-www-form-urlencoded");',
    '   post("navigate",{url:a,method:"POST",body:qs,headers:hs});}',
    ' }catch(err){if(isHttp(BASE))post("navigate",{url:BASE})}',
    "},true);",

    /* location / history / popstate / window.open */
    'try{var _assign=Location.prototype.assign,_replace=Location.prototype.replace;',
    " Location.prototype.assign=function(u){try{if(nav(u))return}catch(e){};return _assign.call(this,u)};",
    " Location.prototype.replace=function(u){try{if(nav(u))return}catch(e){};return _replace.call(this,u)};",
    " location.assign=function(u){try{if(nav(u))return}catch(e){};return _assign.call(this,u)};",
    " location.replace=function(u){try{if(nav(u))return}catch(e){};return _replace.call(this,u)};",
    ' Location.prototype.reload=function(){post("reload",{})};',
    ' location.reload=function(){post("reload",{})};',
    "}catch(e){}",
    'try{var _push=history.pushState,_rpl=history.replaceState;',
    ' var junkPath=function(V){return !V||/\\/srcdoc$/.test(V)||/^(about:|flash:)/.test(V)||/cf_chl|challenge-platform/i.test(V)};',
    ' history.pushState=function(s,t,u){var V;try{V=u!=null?abs(u):""}catch(x){V=""}if(u!=null&&!junkPath(V))try{post("vp",{url:V})}catch(e){}try{return _push.apply(this,arguments)}catch(x){return}};',
    ' history.replaceState=function(s,t,u){var V;try{V=u!=null?abs(u):""}catch(x){V=""}if(u!=null&&!junkPath(V))try{post("vr",{url:V})}catch(e){}try{return _rpl.apply(this,arguments)}catch(x){return}};',
    "}catch(e){}",
    'window.addEventListener("popstate",function(){post("pop",{})});',
    'try{window.open=function(u){post("open",{url:u?abs(u):""});return null}}catch(e){}',

    /* title / favicon reporting to the parent */
    'var metaSent="";',
    'function meta(){',
    " try{var t=document.title||\"\";var fav=\"\";var ll=document.querySelectorAll(\"link[rel]\");",
    ' for(var i=0;i<ll.length;i++){var r=(ll[i].getAttribute("rel")||"").toLowerCase();',
    '  if(r.indexOf("icon")>-1){fav=ll[i].getAttribute("href")||"";break;}}',
    ' var sig=t+"|"+fav;if(sig!==metaSent){metaSent=sig;post("meta",{title:t,fav:fav});ARRL();}}catch(e){}}',
    "var ARRL=sweepSoon;try{new MutationObserver(meta).observe(document.head,{subtree:true,childList:true,attributes:true})}catch(e){}",

    /* ── devtools bridge: console passthrough, error capture, live eval ── */
    "try{(function(){",
    " function fmt(v,d){",
    '  try{if(v===undefined)return "undefined";if(v===null)return "null";var t=typeof v;',
    '  if(t==="string")return d>0?\'"\'+(v.length>420?v.slice(0,420)+"\\u2026":v)+\'"\':v;',
    '  if(t==="function")return "\\u0192 "+(v.name||"anonymous")+"()";',
    '  if(t==="number"||t==="boolean"||t==="bigint"||t==="symbol")return String(v);',
    '  if(v instanceof Error)return (v.name||(v.constructor&&v.constructor.name)||"Error")+": "+v.message;',
    '  if(v&&v.nodeType===1){var tn=String(v.tagName).toLowerCase()+(v.id?"#"+v.id:"")+(v.className&&typeof v.className==="string"?"."+String(v.className).replace(/\\s+/g,".").slice(0,40):"");return tn+" ("+(v.children?v.children.length:0)+" children)";}',
    '  if(v===location)return "Location \\u2192 "+v.href;',
    '  if(v===document)return "Document: "+(document.title||"untitled");',
    '  if(d>2)return Array.isArray(v)?"[\\u2026]":"{\\u2026}";',
    '  if(Array.isArray(v)){var as=[];var am=Math.min(v.length,8);for(var ai=0;ai<am;ai++)as.push(fmt(v[ai],(d||0)+1));if(v.length>am)as.push("\\u2026 +"+(v.length-am));return "["+as.join(", ")+"]";}',
    '  var ks=Object.keys(v);var os=[];var on=Math.min(ks.length,6);for(var oi=0;oi<on;oi++)os.push(ks[oi]+": "+fmt(v[ks[oi]],(d||0)+1));if(ks.length>on)os.push("\\u2026");var cn=(v.constructor&&v.constructor.name&&v.constructor.name!=="Object")?v.constructor.name+" ":"";return "{"+cn+os.join(", ")+"}";',
    '  }catch(x){return "[unserializable]"}',
    " }",
    " var CN=[\"log\",\"info\",\"warn\",\"error\",\"debug\"];",
    " for(var ci=0;ci<CN.length;ci++){(function(nv){var orig=console[nv]||console.log;",
    "  console[nv]=function(){var parts=[];for(var ax=0;ax<arguments.length;ax++)parts.push(fmt(arguments[ax],0));",
    '  try{orig.apply(console,arguments)}catch(x){}post("console",{level:nv,text:parts.join(" ")});};',
    " })(CN[ci]);}",
    'console.clear=function(){post("console",{level:"__clear",text:""});};',
    'window.onerror=function(m,s,l,col,er){post("console",{level:"error",text:(er?fmt(er,0):(String(m)+" ("+String(s||"")+":"+l+":"+col+")"))});return false;};',
    'window.addEventListener("unhandledrejection",function(e){var rv=e&&e.reason;post("console",{level:"error",text:"Uncaught (in promise) "+(rv instanceof Error?fmt(rv,0):String(typeof rv==="object"&&rv?fmt(rv,0):(rv||"")))});});',
    'window.addEventListener("message",function(e){var d=e.data;if(!d||d.__flashCtl!==1||d.tab!==TAB)return;var q=d.reply||{};if(q.kind!=="eval")return;',
    " var run=function(){var v;",
    ' try{try{v=(0,eval)("("+q.script+")")}catch(se){if(se instanceof SyntaxError)v=(0,eval)(q.script);else throw se;}}',
    ' catch(er){er=(er&&er.value)||er;post("evalresult",{rid:q.id,ok:false,text:fmt(er,1),isError:true});return;}',
    ' if(v&&typeof v.then==="function"){v.then(function(x){post("evalresult",{rid:q.id,ok:true,text:fmt(x,1)})},function(x){post("evalresult",{rid:q.id,ok:false,text:fmt(x,1),isError:true})});return;}',
    ' post("evalresult",{rid:q.id,ok:true,text:fmt(v,1)});',
    " };",
    " run();",
    "});",
    "})()}catch(x){}",

    /* enrichment sweep: stashed URLs are bridged over postMessage */
    "var sweepT=0;",
    "function take(el,attr,kinda,items,seen,noPending){",
    ' var v=el.getAttribute(attr);if(v==null)return;',
    ' if(!noPending&&el.getAttribute("data-flash-pending"))return;',
    " if((el.__bad||0)>=2)return;",
    " var key=attr+\":\"+v;if(seen[key])return;seen[key]=1;",
    ' if(!el.getAttribute("data-flash-fid"))el.setAttribute("data-flash-fid","e"+DTOK+"-"+(++ec));',
    ' if(!noPending)el.setAttribute("data-flash-pending","1");',
    ' items.push({id:el.getAttribute("data-flash-fid"),as:kinda,url:v});',
    "}",
    "function sweep(){",
    " var items=[];var seen={};var i;",
    // both script flavors in ONE pass: execution order == document order
    ' var sc=document.querySelectorAll("script");',
    " for(i=0;i<sc.length;i++){var s0=sc[i];",
    '  if(s0.hasAttribute("data-flash-src"))take(s0,"data-flash-src","script",items,seen);',
    '  else if(s0.hasAttribute("data-flash-inline"))take(s0,"data-flash-inline","inlinescript",items,seen,true);}',
    ' var lk=document.querySelectorAll("link[data-flash-href]");',
    " for(i=0;i<lk.length;i++)take(lk[i],\"data-flash-href\",\"css\",items,seen);",
    ' var md=document.querySelectorAll("img[src],audio[src],video[src],track[src],object[data],embed[src]");',
    " for(i=0;i<md.length;i++){var m=md[i];var at=m.tagName.toLowerCase()===\"object\"?\"data\":\"src\";var v=m.getAttribute(at)||\"\";",
    '  if(!v||/^(data:|blob:|about:)/.test(v))continue;take(m,at,"asset",items,seen);}',
    ' var ifr=document.querySelectorAll("iframe[src]");',
    " for(i=0;i<ifr.length;i++){var sv=ifr[i].getAttribute(\"src\")||\"\";",
    '  if(!sv||/^(data:|blob:|about:)/.test(sv))continue;take(ifr[i],"src","iframe",items,seen);}',
    " if(items.length)setTimeout(function(){post(\"enrich\",{items:items})},0);",
    "}",
    "function sweepSoon(){clearTimeout(sweepT);sweepT=setTimeout(sweep,80)}",
    'try{new MutationObserver(function(){sweepSoon()}).observe(document.documentElement,{subtree:true,childList:true})}catch(e){}',
    'document.addEventListener("DOMContentLoaded",sweepSoon);',

    /* reply router: applies enrich replies locally, relays nested __flash
     * traffic upward, and broadcasts replies down to nested srcdoc frames. */
    "window.addEventListener(\"message\",function(e){var d=e.data;if(!d)return;",
    " if(d.__flash===1&&!d.__flashCtl){try{parent.postMessage(d,\"*\")}catch(x){}return;}",
    " if(d.__flashCtl===1&&d.tab===TAB){var r=d.reply||{};",
    ' if(r.kind==="enrich-res"&&r.items){for(var i=0;i<r.items.length;i++)applyEnrich(r.items[i]);}',
    ' if(r.kind==="fetch-res"&&r.id){var p=pendPix.get(r.id);if(p){pendPix.delete(r.id);',
    ' if(r.err)p.reject(new TypeError("Flash bridge: "+r.err));else p.resolve(r);}}',
    ' if(r.kind==="ws"&&r.id&&wsock.has(r.id)){wsock.get(r.id).__ev(r);}',
    ' if(r.kind==="sse"&&r.id){var E=essg.get(r.id);if(E)E.__ev(r);}',
    " var kids=document.querySelectorAll(\"iframe\");",
    " for(var k=0;k<kids.length;k++){try{kids[k].contentWindow.postMessage(d,\"*\")}catch(x){}}",
    " }",
    "});",
    "var pendPix=new Map();var mc=0;",
    "function mid(){return \"m\"+(++mc)+Math.random().toString(36).slice(2,8)}",

    /* fetch bridge returning a Response-shaped object */
    "window.fetch=function(u,init){",
    " try{",
    "  var o=init||{};",
    "  var u2=(u&&typeof u===\"object\"&&u.url)?u:u;",
    "  var method=String(o.method||(u2&&u2.method)||\"GET\").toUpperCase();",
    "  var url=String(typeof u===\"object\"?u.url:u);",
    "  var abs2=abs(url);",
    '  if(!isHttp(abs2))return Promise.reject(new TypeError("Flash fetch: unsupported url"));',
    "  var hdrs=[];",
    "  try{",
    "   if(o.headers){",
    "    if(o.headers instanceof Headers)o.headers.forEach(function(v,k){hdrs.push([k,v])});",
    "    else if(o.headers instanceof Map)o.headers.forEach(function(v,k){hdrs.push([k,v])});",
    "    else if(typeof o.headers.forEach===\"function\")o.headers.forEach(function(v,k){hdrs.push([k,v])});",
    "    else if(typeof o.headers===\"object\")for(var hk in o.headers)hdrs.push([hk,o.headers[hk]]);",
    "   }",
    '   if(u2&&u2.headers&&typeof u2.headers.forEach==="function")u2.headers.forEach(function(v,k){var dup=false;for(var i=0;i<hdrs.length;i++)if(String(hdrs[i][0]).toLowerCase()===String(k).toLowerCase())dup=true;if(!dup)hdrs.push([k,v])});',
    "  }catch(hErr){}",
    "  var body=null;",
    "  try{",
    "   if(o.body){",
    "    if(typeof o.body===\"string\")body=o.body;",
    "    else if(o.body instanceof URLSearchParams)body=o.body.toString();",
    "    else if(typeof FormData!==\"undefined\"&&o.body instanceof FormData){var parts=[];try{o.body.forEach(function(v,k){if(typeof v===\"string\")parts.push(encodeURIComponent(k)+\"=\"+encodeURIComponent(v))})}catch(e){}body=parts.join(\"&\");}",
    "    else if(o.body instanceof ArrayBuffer)body=new TextDecoder(\"utf-8\").decode(new Uint8Array(o.body));",
    "    else if(o.body instanceof Uint8Array)body=new TextDecoder(\"utf-8\").decode(o.body);",
    "   }",
    "  }catch(bErr){}",
    "  var id=mid();",
    "  return new Promise(function(resolve,reject){",
    "   pendPix.set(id,{resolve:resolve,reject:reject});",
    "   post(\"fetch\",{id:id,url:abs2,method:method,headers:hdrs,body:body});",
    "  });",
    " }catch(outer){return Promise.reject(outer)}",
    "};",

    /* XHR bridge (text / json / blob / arraybuffer) */
    "window.XMLHttpRequest=function(){",
    " function SyncXHR(){",
    '  this.readyState=0;this.status=0;this.statusText="";this.responseText="";this.response="";this.responseType="";this.timeout=0;this.withCredentials=false;',
    "  this.onreadystatechange=null;this.onload=null;this.onerror=null;this.onabort=null;this.ontimeout=null;this.onloadend=null;this.onprogress=null;this.upload={};",
    '  this.__m="";this.__u="";this.__h=[];this.__lh={};',
    " }",
    " function ff(t,fn){try{if(typeof t[fn]===\"function\")t[fn]()}catch(e){}}",
    " SyncXHR.prototype={",
    '  open:function(m,u){this.__m=String(m||"GET").toUpperCase();this.__u=String(u||"");this.readyState=1;ff(this,"onreadystatechange")},',
    '  setRequestHeader:function(k,v){this.__h.push([String(k),String(v)])},',
    "  send:function(body){var t=this;var u=abs(this.__u);",
    "   if(!isHttp(u)){t.readyState=4;ff(t,\"onerror\");ff(t,\"onreadystatechange\");setTimeout(function(){ff(t,\"onloadend\")},0);return;}",
    "   var id=mid();",
    "   pendPix.set(id,{",
    "    resolve:function(r){",
    "     t.readyState=4;",
    "     if(r.err){ff(t,\"onerror\");ff(t,\"onreadystatechange\");setTimeout(function(){ff(t,\"onloadend\")},0);return;}",
    "     var u8=r.bytes instanceof Uint8Array?r.bytes:new Uint8Array(0);",
    "     var txt=new TextDecoder(\"utf-8\").decode(u8);",
    "     t.status=r.status||0;t.statusText=r.statusText||\"\";t.responseURL=r.url||\"\";t.responseText=txt;t.__lh=r.headersPlain||{};",
    '     if(t.responseType==="json"){try{t.response=JSON.parse(txt)}catch(e){t.response=null}}',
    '     else if(t.responseType==="blob"){t.response=new Blob([u8],{type:r.mime||"application/octet-stream"})}',
    '     else if(t.responseType==="arraybuffer"){t.response=u8.slice().buffer}',
    '     else if(t.responseType==="document"||t.responseType==="text"){t.response=txt}',
    '     else{t.response=txt}',
    "     ff(t,\"onreadystatechange\");setTimeout(function(){ff(t,\"onload\");ff(t,\"onloadend\")},0);",
    "    },",
    "    reject:function(){",
    "     t.readyState=4;tt(t);",
    "     function tt(tx){ff(tx,\"onerror\");ff(tx,\"onreadystatechange\");setTimeout(function(){ff(tx,\"onloadend\")},0)}",
    "    }",
    "   });",
    '   post("fetch",{id:id,url:u,method:this.__m==="GET"?"GET":this.__m,headers:this.__h,body:body==null?null:String(body)});},',
    "  abort:function(){},",
    "  getResponseHeader:function(k){var n=String(k).toLowerCase();return this.__lh[n]!=null?String(this.__lh[n]):null},",
    "  getAllResponseHeaders:function(){var o=\"\";for(var k in this.__lh)o+=k+\": \"+this.__lh[k]+\"\\r\\n\";return o},",
    '  addEventListener:function(ev,fn){var map={error:"onerror",load:"onload",abort:"onabort",timeout:"ontimeout",readystatechange:"onreadystatechange",loadend:"onloadend",progress:"onprogress"};if(map[ev])this[map[ev]]=fn},',
    '  removeEventListener:function(ev){var map={error:"onerror",load:"onload",abort:"onabort",timeout:"ontimeout",readystatechange:"onreadystatechange",loadend:"onloadend",progress:"onprogress"};if(map[ev])this[map[ev]]=null},',
    " };",
    " Object.defineProperty(SyncXHR.prototype,\"UNSENT\",{value:0});",
    " Object.defineProperty(SyncXHR.prototype,\"OPENED\",{value:1});",
    " Object.defineProperty(SyncXHR.prototype,\"HEADERS_RECEIVED\",{value:2});",
    " Object.defineProperty(SyncXHR.prototype,\"LOADING\",{value:3});",
    " Object.defineProperty(SyncXHR.prototype,\"DONE\",{value:4});",
    " return SyncXHR;",
    "}();",

    /* WebSocket — full bridge over libcurl.WebSocket running in the parent */
    "var wsock=new Map();",
    "window.WebSocket=function(u,protos){",
    " var t=this;var evs={};var id=mid();var isOpen=false;var wurl=String(u);var abs2=abs(wurl);",
    " wsock.set(id,t);",
    " t.url=wurl;t.extensions=\"\";t.protocol=\"\";t.binaryType=\"arraybuffer\";t.bufferedAmount=0;",
    ' Object.defineProperty(t,"readyState",{get:function(){return isOpen?1:0},set:function(){}});',
    " function fire(n,d){",
    "  if(typeof t[\"on\"+n]===\"function\")setTimeout(function(){try{t[\"on\"+n](d)}catch(e){}},0);",
    "  (evs[n]||[]).forEach(function(fn){setTimeout(function(){try{fn(d)}catch(e){}},0)});",
    " }",
    " t.addEventListener=function(n,fn){(evs[n]||(evs[n]=[])).push(fn)};",
    " t.removeEventListener=function(n,fn){var q=evs[n]||[];var i=q.indexOf(fn);if(i>-1)q.splice(i,1)};",
    ' t.send=function(d){if(!isOpen)return;try{post("ws-send",{id:id,data:d})}catch(e){}};',
    ' t.close=function(code,reason){if(!isOpen)return;isOpen=false;wsock.delete(id);',
    '  post("ws-close",{id:id,code:code,reason:reason});',
    "  setTimeout(function(){fire(\"close\",{type:\"close\",code:code||1005,reason:reason||\"\",wasClean:true})},0);};",
    " t.__ev=function(r){",
    '  if(r.ev==="open"){isOpen=true;if(r.protocol)t.protocol=r.protocol;fire("open",{type:"open"})}',
    '  else if(r.ev==="message"){var data=r.data;var evd={type:"message",isTrusted:true,data:data};',
    '   if(!(typeof data==="string")&&t.binaryType==="blob")evd.data=new Blob([data instanceof Uint8Array?data:new Uint8Array(0)]);',
    '   fire("message",evd)}',
    '  else if(r.ev==="close"){isOpen=false;wsock.delete(id);fire("close",{type:"close",code:r.code||1005,reason:r.reason||"",wasClean:true})}',
    '  else if(r.ev==="error"){fire("error",{type:"error",message:"flash websocket error"})}',
    " };",
    ' post("ws-open",{id:id,url:abs2,protocols:typeof protos==="string"?[protos]:Array.isArray(protos)?protos:[]});',
    "};",
    "window.WebSocket.CONNECTING=0;window.WebSocket.OPEN=1;window.WebSocket.CLOSING=2;window.WebSocket.CLOSED=3;",

    /* EventSource over a streaming tunneled fetch */
    "var essg=new Map();",
    "window.EventSource=function(u){",
    " var t=this;var evs={};var id=mid();essg.set(id,t);",
    " t.url=String(u);t.readyState=0;t.withCredentials=false;",
    " t.onopen=null;t.onmessage=null;t.onerror=null;",
    " function fire(n,d){",
    "  if(typeof t[\"on\"+n]===\"function\")setTimeout(function(){try{t[\"on\"+n](d)}catch(e){}},0);",
    "  (evs[n]||[]).forEach(function(fn){setTimeout(function(){try{fn(d)}catch(e){}},0)});",
    " }",
    " t.addEventListener=function(n,fn){(evs[n]||(evs[n]=[])).push(fn)};",
    ' t.close=function(){t.readyState=2;essg.delete(id);post("sse-close",{id:id})};',
    " t.__ev=function(r){",
    '  if(r.ev==="open"){t.readyState=1;fire("open",{type:"open"})}',
    '  else if(r.ev==="msg"){var evt=(r.event||"message");var d={type:"message",data:r.data,event:evt,origin:abs(t.url),lastEventId:""};',
    '   if(evt==="message")fire("message",d);else fire(evt,d)}',
    '  else if(r.ev==="error"){t.readyState=2;fire("error",{type:"error"})}',
    " };",
    ' setTimeout(function(){post("sse-open",{id:id,url:abs(t.url)})},0);',
    "};",
    "window.EventSource.CONNECTING=0;window.EventSource.OPEN=1;window.EventSource.CLOSED=2;",

    /* enrichment application: id → element via data-flash-fid */
    'function furl(bytes,mime){try{return URL.createObjectURL(new Blob([bytes],{type:mime||"application/octet-stream"}))}catch(e){return ""}}',
    "function runScript(el,type,text){",
    " try{",
    '  var s=document.createElement("script");',
    '  if(/^module$/i.test(type||""))s.setAttribute("type","module");',
    "  s.textContent=text;document.head.appendChild(s);",
    " }catch(e){}}",
    "function applyEnrich(it){",
    " var el=null;",
    " try{",
    '  el=document.querySelector(\'[data-flash-fid="\'+String(it.id).replace(/"/g,"")+\'"]\');',
    "  if(!el)return;",
    '  el.removeAttribute("data-flash-pending");',
    "  if(it.ok===false){el.__bad=(el.__bad||0)+1;return;}",
    '  if(it.as==="inlinescript"){',
    '   var src=it.text||el.getAttribute("data-flash-inline")||"";',
    '   el.removeAttribute("data-flash-inline");',
    "   runScript(el,el.getAttribute(\"data-flash-type\"),src);",
    "  }",
    '  else if(it.as==="script"){',
    '   el.removeAttribute("data-flash-src");',
    "   runScript(el,el.getAttribute(\"type\"),it.text||\"\");",
    "  }",
    '  else if(it.as==="css"){',
    '   el.removeAttribute("data-flash-href");',
    '   var st=document.createElement("style");',
    "   st.textContent=it.text||\"\";",
    "   if(el.parentNode)el.parentNode.replaceChild(st,el);",
    "  }",
    '  else if(it.as==="asset"){',
    "   var b=furl(it.bytes instanceof Uint8Array?it.bytes:new Uint8Array(0),it.mime||\"\");",
    '   if(b){var at=el.tagName.toLowerCase()==="object"?"data":"src";el.removeAttribute(at);el.setAttribute(at,b);',
    '   if(el.tagName==="VIDEO"||el.tagName==="AUDIO")try{el.load()}catch(e){}}}',
    '  else if(it.as==="iframe"){',
    '   el.removeAttribute("src");',
    "   el.srcdoc=it.doc||\"\";",
    "  }",
    " }catch(err){try{el&&(el.__bad=((el.__bad||0)+1))}catch(x){}}}",
    "sweepSoon();",
    "setTimeout(meta,0);",
    "document.addEventListener(\"DOMContentLoaded\",meta);",
    "})();",
  ].join("\n");
}

/* ─────────────────────────── enrichment ───────────────────────────── */

async function handleEnrich(frameId, items, referer) {
  const jobs = (items || []).map(async (item) => {
    const out = { id: item.id, as: item.as, url: item.url, ok: true };
    try {
      if (item.as === "inlinescript") return out; // nothing to fetch; text already on the element
      const url = String(item.url || "");
      if (!/^https?:/i.test(url)) throw new Error("unsupported enrich url: " + url);
      if (item.as === "script") {
        const r = await Flash.request(url, { kind: "script", referer });
        if (!r.ok) throw new Error("status " + r.status);
        out.text = decodeBody(r.body, r.headers["content-type"]);
      } else if (item.as === "css") {
        const r = await fetchCssInlined(url, referer);
        if (!r.ok) throw new Error(r.error || "css fetch failed");
        out.text = r.text;
      } else if (item.as === "asset") {
        const r = await Flash.request(url, { kind: "asset", referer });
        if (!r.ok) throw new Error("status " + r.status);
        out.bytes = r.body;
        out.mime = (r.headers["content-type"] || "").split(";")[0];
      } else if (item.as === "iframe") {
        const r = await Flash.request(url, { kind: "iframe", referer });
        if (!r.ok) throw new Error("status " + r.status);
        out.doc = rewritePage(decodeBody(r.body, r.headers["content-type"]), url, frameId);
      } else {
        throw new Error("unknown enrich kind " + item.as);
      }
    } catch (e) {
      out.ok = false;
      out.error = String((e && e.message) || e);
    }
    return out;
  });
  return Promise.all(jobs);
}

/* ─────────────────────────── document helpers ─────────────────────── */

function startingDoc() {
  return '<!DOCTYPE html><html><body style="margin:0;height:100vh;display:grid;place-items:center;background:#0d0f12;color:#8b919c;font:13.5px \'Space Grotesk\',system-ui,sans-serif">ready</body></html>';
}

function classify(ctype, body) {
  const ct = stripType(ctype);
  if (/text\/html|application\/xhtml/.test(ct)) return "html";
  if (!ct) {
    const head = new TextDecoder("utf-8", { fatal: false }).decode(body.subarray(0, 512)).trimStart();
    if (head.startsWith("<") || /^\s*<\?xml/i.test(head)) return "html";
    if (head.startsWith("{") || head.startsWith("[")) return "text";
    return "html"; // most navigations without a CT header are HTML
  }
  if (ct.startsWith("image/")) return "image";
  if (ct.startsWith("video/") || ct === "application/mp4") return "video";
  if (ct.startsWith("audio/")) return "audio";
  if (ct === "application/pdf") return "pdf";
  if (ct.startsWith("text/") || ct === "application/json" || ct.startsWith("application/xml")) return "text";
  return "download";
}

/* Non-HTML documents get a small viewer shell that hydrates from bytes the
 * parent has already fetched (base64 → blob URL created inside the sandbox). */
function mediaShell(kind, url, bytes, mime, text) {
  const mimeOut = esc((mime || "application/octet-stream").split(";")[0]);
  const u8 = bytes instanceof Uint8Array ? bytes : new Uint8Array(0);
  const hasBytes = u8.length > 0;
  const hydrate = hasBytes
    ? "<script>(function(){var b=" + JSON.stringify(bytesToBase64(u8)) + ";" +
      "var bin=atob(b);var u8=new Uint8Array(bin.length);for(var i=0;i<bin.length;i++)u8[i]=bin.charCodeAt(i);" +
      "var u=URL.createObjectURL(new Blob([u8],{type:" + JSON.stringify(mimeOut) + "}));" +
      "var img=document.querySelector(\"img.flash-media\");if(img)img.src=u;" +
      'var v=document.querySelector("video.flash-video");if(v)v.src=u;' +
      'var a=document.querySelector("audio.flash-audio");if(a)a.src=u;' +
      'var e=document.querySelector("embed.flash-embed");if(e)e.src=u;' +
      'var d=document.querySelector("a.flash-dl");if(d)d.href=u;' +
      "})();</script>"
    : "";
  let body = "";
  if (kind === "image") {
    body = '<img class="flash-media" alt="" style="max-width:100vw;max-height:100vh;display:block;margin:auto">';
  } else if (kind === "video") {
    body = '<video class="flash-video" controls autoplay playsinline style="max-width:100vw;max-height:100vh;display:block;margin:auto"></video>';
  } else if (kind === "audio") {
    body = '<div style="min-height:100vh;display:grid;place-items:center;background:#0d0f12"><div style="display:grid;gap:16px;justify-items:center"><div style="color:#e8eaee;font:14px \'Space Grotesk\',sans-serif">Audio</div><audio class="flash-audio" controls autoplay style="min-width:340px"></audio></div></div>';
  } else if (kind === "pdf") {
    body = '<embed class="flash-embed" type="application/pdf" style="width:100vw;height:100vh;border:0">';
  } else if (kind === "text") {
    body = '<pre style="margin:0;padding:24px;white-space:pre-wrap;word-break:break-word;font:12.5px/1.65 \'JetBrains Mono\',monospace;color:#cdd2db">' + esc(text || "") + "</pre>";
  } else {
    body = '<div style="min-height:100vh;display:grid;place-items:center;background:#0d0f12;color:#cdd2db;font:14px \'Space Grotesk\',system-ui,sans-serif"><div style="display:grid;gap:16px;justify-items:center"><div style="color:#8b919c">This file type has no built-in preview</div><a class="flash-dl" download href="#" style="display:inline-block;padding:12px 26px;border-radius:12px;background:#5ec8f2;color:#04202c;font-weight:600;text-decoration:none">Save file</a></div></div>';
  }
  return "<!DOCTYPE html><html><head><meta charset=\"utf-8\"><title>" + esc(url) + "</title>"
    + "<style>html,body{margin:0;background:#0d0f12}</style></head><body>"
    + body + hydrate + "</body></html>";
}

/* Bot-check pages ("Just a moment…", turnstile, etc.) are served as HTML
 * but can never pass inside a sandboxed curl frame — hosts like Blooket
 * block non-browser visitors outright. Detect and swap in a friendly
 * shell with a real-browser escape hatch. */
function isChallengePage(text) {
  const head = String(text).slice(0, 4096);
  return /<title>\s*.{0,10}?(just a moment|attention required|please wait|checking your browser)|cf[-_]chl|challenge-platform|turnstile|__cf|cf-browser-verification|verify (?:that )?you.{0,4}(?:human|real)|px-captcha|enable javascript and cookies|browser verification/i.test(head);
}

/* Overlay shown while challenge rounds refetch in the background — the
 * checker page underneath is usually a black void, so say what's going on. */
function cfWaitBadge(html, url, round) {
  let host = url;
  try { host = new URL(url).host || url; } catch (e) {}
  const badge = '<div id="flash-cfwait" style="position:fixed;left:50%;bottom:22px;transform:translateX(-50%);z-index:2147483647;background:rgba(13,15,18,.93);color:#d7dbe2;font:13.5px/1.4 system-ui,sans-serif;padding:10px 18px;border:1px solid rgba(255,255,255,.14);border-radius:12px;box-shadow:0 6px 24px rgba(0,0,0,.45);display:flex;gap:10px;align-items:center;white-space:nowrap">'
    + '<span style="width:14px;height:14px;flex:none;border:2px solid #5ec8f2;border-top-color:transparent;border-radius:50%;display:inline-block;animation:flash-cf-rot 1s linear infinite"></span>'
    + "Verifying with <b style=\u0022color:#e8eaee\u0022>" + esc(host) + "</b>&nbsp;— attempt " + round + " of 3…"
    + '<style>@keyframes flash-cf-rot{to{transform:rotate(360deg)}}</style>'
    + "</div>";
  if (/<\/body>/i.test(html)) return html.replace(/<\/body>/i, badge + "</body>");
  return html + badge;
}

function shellChallenge(url, frame) {
  let host = url;
  let panelUrl = url;
  try { host = new URL(url).host || url; } catch (e) {}
  try { panelUrl = new URL(url).origin + new URL(url).pathname + (new URL(url).search || ""); } catch (e) {}
  const safeUrl = esc(panelUrl);
    return '<!DOCTYPE html><html><head><meta charset="utf-8"><title>Human check — ' + esc(host) + '</title><link rel="icon" href="data:,"></head>'
    + "<style>html,body{margin:0;background:#0d0f12;color:#cdd2db;font:14px/1.6 'Space Grotesk',system-ui,sans-serif}"
    + "main{max-width:560px;margin:0 auto;padding:48px 24px}"
    + ".eb{display:inline-block;font:600 11px 'JetBrains Mono',monospace;letter-spacing:.08em;color:#f4b57a;background:#f4b57a14;border:1px solid #f4b57a44;border-radius:999px;padding:4px 12px;margin-bottom:16px}"
    + "b{font-size:22px;font-weight:600;letter-spacing:-.4px;color:#e8eaee;display:block;margin-bottom:8px}"
    + "p{margin:6px 0;white-space:pre-wrap}code{font:11.5px 'JetBrains Mono',monospace;background:#161a20;border:1px solid #232831;border-radius:8px;padding:3px 8px;color:#8b919c;word-break:break-all}"
    + "small{color:#8b919c}button{margin:20px 14px 0 0;padding:11px 24px;border:0;border-radius:10px;background:#f4b57a;color:#2f1b04;font:600 14px 'Space Grotesk',sans-serif;cursor:pointer}"
    + ".ghost{background:#161a20;color:#cdd2db;border:1px solid #232831}"
    + "</style></head><body><main>"
    + '<div class="eb">human check</div>'
    + "<b>" + esc(host) + " runs a browser verifier</b>"
    + "<p>This site puts a Cloudflare-style robot check in front of the page. It only passes for fully verified browsers, and it can't run inside a sandboxed, cookie-less frame — so the tunnel gets a \"Just a moment…\" page instead of the real site.</p>"
    + "<p><small>Requested: <code>" + safeUrl + "</code></small></p>"
    + '<p><small>relay <code>' + esc(Flash.relay || "auto") + "</code></small></p>"
    + '<button id="fbypass">Open in your real browser ↗</button>'
    + '<button id="frel" class="ghost">Try through the tunnel again</button>'
    + '<button id="frrot" class="ghost">Try a different route</button>'
    + "<p><small>Opening it that way leaves the playground — the page loads directly with normal browser rules, cookies, and history.</small></p>"
    + "<script>(function(){\"use strict\";"
    + "var TAB=" + JSON.stringify(frame ? frame.id : 0) + ",U=" + JSON.stringify(panelUrl) + ";"
    + 'try{document.getElementById("fbypass").addEventListener("click",function(){try{parent.postMessage({__flash:1,tab:TAB,type:"openExternal",data:{url:U}},\'*\')}catch(e){}});}catch(e){}'
    + 'try{document.getElementById("frel").addEventListener("click",function(){try{parent.postMessage({__flash:1,tab:TAB,type:"reload",data:{}},\'*\')}catch(e){}});}catch(e){}'
    + 'try{document.getElementById("frrot").addEventListener("click",function(){try{parent.postMessage({__flash:1,tab:TAB,type:"reloadRotate",data:{}},\'*\')}catch(e){}});}catch(e){}'
    + "})();</" + "script>"
    + "</main></body></html>";
}

/* Navigation failure shell (in-page, with a Reload wired straight to the
 * frame via postMessage — no runtime needed). */
function shellError(url, err, frame) {
  let host = url;
  try { host = new URL(url).host || url; } catch (e) {}
  const detail = String((err && err.message) || err);
  const isTransport = /timed out|tunnel|relay|wisp|websocket|libcurl|network/i.test(detail);
  return '<!DOCTYPE html><html><head><meta charset="utf-8"><title>Can\'t reach ' + esc(host) + '</title><link rel="icon" href="data:,"></head>'
    + "<style>html,body{margin:0;background:#0d0f12;color:#cdd2db;font:14px/1.6 'Space Grotesk',system-ui,sans-serif}"
    + "main{max-width:560px;margin:0 auto;padding:48px 24px}"
    + ".eb{display:inline-block;font:600 11px 'JetBrains Mono',monospace;letter-spacing:.08em;color:#f4707a;background:#f4707a14;border:1px solid #f4707a44;border-radius:999px;padding:4px 12px;margin-bottom:16px}"
    + "b{font-size:22px;font-weight:600;letter-spacing:-.4px;color:#e8eaee;display:block;margin-bottom:8px}"
    + "p{margin:6px 0}code{font:11.5px 'JetBrains Mono',monospace;background:#161a20;border:1px solid #232831;border-radius:8px;padding:3px 8px;color:#8b919c;word-break:break-all}"
    + "small{color:#8b919c}button{margin-top:22px;padding:10px 22px;border:0;border-radius:10px;background:#5ec8f2;color:#04202c;font:600 14px 'Space Grotesk',sans-serif;cursor:pointer}"
    + "</style></head><body><main>"
    + '<div class="eb">connection failed</div>'
    + "<b>Can't reach " + esc(host) + "</b>"
    + "<p>" + esc(isTransport ? "The tunnel relay isn't answering right now." : "This site returned an unexpected response.") + "</p>"
    + "<p><code>" + esc(detail) + "</code></p>"
    + '<p><small>relay <code>' + esc(Flash.relay || "auto") + "</code></small></p>"
    + "<button id=\"frel\">Try again</button>"
    + "<script>(function(){\"use strict\";"
    + "var TAB=" + JSON.stringify(frame ? frame.id : 0) + ";"
    + 'document.getElementById("frel").addEventListener("click",function(){try{parent.postMessage({__flash:1,tab:TAB,type:"reload",data:{}},\'*\')}catch(e){}});'
    + "})();</" + "script>"
    + "</main></body></html>";
}

/* flash:// internal pages (no network). Rendered through the same runtime
 * so anchors/forms/routing behave identically to real pages. */
function newtabDoc() {
  return '<html><head><meta charset="utf-8"><title>New tab</title><link rel="icon" href="data:,"></head>'
    + '<body style="margin:0;min-height:100vh;display:grid;place-items:center;align-content:center;gap:26px;background:#0d0f12;font:14px/1.5 \'Space Grotesk\',system-ui,sans-serif;color:#cdd2db;text-align:center">'
    + "<div><div style=\"font-size:52px;letter-spacing:-3px;font-weight:700;color:#5ec8f2\">Flash</div>"
    + '<div style="color:#8b919c;font-size:13.5px">fully client-side · libcurl over WISP · zero servers</div></div>'
    + '<form action="flash://search" method="get" style="width:min(560px,84vw)">'
    + '<input name="q" placeholder="Search or type an address" style="width:100%;box-sizing:border-box;height:54px;border:1px solid #232831;border-radius:27px;background:#161a20;color:#e8eaee;font:500 16px \'Space Grotesk\',sans-serif;padding:0 22px;outline:none;text-align:center">'
    + "</form>"
    + '<div style="display:flex;gap:10px;flex-wrap:wrap;justify-content:center;max-width:640px">'
    + ["wikipedia.org", "example.com", "github.com", "developer.mozilla.org", "arxiv.org"]
      .map((h) => '<a href="https://' + esc(h) + '" style="display:flex;align-items:center;gap:8px;padding:9px 16px;border:1px solid #232831;border-radius:12px;background:#161a20;color:#8b919c;text-decoration:none;font-size:13.5px">&#10022; ' + esc(h) + "</a>")
      .join("")
    + "</div></body></html>";
}

function aboutDoc() {
  let lv = "unknown";
  try { lv = String(Flash._lc && Flash._lc.version && Flash._lc.version.lib ? Flash._lc.version.lib : "unknown"); } catch (e) {}
  const row = (k, v) => '<div style="display:flex;justify-content:space-between;gap:14px;padding:10px 0;border-bottom:1px solid #232831;font-size:13.5px"><span style="color:#8b919c">' + k + '</span><span style="font-family:\'JetBrains Mono\',monospace;font-size:12px;color:#e8eaee;word-break:break-all;text-align:right">' + esc(v) + "</span></div>";
  return '<html><head><meta charset="utf-8"><title>About Flash</title></head>'
    + '<body style="margin:0;min-height:100vh;display:grid;place-items:center;background:#0d0f12;font:14px/1.6 \'Space Grotesk\',system-ui,sans-serif;color:#cdd2db">'
    + '<div style="max-width:560px;padding:32px;box-sizing:border-box;width:100%">'
    + '<div style="font-size:40px;letter-spacing:-3px;font-weight:700;color:#5ec8f2;margin-bottom:4px">Flash</div>'
    + '<div style="color:#8b919c;margin-bottom:22px">Scramjet-style client-side engine — everything happens in your browser.</div>'
    + '<div style="border:1px solid #232831;border-radius:14px;background:#12151a;padding:6px 20px">'
    + row("Version", FLASH_VERSION)
    + row("Engine", "libcurl.js · " + lv)
    + row("Relay", Flash.relay || "auto")
    + row("Transport", "WISP — multiplexed TCP over WebSocket")
    + "</div>"
    + '<p style="color:#8b919c;font-size:13px;margin-top:18px">Pages are rewritten in-browser and executed inside sandboxed blob frames; every subresource is fetched through the WASM tunnel. TLS ends in your browser — relays never see plaintext.</p>'
    + "</div></body></html>";
}

function historyDoc(frame) {
  const rows = Flash.visited.slice().reverse().slice(0, 60).map((v) => {
    let host = v.url;
    try { host = new URL(v.url).host || v.url; } catch (e) {}
    const dt = new Date(v.t);
    return '<a href="#" data-url="' + esc(v.url) + '" style="display:flex;justify-content:space-between;gap:14px;padding:11px 0;border-bottom:1px solid #232831;color:#cdd2db;text-decoration:none;font-size:13.5px"><span>' + esc(host) + '</span><span style="color:#8b919c;font-family:\'JetBrains Mono\',monospace;font-size:11px">' + dt.toLocaleTimeString() + "</span></a>";
  }).join("");
  const tabId = frame ? frame.id : 0;
  return '<html><head><meta charset="utf-8"><title>History</title></head>'
    + '<body style="margin:0;min-height:100vh;background:#0d0f12;font:14px \'Space Grotesk\',system-ui,sans-serif;color:#e8eaee">'
    + '<div style="max-width:700px;margin:0 auto;padding:34px 22px;box-sizing:border-box">'
    + '<div style="font-size:22px;letter-spacing:-.4px;font-weight:600">History</div>'
    + '<p style="color:#8b919c;margin:6px 0 22px">Recently opened pages — kept in memory for this tab session only.</p>'
    + "<div>" + (rows || '<div style="color:#8b919c;padding:18px 0">Nothing yet.</div>') + "</div>"
    + "</div>"
    + "<script>(function(){\"use strict\";"
    + "var TAB=" + JSON.stringify(tabId) + ";"
    + 'document.addEventListener("click",function(e){var a=e.target&&e.target.closest?e.target.closest("a[data-url]"):null;if(a&&a.getAttribute("data-url")){e.preventDefault();e.stopPropagation();parent.postMessage({__flash:1,tab:TAB,type:"navigate",data:{url:a.getAttribute("data-url")}},"*")}},true);'
    + "})();</" + "script></body></html>";
}

/* Internal pages get the same runtime as remote ones (form submit
 * interception, link capture, meta reporting) — but none of the remote-page
 * rewriting. The runtime script must land before any page-owned script. */
function injectInternalDoc(docHtml, baseUrl, tabId) {
  try {
    const doc = new DOMParser().parseFromString(docHtml, "text/html");
    const rt = doc.createElement("script");
    rt.textContent = buildRuntime({ baseUrl, tabId: tabId || 0 });
    doc.documentElement.insertBefore(rt, doc.documentElement.firstChild);
    const fav = doc.createElement("link");
    fav.setAttribute("rel", "icon");
    fav.setAttribute("href", "data:,");
    (doc.head || doc.documentElement).appendChild(fav);
    return "<!DOCTYPE html>\n" + doc.documentElement.outerHTML;
  } catch (e) { return docHtml; }
}

function internalDoc(target, frame) {
  let name = "";
  let query = "";
  try {
    const rest = target.replace(/^flash:\/+/i, "");
    const qi = rest.indexOf("?");
    name = (qi === -1 ? rest : rest.slice(0, qi)).toLowerCase();
    query = qi === -1 ? "" : rest.slice(qi + 1);
  } catch (e) {}

  if (name === "about") return aboutDoc();
  if (name === "history") return historyDoc(frame);
  if (name === "search") {
    const q = new URLSearchParams(query).get("q") || "";
    const engineUrl = Flash.resolveInput(q) || Flash.config.searchEngineUrl.replace("%s", encodeURIComponent(q));
    // Not a real redirect — emit a navigate from the fresh page's script.
    const tabId = frame ? frame.id : 0;
    return '<!DOCTYPE html><html><head><meta charset="utf-8"><title>Searching…</title></head><body>'
      + "<script>(function(){\"use strict\";var TAB=" + JSON.stringify(tabId) + ";"
      + 'try{parent.postMessage({__flash:1,tab:TAB,type:"navigate",data:{url:' + JSON.stringify(engineUrl) + "}},\"*\")}catch(e){}})();</" + "script>"
      + "</body></html>";
  }
  return newtabDoc();
}

/* ─────────────────────────────── Frame ─────────────────────────────── */

class Frame {
  constructor(el, opts) {
    if (!el || !(el instanceof Element)) throw new TypeError("Flash.attach(element) — mount point must be an Element");
    opts = opts || {};
    this.id = opts.tabId || uid("TAB");
    this.el = el;
    this.urls = [];
    this.i = -1;
    this._title = "";
    this._fav = "";
    this._gate = 0;
    this._ev = new Map();
    this.dead = false;

    while (el.firstChild) el.removeChild(el.firstChild);
    if (getComputedStyle(el).position === "static") el.style.position = "relative";
    el.style.overflow = "hidden";
    const style = document.createElement("style");
    style.textContent = ".flash-frame{position:absolute;inset:0;width:100%;height:100%;border:0;background:#0d0f12;display:block}";
    el.appendChild(style);
    /* An iframe that is created (or re-srcdoc'd) while its host is
     * display:none keeps a permanently broken layout tree in Chromium —
     * the document parses and styles resolve, but nothing ever lays out
     * or paints. Creating/assigning only while the host is visible
     * sidesteps it entirely; pending docs are flushed on visibility. */
    this._pend = null;
    this._watch = 0;
    this.route = (e) => { if (!this.dead) this._route(e); };
    addEventListener("message", this.route);
    Flash.frames.set(this.id, this);
    this._syncFirst();
  }

  /* Visibility-aware iframe lifecycle (see note in constructor). */
  _visible() {
    try {
      const cs = getComputedStyle(this.el);
      if (cs.display === "none" || cs.visibility === "hidden" || +cs.opacity === 0) return false;
      const r = this.el.getBoundingClientRect();
      return r.width > 1 && r.height > 1;
    } catch (e) { return true; }
  }

  _killWatch() { if (this._watch) { cancelAnimationFrame(this._watch); this._watch = 0; } }

  _watchVisible() {
    this._killWatch();
    const tick = () => {
      if (this.dead) return;
      if (this._visible()) { this._watch = 0; this._flush(); return; }
      this._watch = requestAnimationFrame(tick);
    };
    this._watch = requestAnimationFrame(tick);
  }

  _createIframe() {
    this.iframe = document.createElement("iframe");
    this.iframe.className = "flash-frame";
    this.iframe.setAttribute("sandbox", "allow-scripts allow-forms allow-modals allow-popups allow-downloads");
    this.iframe.setAttribute("title", "Flash page");
    this.iframe.addEventListener("load", () => this._onLoad());
    this.el.appendChild(this.iframe);
  }

  /* Real srcdoc assignment — also arms escape detection for its load. */
  _set(html) {
    this._lastHtml = html;
    this._awaiting = true;
    this.iframe.srcdoc = html;
  }

  /* Pages can navigate the frame itself (location.href & friends), which
   * escapes the tunnel and typically dies on X-Frame-Options. A load we
   * did not initiate means exactly that: put the proxied doc back. */
  _onLoad() {
    if (this.dead) return;
    if (this._awaiting) { this._awaiting = false; return; }
    const now = Date.now();
    this._escapes = now - (this._lastEscape || 0) < 1500 ? (this._escapes || 0) + 1 : 1;
    this._lastEscape = now;
    if (this._escapes > 3 || !this._lastHtml) return;
    this._set(this._lastHtml);
    this.emit("escape", { url: this.url });
  }

  /* Assign an html doc, respecting host visibility. */
  _assign(html) {
    if (!this.iframe || !this._visible()) { this._pend = html; this._watchVisible(); return; }
    this._set(html);
  }

  _flush() {
    if (this.dead) return;
    if (!this.iframe && this._pend === null) this._pend = startingDoc();
    if (this.iframe && this._pend === null) return;
    if (!this.iframe) this._createIframe();
    const html = this._pend;
    this._pend = null;
    this._set(html);
  }

  _syncFirst() {
    if (this._visible()) { this._createIframe(); this._set(startingDoc()); }
    else { this._pend = startingDoc(); this._watchVisible(); }
  }

  on(ev, fn) {
    if (!this._ev.has(ev)) this._ev.set(ev, new Set());
    this._ev.get(ev).add(fn);
    return this;
  }
  off(ev, fn) { const s = this._ev.get(ev); if (s) s.delete(fn); return this; }
  emit(ev, data) {
    const s = this._ev.get(ev);
    if (s) for (const fn of Array.from(s)) { try { fn(data); } catch (e) { console.error("[flash:" + ev + "]", e); } }
  }

  get url() { return this.i >= 0 && this.i < this.urls.length ? this.urls[this.i] : ""; }
  get title() { return this._title || ""; }
  get favicon() { return this._fav || ""; }
  get consoleLog() { return this._consoleLog || []; }
  clearConsole() { if (this._consoleLog) this._consoleLog.length = 0; }

  /* DevTools eval: runs inside the guest page's sandbox context (the same
   * scope its scripts see). Resolves {ok, text, isError}. */
  eval(script) {
    return new Promise((resolve) => {
      if (this.dead || !this.iframe || !this.iframe.contentWindow) { resolve({ ok: false, isError: true, text: "frame is not live" }); return; }
      this._evals = this._evals || new Map();
      const rid = uid("EV");
      const to = setTimeout(() => {
        if (this._evals) this._evals.delete(rid);
        resolve({ ok: false, isError: true, timeout: true, text: "console timeout — the page did not reply (shell page without runtime?)" });
      }, 5000);
      this._evals.set(rid, (r) => { clearTimeout(to); resolve(r || { ok: false, isError: true, text: "no result" }); });
      this._postCtl({ kind: "eval", id: rid, script: String(script == null ? "undefined" : script) });
    });
  }
  get canBack() { return this.i > 0; }
  get canForward() { return this.i >= 0 && this.i < this.urls.length - 1; }
  get history() { return this.urls.slice(); }

  /* Navigation entry point. */
  goto(input, opts) {
    opts = opts || {};
    if (this.dead) return Promise.resolve(false);
    const resolved = Flash.resolveInput(input);
    if (!resolved) return Promise.resolve(false);
    if (this._cfWatch) { clearTimeout(this._cfWatch); this._cfWatch = null; }
    this._cfRounds = 0;
    const navigationEvent = !/^(flash:|about:)/i.test(resolved);
    if (opts.replace && this.i >= 0) this.urls[this.i] = resolved;
    else {
      this.urls.splice(this.i + 1);
      this.urls.push(resolved);
      this.i = this.urls.length - 1;
    }
    this.emit("urlchange", { url: resolved });
    if (navigationEvent) this.emit("navigate", { url: resolved });
    return this._render(navigationEvent ? opts : {});
  }
  /* Challenge self-resolution watcher: after loading the checker page,
   * give the widget/auto-solve up to 9s; if the title is still "Just a
   * moment…" refetch (rounds are capped back in _render). */
  _watchChallenge(round) {
    if (this._cfWatch) clearTimeout(this._cfWatch);
    const roundGate = this._gate;
    this._cfWatch = setTimeout(() => {
      this._cfWatch = null;
      if (this.dead || this._gate !== roundGate || round !== this._cfRounds) return;
      if (/just a moment|attention required|please wait|checking your browser/i.test(this._title || "")) {
        const u = this.url;
        if (u && /^https?:/i.test(u)) this._render({});
      } else {
        this._cfRounds = 0;
      }
    }, 9000);
  }

  back() {
    if (!this.canBack) return Promise.resolve(false);
    this.i--;
    const u = this.url;
    this.emit("urlchange", { url: u });
    if (!/^(flash:|about:)/i.test(u)) this.emit("navigate", { url: u });
    return this._render({});
  }
  forward() {
    if (!this.canForward) return Promise.resolve(false);
    this.i++;
    const u = this.url;
    this.emit("urlchange", { url: u });
    if (!/^(flash:|about:)/i.test(u)) this.emit("navigate", { url: u });
    return this._render({});
  }
  reload() {
    const u = this.url;
    if (!u) return Promise.resolve(false);
    this.emit("urlchange", { url: u });
    return this._render({});
  }
  destroy() {
    this.dead = true;
    if (this._cfWatch) { clearTimeout(this._cfWatch); this._cfWatch = null; }
    this._killWatch();
    removeEventListener("message", this.route);
    Flash.frames.delete(this.id);
    while (this.el.firstChild) this.el.removeChild(this.el.firstChild);
    this._ev.clear();
    this.iframe = null;
    this.el.style.overflow = "";
  }

  /* Rendering: internal pages are local; everything else fetches through
   * libcurl, sniffs, rewrites, and injects the sandbox runtime. */
  async _render(reqOpts) {
    const gate = ++this._gate;
    const target = this.url;
    const isInternal = /^(flash:|about:blank)/i.test(target);

    this._title = "";
    this.emit("progress", { stage: "start", url: target });

    try {
      let html;
      if (isInternal) {
        html = injectInternalDoc(internalDoc(target, this), target, this.id);
      } else {
        const prev = this.i > 0 && /^https?:/i.test(this.urls[this.i - 1]) ? this.urls[this.i - 1] : "";
        const resp = await Flash.request(target, {
          kind: "navigate",
          method: String((reqOpts && reqOpts.method) || "GET").toUpperCase(),
          body: (reqOpts && reqOpts.body) || null,
          headers: (reqOpts && reqOpts.headers) || null,
          referer: prev || undefined,
        });
        if (gate !== this._gate || this.dead) return false;

        const ctype = resp.headers["content-type"];
        const finalUrl = resp.url || target;
        if (finalUrl !== target && !/cf_chl|challenge-platform/i.test(finalUrl)) {
          // redirect landed; ignore challenge-token URLs (one-shot, would
          // poison retries — see junkPath in the runtime)
          this.urls[this.i] = finalUrl;
          this.emit("urlchange", { url: finalUrl });
        }

        const kind = classify(ctype, resp.body);
        if (kind === "html") {
          const text = decodeBody(resp.body, ctype);
          if (isChallengePage(text)) {
            /* Challenge passthrough: rewrite like any page so the checker's
             * own scripts run through our bridge. The turnstile widget is a
             * real browser widget, submit/reload self-navigations flow back
             * as navigates, and libcurl keeps cf_clearance in its cookie jar
             * while the relay keeps a single egress IP. After 3 rounds of
             * "still a checker", hand over to the friendly panel. */
            this._cfRounds = (this._cfRounds || 0) + 1;
            if (this._cfRounds > 3) {
              html = shellChallenge(finalUrl, this.id);
              this._cfRounds = 0;
              let chHost = finalUrl;
              try { chHost = new URL(finalUrl).host || finalUrl; } catch (e) {}
              this._title = "Human check — " + chHost;
              this.emit("titlechange", { url: this.url, title: this._title });
            } else {
              html = rewritePage(text, finalUrl, this.id);
              html = cfWaitBadge(html, finalUrl, this._cfRounds);
              this._watchChallenge(this._cfRounds);
            }
          } else {
            this._cfRounds = 0;
            html = rewritePage(text, finalUrl, this.id);
          }
        } else if (kind === "text") {
          const text = decodeBody(resp.body, ctype);
          html = mediaShell("text", finalUrl, null, null, text);
        } else {
          // image / video / audio / pdf / download → viewer hydrated from
          // the already-fetched bytes (small ones — a lean gap vs. the
          // streaming bridge, documented in README).
          html = mediaShell(kind === "download" ? "download" : kind, finalUrl, resp.body, ctype, null);
        }
      }
      if (gate !== this._gate || this.dead) return false;
      this._assign(html);

      Flash.visited.push({ url: target, t: Date.now(), fid: this.id });
      if (Flash.visited.length > 100) Flash.visited.splice(0, Flash.visited.length - 100);
      this.emit("progress", { stage: "done", url: target });
      this.emit("load", { url: this.url });
      return true;
    } catch (err) {
      if (gate !== this._gate || this.dead) return false;
      this._assign(shellError(target, err, this));
      this.emit("error", { url: target, error: err });
      this.emit("progress", { stage: "done", url: target });
      this.emit("load", { url: target, failed: true });
      return false;
    }
  }

  _postCtl(reply) {
    try {
      if (this.iframe && this.iframe.contentWindow) {
        this.iframe.contentWindow.postMessage({ __flashCtl: 1, tab: this.id, reply }, "*");
      }
    } catch (e) {}
  }

  /* All postMessage traffic between runtime and engine. direct = posted by
   * the tab's own runtime; nested = a srcdoc'd iframe page underneath (only
   * its explicit navigation requests matter — everything else is noise). */
  _route(e) {
    const d = e.data;
    if (!d || d.__flash !== 1 || d.tab !== this.id) return;
    const direct = !e.source || e.source === this.iframe.contentWindow;
    const t = d.type;
    const data = d.data || {};

    if (t === "navigate") {
      if (!data.url) return;
      const target = String(data.url);
      if (!/^(https?:|flash:)/i.test(target)) return;
      this.goto(target, { method: data.method, body: data.body, headers: data.headers });
      return;
    }
    if (!direct) return; // only navigation bubbles up from nested documents

    switch (t) {
      case "open":
        if (!data.url) break;
        const openUrl = String(data.url);
        if (/^(https?:|flash:)/i.test(openUrl)) {
          if (typeof global.__flashOpenNewTab === "function") global.__flashOpenNewTab(openUrl);
          else this.emit("open", { url: openUrl });
        }
        break;

      case "openExternal":
        // From internal shells (bot-check page etc.): open the URL with the
        // real browser, outside the tunnel. Never triggered by page content.
        if (!data.url) break;
        const extUrl = String(data.url);
        if (/^https?:/i.test(extUrl)) this.emit("openExternal", { url: extUrl });
        break;

      case "console": {
        const lv = String(data.level || "log");
        const cl = this._consoleLog || (this._consoleLog = []);
        if (lv === "__clear") { cl.length = 0; this.emit("console", { level: "__clear" }); break; }
        const tx = String(data.text || "");
        cl.push({ level: lv, text: tx, t: Date.now() });
        if (cl.length > 400) cl.splice(0, cl.length - 400);
        this.emit("console", { level: lv, text: tx });
        break;
      }

      case "evalresult": {
        const ep = this._evals && this._evals.get(String(data.rid));
        if (ep) {
          this._evals.delete(String(data.rid));
          const rl = { level: data.isError ? "error" : "result", text: String(data.text || ""), t: Date.now() };
          const bl = this._consoleLog || (this._consoleLog = []);
          bl.push(rl);
          if (bl.length > 400) bl.splice(0, bl.length - 400);
          this.emit("console", { level: rl.level, text: rl.text });
          ep({ ok: !!data.ok, text: String(data.text || ""), isError: !!data.isError });
        }
        break;
      }

      case "meta": {
        this._title = String(data.title || "").slice(0, 160);
        this.emit("titlechange", { url: this.url, title: this._title });
        const fav = data.fav;
        if (fav && /^https?:/i.test(fav)) {
          Flash.request(fav, { kind: "favicon", referer: this.url }).then((r) => {
            if (r.ok) {
              const mime = (r.headers["content-type"] || "image/x-icon").split(";")[0];
              this._fav = "data:" + mime + ";base64," + bytesToBase64(r.body);
              this.emit("favicon", { url: this.url, favicon: this._fav });
            }
          }).catch(() => {});
        }
        break;
      }

      case "vp":
        if (data.url) {
          this.urls = this.urls.slice(0, this.i + 1);
          this.urls.push(data.url);
          this.i = this.urls.length - 1;
          this.emit("urlchange", { url: data.url, spa: true });
        }
        break;

      case "vr":
        if (data.url && this.i >= 0) {
          this.urls[this.i] = data.url;
          this.emit("urlchange", { url: data.url, spa: true });
        }
        break;

      case "pop":
      case "reload":
        this.reload();
        break;

      case "reloadRotate":
        // Human-check retry on a different relay: CF scores per egress IP
        try { if (!Flash._bench) { Flash._relayIdx = (Flash._relayIdx + 1) % Flash.relays.length; ensureRelay(); notifyStatus(); } } catch (e) {}
        this.reload();
        break;

      case "fetch":
        this._fetchRoute(data);
        break;

      case "enrich":
        handleEnrich(this.id, data.items, this.url).then((items) => {
          this._postCtl({ kind: "enrich-res", items });
        }).catch(() => {
          this._postCtl({ kind: "enrich-res", items: (data.items || []).map((it) => ({ id: it.id, ok: false, error: "enrich failed" })) });
        });
        break;

      case "ws-open": {
        try {
          if (!Flash._lc) throw new Error("engine not ready");
          const W = new Flash._lc.WebSocket(data.url, data.protocols || []);
          W.onopen = () => this._postCtl({ kind: "ws", id: data.id, ev: "open", protocol: W.protocol || "" });
          W.onmessage = (ev2) => {
            let payload = ev2 && ev2.data;
            if (payload instanceof ArrayBuffer) payload = new Uint8Array(payload);
            else if (payload instanceof Blob) {
              payload.arrayBuffer().then((ab) => this._postCtl({ kind: "ws", id: data.id, ev: "message", data: new Uint8Array(ab) })).catch(() => {});
              return;
            }
            this._postCtl({ kind: "ws", id: data.id, ev: "message", data: payload });
          };
          W.onclose = (ev2) => this._postCtl({ kind: "ws", id: data.id, ev: "close", code: ev2 && ev2.code, reason: ev2 && ev2.reason });
          W.onerror = () => this._postCtl({ kind: "ws", id: data.id, ev: "error" });
          Flash._wsRegistry.set(data.id, W);
        } catch (err) {
          this._postCtl({ kind: "ws", id: data.id, ev: "error" });
        }
        break;
      }

      case "ws-send": {
        const W = Flash._wsRegistry.get(data.id);
        if (W) {
          try { W.send(data.data); } catch (err) {}
        }
        break;
      }

      case "ws-close": {
        const W = Flash._wsRegistry.get(data.id);
        if (W) {
          try { W.close(data.code, data.reason); } catch (err) {}
          Flash._wsRegistry.delete(data.id);
        }
        break;
      }

      case "sse-open":
        if (/^https?:/i.test(String(data.url))) this._sseStream(data.id, String(data.url));
        break;

      case "sse-close": {
        const ac = Flash._sseRegistry.get(data.id);
        if (ac) {
          try { ac.abort(); } catch (err) {}
          Flash._sseRegistry.delete(data.id);
        }
        break;
      }

      default:
        break;
    }
  }

  /* runtime fetch bridge → one Flash.request → reply into the sandbox */
  _fetchRoute(data) {
    const id = data.id;
    const target = String(data.url || "");
    if (!/^https?:/i.test(target)) return;
    let headers;
    try {
      headers = new Map();
      for (const h of data.headers || []) {
        if (Array.isArray(h) && h[0] != null) {
          const lk = String(h[0]).toLowerCase();
          const v = String(h[1] == null ? "" : h[1]);
          if (/content-type/i.test(lk) && !v) continue;
          headers.set(String(h[0]), v);
        }
      }
      let hasReferer = false;
      for (const k of headers.keys()) if (/referer/i.test(k)) hasReferer = true;
      if (!hasReferer && /^https?:/i.test(this.url)) headers.set("Referer", this.url);
    } catch (e) {
      headers = null;
    }

    const method = String(data.method || "GET").toUpperCase();
    const send = (r) => {
      if (r) {
        this._postCtl({
          kind: "fetch-res",
          id,
          status: r.status,
          statusText: STATUS_TEXT[r.status] || "",
          headers: Object.entries(r.headers),
          headersPlain: r.headers,
          bytes: r.body,
          url: r.url,
          mime: (r.headers["content-type"] || "").split(";")[0],
        });
      } else {
        this._postCtl({ kind: "fetch-res", id, err: "empty" });
      }
    };
    const fail = (err) => this._postCtl({ kind: "fetch-res", id, err: String((err && err.message) || err) });

    Flash.request(target, {
      kind: "runtime-fetch",
      method,
      body: data.body == null ? null : data.body,
      headers,
      referer: this.url,
    }).then((r) => send(r)).catch((err) => {
      if (err && err.transport) fail(err);
      else {
        // Surface 4xx/5xx as fetch-res with the status, not as rejections —
        // pages expect the Response API, not exceptions, for those.
        this._postCtl({ kind: "fetch-res", id, err: "transport" });
      }
    });
  }

  /* SSE over streaming fetch (chunks → SSE event envelopes in runtime). */
  async _sseStream(id, url) {
    Flash._sseRegistry = Flash._sseRegistry || new Map();
    const ac = new AbortController();
    Flash._sseRegistry.set(id, ac);
    try {
      await Flash.init();
      const resp = await Flash._session.fetch(url, { redirect: "follow" });
      this._postCtl({ kind: "sse", id, ev: "open" });
      const dec = new TextDecoder("utf-8", { fatal: false });
      let buf = "";
      let reader = null;
      try { if (resp.body && typeof resp.body.getReader === "function") reader = resp.body.getReader(); } catch (e) {}
      while (!ac.signal.aborted) {
        let done = true, value = null;
        if (reader) {
          const chunk = await reader.read();
          done = chunk.done;
          value = chunk.value;
        } else {
          // No streaming support on this build: drain the whole body.
          const ab = await resp.arrayBuffer();
          value = new Uint8Array(ab);
          done = true;
        }
        if (done || !value) {
          this._postCtl({ kind: "sse", id, ev: "error" });
          break;
        }
        buf += dec.decode(value, { stream: true });
        const events = buf.split("\n\n");
        buf = events.pop() || "";
        for (const chunk of events) {
          let eventName = "message";
          const dataLines = [];
          for (const line of chunk.split(/\r?\n/)) {
            if (line.startsWith("event:")) eventName = line.slice(6).trim();
            else if (line.startsWith("data:")) dataLines.push(line.slice(5).replace(/^ /, ""));
          }
          if (dataLines.length) {
            this._postCtl({ kind: "sse", id, ev: "msg", event: eventName, data: dataLines.join("\n") });
          }
        }
      }
      this._postCtl({ kind: "sse", id, ev: "error" });
    } catch (err) {
      this._postCtl({ kind: "sse", id, ev: "error" });
    } finally {
      Flash._sseRegistry.delete(id);
    }
  }
}

/* ───────────────────────────── exports ───────────────────────────── */

Flash.Frame = Frame;
Flash.attach = function (el, opts) { return new Frame(el, opts); };
Flash.isReady = () => !!Flash.readyFlag;

global.Flash = Flash;
})(typeof window !== "undefined" ? window : (typeof self !== "undefined" ? self : globalThis));
