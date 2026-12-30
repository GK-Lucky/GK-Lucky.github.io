/* Blog reading-experience enhancements: progress bar, back-to-top, TOC scrollspy,
   article sidebar layout, day/night theme watcher.
   visual-design-review merge (t5): top meta + reading time (IA-1),
   reduced-motion guards (P1-1), scrollspy position fix + hysteresis +
   sidebar auto-scroll (P1-2/P2-2/P2-6), compositor progress bar (P2-1),
   view-transition theme switch (P2-4). CSS side: assets/css/visual.css. */
(function () {
  "use strict";

  /* ---------- article sidebar layout ---------- */
  /* minimal-mistakes renders <aside class="sidebar__right"><nav class="toc"> as
     the first child of section.page__content. Move it out into a .post-layout
     wrapper (section.page__content + aside) and flag the outer wrap, so the CSS
     grid can pin it as a sticky right sidebar. Without JS the TOC simply stays
     at the top of the content. */
  (function initSidebarLayout() {
    var content = document.querySelector(".page__content");
    if (!content || !content.parentNode) return;
    var aside = null;
    var kids = content.children;
    for (var i = 0; i < kids.length; i++) {
      if (kids[i].tagName === "ASIDE" && kids[i].classList.contains("sidebar__right")) {
        aside = kids[i];
        break;
      }
    }
    if (!aside) return; /* no TOC on this page */

    var layout = document.createElement("div");
    layout.className = "post-layout";
    var wrap = content.parentNode; /* .page__inner-wrap */
    wrap.insertBefore(layout, content);
    layout.appendChild(content);
    layout.appendChild(aside);
    wrap.classList.add("has-sidebar");
  })();

  /* ---------- article top meta + reading time (IA-1) ---------- */
  /* Move the date/updated meta line from the article footer up into the page
     header (right under the title) and append a reading-time estimate, so the
     freshness signal is visible without scrolling past the whole article.
     Markup-only; styles live in visual.css (.page__meta--top). */
  (function initTopMeta() {
    var header = document.querySelector(".page header");
    var foot = document.querySelector(".page__meta:not(.page__meta--top)");
    if (!header || !foot) return;

    var topMeta = document.createElement("p");
    topMeta.className = "page__meta page__meta--top";
    topMeta.innerHTML = foot.innerHTML;
    header.appendChild(topMeta);
    if (foot.parentNode) foot.parentNode.removeChild(foot);

    /* Reading-time estimate: ~200 wpm latin, ~400 chars/min CJK. */
    var content = document.querySelector(".page__content");
    if (!content) return;
    var text = content.textContent || "";
    var latin = (text.match(/[A-Za-z0-9]+/g) || []).length;
    var cjk = (text.match(/[\u4e00-\u9fff]/g) || []).length;
    var mins = Math.max(1, Math.round(latin / 200 + cjk / 400));
    var sep = document.createElement("span");
    sep.className = "sep";
    sep.textContent = "\u00b7";
    var rt = document.createElement("span");
    rt.className = "reading-time";
    rt.textContent = mins + " min read";
    topMeta.appendChild(sep);
    topMeta.appendChild(rt);
  })();

  /* ---------- mobile TOC collapse (readability review P2) ---------- */
  /* IA-6 puts the TOC in a card above the article below 64em, but its 12rem
     scrollable menu trapped vertical swipes (the card scrolled instead of the
     page) and pushed the body below the fold. Collapse it into a closed
     <details> so the page scrolls normally until the reader opts in. Desktop
     keeps the sticky sidebar untouched (matchMedia gate). */
  (function collapseMobileToc() {
    if (!window.matchMedia || !window.matchMedia("(max-width: 63.99em)").matches) return;
    var toc = document.querySelector(".post-layout > .sidebar__right .toc");
    if (!toc) return;
    var menu = toc.querySelector(".toc__menu");
    if (!menu || toc.querySelector(".toc-disclosure")) return;
    var details = document.createElement("details");
    details.className = "toc-disclosure";
    var summary = document.createElement("summary");
    var header = toc.querySelector("header");
    if (header) {
      summary.appendChild(header);
    } else {
      summary.textContent = "Contents";
    }
    details.appendChild(summary);
    details.appendChild(menu);
    toc.appendChild(details);
  })();

  /* ---------- reading progress bar ---------- */
  var bar = document.createElement("div");
  bar.id = "reading-progress";
  bar.setAttribute("aria-hidden", "true");
  document.body.appendChild(bar);

  /* ---------- back to top ---------- */
  var topBtn = document.createElement("button");
  topBtn.id = "back-to-top";
  topBtn.type = "button";
  topBtn.setAttribute("aria-label", "Back to top");
  topBtn.innerHTML =
    '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" ' +
    'stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
    '<path d="M12 19V5M5 12l7-7 7 7"/></svg>';
  document.body.appendChild(topBtn);

  /* prefers-reduced-motion (P1-1 3a): evaluated per click so a session-long
     OS-setting flip is honored; the CSS scroll-behavior:auto fallback cannot
     govern JS-explicit behavior. */
  var reduceMotionQuery = window.matchMedia
    ? window.matchMedia("(prefers-reduced-motion: reduce)")
    : null;

  function prefersReducedMotion() {
    return !!(reduceMotionQuery && reduceMotionQuery.matches);
  }

  topBtn.addEventListener("click", function () {
    window.scrollTo({
      top: 0,
      behavior: prefersReducedMotion() ? "auto" : "smooth"
    });
  });

  /* ---------- TOC scrollspy ---------- */
  var tocLinks = Array.prototype.slice.call(
    document.querySelectorAll('.toc a[href^="#"]')
  );
  var headings = tocLinks
    .map(function (a) {
      var id = decodeURIComponent(a.getAttribute("href").slice(1));
      var el = document.getElementById(id);
      return el ? { link: a, el: el } : null;
    })
    .filter(Boolean);

  /* [P2-1] Compositor-only progress: scaleX instead of width — paired with
     visual.css §2, they ship together (either alone makes the bar invisible).
     Writes no longer pollute layout; the per-frame reads stay clean. */
  function updateProgress() {
    if (!bar) return;
    var doc = document.documentElement;
    var max = doc.scrollHeight - doc.clientHeight;
    var y = window.scrollY || doc.scrollTop || 0;
    var pct = max > 0 ? y / max : 0;
    pct = Math.min(1, Math.max(0, pct));
    bar.style.transform = "scaleX(" + pct + ")";
  }

  /* [P1-2/P2-2/P2-6] Chrome state. Scrollspy now measures with
     getBoundingClientRect().top + scrollY: the old el.offsetTop was wrong
     because the theme makes .page__content position:relative, so it became
     the offsetParent and every highlight switched ~200-350px early. Also:
     class toggles only when the active item actually changes (was 21
     classList ops per frame), back-to-top hysteresis (show >500 / hide <400
     kills the boundary flicker), and the active entry auto-scrolls into the
     sticky sidebar. The theme's own Gumshoe sidebar auto-scroll is dead code
     here (aside lacks .sticky); visual.css §3 neutralizes its li.active
     visual leak while the two systems are briefly out of sync. */
  var b2tShown = false;
  var lastActiveLink = null;

  function updateChrome() {
    var y = window.scrollY || 0;

    if (!b2tShown && y > 500) {
      b2tShown = true;
      topBtn.classList.add("show");
    } else if (b2tShown && y < 400) {
      b2tShown = false;
      topBtn.classList.remove("show");
    }

    if (headings.length) {
      var pos = y + 140;
      var current = null;
      for (var i = 0; i < headings.length; i++) {
        var top = headings[i].el.getBoundingClientRect().top + y;
        if (top <= pos) current = headings[i];
        else break;
      }
      if (current && current.link !== lastActiveLink) {
        lastActiveLink = current.link;
        for (var j = 0; j < tocLinks.length; j++) {
          tocLinks[j].classList.toggle("active", tocLinks[j] === current.link);
        }
        scrollActiveIntoView(current.link);
      }
    }
  }

  /* Scroll the active TOC link into the sidebar's own scrollport — instant
     scrollTop (no animation, naturally reduced-motion compliant; never
     scrollIntoView, so the page itself is never dragged). No-op when the
     sidebar is not a scroll container (<64em layout). */
  function scrollActiveIntoView(link) {
    var aside = document.querySelector(".post-layout .sidebar__right");
    if (!aside || aside.scrollHeight <= aside.clientHeight + 1) return;
    var itemRect = link.getBoundingClientRect();
    var asideRect = aside.getBoundingClientRect();
    if (itemRect.top < asideRect.top) {
      aside.scrollTop -= asideRect.top - itemRect.top + 8;
    } else if (itemRect.bottom > asideRect.bottom) {
      aside.scrollTop += itemRect.bottom - asideRect.bottom + 8;
    }
  }

  var ticking = false;
  function onScroll() {
    if (ticking) return;
    ticking = true;
    window.requestAnimationFrame(function () {
      updateProgress();
      updateChrome();
      ticking = false;
    });
  }

  window.addEventListener("scroll", onScroll, { passive: true });
  window.addEventListener("resize", onScroll, { passive: true });
  onScroll();

  /* ---------- day/night theme watcher ---------- */
  /* Re-check the visitor's local clock every 60s; when the 06:00/18:00
     boundary is crossed, update html[data-theme] + theme meta tags and fire
     a document CustomEvent("themechange") — the reskin contract for Giscus
     (and anything else listening). */
  function themeForNow() {
    var hour = new Date().getHours();
    return hour >= 6 && hour < 18 ? "light" : "dark";
  }

  /* [P2-4] Cross-fade the whole page when the clock flips the theme (View
     Transitions: Chrome/Edge 111+, Safari 18+). Unsupported browsers and
     reduced-motion users fall through to the old hard switch — zero
     regression. Known cosmetic: the giscus iframe re-skins ~instantly during
     the fade (postMessage carries no transition); 0.3s blemish, accepted.
     The themechange dispatch below is unchanged. */
  function applyTheme(theme) {
    var root = document.documentElement;
    var commit = function () {
      root.setAttribute("data-theme", theme);
      var cs = document.querySelector('meta[name="color-scheme"]');
      if (cs) cs.setAttribute("content", theme);
      var tc = document.querySelector('meta[name="theme-color"]');
      if (tc) tc.setAttribute("content", theme === "light" ? "#eff1f5" : "#11111b");
    };
    if (!prefersReducedMotion() && typeof document.startViewTransition === "function") {
      try {
        document.startViewTransition(commit);
        return;
      } catch (e) {
        /* fall through to hard switch */
      }
    }
    commit();
  }

  var currentTheme = themeForNow();
  window.setInterval(function () {
    var next = themeForNow();
    if (next !== currentTheme) {
      currentTheme = next;
      applyTheme(next);
      document.dispatchEvent(
        new CustomEvent("themechange", { detail: { theme: next } })
      );
    }
  }, 60000);

  /* ---------- reduced-motion anchor guard (P1-1 3b) ---------- */
  /* The theme bundle's SmoothScroll animates every in-page anchor click;
     its reduced-motion branch uses a bare matchMedia("(prefers-reduced-
     motion)") query (no value) whose engine behavior is unverified. This
     capture-phase guard runs before it and only acts when the system
     setting is definitively reduce: instant jump, 20px offset (matching
     SmoothScroll), empty hash → top, URL and focus semantics preserved.
     Normal users are untouched (SmoothScroll still handles them).
     Known residue: popstate (back/forward hash) still animates — bundle-
     level, out of scope. */
  document.addEventListener(
    "click",
    function (event) {
      if (!prefersReducedMotion()) return;
      if (
        event.defaultPrevented ||
        event.button !== 0 ||
        event.metaKey ||
        event.ctrlKey ||
        event.shiftKey ||
        event.altKey
      ) {
        return;
      }
      var link =
        event.target && event.target.closest
          ? event.target.closest('a[href*="#"]')
          : null;
      if (!link || link.hasAttribute("data-scroll-ignore")) return;
      if (link.hostname !== location.hostname) return;
      if (link.pathname !== location.pathname) return;
      var hash;
      try {
        hash = decodeURIComponent(link.hash);
      } catch (e) {
        hash = link.hash;
      }
      event.preventDefault();
      event.stopPropagation();
      if (hash === "" || hash === "#") {
        window.scrollTo(0, 0); /* instant; matches SmoothScroll topOnEmptyHash */
        return;
      }
      var target;
      try {
        target = document.querySelector(hash);
      } catch (e) {
        target = null;
      }
      if (!target) return;
      var doc = document.documentElement;
      var max = doc.scrollHeight - doc.clientHeight;
      var targetTop =
        target.getBoundingClientRect().top +
        (window.scrollY || doc.scrollTop || 0) -
        20; /* SmoothScroll offset:20 */
      window.scrollTo(0, Math.min(Math.max(0, targetTop), Math.max(0, max)));
    },
    true /* capture: runs before SmoothScroll's bubble-phase handler */
  );
})();