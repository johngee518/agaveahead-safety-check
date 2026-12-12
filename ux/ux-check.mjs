// Daily UX crawl of the whole sitemap. Playwright + axe-core, plus a small Lighthouse sample.
// Free, no secrets, read-only. Never clicks Amazon links (only checks they exist). See UXCHECK.md.
//
//   BASE_URL=https://agaveahead.com node ux-check.mjs
//   env: CRAWL_BUDGET_MIN (default 8), CONCURRENCY (default 4), SKIP_LIGHTHOUSE=1, MAX_URLS (debug)
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright-core";
import AxeBuilder from "@axe-core/playwright";

const HERE = path.dirname(fileURLToPath(import.meta.url));
let BASE = (process.env.BASE_URL || "https://agaveahead.com").replace(/\/$/, "");
// Cloudflare may challenge or 403 GitHub's datacenter IPs on the custom domain. If so, fall back to the Pages
// alias, which serves the same production deploy. The report says which host was crawled.
const FALLBACK_BASE = (process.env.FALLBACK_BASE_URL || "").replace(/\/$/, "");
let fellBack = null;
const BROWSER_UA = "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36 AgaveAhead-UXCheck/1.0";
const BUDGET_MS = Number(process.env.CRAWL_BUDGET_MIN || 8) * 60 * 1000;
const CONC = Number(process.env.CONCURRENCY || 4);
const OUT = process.env.OUT_DIR || path.join(HERE, "out");
const allow = JSON.parse(fs.readFileSync(path.join(HERE, "allowlist.json"), "utf8"));
const started = Date.now();
fs.mkdirSync(OUT, { recursive: true });

const SEV = { high: 3, medium: 2, low: 1 };
const findings = [];
const add = (severity, type, url, width, detail, extra = {}) => findings.push({ severity, type, url, width, detail, ...extra });
const inAllow = (list, s) => list.some((x) => String(s).toLowerCase().includes(x.toLowerCase()));
const pathOf = (u) => { try { const x = new URL(u); return x.pathname + x.search; } catch { return u; } };
const ignoredPath = (p) => allow.ignoreUrlPatterns.some((re) => new RegExp(re).test(p));

function chromePath() {
  for (const p of [process.env.CHROME_PATH, "/usr/bin/google-chrome", "/usr/bin/google-chrome-stable", "/usr/bin/chromium", "/usr/bin/chromium-browser"]) {
    if (p && fs.existsSync(p)) return p;
  }
  throw new Error("No Chrome found. Set CHROME_PATH.");
}

async function getSitemap() {
  const tries = [];
  for (const base of [BASE, FALLBACK_BASE].filter(Boolean)) {
    for (const ua of ["AgaveAhead-UXCheck/1.0", BROWSER_UA]) {
      const res = await fetch(base + "/sitemap.xml", { headers: { "user-agent": ua } }).catch((e) => ({ ok: false, status: "fetch-error " + e.message, headers: new Headers() }));
      if (res.ok) {
        if (base !== BASE) { fellBack = `${BASE} returned ${tries.join("; ")}; crawled ${base} instead`; BASE = base; }
        const xml = await res.text();
        const urls = [...xml.matchAll(/<loc>([^<]+)<\/loc>/g)].map((m) => m[1].trim().replace("https://agaveahead.com", BASE));
        return [...new Set(urls)];
      }
      tries.push(`${base} ${res.status} (cf-mitigated: ${res.headers.get("cf-mitigated") || "-"}, server: ${res.headers.get("server") || "-"}, ua ${ua.slice(0, 12)})`);
    }
  }
  throw new Error("sitemap unreachable: " + tries.join(" | "));
}

// Template key: dedupe pages that share a template for the heavier checks (axe, menu, 320/1440 spot).
function templateKey(u) {
  const p = new URL(u).pathname;
  const parts = p.split("/").filter(Boolean);
  let lang = "";
  if (parts[0] && /^(es|fr|pt|de|zh|ja|ko|vi|hi)$/.test(parts[0])) lang = parts.shift() + ":";
  if (!parts.length) return lang + "home";
  if (parts.length === 1) return lang + parts[0];
  return lang + parts[0] + "/*";
}

const BLOCK = (url) => { try { const h = new URL(url).hostname; return allow.blockedHosts.some((b) => h === b || h.endsWith("." + b)); } catch { return false; } };

async function newCtx(browser, width, { bypassCSP = false } = {}) {
  const ctx = await browser.newContext({
    viewport: { width, height: width < 700 ? 800 : 900 },
    deviceScaleFactor: 1,
    isMobile: width < 700,
    bypassCSP,
    userAgent: BROWSER_UA,
  });
  await ctx.route("**/*", (route) => (BLOCK(route.request().url()) ? route.abort() : route.continue()));
  return ctx;
}

