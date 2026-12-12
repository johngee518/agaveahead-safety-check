// Functional click-through of the live site's interactive features (audit Dec 4, 2026).
// BASE_URL=https://agaveahead.com node ux/func-check.mjs  -> prints PASS/FAIL lines, exits 1 on any FAIL.
// Never submits a real newsletter signup: the Kit POST is intercepted and aborted after its URL/body are checked.
import { chromium } from "playwright-core";
const BASE = (process.env.BASE_URL || "https://agaveahead.com").replace(/\/$/, "");
const browser = await chromium.launch({ executablePath: process.env.CHROME_PATH || "/usr/bin/google-chrome", args: ["--no-sandbox"] });
const BLOCK = /googlesyndication|google-analytics|googletagmanager|cloudflareinsights|doubleclick|challenges\.cloudflare/;
const results = []; const ok = (name, pass, detail = "") => { results.push({ name, pass, detail }); console.log(`${pass ? "PASS" : "FAIL"} ${name}${detail ? " :: " + detail : ""}`); };
async function page(width, path) {
  const ctx = await browser.newContext({ viewport: { width, height: 900 }, userAgent: "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36" });
  const p = await ctx.newPage(); p.errs = [];
  await p.route("**/*", (r) => BLOCK.test(r.request().url()) ? r.abort() : r.continue());
  p.on("pageerror", (e) => p.errs.push("pageerror: " + e.message));
  p.on("console", (m) => { if (m.type() === "error" && !/ERR_FAILED|ERR_BLOCKED|net::/.test(m.text())) p.errs.push(m.text().slice(0, 200)); });
  const r = await p.goto(BASE + path, { waitUntil: "load", timeout: 45000 });
  p.status = r ? r.status() : 0; return p;
}
const done = async (p, name) => { ok(name + " no console errors", p.errs.length === 0, p.errs.slice(0, 3).join(" | ")); await p.context().close(); };
try {
  // Pagefind site search, English and Spanish
  for (const [pref, q] of [["", "mezcal"], ["", "añejo"]]) {  // /find/ is English-only (header links there from every language)
    const p = await page(390, `${pref}/find/?q=${q}`);
    await p.waitForFunction(() => document.querySelectorAll("#find-results li").length > 0, null, { timeout: 15000 }).catch(() => {});
    const n = await p.locator("#find-results li").count();
    ok(`find ${pref || "en"} q=${q} results`, n > 0, `${n} results; status ${p.status}`);
    await p.fill("#find-q", "asdfghjk"); await p.press("#find-q", "Enter"); await p.waitForTimeout(1500);
    ok(`find ${pref || "en"} empty state`, (await p.locator("#find-results li").count()) === 0 && (await p.locator("#find-count").innerText()).trim().length > 0, await p.locator("#find-count").innerText());
    await done(p, `find ${pref || "en"}`);
  }
  // TTB record search with filters
  { const p = await page(1280, "/search/");
    await p.waitForFunction(() => !document.getElementById("search-table").hidden || /\d/.test(document.getElementById("search-count").textContent), null, { timeout: 20000 }).catch(() => {});
    const before = await p.locator("#search-count").innerText();
    await p.fill('#search-form input[name="q"]', "casa"); await p.waitForTimeout(800);
    const rowsQ = await p.locator("#search-table tbody tr").count();
    await p.selectOption('#search-form select[name="kind"]', "mezcal"); await p.waitForTimeout(800);
    const afterKind = await p.locator("#search-count").innerText();
    const states = await p.locator('#search-form select[name="state"] option').count();
    const classes = await p.locator('#search-form select[name="cls"] option').count();
    await p.click('#search-form button[type="reset"]'); await p.waitForTimeout(800);
    ok("search q=casa rows", rowsQ > 0, `${rowsQ} rows; before="${before}" kind=mezcal -> "${afterKind}"`);
    ok("search state/class dropdowns filled", states > 5 && classes > 2, `${states} states, ${classes} classes`);
    await done(p, "search"); }
  // NOM lookup
  { const p = await page(390, "/nom/");
    const total = await p.locator("#nom-list > li").count();
    await p.fill("#nom-q", "1146"); await p.waitForTimeout(600);
    const vis = await p.locator("#nom-list > li:visible").count();
    await p.fill("#nom-q", "zzqqxx"); await p.waitForTimeout(600);
    const noneVis = await p.locator("#nom-none").isVisible();
    ok("nom filter", total > 100 && vis >= 1 && vis < total && noneVis, `${total} total, 1146 -> ${vis}, nonsense shows empty=${noneVis}`);
    const deep = await page(390, "/nom/?q=1146"); await deep.waitForTimeout(600);
    ok("nom ?q= deep link", (await deep.locator("#nom-list > li:visible").count()) === vis, `${await deep.locator("#nom-count").innerText()}`);
    await deep.context().close(); await done(p, "nom"); }
  // Homepage week filter
  { const p = await page(1280, "/");
    await p.locator("#full-week-details summary").click().catch(() => {});
    const all = await p.locator("#week-full-table tbody tr:visible").count();
    await p.selectOption('#week-filters select[name="spirit"]', "mezcal"); await p.waitForTimeout(600);
    const mez = await p.locator("#week-full-table tbody tr:visible").count();
    ok("home week filter", all > 0 && mez <= all, `${all} rows, mezcal -> ${mez}; "${await p.locator("#week-filter-count").innerText()}"`);
    await done(p, "home"); }
  // Newsletter signup: intercept the Kit POST, never let it through
  for (const path of ["/", "/es/", "/subscribe/", "/blog/agave-gifts-glasses-tools-books/"]) {
    const p = await page(390, path); let posted = null;
    await p.route("https://app.kit.com/**", (r) => { posted = { url: r.request().url(), method: r.request().method(), body: r.request().postData() || "" }; r.abort(); });
    const f = p.locator("form.signup").first();
    await f.locator('input[type="email"]').fill("audit-test@example.invalid"); await f.locator('button[type="submit"]').click(); await p.waitForTimeout(800);
    const blocked21 = posted === null; // the 21+ box is required, so nothing may post before it is ticked
    const age = f.locator('input[name="fields[age_21]"]'); const ageN = await age.count(); if (ageN) await age.check();
    await f.locator('button[type="submit"]').click(); await p.waitForTimeout(2500);
    ok(`signup ${path} needs the 21+ box`, blocked21 && ageN > 0, `blocked=${blocked21} box=${ageN}`);
    ok(`signup ${path} posts to Kit`, !!posted && posted.method === "POST" && /app\.kit\.com\/forms\/\d+\/subscriptions/.test(posted.url) && /email_address=/.test(posted.body), posted ? posted.url : "no POST seen");
    await p.context().close();
  }
  // Nav: menu button below ~1100px, inline nav above
  for (const w of [390, 1099, 1101, 1280]) {
    const p = await page(w, "/"); const btn = await p.locator(".menu-btn").isVisible(); const nav = await p.locator("#main-nav a").first().isVisible();
    let opened = null; if (btn) { await p.click(".menu-btn"); await p.waitForTimeout(300); opened = (await p.locator(".menu-btn").getAttribute("aria-expanded")) === "true" && await p.locator("#main-nav a").first().isVisible(); }
    ok(`nav at ${w}`, w < 1100 ? btn && opened : !btn && nav, `menu-btn visible=${btn}, nav visible=${nav}, opens=${opened}`);
    const signin = await p.locator(".nav-signin").count(); ok(`sign in hidden at ${w}`, signin === 0 || !(await p.locator(".nav-signin").isVisible()));
    await p.context().close();
  }
  // Language switcher: open, pick Español from a post page, land on its Spanish counterpart
  { const p = await page(390, "/method/"); await p.click(".lang-btn"); await p.waitForTimeout(300);
    const items = await p.locator(".lang-menu a").count();
    await Promise.all([p.waitForNavigation(), p.click('.lang-menu a[data-lang="es"]')]);
    ok("language switcher", items === 10 && /\/es\/method\/$/.test(p.url()), `${items} langs -> ${p.url()}`);
    await done(p, "lang switch"); }
  // Pour of the Week, releases, compare: images load, links present
  for (const path of ["/pour-of-the-week/", "/releases/", "/compare/tequila-vs-mezcal/", "/new-brands/", "/brands/", "/filers/", "/issues/"]) {
    const p = await page(390, path);
    await p.evaluate(async () => { for (const i of document.images) { i.loading = "eager"; } window.scrollTo(0, document.body.scrollHeight); });
    await p.waitForTimeout(1500);
    const broken = await p.evaluate(() => [...document.images].filter((i) => i.complete && i.naturalWidth === 0).map((i) => i.src));
    const noAlt = await p.evaluate(() => [...document.images].filter((i) => !i.hasAttribute("alt")).map((i) => i.src));
    const links = await p.locator("main a[href]").count();
    ok(`${path} status/images`, p.status === 200 && broken.length === 0 && noAlt.length === 0 && links > 3, `status ${p.status}, ${links} links, broken ${broken.join(",")}, noalt ${noAlt.join(",")}`);
    await done(p, path);
  }
} finally { await browser.close(); }
const fails = results.filter((r) => !r.pass); console.log(`\n${results.length - fails.length}/${results.length} passed`); process.exit(fails.length ? 1 : 0);
