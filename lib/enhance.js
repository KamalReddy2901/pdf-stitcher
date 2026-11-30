/* Enhance: photo-of-a-page clean-up (flatten) and optional AI sharpen client.
 * Plain script; exposes window.Enhance only. */
(function () {
  'use strict';

  /* Where the AI helper lives. The app opened from its own server (localhost) talks to that server.
   * A hosted copy of the page (e.g. Cloudflare Pages) talks to the app running on the visitor's own
   * Mac at 127.0.0.1. That address is fixed in code, never taken from the URL, so a crafted link
   * cannot point the page's images at someone else's server. */
  var HELPER = 'http://127.0.0.1:8765';
  var HOSTED = /^https?:$/.test(location.protocol) &&
    !/^(localhost|127\.0\.0\.1|\[::1\])$/.test(location.hostname);
  var NO_SERVER = HOSTED
    ? 'Start the PDF Stitcher app on your Mac to use AI sharpen, and allow this site to connect to it if your browser asks. Use Chrome, Edge or Firefox: Safari blocks this.'
    : 'Open PDF Stitcher through its app/server to use AI sharpen';
  var NOT_TRUSTED = 'The PDF Stitcher app is running but does not trust this website yet. Add ' +
    location.origin + ' to the file .pdfstitcher-origins in your home folder, then try again.';
  var NEEDS_CLICK = 'AI sharpen runs through the PDF Stitcher app on your Mac. If the app is running, click "AI sharpen" at the top to connect (your browser asks once).';
  var BLOCKED = 'Your browser is blocking this site from reaching the PDF Stitcher app. In the site settings for ' +
    location.host + ', allow "Local network" (also called "Loopback network"), then reload.';
  // Set once the helper has answered. Browsers that cannot report the permission (no 'loopback-network') then
  // connect on load without asking a second time. Remembered across visits.
  var unlocked = false;
  try { unlocked = HOSTED && localStorage.getItem('pdfstitcher.helper') === '1'; } catch (e) { /* storage blocked */ }
  function markUnlocked() {
    unlocked = true;
    try { localStorage.setItem('pdfstitcher.helper', '1'); } catch (e) { /* storage blocked */ }
  }
  var STATUS_TTL = 5000;
  var STATUS_TIMEOUT = 4000;
  var statusCache = null; // { at, promise }

  function newCanvas(w, h) {
    var c = document.createElement('canvas');
    c.width = w;
    c.height = h;
    return c;
  }

  // A message-channel hop, unlike setTimeout, is not throttled to ~1 s when the window is in the background.
  function yieldToUi() {
    return new Promise(function (resolve) {
      var ch = new MessageChannel();
      ch.port1.onmessage = function () { ch.port1.close(); resolve(); };
      ch.port2.postMessage(0);
    });
  }

  /* ---------- reaching the helper ---------- */

  function api(path) { return (HOSTED ? HELPER : '') + path; }

  // Chrome gates public-site -> 127.0.0.1 requests behind a one-time permission and wants the target declared.
  // Browsers that do not know the option ignore it.
  function reach(init) {
    if (!HOSTED) return init;
    init.mode = init.mode || 'cors';
    init.targetAddressSpace = 'loopback';
    return init;
  }

  // 'granted' | 'prompt' | 'denied'. A browser that cannot tell (no such permission name) may still show its own
  // prompt for the request, so treat it as 'prompt' until the helper has answered once: wait for a click.
  function loopbackPermission() {
    var unknown = unlocked ? 'granted' : 'prompt';
    if (!HOSTED) return Promise.resolve('granted');
    if (!navigator.permissions || !navigator.permissions.query) return Promise.resolve(unknown);
    return navigator.permissions.query({ name: 'loopback-network' })
      .then(function (p) { return p.state; })
      .catch(function () { return unknown; });
  }

  // Is anything listening there at all? (An opaque no-cors answer still proves it.)
  function helperReachable(signal) {
    return fetch(api('/api/status?probe=1'), reach({ mode: 'no-cors', cache: 'no-store', signal: signal }))
      .then(function () { return true; }, function () { return false; });
  }

  /* ---------- status ---------- */

  function fetchStatus(userGesture) {
    if (location.protocol !== 'http:' && location.protocol !== 'https:') {
      return Promise.resolve({ ai: false, reason: NO_SERVER });
    }
    return loopbackPermission().then(function (perm) {
      // Never prompt on page load or window focus: only a click may trigger the browser's permission dialog.
      if (HOSTED && perm === 'prompt' && !userGesture) return { ai: false, connect: true, reason: NEEDS_CLICK };
      // 'denied' is not final here: a page already on loopback is never gated. Try, and explain only if it fails.
      // A hung server must not leave the caller waiting forever. After a click the browser's own dialog may be
      // open while the request waits, so that wait gets much longer.
      var ctl = new AbortController();
      var timer = setTimeout(function () { ctl.abort(); }, userGesture ? 90000 : STATUS_TIMEOUT);
      var init = HOSTED ? {} : { cache: 'no-store' };
      init.signal = ctl.signal;
      return fetch(api('/api/status'), reach(init))
        .then(function (res) {
          if (!res.ok) throw new Error('HTTP ' + res.status);
          return res.json();
        })
        .then(function (j) {
          if (HOSTED) markUnlocked();
          var out = { ai: !!(j && j.ai) };
          if (!out.ai) out.reason = (j && j.reason) || 'AI sharpen is not available on this Mac';
          return out;
        })
        .catch(function () {
          if (!HOSTED) return { ai: false, reason: NO_SERVER };
          // Hosted: tell "app not running / permission refused" apart from "app running, site not trusted".
          // The probe has its own short deadline: the first request's may already have passed.
          var pctl = new AbortController(), ptimer = setTimeout(function () { pctl.abort(); }, STATUS_TIMEOUT);
          return helperReachable(pctl.signal).then(function (up) {
            clearTimeout(ptimer);
            if (up) return { ai: false, reason: NOT_TRUSTED };       // it answered, so nothing blocks us: the site is not on its list
            return loopbackPermission().then(function (p2) {
              return { ai: false, reason: p2 === 'denied' ? BLOCKED : NO_SERVER };
            });
          });
        })
        .then(function (out) { clearTimeout(timer); return out; });
    });
  }

  // opts.userGesture: call this straight from a click so the browser may show its permission prompt.
  function status(opts) {
    var gesture = !!(opts && opts.userGesture), now = Date.now();
    if (gesture || !statusCache || now - statusCache.at > STATUS_TTL) {
      statusCache = { at: now, promise: fetchStatus(gesture) };
    }
    return statusCache.promise;
  }

  // Only talks to the helper if it was ever reached this session or before, so Stop never raises a permission prompt.
  function cancel() {
    if (HOSTED && !unlocked) return Promise.resolve();
    return fetch(api('/api/cancel'), reach({ method: 'POST' })).catch(function () { /* helper gone: nothing to cancel */ });
  }

  /* ---------- helpers ---------- */

  function canvasFrom(source) {
    var w = source.naturalWidth || source.videoWidth || source.width;
    var h = source.naturalHeight || source.videoHeight || source.height;
    var c = newCanvas(w, h);
    c.getContext('2d').drawImage(source, 0, 0);
    return c;
  }

  function toBlob(canvas, quality) {
    return new Promise(function (resolve, reject) {
      canvas.toBlob(function (b) {
        if (b) resolve(b); else reject(new Error('Could not encode image'));
      }, 'image/jpeg', quality);
    });
  }

  function toJpeg(canvas, quality) {
    return toBlob(canvas, quality == null ? 0.92 : quality)
      .then(function (b) { return b.arrayBuffer(); })
      .then(function (buf) { return new Uint8Array(buf); });
  }

  /* ---------- AI sharpen ---------- */

  function errorFromResponse(res) {
    return res.text().then(function (t) {
      var msg = '';
      try { msg = (JSON.parse(t) || {}).error || ''; } catch (e) { /* not JSON */ }
      return new Error(msg || 'AI sharpen failed (HTTP ' + res.status + ')');
    });
  }

  function ai(canvas, opts) {
    opts = opts || {};
    var maxIn = opts.maxIn || 1280;
    var maxOut = opts.maxOut || 2800;
    var quality = opts.quality || 92;
    var signal = opts.signal;

    // Downscale only; the model supplies the extra resolution.
    var scale = Math.min(1, maxIn / Math.max(canvas.width, canvas.height));
    var src = canvas;
    if (scale < 1) {
      src = newCanvas(Math.max(1, Math.round(canvas.width * scale)),
                      Math.max(1, Math.round(canvas.height * scale)));
      var sctx = src.getContext('2d');
      sctx.imageSmoothingQuality = 'high';
      sctx.drawImage(canvas, 0, 0, src.width, src.height);
    }

    return toBlob(src, 0.95).then(function (blob) {
      return fetch(api('/api/enhance?max=' + encodeURIComponent(maxOut) + '&q=' + encodeURIComponent(quality)), reach({
        method: 'POST',
        headers: { 'Content-Type': 'image/jpeg' },
        body: blob,
        signal: signal
      })).catch(function (e) {
        if (e && e.name === 'AbortError') throw e;
        throw new Error(NO_SERVER); // network failure: the server is not running
      });
    }).then(function (res) {
      if (!res.ok) return errorFromResponse(res).then(function (e) { throw e; });
      return res.blob();
    }).then(function (blob) {
      return createImageBitmap(blob).catch(function () {
        throw new Error('AI sharpen returned an image that could not be read');
      });
    }).then(function (bmp) {
      var out = canvasFrom(bmp);
      if (bmp.close) bmp.close();
      return out;
    });
  }

  /* ---------- flatten ---------- */

  // Separable running max / box blur on a w*h single-channel Uint8Array.
  function maxFilter(src, w, h, r) {
    var tmp = new Uint8Array(w * h), out = new Uint8Array(w * h);
    var x, y, k, m, lo, hi;
    for (y = 0; y < h; y++) {
      for (x = 0; x < w; x++) {
        lo = Math.max(0, x - r); hi = Math.min(w - 1, x + r); m = 0;
        for (k = lo; k <= hi; k++) if (src[y * w + k] > m) m = src[y * w + k];
        tmp[y * w + x] = m;
      }
    }
    for (x = 0; x < w; x++) {
      for (y = 0; y < h; y++) {
        lo = Math.max(0, y - r); hi = Math.min(h - 1, y + r); m = 0;
        for (k = lo; k <= hi; k++) if (tmp[k * w + x] > m) m = tmp[k * w + x];
        out[y * w + x] = m;
      }
    }
    return out;
  }

  function boxBlur(src, w, h, r) {
    var tmp = new Float32Array(w * h), out = new Uint8Array(w * h);
    var x, y, k, s, n, lo, hi;
    for (y = 0; y < h; y++) {
      for (x = 0; x < w; x++) {
        lo = Math.max(0, x - r); hi = Math.min(w - 1, x + r); s = 0;
        for (k = lo; k <= hi; k++) s += src[y * w + k];
        tmp[y * w + x] = s / (hi - lo + 1);
      }
    }
    for (x = 0; x < w; x++) {
      for (y = 0; y < h; y++) {
        lo = Math.max(0, y - r); hi = Math.min(h - 1, y + r); s = 0; n = hi - lo + 1;
        for (k = lo; k <= hi; k++) s += tmp[k * w + x];
        out[y * w + x] = Math.round(s / n);
      }
    }
    return out;
  }

  // Per-channel paper-brightness field, returned as a full-size RGBA ImageData.
  function estimateBackground(canvas) {
    var w = canvas.width, h = canvas.height;
    var sw = Math.max(32, Math.round(w / 8)), sh = Math.max(32, Math.round(h / 8));
    var small = newCanvas(sw, sh);
    var sctx = small.getContext('2d', { willReadFrequently: true });
    sctx.imageSmoothingQuality = 'high';
    sctx.drawImage(canvas, 0, 0, sw, sh);
    var px = sctx.getImageData(0, 0, sw, sh).data;

    var n = sw * sh, ch, i, plane, bg = new Uint8ClampedArray(n * 4);
    for (ch = 0; ch < 3; ch++) {
      plane = new Uint8Array(n);
      for (i = 0; i < n; i++) plane[i] = px[i * 4 + ch];
      plane = maxFilter(plane, sw, sh, 6);
      plane = boxBlur(plane, sw, sh, 3);
      plane = boxBlur(plane, sw, sh, 3);
      for (i = 0; i < n; i++) bg[i * 4 + ch] = plane[i];
    }
    for (i = 0; i < n; i++) bg[i * 4 + 3] = 255;
    sctx.putImageData(new ImageData(bg, sw, sh), 0, 0);

    // Bilinear-style upsample by the browser.
    var big = newCanvas(w, h);
    var bctx = big.getContext('2d', { willReadFrequently: true });
    bctx.imageSmoothingEnabled = true;
    bctx.imageSmoothingQuality = 'high';
    bctx.drawImage(small, 0, 0, w, h);
    return bctx.getImageData(0, 0, w, h);
  }

  function filterSupported(ctx) {
    ctx.filter = 'blur(2px)';
    var ok = ctx.filter === 'blur(2px)';
    ctx.filter = 'none';
    return ok;
  }

  async function flatten(canvas, opts) {
    opts = opts || {};
    var white = opts.white == null ? 0.93 : opts.white;
    var black = opts.black == null ? 0.38 : opts.black;
    var sharpen = opts.sharpen == null ? 0.5 : opts.sharpen;
    var w = canvas.width, h = canvas.height;
    if (!w || !h) return;

    var ctx = canvas.getContext('2d', { willReadFrequently: true });
    // Transparent pixels (e.g. a PDF.js render without a background) would read as black.
    ctx.globalCompositeOperation = 'destination-over';
    ctx.fillStyle = '#fff';
    ctx.fillRect(0, 0, w, h);
    ctx.globalCompositeOperation = 'source-over';
    var img = ctx.getImageData(0, 0, w, h);
    var d = img.data;
    var bg = estimateBackground(canvas).data;
    await yieldToUi();

    // Normalise by local paper colour, then stretch black..white to 0..255.
    var lut = new Uint8ClampedArray(1201); // ratio in 1/1000 steps, 0..1.2
    var span = Math.max(1e-6, white - black), t;
    for (var q = 0; q <= 1200; q++) {
      t = (q / 1000 - black) / span;
      lut[q] = Math.round(Math.min(1, Math.max(0, t)) * 255);
    }
    var y, o, c, b, rowEnd;
    for (y = 0; y < h; y++) {
      o = y * w * 4;
      rowEnd = o + w * 4;
      for (; o < rowEnd; o += 4) {
        for (c = 0; c < 3; c++) {
          b = bg[o + c];
          d[o + c] = lut[Math.min(1200, Math.round(d[o + c] * 1000 / (b < 1 ? 1 : b)))];
        }
        d[o + 3] = 255;
      }
      if ((y & 255) === 255) await yieldToUi();
    }
    ctx.putImageData(img, 0, 0);

    if (sharpen > 0) await unsharp(canvas, ctx, sharpen);
  }

  // out = out + amount * 0.5 * (out - blur(out, sigma 2)); skipped where ctx.filter is unsupported.
  async function unsharp(canvas, ctx, amount) {
    var w = canvas.width, h = canvas.height;
    var scratch = newCanvas(w, h);
    var sctx = scratch.getContext('2d', { willReadFrequently: true });
    if (!filterSupported(sctx)) return;
    sctx.filter = 'blur(2px)';
    sctx.drawImage(canvas, 0, 0);
    sctx.filter = 'none';

    var img = ctx.getImageData(0, 0, w, h), d = img.data;
    var bl = sctx.getImageData(0, 0, w, h).data;
    var k = 0.5 * amount, y, o, rowEnd, c, v;
    for (y = 0; y < h; y++) {
      o = y * w * 4;
      rowEnd = o + w * 4;
      for (; o < rowEnd; o += 4) {
        for (c = 0; c < 3; c++) {
          v = d[o + c];
          d[o + c] = v + k * (v - bl[o + c]); // Uint8ClampedArray clamps
        }
      }
      if ((y & 255) === 255) await yieldToUi();
    }
    ctx.putImageData(img, 0, 0);
  }

  window.Enhance = {
    status: status,
    cancel: cancel,
    hosted: HOSTED,
    ai: ai,
    flatten: flatten,
    toJpeg: toJpeg,
    canvasFrom: canvasFrom
  };
})();