// ---- in-page checks (run in the browser) ----
const pageChecks = () => {
  const out = {};
  const vw = document.documentElement.clientWidth;
  const docW = document.documentElement.scrollWidth;
  out.vw = vw; out.docW = docW;
  const sel = (el) => {
    if (!el || !el.tagName) return "";
    let s = el.tagName.toLowerCase();
    if (el.id) s += "#" + el.id;
    const c = (el.getAttribute("class") || "").trim().split(/\s+/).filter(Boolean).slice(0, 2).join(".");
    if (c) s += "." + c;
    return s;
  };
  // checkVisibility also treats content inside a closed <details> (e.g. the homepage's lazy full-week table) as hidden.
  const visible = (el) => { const r = el.getBoundingClientRect(); const cs = getComputedStyle(el); return r.width > 0 && r.height > 0 && cs.visibility !== "hidden" && cs.display !== "none" && (!el.checkVisibility || el.checkVisibility({ checkVisibilityCSS: true })); };
  const scrollParent = (el) => {
    for (let p = el.parentElement; p && p !== document.body; p = p.parentElement) {
      const o = getComputedStyle(p).overflowX;
      if (o === "auto" || o === "scroll" || o === "hidden" || o === "clip") return p;
    }
    return null;
  };

  // 1. horizontal overflow
  out.overflow = [];
  if (docW > vw + 1) {
    for (const el of document.querySelectorAll("body *")) {
      if (out.overflow.length >= 4) break;
      const cs = getComputedStyle(el);
      if (cs.position === "fixed" || !visible(el)) continue;
      const r = el.getBoundingClientRect();
      if (r.right > vw + 1 && !scrollParent(el)) out.overflow.push(`${sel(el)} right=${Math.round(r.right)}px (viewport ${vw}px)`);
    }
  }

  // 2. broken images (after lazy images had a chance to load)
  out.brokenImgs = [...document.images].filter((i) => i.complete && i.naturalWidth === 0 && (i.currentSrc || i.src)).map((i) => (i.currentSrc || i.src).replace(location.origin, "")).slice(0, 5);

  // 3. tap targets < 24x24 (WCAG 2.2 AA 2.5.8). Exceptions: inline links in running text, hidden skip-links, spacing exception.
  const targets = [...document.querySelectorAll("a[href], button, input:not([type=hidden]), select, textarea, summary, [role=button]")].filter(visible).slice(0, 500);
  const rects = targets.map((el) => ({ el, r: el.getBoundingClientRect() }));
  const inlineInText = (el) => {
    if (el.tagName !== "A") return false;
    if (getComputedStyle(el).display !== "inline") return false;
    let p = el.parentElement; // climb out of <strong>/<em>/<span> to the block that holds the sentence
    while (p && p.parentElement && getComputedStyle(p).display === "inline") p = p.parentElement;
    if (!p) return false;
    const text = (p.textContent || "").replace(/\s+/g, " ").trim();
    return text.length - (el.textContent || "").trim().length > 12 && text.split(" ").length > 6;
  };
  const circleHitsRect = (cx, cy, r) => { const nx = Math.max(r.left, Math.min(cx, r.right)); const ny = Math.max(r.top, Math.min(cy, r.bottom)); return (nx - cx) ** 2 + (ny - cy) ** 2 < 144; };
  out.smallTargets = [];
  for (const t of rects) {
    if (t.r.width >= 24 && t.r.height >= 24) continue;
    if (t.el.classList.contains("skip-link") || t.r.right < 0 || t.r.bottom < 0 || t.r.left > vw) continue;
    if (inlineInText(t.el)) continue;
    if (t.el.type === "checkbox" || t.el.type === "radio") { if (t.el.closest("label")) continue; }
    const cx = t.r.left + t.r.width / 2, cy = t.r.top + t.r.height / 2;
    const crowded = rects.some((o) => o !== t.el && o.el !== t.el && !t.el.contains(o.el) && !o.el.contains(t.el) && circleHitsRect(cx, cy, o.r));
    if (!crowded) continue; // spacing exception: the 24px circle is clear of every other target
    out.smallTargets.push(`${sel(t.el)} ${Math.round(t.r.width)}x${Math.round(t.r.height)} "${(t.el.textContent || t.el.getAttribute("aria-label") || "").trim().slice(0, 30)}"`);
  }

  // 4. clipped text (overflow hidden/clip with text wider than its box, not an intentional ellipsis)
  out.clipped = [];
  for (const el of document.querySelectorAll("h1,h2,h3,h4,p,li,a,span,td,th,button,label,div")) {
    if (out.clipped.length >= 4) break;
    if (!el.children.length && !(el.textContent || "").trim()) continue;
    const cs = getComputedStyle(el);
    if (!/hidden|clip/.test(cs.overflowX) || cs.textOverflow === "ellipsis") continue;
    if (el.clientWidth <= 4 || el.classList.contains("sr-only")) continue; // visually-hidden helpers are clipped on purpose
    if (el.scrollWidth > el.clientWidth + 2 && el.clientWidth > 0 && visible(el) && (el.textContent || "").trim().length > 3)
      out.clipped.push(`${sel(el)} content ${el.scrollWidth}px in ${el.clientWidth}px: "${el.textContent.trim().slice(0, 40)}"`);
  }

  // 5. navigation present
  const nav = document.querySelector("#main-nav");
  const mb = document.querySelector(".menu-btn");
  out.hasNav = !!nav; out.hasMenuBtn = !!mb;
  out.navVisible = nav ? visible(nav) : false;
  out.menuBtnVisible = mb ? visible(mb) : false;
  out.hasH1 = document.querySelectorAll("h1").length;
  out.hasMain = !!document.querySelector("main");

  // 6. empty states
  out.empty = [];
  for (const t of document.querySelectorAll("table")) {
    if (!visible(t)) continue;
    const rows = t.querySelectorAll("tbody tr").length;
    if (t.querySelector("thead") && rows === 0) out.empty.push(`empty table ${sel(t)}`);
  }
  for (const l of document.querySelectorAll("main ul, main ol")) {
    if (visible(l) && l.querySelectorAll(":scope > li").length === 0 && !l.hasAttribute("hidden") && !l.id) out.empty.push(`empty list ${sel(l)}`);
  }
  const txt = (document.querySelector("main") || document.body).innerText || "";
  out.textLen = txt.trim().length;
  out.noResultsText = /\b(no results|nothing found|0 results|no matches)\b/i.test(txt);

  // 7. links that point nowhere
  out.badLinks = [...document.querySelectorAll("a")].filter((a) => { const h = a.getAttribute("href"); return h === "" || h === "#" || h === null || /^javascript:/i.test(h || ""); }).filter(visible).map((a) => sel(a) + ' "' + (a.textContent || "").trim().slice(0, 30) + '"').slice(0, 3);

  // internal links for the 404 pass
  out.links = [...new Set([...document.querySelectorAll("a[href]")].map((a) => a.getAttribute("href")).filter((h) => h && h.startsWith("/") && !h.startsWith("//")).map((h) => h.split("#")[0]))].slice(0, 400);
  out.amazon = [...document.querySelectorAll('a[href*="amazon.com"]')].length;
  return out;
};

