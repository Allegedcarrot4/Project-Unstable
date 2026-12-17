(function() {
  // The service worker inserts this tag right after <head> with a src on the
  // unproxied app origin. Once it has executed the tag is useless, and leaving
  // it in document.scripts exposes a non-proxied src to page scripts that scan
  // scripts (e.g. YouTube's bootstrap does new URL(script.src)). Remove it
  // before site code runs.
  try {
    const selfScript = document.currentScript;
    if (selfScript && /(^|\/)inject\.js(?:[?#]|$)/.test(selfScript.getAttribute("src") || "")) {
      selfScript.remove();
    }
  } catch { /* ignore */ }
  // Run once per document. A second execution used to throw on the
  // `webdriver` defineProperty below and skip every later section.
  if (window.__unstableInjectLoaded) return;
  window.__unstableInjectLoaded = true;
  try {
    const PARENT = window.parent;
    // Capture before we hide frameElement below: context-menu coordinates need
    // to be translated from the frame viewport into the host app viewport.
    const HOST_FRAME = (() => { try { return window.frameElement; } catch { return null; } })();
    const pendingPerms = {};

    // ─── 1. WebRTC Leak Blocking ──────────────────────────────────────────
    const OrigRTCPeerConnection = window.RTCPeerConnection || window.webkitRTCPeerConnection;
    if (OrigRTCPeerConnection) {
      function PatchedRTCPeerConnection(config) {
        const pc = new OrigRTCPeerConnection(config);
        const origAddIceCandidate = pc.addIceCandidate.bind(pc);
        pc.addEventListener("icecandidate", (e) => {
          if (e.candidate) {
            const cand = e.candidate;
            const addr = cand.address || cand.ip;
            if (addr && addr !== "0.0.0.0" && !addr.startsWith("192.168.") && !addr.startsWith("10.") && !addr.startsWith("172.16.")) {
              pc.dispatchEvent(new RTCPeerConnectionIceEvent("icecandidate", { candidate: null }));
            }
          }
        });
        return pc;
      }
      PatchedRTCPeerConnection.prototype = OrigRTCPeerConnection.prototype;
      try { window.RTCPeerConnection = PatchedRTCPeerConnection; } catch {}
      try { window.webkitRTCPeerConnection = PatchedRTCPeerConnection; } catch {}
    }

    // ─── 4. Navigator / frame consistency ─────────────────────────────────
    // A proxied page must look like the real browser running it. The previous
    // version replaced navigator.plugins, deviceMemory and hardwareConcurrency
    // with fake values and added canvas/WebGL noise. That made the page *less*
    // consistent (navigator disagreed with the network headers) and it threw
    // on `webdriver`, which skipped every later section of this file.
    // Keep the real values and only correct signals that are actually wrong.
    try {
      if (navigator.webdriver) {
        Object.defineProperty(Navigator.prototype, "webdriver", {
          configurable: true,
          enumerable: true,
          get: function () { return false; },
        });
      }
    } catch { /* non-configurable: a real browser already reports false */ }

    // Present the document as top-level. Frame-busting scripts and some bot
    // checks treat any framed page as suspicious, and document.referrer would
    // otherwise leak the Unstable origin. PARENT was captured above, so the
    // postMessage bridge keeps using the real parent window.
    try {
      if (window.top !== window) {
        Object.defineProperty(window, "top", { configurable: true, get: function () { return window; } });
      }
    } catch { /* ignore */ }
    try {
      if (window.parent !== window) {
        Object.defineProperty(window, "parent", { configurable: true, get: function () { return window; } });
      }
    } catch { /* ignore */ }
    try {
      Object.defineProperty(window, "frameElement", { configurable: true, get: function () { return null; } });
    } catch { /* ignore */ }
    try {
      Object.defineProperty(document, "referrer", { configurable: true, get: function () { return ""; } });
    } catch { /* ignore */ }
    try {
      const emptyOrigins = { length: 0, item: function () { return null; }, contains: function () { return false; } };
      Object.defineProperty(location, "ancestorOrigins", { configurable: true, get: function () { return emptyOrigins; } });
    } catch { /* ignore */ }

    // ─── 5. Permission Interceptor ────────────────────────────────────────
    try {
    const PERMISSION_MAP = {
      camera: "camera",
      microphone: "microphone",
      geolocation: "geolocation",
      notifications: "notifications",
      midi: "midi",
      clipboard: "clipboard",
    };

    function requestPermission(perm) {
      return new Promise((resolve) => {
        const id = Math.random().toString(36).slice(2);
        pendingPerms[id] = resolve;
        PARENT.postMessage({ type: "unstable-permission-request", id, permission: perm, origin: location.origin }, "*");
        setTimeout(() => { if (pendingPerms[id]) { delete pendingPerms[id]; resolve(false); } }, 30000);
      });
    }

    window.addEventListener("message", (e) => {
      if (e.data?.type === "unstable-permission-response" && Object.hasOwn(pendingPerms, e.data.id) && typeof pendingPerms[e.data.id] === "function") {
        pendingPerms[e.data.id](e.data.allowed);
        delete pendingPerms[e.data.id];
      }
    });

    // getUserMedia
    if (navigator.mediaDevices?.getUserMedia) {
      const origGetUserMedia = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
      navigator.mediaDevices.getUserMedia = async function(constraints) {
        if (constraints.video && await requestPermission("camera") === false) throw new DOMException("Permission denied", "NotAllowedError");
        if (constraints.audio && await requestPermission("microphone") === false) throw new DOMException("Permission denied", "NotAllowedError");
        return origGetUserMedia(constraints);
      };
    }

    // Notification
    if (window.Notification) {
      const origReqPermission = Notification.requestPermission.bind(Notification);
      Notification.requestPermission = async function(cb) {
        const result = await requestPermission("notifications") ? "granted" : "denied";
        if (cb) cb(result);
        return result;
      };
    }

    // Geolocation
    if (navigator.geolocation) {
      const origGetCurrent = navigator.geolocation.getCurrentPosition.bind(navigator.geolocation);
      const origWatch = navigator.geolocation.watchPosition.bind(navigator.geolocation);
      navigator.geolocation.getCurrentPosition = async function(succ, fail, opts) {
        if (await requestPermission("geolocation") === false) { if (fail) fail({ code: 1, message: "Permission denied" }); return; }
        return origGetCurrent(succ, fail, opts);
      };
      navigator.geolocation.watchPosition = async function(succ, fail, opts) {
        if (await requestPermission("geolocation") === false) { if (fail) fail({ code: 1, message: "Permission denied" }); return; }
        return origWatch(succ, fail, opts);
      };
    }
    } catch (e) { console.warn("[unstable-inject] permission bridge error:", e); }
    // ─── 6. Download Interception ──────────────────────────────────────────
    // Downloads must be fetched *inside* the proxied page: only this frame's
    // service worker can turn a proxy URL back into the real file. The Unstable
    // window has no proxy route of its own, so fetching there 404s. Bytes are
    // streamed to the parent in chunks so the manager can show progress and
    // save the file in the browser Unstable runs in.
    function postToParent(message, transfer) {
      try { PARENT.postMessage(message, "*", transfer || []); }
      catch { try { PARENT.postMessage(message, "*"); } catch { /* ignore */ } }
    }

    function parseDispositionFilename(header) {
      if (!header) return "";
      const extended = /filename\*\s*=\s*([^;]+)/i.exec(header);
      if (extended) {
        const raw = extended[1].trim().replace(/^["']|["']$/g, "");
        const encoded = /^[^']*'[^']*'(.*)$/.exec(raw);
        const value = encoded ? encoded[1] : raw;
        try { return decodeURIComponent(value); } catch { return value; }
      }
      const plain = /filename\s*=\s*("([^"]*)"|([^;]+))/i.exec(header);
      if (plain) return (plain[2] ?? plain[3] ?? "").trim();
      return "";
    }

    async function streamDownload(requestId, url, filename) {
      try {
        const resp = await fetch(url, { credentials: "include" });
        if (!resp.ok) throw new Error("HTTP " + resp.status);
        const headerName = parseDispositionFilename(resp.headers.get("content-disposition"));
        const total = Number(resp.headers.get("content-length")) || 0;
        const mime = resp.headers.get("content-type") || "";
        postToParent({
          type: "unstable-download-meta", requestId,
          filename: headerName || filename || "", total, mime,
        });

        const reader = resp.body ? resp.body.getReader() : null;
        if (!reader) {
          const buffer = await resp.arrayBuffer();
          postToParent({ type: "unstable-download-chunk", requestId, chunk: buffer }, [buffer]);
        } else {
          for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            if (!value || !value.byteLength) continue;
            // Copy out of the view: the underlying buffer may be pooled.
            const buffer = value.buffer.slice(value.byteOffset, value.byteOffset + value.byteLength);
            postToParent({ type: "unstable-download-chunk", requestId, chunk: buffer }, [buffer]);
          }
        }
        postToParent({ type: "unstable-download-end", requestId });
      } catch (err) {
        postToParent({
          type: "unstable-download-error", requestId,
          message: err && err.message ? err.message : "Download failed",
        });
      }
    }

    function reportDownload(anchor) {
      const rawHref = anchor.getAttribute("href") || "";
      if (!rawHref || /^(javascript|mailto|tel|data:text)/i.test(rawHref) || rawHref === "#") return false;
      let url = anchor.href || rawHref;
      let filename = (anchor.getAttribute("download") || "").trim();
      try {
        if (!filename) filename = decodeURIComponent(new URL(url, location.href).pathname.split("/").filter(Boolean).pop() || "");
      } catch { filename = ""; }
      try { PARENT.postMessage({ type: "unstable-download", url, filename: filename || "download" }, "*"); }
      catch { return false; }
      return true;
    }

    // The parent asks for the bytes (after normalising the URL) once a download
    // is registered, so progress is tracked in one place.
    window.addEventListener("message", (e) => {
      if (e.source !== PARENT) return;
      const d = e.data;
      if (!d || d.type !== "unstable-download-fetch" || !d.url || !d.requestId) return;
      void streamDownload(String(d.requestId), String(d.url), String(d.filename || ""));
    });

    document.addEventListener("click", (e) => {
      const a = e.target && e.target.closest ? e.target.closest("a[download]") : null;
      if (!a || !reportDownload(a)) return;
      e.preventDefault();
    }, true);

    // ─── 7. New-tab / window.open containment ────────────────────────────
    // Proxied pages sometimes call window.open() or use target="_blank" to
    // escape into a real browser tab (e.g. Google's "next steps" page). Any
    // such navigation is reported to the Unstable UI, which opens the URL as
    // a new in-app tab instead.
    try {
      function absoluteUrl(url) {
        try { return new URL(String(url), location.href).href; } catch { return String(url || ""); }
      }
      function forwardToApp(url) {
        const abs = absoluteUrl(url);
        if (!/^https?:\/\//i.test(abs)) return false;
        try { PARENT.postMessage({ type: "unstable-open-url", url: abs }, "*"); } catch { /* ignore */ }
        return true;
      }

      const origWindowOpen = window.open;
      window.open = function(url) {
        if (url && forwardToApp(url)) {
          // Return a stub so callers that read .closed/.focus() don't throw.
          try {
            return { closed: false, focus: function() {}, blur: function() {}, close: function() {}, postMessage: function() {}, location: { href: absoluteUrl(url) } };
          } catch { return null; }
        }
        return origWindowOpen.apply(this, arguments);
      };

      // Links that ask the browser for a new window/tab.
      document.addEventListener("click", function(e) {
        if (e.defaultPrevented || e.button !== 0) return;
        const a = e.target && e.target.closest ? e.target.closest("a[href]") : null;
        if (!a || a.hasAttribute("download")) return;
        const target = (a.getAttribute("target") || "").toLowerCase();
        if (!target || target === "_self" || target === "_top" || target === "_parent") return;
        if (forwardToApp(a.href)) {
          e.preventDefault();
          e.stopPropagation();
        }
      }, true);

      // Programmatic anchor clicks (element.click()): download anchors go to the
      // manager, new-tab targets go to an in-app tab.
      const origAnchorClick = HTMLAnchorElement.prototype.click;
      HTMLAnchorElement.prototype.click = function() {
        if (this.hasAttribute("download") && reportDownload(this)) return;
        const target = (this.getAttribute("target") || "").toLowerCase();
        if (target && target !== "_self" && target !== "_top" && target !== "_parent" && this.href) {
          if (forwardToApp(this.href)) return;
        }
        return origAnchorClick.apply(this, arguments);
      };

      // Forms that target a new window stay inside the iframe.
      document.addEventListener("submit", function(e) {
        const form = e.target;
        if (!form || !form.target) return;
        const t = String(form.target).toLowerCase();
        if (t && t !== "_self") form.target = "_self";
      }, true);
    } catch (e) { console.warn("[unstable-inject] containment error:", e); }

    // ─── 9. Content context menu (right-click / ctrl-click) ──────────────
    // Right-clicking an image, text input, textarea, contenteditable area, or
    // the page background reports back to the Unstable app, which renders a
    // context menu (same UI as the tab context menu). Ctrl+clicking a link
    // opens it in a new in-app tab instead of replacing the current page.
    // YouTube safety: pages with video/audio elements skip the injection
    // entirely. Because YouTube creates its <video> dynamically after load,
    // we also watch via MutationObserver and tear down listeners the moment
    // a video/audio element appears, so video players keep all default
    // behaviour.
    try {
      const hasVideo = () => !!document.querySelector("video, audio");
      if (hasVideo()) {
        // No context menu injection on pages that already have media.
      } else {
        function postContextMenu(type, payload) {
          try { PARENT.postMessage({ type, ...payload }, "*"); } catch { /* ignore */ }
        }

        function toShellPoint(e) {
          try {
            const r = HOST_FRAME && HOST_FRAME.getBoundingClientRect();
            if (r) return { x: e.clientX + r.left, y: e.clientY + r.top };
          } catch { /* ignore */ }
          return { x: e.clientX, y: e.clientY };
        }

        function elementMenuType(el) {
          if (!el) return null;
          const tag = el.tagName;
          if (tag === "IMG") return "image";
          if (tag === "INPUT" || tag === "TEXTAREA" || el.isContentEditable) return "text";
          if (tag === "BODY" || tag === "HTML") return "page";
          if (tag === "P" || tag === "H1" || tag === "H2" || tag === "H3" || tag === "H4"
            || tag === "H5" || tag === "H6" || tag === "SPAN" || tag === "LI"
            || tag === "TD" || tag === "TH" || tag === "ARTICLE" || tag === "SECTION") {
            const text = (el.textContent || "").trim();
            if (text.length > 0) return "text";
          }
          return null;
        }

        function onDblClick(e) {
          // Walk up the DOM to find a meaningful target (images, links, inputs,
          // text elements, or page background). Media elements bail out early so
          // video players (YouTube etc.) keep their default right-click behaviour.
          let target = e.target;
          while (target && target !== document.body && target !== document.documentElement) {
            const tag = target.tagName;
            if (tag === "VIDEO" || tag === "AUDIO" || tag === "IFRAME" || tag === "CANVAS") return;
            if (tag === "IMG" || tag === "A" || tag === "INPUT"
              || tag === "TEXTAREA" || target.isContentEditable) break;
            target = target.parentElement;
          }
          if (!target) target = document.body;
          if (target.tagName === "VIDEO" || target.tagName === "AUDIO"
            || target.tagName === "IFRAME" || target.tagName === "CANVAS") return;

          const menuType = elementMenuType(target);
          if (!menuType) return;
          e.preventDefault();
          e.stopPropagation();

          const payload = {};
          if (menuType === "image" && target.tagName === "IMG") {
            payload.src = target.src;
          }
          if (target.tagName === "A") {
            payload.href = target.href;
          }

          const pt = toShellPoint(e);
          postContextMenu("unstable-context-menu", { menuType, x: pt.x, y: pt.y, ...payload });
        }

        function onMousedown(e) {
          if ((e.ctrlKey || e.metaKey) && e.button === 0) {
            let anchor = e.target;
            while (anchor && anchor !== document.body && anchor.tagName !== "A") {
              anchor = anchor.parentElement;
            }
            if (anchor && anchor.tagName === "A") {
              e.preventDefault();
              e.stopPropagation();
              const pt = toShellPoint(e);
              postContextMenu("unstable-context-menu", { menuType: "link", x: pt.x, y: pt.y, href: anchor.href });
            }
          }
        }

        let attached = true;
        let observer = null;
        document.addEventListener("contextmenu", onDblClick, true);
        document.addEventListener("mousedown", onMousedown, true);

        function teardown() {
          if (!attached) return;
          document.removeEventListener("contextmenu", onDblClick, true);
          document.removeEventListener("mousedown", onMousedown, true);
          attached = false;
          try { if (observer) observer.disconnect(); } catch { /* ignore */ }
        }

        // Re-check once the initial HTML is parsed (video may have appeared).
        if (document.readyState === "loading") {
          document.addEventListener("DOMContentLoaded", () => {
            if (hasVideo()) teardown();
          });
        } else if (hasVideo()) {
          teardown();
        }

        // Watch for video/audio being added later (YouTube creates <video> via JS).
        try {
          observer = new MutationObserver((mutations) => {
            for (const m of mutations) {
              for (const node of m.addedNodes) {
                if (node.nodeType !== 1) continue;
                const tag = node.tagName;
                if (tag === "VIDEO" || tag === "AUDIO") { teardown(); return; }
                if (node.querySelector && node.querySelector("video, audio")) { teardown(); return; }
              }
            }
          });
          observer.observe(document.documentElement, { childList: true, subtree: true });
        } catch { /* observer unsupported: leave listeners attached */ }
      }
    } catch (e) { console.warn("[unstable-inject] context menu error:", e); }

    // Actions sent back from the Unstable app run inside this proxied page.
    // Skipped on video pages to avoid any interference with players.
    if (!document.querySelector("video, audio")) {
      window.addEventListener("message", (e) => {
        try {
          if (e.source !== PARENT) return;
          if (e.data?.type !== "unstable-context-action") return;
        } catch { return; }
        const { action, payload } = e.data;
        try {
          switch (action) {
            case "undo": document.execCommand("undo"); break;
            case "redo": document.execCommand("redo"); break;
            case "cut": document.execCommand("cut"); break;
            case "copy": document.execCommand("copy"); break;
            case "paste": document.execCommand("paste"); break;
            case "pasteAsPlainText": {
              const text = String((payload && payload.text) || "");
              document.execCommand("insertText", false, text);
              break;
            }
            case "selectAll": document.execCommand("selectAll"); break;
            case "copyImage": {
              const src = String((payload && payload.src) || "");
              if (!src) break;
              fetch(src, { credentials: "same-origin" })
                .then(async r => {
                  const blob = await r.blob();
                  await navigator.clipboard.write([new ClipboardItem({ [blob.type || "image/*"]: blob })]);
                })
                .catch(() => { /* ignore */ });
              break;
            }
            default: break;
          }
        } catch { /* ignore */ }
      });
    }

    // ─── 8b. Entity-encoded form actions ─────────────────────────────────
    // Sites such as Google's sign-in page write `&amp;` into URL attributes.
    // The rewriter percent-encodes that as `%26amp%3B`, which turns a valid
    // query (`...?a=1&dsh=2`) into a malformed one (`...?a=1&amp;dsh=2`) and
    // makes the POST fail (HTTP 400). The service worker repairs the served
    // HTML; this covers forms created or mutated dynamically after load.
    // Only actions that actually contain the entity text are touched.
    try {
      const fixEntityUrl = (v) =>
        typeof v === "string" && /&amp;/i.test(v) ? v.replace(/&amp;/gi, "&") : v;
      const fixForm = (form, submitter) => {
        if (!form || form.tagName !== "FORM") return;
        const action = form.getAttribute("action");
        if (action && /&amp;/i.test(action)) form.setAttribute("action", fixEntityUrl(action));
        if (submitter) {
          const fa = submitter.getAttribute("formaction");
          if (fa && /&amp;/i.test(fa)) submitter.setAttribute("formaction", fixEntityUrl(fa));
        }
      };
      document.addEventListener("submit", (e) => fixForm(e.target, e.submitter), true);
      // form.submit() does not fire a submit event, so patch it as well.
      const origFormSubmit = HTMLFormElement.prototype.submit;
      HTMLFormElement.prototype.submit = function() {
        fixForm(this, null);
        return origFormSubmit.apply(this, arguments);
      };
    } catch (e) { console.warn("[unstable-inject] form action repair error:", e); }

    // ─── 8. URL / title change reporting ─────────────────────────────────
    // Proxied pages navigate internally (server redirects, history.pushState,
    // hash changes). Tell the Unstable UI whenever the location or title
    // changes so it can update the address bar, tab title and favicon. The
    // message intentionally carries no URL: the parent reads the iframe's real
    // location itself, which cannot be spoofed by page script.
    try {
      let lastHref = "";
      let lastTitle = "";
      let navTimer = null;
      // "push" = real navigation (pushState): append a new history entry so
      // Back/Forward work. "replace"/"load" = redirect or same-page replace:
      // replace the current entry without growing history.
      function reportLocation(navType) {
        const href = location.href;
        const title = document.title || "";
        if (href === lastHref && title === lastTitle) return;
        lastHref = href;
        lastTitle = title;
        try { PARENT.postMessage({ type: "unstable-location-change", navType: navType || "load" }, "*"); } catch { /* ignore */ }
      }
      function scheduleReport(navType) {
        if (navTimer) return;
        navTimer = setTimeout(function() { navTimer = null; reportLocation(navType); }, 60);
      }
      try {
        // Patch the prototype, never the `history` instance. Assigning an own
        // `history.pushState` creates a shadowing data property, so the
        // Scramjet client's `History.prototype` proxy (which rewrites
        // same-origin paths such as "/" into "/ham/https%3A…") is bypassed and
        // a page's history.replaceState("/") rewrites the real frame URL to
        // the app root — the address bar then shows "/" instead of the site.
        const historyProto = History.prototype;
        const origPushState = historyProto.pushState;
        const origReplaceState = historyProto.replaceState;
        historyProto.pushState = function() { const r = origPushState.apply(this, arguments); scheduleReport("push"); return r; };
        historyProto.replaceState = function() { const r = origReplaceState.apply(this, arguments); scheduleReport("replace"); return r; };
      } catch { /* history may be locked down */ }
      window.addEventListener("popstate", () => scheduleReport("load"));
      window.addEventListener("hashchange", () => scheduleReport("load"));
      // Report once the document and the proxy client have finished loading.
      // An immediate report from a nested proxied frame would hit the parent's
      // proxied postMessage before this frame's client exists, which throws.
      if (document.readyState === "loading") {
        document.addEventListener("DOMContentLoaded", () => scheduleReport("load"));
      } else {
        scheduleReport("load");
      }
      // SPA title updates are the most reliable "navigation settled" signal.
      try {
        const titleEl = document.querySelector("title");
        if (titleEl && typeof MutationObserver === "function") {
          new MutationObserver(scheduleReport).observe(titleEl, { childList: true, subtree: true, characterData: true });
        }
      } catch { /* ignore */ }
      // Fallback poll: catches redirects/SPA routes that skip the hooks above.
      setInterval(reportLocation, 1000);
    } catch (e) { console.warn("[unstable-inject] navigation reporting error:", e); }
  } catch (e) { console.warn("[unstable-inject] error:", e); }
})();
