/* ==========================================================================
   Post extras — Giscus comments + post stats bar (reads / shares).
   Self-contained: injects its own <style>, loads busuanzi + giscus on demand.
   Degrades gracefully: every remote call has a timeout + silent catch;
   nothing is ever faked — failed counters stay hidden.
   ========================================================================== */
(function () {
  "use strict";

  /* ---------- configuration ---------- */

  var GISCCUS_SRC = "https://giscus.app/client.js";
  var GISCCUS_REPO = "GK-Lucky/GK-Lucky.github.io";
  var GISCCUS_REPO_ID = "R_kgDOWnJSBQ";
  var GISCCUS_CATEGORY_ID = "DIC_kwDOWnJSBc4DOu5K";

  /* kvdb.io bucket (created anonymously; see task report). Public read/write
     counter bucket — the bucket id is not a secret, only a namespace. */
  var KVDB_SHARES_BASE = "https://kvdb.io/GsbQYwH5ydBBCohSJBiGJR/shares/";

  var BUSUANZI_SRC =
    "https://busuanzi.ibruce.info/busuanzi/2.3/busuanzi.pure.mini.js";

  var FETCH_TIMEOUT_MS = 6000;
  var BUSUANZI_GRACE_MS = 8000;

  /* ---------- helpers ---------- */

  function onReady(fn) {
    if (
      document.readyState === "interactive" ||
      document.readyState === "complete"
    ) {
      fn();
    } else {
      document.addEventListener("DOMContentLoaded", fn);
    }
  }

  /* fetch with a hard timeout; rejects on network error / timeout. */
  function fetchTimeout(url, opts) {
    if (typeof AbortController === "undefined") {
      return fetch(url, opts);
    }
    var ctrl = new AbortController();
    var timer = setTimeout(function () {
      ctrl.abort();
    }, FETCH_TIMEOUT_MS);
    var merged = {};
    for (var k in opts) {
      if (Object.prototype.hasOwnProperty.call(opts, k)) merged[k] = opts[k];
    }
    merged.signal = ctrl.signal;
    return fetch(url, merged).then(
      function (res) {
        clearTimeout(timer);
        return res;
      },
      function (err) {
        clearTimeout(timer);
        throw err;
      }
    );
  }

  /* kvdb key names allow arbitrary bytes but max 128; keep page paths short
     by mapping "/" -> ":" and hashing anything unexpectedly long. */
  function shareKey() {
    var path = window.location.pathname || "/";
    var key = path.replace(/\//g, ":");
    if (key.length > 120) {
      var h = 5381;
      for (var i = 0; i < path.length; i++) {
        h = ((h << 5) + h + path.charCodeAt(i)) | 0;
      }
      key = ":h" + (h >>> 0).toString(36);
    }
    return key;
  }

  /* ---------- theme ---------- */

  function currentTheme() {
    var t = document.documentElement.getAttribute("data-theme");
    return t === "light" ? "light" : "dark";
  }

  /* Map blog themes onto matching giscus themes (Catppuccin, same palette
     family as main.scss: Mocha = dark, Latte = light). */
  function giscusTheme(theme) {
    return theme === "light" ? "catppuccin_latte" : "catppuccin_mocha";
  }

  /* ---------- styles (self-contained; main.scss is out of scope) ---------- */

  function injectStyles() {
    var css =
      ".post-stats{" +
      "display:flex;flex-wrap:wrap;align-items:center;gap:0.35rem 1.25rem;" +
      "margin:1.5rem 0 0;padding:0.65rem 0 0;" +
      "border-top:1px solid var(--ck-border,rgba(205,214,244,0.09));" +
      "font-size:0.82rem;color:var(--ck-muted,#a6adc8);" +
      "font-family:var(--ck-font-sans,inherit);}" +
      ".post-stats--empty{display:none;}" +
      ".post-stats__item{display:inline-flex;align-items:center;gap:0.35rem;" +
      "white-space:nowrap;}" +
      ".post-stats__label{color:var(--ck-faint,#6c7086);}" +
      ".post-stats__value{color:var(--ck-text,#cdd6f4);" +
      "font-variant-numeric:tabular-nums;}" +
      ".post-stats a.post-stats__value{color:var(--ck-accent,#89b4fa);" +
      "text-decoration:none;}" +
      /* comments section spacing — inherit .page__comments* theme styles */
      ".page__comments{margin-top:2.5rem;}" +
      ".page__comments-title{margin-bottom:1rem;}";
    var style = document.createElement("style");
    style.id = "post-extras-styles";
    style.textContent = css;
    document.head.appendChild(style);
  }

  /* ---------- stats bar ---------- */

  function buildStatsBar() {
    var bar = document.createElement("div");
    /* [P2-5 5a] Start pending (visibility:hidden, space reserved via
       visual.css §7) until a remote counter reveals itself — removes the
       orphan-hairline empty state. The 8s-grace .post-stats--empty fallback
       below still applies if everything fails. */
    bar.className = "post-stats post-stats--pending";
    bar.innerHTML =
      '<span class="post-stats__item" id="busuanzi_container_page_pv" ' +
      'style="display:none"><span class="post-stats__label">Reads</span> ' +
      '<span class="post-stats__value" id="busuanzi_value_page_pv"></span></span>' +
      '<span class="post-stats__item" id="busuanzi_container_site_pv" ' +
      'style="display:none"><span class="post-stats__label">Site views</span> ' +
      '<span class="post-stats__value" id="busuanzi_value_site_pv"></span></span>' +
      '<span class="post-stats__item" id="post-share-item" ' +
      'style="display:none"><span class="post-stats__label">Shares</span> ' +
      '<span class="post-stats__value" id="post-share-count"></span></span>';
    return bar;
  }

  function loadBusuanzi() {
    var s = document.createElement("script");
    s.src = BUSUANZI_SRC;
    s.async = true;
    document.body.appendChild(s);

    /* busuanzi shows its own containers on success and hides them on
       failure; if the page counter is still empty after the grace period,
       hide the whole stats bar rather than show a half-empty one. */
    setTimeout(function () {
      var v = document.getElementById("busuanzi_value_page_pv");
      var bar = document.querySelector(".post-stats");
      if (bar && (!v || !v.textContent.trim())) {
        bar.classList.add("post-stats--empty");
      }
    }, BUSUANZI_GRACE_MS);
  }

  /* ---------- share counter (kvdb.io) ---------- */

  function initShareCounter(bar) {
    var item = document.getElementById("post-share-item");
    var value = document.getElementById("post-share-count");
    if (!item || !value) return;

    var key = shareKey();
    var url = KVDB_SHARES_BASE + key;
    var loaded = false;

    function show(n) {
      value.textContent = String(n);
      item.style.display = "";
      loaded = true;
    }

    fetchTimeout(url, { method: "GET" })
      .then(function (res) {
        if (res.status === 404) return show(0); /* nobody has shared yet */
        if (!res.ok) throw new Error("kvdb GET " + res.status);
        return res.text().then(function (txt) {
          var n = parseInt(txt, 10);
          show(isNaN(n) ? 0 : n);
        });
      })
      .catch(function () {
        /* silent degradation: keep the item hidden, never fake a number */
      });

    /* Count one share per click on the theme's share buttons. Do not block
       the link: increment fires in the background, display updates on reply. */
    var shareBox = document.querySelector(".page__share");
    if (!shareBox) return;
    shareBox.addEventListener(
      "click",
      function (ev) {
        var a = ev.target && ev.target.closest ? ev.target.closest("a") : null;
        if (!a) return;
        fetchTimeout(url, { method: "PATCH", body: "+1" })
          .then(function (res) {
            if (!res.ok) throw new Error("kvdb PATCH " + res.status);
            return res.text();
          })
          .then(function (txt) {
            var n = parseInt(txt, 10);
            if (!isNaN(n)) show(n);
          })
          .catch(function () {
            /* offline / rate-limited: skip this increment */
          });
      },
      true
    );
  }

  /* ---------- Giscus comments ---------- */

  function initComments(afterEl) {
    if (document.getElementById("comments")) return; /* already present */

    var section = document.createElement("section");
    section.className = "page__comments";
    section.id = "comments";
    section.innerHTML =
      '<h2 class="page__comments-title">Comments</h2>' +
      '<div class="giscus"></div>';

    if (afterEl && afterEl.parentNode) {
      afterEl.parentNode.insertBefore(section, afterEl.nextSibling);
    } else {
      var entry = document.querySelector(".archive__item, article, .page");
      if (entry) entry.appendChild(section);
      else document.body.appendChild(section);
    }

    var script = document.createElement("script");
    script.src = GISCCUS_SRC;
    script.async = true;
    script.crossOrigin = "anonymous";
    script.setAttribute("data-repo", GISCCUS_REPO);
    script.setAttribute("data-repo-id", GISCCUS_REPO_ID);
    script.setAttribute("data-category-id", GISCCUS_CATEGORY_ID);
    script.setAttribute("data-mapping", "pathname");
    script.setAttribute("data-strict", "0");
    script.setAttribute("data-reactions-enabled", "1");
    script.setAttribute("data-emit-metadata", "0");
    script.setAttribute("data-input-position", "top");
    script.setAttribute("data-theme", giscusTheme(currentTheme()));
    script.setAttribute("data-lang", "en");
    script.setAttribute("data-loading", "lazy");
    section.appendChild(script);

    /* Keep the iframe in sync with the blog's day/night theme. The theme
       owner (head.html inline script / custom.js) dispatches a
       "themechange" CustomEvent on document with detail.theme = light|dark. */
    document.addEventListener("themechange", function (ev) {
      var theme = ev && ev.detail && ev.detail.theme;
      if (theme !== "light" && theme !== "dark") return;
      var frame = document.querySelector("iframe.giscus-frame");
      if (!frame || !frame.contentWindow) return;
      try {
        frame.contentWindow.postMessage(
          { giscus: { setConfig: { theme: giscusTheme(theme) } } },
          "https://giscus.app"
        );
      } catch (e) {
        /* iframe not ready yet — giscus loads with the correct initial theme */
      }
    });
  }

  /* ---------- boot ---------- */

  onReady(function () {
    var shareBox = document.querySelector(".page__share");
    var anchor = shareBox;

    if (shareBox) {
      var bar = buildStatsBar();
      shareBox.parentNode.insertBefore(bar, shareBox.nextSibling);
      loadBusuanzi();
      initShareCounter(bar);
      anchor = bar;

      /* [P2-5 5b] Reveal the pending stats bar as soon as any remote
         counter un-hides its item (busuanzi container release or kvdb
         show()). If everything fails, the 8s-grace .post-stats--empty
         fallback still applies — pending only hides, never fakes. */
      (function observeStatsReveal() {
        if (!window.MutationObserver) return;
        var observer = new MutationObserver(function (mutations) {
          if (
            mutations.length &&
            bar.classList.contains("post-stats--pending")
          ) {
            bar.classList.remove("post-stats--pending");
            observer.disconnect();
          }
        });
        observer.observe(bar, {
          subtree: true,
          attributes: true,
          attributeFilter: ["style"]
        });
      })();

      /* [IA-2] Keep the prev/next pager above the comments section: anchor
         comments after the static nav.pagination (which renders after the
         stats bar) instead of wedging them between stats and pager.
         Post pages only — the home path keeps its previous behavior. */
      var pager = document.querySelector(".page .pagination");
      if (pager) anchor = pager;
    }

    initComments(anchor);
  });

  injectStyles();
})();