const clsScript = () => {
  window.__cls = 0; window.__lcp = 0;
  try { new PerformanceObserver((l) => { for (const e of l.getEntries()) if (!e.hadRecentInput) window.__cls += e.value; }).observe({ type: "layout-shift", buffered: true }); } catch {}
  try { new PerformanceObserver((l) => { for (const e of l.getEntries()) window.__lcp = e.startTime; }).observe({ type: "largest-contentful-paint", buffered: true }); } catch {}
};

// Lazy images only load near the viewport. Flip them to eager and wait (max 2.5 s) so broken ones show up
// without a slow scroll-through.
async function loadLazyImages(page) {
  await page.evaluate(async () => {
    const imgs = [...document.images].filter((i) => !i.complete);
    imgs.forEach((i) => { i.loading = "eager"; });
    await Promise.race([
      Promise.all(imgs.map((i) => new Promise((res) => { i.addEventListener("load", res, { once: true }); i.addEventListener("error", res, { once: true }); }))),
      new Promise((res) => setTimeout(res, 2500)),
    ]);
  });
}

const stats = { pages: 0, checks: 0, skippedByBudget: 0, bySeen: new Map(), internalLinks: new Set() };

async function cheapCheck(browser, url, width, ctxHolder) {
  const p = pathOf(url);
  const page = await ctxHolder.ctx.newPage();
  const consoleErrs = [], failed = [], bad4xx = [];
  page.on("console", (m) => { if (m.type() === "error" && !inAllow(allow.ignoreConsole, m.text())) consoleErrs.push(m.text().slice(0, 200)); });
  page.on("pageerror", (e) => consoleErrs.push("pageerror: " + String(e.message).slice(0, 200)));
  page.on("response", (r) => { try { const u = new URL(r.url()); if (u.origin === new URL(BASE).origin && r.status() >= 400 && !ignoredPath(u.pathname)) bad4xx.push(`${r.status()} ${u.pathname}`); } catch {} });
  page.on("requestfailed", (r) => { if (!BLOCK(r.url()) && new URL(r.url()).origin === new URL(BASE).origin) failed.push(`${r.failure()?.errorText} ${pathOf(r.url())}`); });
  await page.addInitScript(clsScript);
  let status = 0, loadMs = 0;
  try {
    const t0 = Date.now();
    const res = await page.goto(url, { waitUntil: "load", timeout: 30000 });
    status = res ? res.status() : 0;
    loadMs = Date.now() - t0;
    await page.waitForTimeout(250);
    await loadLazyImages(page);
  } catch (e) {
    add("high", "load-failed", p, width, String(e.message).split("\n")[0].slice(0, 160));
    await page.close();
    return null;
  }
  if (status >= 400 || status === 0) add("high", "http-status", p, width, `HTTP ${status}`);
  const r = await page.evaluate(pageChecks);
  const perf = await page.evaluate(() => ({ cls: window.__cls || 0, lcp: window.__lcp || 0 }));
  stats.checks++;

  if (r.docW > r.vw + 1) add("high", "horizontal-overflow", p, width, `page is ${r.docW}px wide in a ${r.vw}px viewport`, { examples: r.overflow });
  if (r.brokenImgs.length) add("high", "broken-image", p, width, `${r.brokenImgs.length} broken image(s)`, { examples: r.brokenImgs });
  if (consoleErrs.length) add("high", "console-error", p, width, `${consoleErrs.length} console error(s)`, { examples: [...new Set(consoleErrs)].slice(0, 3) });
  const uniq4 = [...new Set(bad4xx)];
  if (uniq4.length) add("high", "request-4xx-5xx", p, width, `${uniq4.length} first-party request(s) failed`, { examples: uniq4.slice(0, 4) });
  if (failed.length) add("medium", "request-failed", p, width, `${failed.length} first-party request(s) failed to load`, { examples: [...new Set(failed)].slice(0, 3) });
  if (r.smallTargets.length) add("medium", "tap-target-small", p, width, `${r.smallTargets.length} interactive element(s) under 24x24 CSS px with no spacing exception`, { examples: r.smallTargets.slice(0, 4) });
  if (perf.cls > 0.1) add(perf.cls > 0.25 ? "medium" : "low", "layout-shift", p, width, `CLS ${perf.cls.toFixed(3)}`);
  if (loadMs > 4000) add("low", "slow-load", p, width, `load event took ${loadMs} ms (blocked third parties, CI network)`);
  if (perf.lcp > 4000) add("low", "slow-lcp", p, width, `LCP ${Math.round(perf.lcp)} ms`);
  if (r.clipped.length) add("low", "clipped-text", p, width, `${r.clipped.length} element(s) clip their text`, { examples: r.clipped });
  if (r.badLinks.length) add("low", "dead-link-target", p, width, `${r.badLinks.length} visible link(s) with an empty or # href`, { examples: r.badLinks });
  if (r.empty.length) add("low", "empty-state", p, width, r.empty.length + " empty table/list", { examples: r.empty.slice(0, 3) });
  if (r.noResultsText && !/^\/(search|find)\//.test(p)) add("low", "empty-state", p, width, "shows a 'no results' style message");
  if (!r.hasH1 || r.hasH1 > 1) add("low", "heading", p, width, `${r.hasH1} <h1> elements`);
  if (!r.hasMain) add("medium", "landmark", p, width, "no <main> landmark");
  if (r.textLen < 120 && !/^\/(search|find|404)/.test(p)) add("low", "thin-or-empty-page", p, width, `only ${r.textLen} characters of main text`);
  if (!r.hasNav || !(r.navVisible || r.menuBtnVisible)) add("high", "nav-missing", p, width, `nav ${r.hasNav ? "present but hidden" : "missing"} and menu button ${r.hasMenuBtn ? (r.menuBtnVisible ? "visible" : "hidden") : "missing"}`);
  else if (width < 1100 && !r.menuBtnVisible) add("high", "menu-button-missing", p, width, "no visible menu button below 1100px");
  else if (width >= 1100 && !r.navVisible) add("high", "nav-hidden-desktop", p, width, "main nav not visible on desktop");
  for (const l of r.links) stats.internalLinks.add(l);
  await page.close();
  return r;
}

// Menu button must open the nav below 1100px (sampled per template).
async function menuCheck(ctx, url, width) {
  const page = await ctx.newPage();
  try {
    await page.goto(url, { waitUntil: "load", timeout: 30000 });
    const btn = page.locator(".menu-btn");
    if (!(await btn.isVisible())) return;
    await btn.click({ timeout: 3000 });
    await page.waitForTimeout(250);
    const open = await page.evaluate(() => { const h = document.querySelector(".site-header"); const n = document.querySelector("#main-nav"); const b = document.querySelector(".menu-btn"); const r = n.getBoundingClientRect(); return { cls: h.classList.contains("menu-open"), exp: b.getAttribute("aria-expanded"), vis: r.width > 0 && r.height > 0 && getComputedStyle(n).visibility !== "hidden" && getComputedStyle(n).display !== "none", inView: r.bottom > 0 && r.left >= -1 && r.right <= document.documentElement.clientWidth + 1 }; });
    if (!open.cls || open.exp !== "true" || !open.vis) add("high", "menu-button-broken", pathOf(url), width, `menu click did not open the nav (class ${open.cls}, aria-expanded ${open.exp}, nav visible ${open.vis})`);
    else if (!open.inView) add("medium", "menu-offscreen", pathOf(url), width, "opened nav extends outside the viewport");
    await page.keyboard.press("Escape");
    await page.waitForTimeout(150);
    const closed = await page.evaluate(() => document.querySelector(".menu-btn").getAttribute("aria-expanded"));
    if (closed !== "false") add("low", "menu-escape", pathOf(url), width, "Escape does not close the menu");
  } catch (e) { add("medium", "menu-check-error", pathOf(url), width, String(e.message).split("\n")[0].slice(0, 120)); }
  finally { await page.close(); }
}

// Search empty state (sampled once).
async function searchEmpty(ctx, width) {
  const page = await ctx.newPage();
  try {
    await page.goto(BASE + "/find/?q=zzzzqqxx", { waitUntil: "load", timeout: 30000 });
    await page.waitForTimeout(2500);
    const t = await page.evaluate(() => (document.querySelector("main") || document.body).innerText || "");
    if (!/no results|nothing|didn.?t find|0 results|no matches|try/i.test(t)) add("medium", "empty-state", "/find/?q=zzzzqqxx", width, "search with no matches shows no explanation");
  } catch (e) { add("low", "empty-state", "/find/?q=zzzzqqxx", width, "could not test: " + String(e.message).split("\n")[0].slice(0, 100)); }
  finally { await page.close(); }
}

async function axePage(ctx, url, width) {
  const page = await ctx.newPage();
  try {
    await page.goto(url, { waitUntil: "load", timeout: 30000 });
    await page.waitForTimeout(400);
    const res = await new AxeBuilder({ page }).withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa", "best-practice"]).disableRules(allow.ignoreAxeRules).analyze();
    for (const v of res.violations) {
      let sev = v.impact === "critical" || v.impact === "serious" ? "high" : v.impact === "moderate" ? "medium" : "low";
      if (v.tags.includes("best-practice") && !v.tags.some((t) => t.startsWith("wcag"))) sev = "low"; // best-practice only, not a WCAG failure
      add(sev, "axe:" + v.id, pathOf(url), width, `${v.help} (${v.nodes.length} node${v.nodes.length > 1 ? "s" : ""})`, { examples: v.nodes.slice(0, 2).map((n) => n.target.join(" ") + " :: " + (n.failureSummary || "").split("\n")[1]?.trim().slice(0, 120)), impact: v.impact, helpUrl: v.helpUrl });
    }
  } catch (e) { add("low", "axe-error", pathOf(url), width, String(e.message).split("\n")[0].slice(0, 120)); }
  finally { await page.close(); }
}

// Each phase has a deadline (ms since start) so one slow phase can never starve the rest. Skips are counted and
// reported, never silent.
async function pool(items, n, fn, deadline = BUDGET_MS) {
  let i = 0;
  await Promise.all(Array.from({ length: n }, async () => {
    while (i < items.length) { const item = items[i++]; if (Date.now() - started > deadline) { stats.skippedByBudget++; continue; } await fn(item); }
  }));
}

async function checkInternalLinks(urls) {
  const known = new Set(urls.map((u) => new URL(u).pathname));
  const todo = [...stats.internalLinks].filter((l) => !known.has(l.split("?")[0]) && !ignoredPath(l) && !/\.(png|jpg|jpeg|webp|svg|ico|woff2?|xml|txt|json|css|js)$/i.test(l)).slice(0, 500);
  let checked = 0, bad = 0;
  const linkDeadline = Date.now() - started + 45000; // own 45 s allowance, independent of the crawl budget
  await pool(todo, 8, async (l) => {
    try {
      const r = await fetch(BASE + l, { redirect: "follow", headers: { "user-agent": "AgaveAhead-UXCheck/1.0" } });
      checked++;
      if (r.status >= 400) { bad++; add("high", "broken-internal-link", l, null, `linked from the site but returns HTTP ${r.status}`); }
    } catch (e) { add("medium", "broken-internal-link", l, null, "fetch failed: " + String(e.message).slice(0, 80)); }
  }, linkDeadline);
  return { checked, total: todo.length, bad };
}

async function lighthouseSample(urls) {
  if (process.env.SKIP_LIGHTHOUSE) return [];
  const { launch } = await import("chrome-launcher");
  const { default: lighthouse } = await import("lighthouse");
  const pick = (re) => urls.find((u) => re.test(new URL(u).pathname));
  const sample = [BASE + "/", pick(/^\/blog\/[^/]+\/$/), pick(/^\/issues\/\d{4}-\d{2}-\d{2}\/$/), pick(/^\/brands\/[^/]+\/$/), pick(/^\/filers\/$/)].filter(Boolean);
  const results = [];
  const chrome = await launch({ chromePath: chromePath(), chromeFlags: ["--headless=new", "--no-sandbox", "--disable-gpu"] });
  try {
    for (const u of sample) {
      if (Date.now() - started > BUDGET_MS + 150000) break;
      try {
        const r = await lighthouse(u, { port: chrome.port, output: "json", logLevel: "error", onlyCategories: ["performance", "accessibility", "best-practices", "seo"], blockedUrlPatterns: allow.blockedHosts.map((h) => `*${h}*`) });
        const c = r.lhr.categories;
        const row = { url: pathOf(u), performance: Math.round(c.performance.score * 100), accessibility: Math.round(c.accessibility.score * 100), bestPractices: Math.round(c["best-practices"].score * 100), seo: Math.round(c.seo.score * 100), lcp: Math.round(r.lhr.audits["largest-contentful-paint"].numericValue), cls: +(r.lhr.audits["cumulative-layout-shift"].numericValue).toFixed(3), tbt: Math.round(r.lhr.audits["total-blocking-time"].numericValue) };
        results.push(row);
        // Which audits failed (Cloudflare's own injected /cdn-cgi/ scripts are third-party noise, see allowlist.json).
        const failing = (cat) => c[cat].auditRefs.map((ref) => r.lhr.audits[ref.id]).filter((au) => au.score !== null && au.score < 1 && !(au.details?.items?.length && au.details.items.every((it) => String(it.source?.url || it.url || "").includes("/cdn-cgi/")))).map((au) => au.id);
        const bpFail = failing("best-practices"), a11yFail = failing("accessibility");
        if (!bpFail.length) row.bestPractices = Math.max(row.bestPractices, 100); // only Cloudflare-injected noise failed
        row.failingA11y = a11yFail; row.failingBestPractices = bpFail;
        // Same bars as the deploy gate (perf >= 85, a11y >= 95). CI runners are noisy, so perf misses are low.
        if (row.accessibility < 95) add("medium", "lighthouse:a11y", row.url, 412, `Lighthouse accessibility ${row.accessibility} (< 95): ${a11yFail.join(", ")}`);
        if (row.performance < 85) add("low", "lighthouse:perf", row.url, 412, `Lighthouse performance ${row.performance} (< 85; CI noise is common)`);
        if (row.bestPractices < 90) add("low", "lighthouse:best-practices", row.url, 412, `Lighthouse best practices ${row.bestPractices}: ${bpFail.join(", ")}`);
        if (row.seo < 90) add("low", "lighthouse:seo", row.url, 412, `Lighthouse SEO ${row.seo}`);
      } catch (e) { add("low", "lighthouse-error", pathOf(u), 412, String(e.message).split("\n")[0].slice(0, 120)); }
    }
  } finally { await chrome.kill(); }
  return results;
}

(async () => {
  const urlsAll = await getSitemap();
  let urls = urlsAll.filter((u) => !ignoredPath(pathOf(u)));
  if (process.env.MAX_URLS) urls = urls.slice(0, Number(process.env.MAX_URLS));
  console.log(`sitemap: ${urlsAll.length} URLs, crawling ${urls.length} at ${BASE}`);
  const browser = await chromium.launch({ executablePath: chromePath(), args: ["--no-sandbox", "--disable-gpu"] });

  // Probe the home page in a real browser; a bot challenge there means the whole crawl would be noise.
  {
    const ctx = await newCtx(browser, 390); const pg = await ctx.newPage();
    const res = await pg.goto(BASE + "/", { waitUntil: "load", timeout: 30000 }).catch(() => null);
    const blocked = !res || res.status() >= 400 || /just a moment|attention required/i.test(await pg.title().catch(() => ""));
    await ctx.close();
    if (blocked && FALLBACK_BASE && BASE !== FALLBACK_BASE) {
      fellBack = `browser got ${res ? res.status() : "no response"} from ${BASE}; crawled ${FALLBACK_BASE} instead`;
      const old = BASE; BASE = FALLBACK_BASE;
      urls = urls.map((u) => u.replace(old, BASE));
      urlsAll.forEach((u, i) => { urlsAll[i] = u.replace(old, BASE); });
    } else if (blocked) { throw new Error(`home page blocked for the browser (${res ? res.status() : "no response"}) at ${BASE}`); }
  }
  if (fellBack) console.log("FALLBACK:", fellBack);

  // Pass 1: every URL at 390 and 1280 (cheap checks). Contexts are reused per worker slot for speed.
  for (const width of [390, 1280]) {
    const holders = Array.from({ length: CONC }, () => ({ ctx: null }));
    for (const h of holders) h.ctx = await newCtx(browser, width);
    let slot = 0;
    await pool(urls, CONC, async (u) => {
      const h = holders[slot++ % CONC];
      try { await cheapCheck(browser, u, width, h); } catch (e) { add("low", "check-error", pathOf(u), width, String(e.message).split("\n")[0].slice(0, 120)); }
    }, BUDGET_MS * 0.8);
    for (const h of holders) await h.ctx.close();
    console.log(`width ${width} done, ${Math.round((Date.now() - started) / 1000)}s elapsed`);
  }

  // Template samples: axe at 390 + 1280, menu button below 1100, spot widths 320 and 1440.
  const groups = new Map();
  for (const u of urls) { const k = templateKey(u); if (!groups.has(k)) groups.set(k, []); groups.get(k).push(u); }
  const sample = [];
  // English templates: 2 pages per wildcard group, 1 per single page. Translated pages share the English templates,
  // so one language per day (rotating by day of year) gets the full group sample; the others get their home page.
  const LANGS = ["es", "fr", "pt", "de", "zh", "ja", "ko", "vi", "hi"];
  const dayOfYear = Math.floor((Date.now() - Date.UTC(new Date().getUTCFullYear(), 0, 0)) / 86400000);
  const todayLang = LANGS[dayOfYear % LANGS.length];
  for (const [k, list] of groups) {
    const lang = k.includes(":") ? k.split(":")[0] : "";
    if (lang && lang !== todayLang && k !== lang + ":home") continue;
    sample.push(...list.slice(0, k.includes("/*") && !lang ? 2 : 1));
  }
  // always include newest posts + issue (the pages that change daily)
  console.log(`template groups: ${groups.size}, sampled pages: ${sample.length}`);
  for (const width of [390, 1280]) {
    const ctx = await newCtx(browser, width, { bypassCSP: true }); // axe needs to inject its script; the CSP itself is checked in pass 1
    await pool(sample, CONC, (u) => axePage(ctx, u, width), BUDGET_MS);
    await ctx.close();
  }
  for (const width of [320, 390, 768, 1024]) {
    const ctx = await newCtx(browser, width);
    await pool([...new Set([BASE + "/", ...sample.filter((_, i) => i % 3 === 0)])].slice(0, 12), CONC, (u) => menuCheck(ctx, u, width), BUDGET_MS);
    await ctx.close();
  }
  for (const width of [320, 1440]) {
    const holder = { ctx: await newCtx(browser, width) };
    await pool(sample, CONC, async (u) => { try { await cheapCheck(browser, u, width, holder); } catch (e) { add("low", "check-error", pathOf(u), width, String(e.message).split("\n")[0].slice(0, 120)); } }, BUDGET_MS);
    await holder.ctx.close();
  }
  { const ctx = await newCtx(browser, 390); await searchEmpty(ctx, 390); await ctx.close(); }
  await browser.close();

  const linkStats = await checkInternalLinks(urlsAll);
  const lh = await lighthouseSample(urlsAll);

  // Merge duplicates: same type + same URL across widths -> one row listing the widths.
  const merged = new Map();
  for (const f of findings) {
    const key = `${f.type}|${f.url}|${f.detail}`;
    const m = merged.get(key);
    if (m) { if (f.width && !m.widths.includes(f.width)) m.widths.push(f.width); }
    else merged.set(key, { ...f, widths: f.width ? [f.width] : [] });
  }
  const rows = [...merged.values()].map(({ width, ...r }) => r).sort((a, b) => SEV[b.severity] - SEV[a.severity] || a.type.localeCompare(b.type) || a.url.localeCompare(b.url));
  const byType = {};
  for (const r of rows) { const k = `${r.severity}:${r.type}`; byType[k] = (byType[k] || 0) + 1; }
  const report = {
    generated_at: new Date().toISOString(),
    base: BASE,
    fallback: fellBack,
    duration_s: Math.round((Date.now() - started) / 1000),
    sitemap_urls: urlsAll.length,
    crawled_urls: urls.length,
    skipped_by_budget: stats.skippedByBudget,
    widths: { all_urls: [390, 1280], sampled: [320, 1440], axe: [390, 1280], menu: [320, 390, 768, 1024] },
    template_groups: groups.size,
    sampled_pages: sample.length,
    internal_links: linkStats,
    totals: { high: rows.filter((r) => r.severity === "high").length, medium: rows.filter((r) => r.severity === "medium").length, low: rows.filter((r) => r.severity === "low").length },
    by_type: byType,
    lighthouse: lh,
    findings: rows,
  };
  fs.writeFileSync(path.join(OUT, "ux-report.json"), JSON.stringify(report, null, 2));

  const md = [];
  md.push(`# UX check ${report.generated_at.slice(0, 10)}`, "");
  if (fellBack) md.push(`> **Heads up:** ${fellBack}. Cloudflare is blocking GitHub runner traffic to the custom domain; zone-level things (headers, CDN) were not tested this run.`, "");
  md.push(`${report.crawled_urls}/${report.sitemap_urls} sitemap URLs at 390 + 1280, ${report.sampled_pages} template-sampled pages with axe, menu, 320 and 1440 spot checks. ${report.duration_s}s.${report.skipped_by_budget ? ` **${report.skipped_by_budget} page-checks skipped by the time budget.**` : ""}`, "");
  md.push(`**High ${report.totals.high} · Medium ${report.totals.medium} · Low ${report.totals.low}** (distinct URL/issue rows)`, "");
  if (lh.length) { md.push("## Lighthouse sample (mobile)", "", "| URL | Perf | A11y | BP | SEO | LCP ms | CLS |", "|---|---|---|---|---|---|---|", ...lh.map((r) => `| ${r.url} | ${r.performance} | ${r.accessibility} | ${r.bestPractices} | ${r.seo} | ${r.lcp} | ${r.cls} |`), ""); }
  md.push(`Internal links not in the sitemap checked: ${linkStats.checked}/${linkStats.total}, ${linkStats.bad} broken.`, "");
  for (const sev of ["high", "medium", "low"]) {
    const list = rows.filter((r) => r.severity === sev);
    if (!list.length) continue;
    md.push(`## ${sev.toUpperCase()} (${list.length})`, "");
    const types = {};
    for (const r of list) (types[r.type] ||= []).push(r);
    for (const [t, rs] of Object.entries(types)) {
      md.push(`### ${t} (${rs.length})`);
      const pats = new Map();
      for (const r of rs) { const k = (r.examples?.[0] || r.detail).replace(/\d+/g, "N").slice(0, 90); const e = pats.get(k) || { n: 0, sample: r.examples?.[0] || r.detail }; e.n++; pats.set(k, e); }
      if (rs.length > 3 && pats.size < rs.length) md.push(`Patterns: ` + [...pats.values()].sort((a, b) => b.n - a.n).slice(0, 3).map((e) => `${e.n} pages \`${String(e.sample).slice(0, 80)}\``).join("; "));
      for (const r of rs.slice(0, 8)) md.push(`- \`${r.url}\` @ ${r.widths.join("/") || "n/a"}: ${r.detail}${r.examples?.length ? " — e.g. " + r.examples.slice(0, 2).map((e) => "`" + String(e).slice(0, 110) + "`").join("; ") : ""}`);
      if (rs.length > 8) md.push(`- … and ${rs.length - 8} more (see ux-report.json)`);
      md.push("");
    }
  }
  if (!rows.length) md.push("No findings.", "");
  fs.writeFileSync(path.join(OUT, "ux-report.md"), md.join("\n"));
  console.log(md.slice(0, 6).join("\n"));
  console.log(JSON.stringify(report.totals), "by type:", JSON.stringify(byType));
})().catch((e) => { console.error("ux-check crashed:", e); fs.writeFileSync(path.join(OUT, "ux-report.json"), JSON.stringify({ generated_at: new Date().toISOString(), crashed: String(e.stack || e) }, null, 2)); process.exit(2); });
