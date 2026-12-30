/* Blog reading-experience enhancements: progress bar, back-to-top, TOC scrollspy,
   article sidebar layout, day/night theme watcher. */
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
  topBtn.addEventListener("click", function () {
    window.scrollTo({ top: 0, behavior: "smooth" });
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

  function updateProgress() {
    var doc = document.documentElement;
    var max = doc.scrollHeight - doc.clientHeight;
    var y = window.scrollY || doc.scrollTop || 0;
    var pct = max > 0 ? y / max : 0;
    bar.style.width = Math.min(1, Math.max(0, pct)) * 100 + "%";
  }

  function updateChrome() {
    var y = window.scrollY || 0;
    topBtn.classList.toggle("show", y > 500);

    if (headings.length) {
      var pos = y + 140;
      var current = null;
      for (var i = 0; i < headings.length; i++) {
        if (headings[i].el.offsetTop <= pos) current = headings[i];
        else break;
      }
      for (var j = 0; j < tocLinks.length; j++) {
        tocLinks[j].classList.toggle(
          "active",
          current !== null && tocLinks[j] === current.link
        );
      }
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

  function applyTheme(theme) {
    document.documentElement.setAttribute("data-theme", theme);
    var cs = document.querySelector('meta[name="color-scheme"]');
    if (cs) cs.setAttribute("content", theme);
    var tc = document.querySelector('meta[name="theme-color"]');
    if (tc) tc.setAttribute("content", theme === "light" ? "#eff1f5" : "#11111b");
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
})();