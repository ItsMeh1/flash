# FlashNext

A **Scramjet-style, 100% client-side** web engine built with a fully static
build of [libcurl.js](https://github.com/ading2210/libcurl.js) — **no
self-hosted server anywhere**. Everything here is static files; the whole
folder works straight from `file://`, GitHub Pages, or any dumb host.

```
index.html            — browser UI (tabs, omnibox, request log)
js/flash.js           — FlashNext engine: transport + page rewriting + runtime
vendor/libcurl_full.js — static libcurl.js (libcurl → WASM, WASM inlined)
legacy/               — archived single-file snapshots of the old build
```

## How it works

1. Every page load is fetched by **libcurl running as WASM inside your
   browser** — TLS terminates in-browser while the raw TCP packets ride a
   single WebSocket to a public [WISP](https://github.com/MercuryWorkshop/wisp-protocol)
   relay (Mercury Workshop & friends run those — you host nothing, and the
   relay never sees plaintext).
2. The HTML is rewritten in-browser: URLs absolutized, scripts/stylesheets
   stashed, CSP & refresh escapes stripped.
3. The rewritten document loads into a **sandboxed blob iframe** with an
   injected runtime that bridges clicks, forms, location, history, `fetch`,
   `XMLHttpRequest`, `WebSocket`, `EventSource` and all subresource loads
   back over postMessage — everything crosses the tunnel, nothing leaks.

## The public API (Scramjet-style)

```html
<script src="vendor/libcurl_full.js"></script>
<script src="js/flash.js"></script>
<div id="viewport"></div>
<script>
  const frame = Flash.attach(document.querySelector("#viewport")); // div → working page
  await frame.goto("https://example.com");

  frame.reload();
  frame.back();
  frame.forward();

  frame.url;       // current URL
  frame.title;     // page title
  frame.favicon;   // data: URL of the favicon
  frame.history;   // URL stack for this div
  frame.consoleLog // buffered console output from the guest page
  await frame.eval("1+1")  // run JS inside the page's own sandbox context
                           // → {ok, text, isError} (5s guard for shell pages)

  frame.on("navigate",    ({url}) => console.log("going to", url));
  frame.on("urlchange",   ({url}) => document.title = url);
  frame.on("titlechange", ({title}) => ...);
  frame.on("favicon",     ({favicon}) => ...);
  frame.on("progress",    ({stage}) => ...);             // start | commit | done
  frame.on("console",     ({level, text}) => ...);       // log|info|warn|error|debug|result|__clear
  frame.on("load"|"error"|"open"|"escape"|"openExternal", fn);
</script>
```

Engine-grade utilities:

```js
await Flash.init();                       // pre-warm libcurl + relay dial
const res = await Flash.request(url, {
  method, headers, body,                  // fetch-like
});                                       // → {status, headers, body(Uint8Array), ok}
Flash.onLog(fn);                          // per-request diagnostics feed
Flash.setStatusWatcher(fn);               // none | booting | ready | error
Flash.benchRelays();                      // re-run the relay benchmark manually
Flash.resolveInput("example.com");        // address-bar resolution
```

At boot (right after the engine dials) every relay in the pool is pinged
with a `generate_204` probe and the pool is re-ordered by latency — the
fastest relay wins, dead ones sink to the bottom. Bench rows show up in
the Requests panel as `PING`. Traffic never blocks on the benchmark.

`flash://` internal URLs work inside any frame: `flash://newtab`,
`flash://history`, `flash://about`, and `flash://search?q=…` (a form →
search handoff, the same way a URL bar treats a bare query).

## Console

The right panel's bottom drawer is a real DevTools-style console. Two
sections share it: *Requests* (the network log) and *Console*. It mirrors
`console.log/info/warn/error/debug` calls from the guest page, captures
uncaught errors and unhandled rejections, honors `console.clear`, and the
input runs JavaScript **inside the guest page's own runtime context** —
repl-style string quoting, element/functionWrapping formatting, promises
resolve, rejected promises show as errors, ↑/↓ walks command history,
and ⌘/Ctrl+\` pops the drawer. Buffer is capped at 400 entries per tab
and survives tab switches. Pages rendered without the runtime (error /
challenge shells) reply with a timeout notice instead.

## Configure

```js
window.FLASH_CONFIG = {
  relays: ["wss://your-own-wisp-relay/"],   // optional; defaults to public pool
  attemptTimeoutMs: 9000,                   // per fetch attempt; the relay rotates and it retries up to maxAttempts times
  maxAttempts: 3,
  searchEngineUrl: "https://www.bing.com/search?q=%s",
};
```

Run a relay yourself (only if *you* want one — you don't need to):
[wisp-server-python](https://github.com/MercuryWorkshop/wisp-server-python).

## Notes & limits

- Pages execute through a hand-rolled replay bridge; some sites with very
  exotic script loading (`document.write`, exotic inline module graphs,
  WebSocket subprotocol edge cases) may misbehave.
- Media is buffered (not streamed) across the bridge before the player
  takes over.
- `location.href =` assignments can't be intercepted by any proxy engine
  without a service worker; pages doing that fall through to a recapture
  (the engine detects the unclaimed frame load and puts the proxied page
  back — a notice fires on the `escape` event).
- **Bot-check sites are best-effort.** Hosts that front their pages with a
  Cloudflare-style verifier return "Just a moment…" to plain HTTP clients.
  The engine now renders that checker page *itself* through the same
  rewrite bridge (challenge scripts/turnstile run sandboxed, and libcurl's
  cookie jar + single-relay egress IP keep the flow consistent), retrying
  up to three rounds. When CF lets the fetch through, the real site loads
  inside the tunnel (play.blooket.com does load this way; app-level
  React hydration quirks are still possible). When it stays a checker
  after three rounds, the engine swaps in a friendly "human check" panel
  with an *Open in your real browser* escape hatch (`openExternal` event).
  Swapping relays or IPs does not help when the check rejects curl's
  TLS fingerprint itself.
- The project deliberately keeps **zero** runtime server dependencies: CDN
  only as a fallback to the vendored libcurl asset.
