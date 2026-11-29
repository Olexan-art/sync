// Crawl the JSON-LD of a whole site, pack it with recpack, and keep it in step on a second machine with sync over a
// hromada mesh. On day 2 only a small diff travels, and the second machine spots a page that lost its price.
// Run it: node examples/07-jsonld-site-sync.mjs                                   (a local demo shop, no internet)
//         node examples/07-jsonld-site-sync.mjs https://your.site/sitemap.xml --limit 500   (any live site)
import { createServer } from "node:http";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { applyPatch, pack, patch, unpack } from "@hromada/recpack";
import { createMesh, joinMesh } from "hromada/mesh";
import { RIGHTS, SyncFolder, linkFolder } from "@hromada/sync";

const args = process.argv.slice(2);
const limit = args.includes("--limit") ? Number(args[args.indexOf("--limit") + 1]) : 500;
const kb = (n) => (n >= 1024 * 1024 ? `${(n / 1024 / 1024).toFixed(1)} MB` : n >= 1024 ? `${(n / 1024).toFixed(1)} KB` : `${n} B`);
const tmp = (n) => mkdtempSync(join(tmpdir(), n));
const until = async (ok) => { for (let i = 0; i < 600 && !ok(); i++) await new Promise((r) => setTimeout(r, 50)); };

// ---- a demo shop on 127.0.0.1: 500 product pages with the JSON-LD most shops have; on day 2 three pages change ----
function demoShop() {
  let day = 1;
  const org = { "@context": "https://schema.org", "@type": "Organization", name: "Demo Garden Shop", url: "https://shop.example", logo: "https://shop.example/logo.png", sameAs: ["https://facebook.com/demo.garden", "https://instagram.com/demo.garden"], contactPoint: { "@type": "ContactPoint", telephone: "+380-44-000-00-00", contactType: "customer service" } };
  const product = (i) => {
    const offer = { "@type": "Offer", url: `https://shop.example/product/${i}`, priceCurrency: "UAH", price: (99 + (i % 40) * 25).toFixed(2), availability: "https://schema.org/InStock", seller: { "@type": "Organization", name: "Demo Garden Shop" } };
    if (day === 2 && i === 7) offer.price = "149.00"; // a new price
    if (day === 2 && i === 310) offer.availability = "https://schema.org/OutOfStock";
    if (day === 2 && i === 42) delete offer.price; // a template bug: the price is gone
    return [org, { "@context": "https://schema.org", "@type": "Product", name: `Garden tool ${i}`, sku: `GT-${10000 + i}`, image: [`https://shop.example/img/${i}.jpg`], description: `Garden tool ${i}: steel, ash handle, made in Ukraine.`, brand: { "@type": "Brand", name: "Demo Tools" }, offers: offer },
      { "@context": "https://schema.org", "@type": "BreadcrumbList", itemListElement: [{ "@type": "ListItem", position: 1, name: "Garden", item: "https://shop.example/garden" }, { "@type": "ListItem", position: 2, name: `Garden tool ${i}` }] }];
  };
  const server = createServer((req, res) => {
    const base = `http://127.0.0.1:${server.address().port}`;
    if (req.url === "/sitemap.xml") return res.end(`<?xml version="1.0"?><urlset>${Array.from({ length: 500 }, (_, i) => `<url><loc>${base}/product/${i + 1}</loc></url>`).join("")}</urlset>`);
    const m = /^\/product\/(\d+)$/.exec(req.url);
    if (!m) return res.writeHead(404).end();
    if (day === 2 && m[1] === "99") return res.writeHead(503).end(); // a server busy on day 2: not a change, not a lost price
    res.end(`<html><head>${product(Number(m[1])).map((b) => `<script type="application/ld+json">${JSON.stringify(b)}</script>`).join("")}</head><body>...</body></html>`);
  });
  return new Promise((ok) => server.listen(0, "127.0.0.1", () => ok({ sitemap: `http://127.0.0.1:${server.address().port}/sitemap.xml`, nextDay: () => (day = 2), close: () => server.close() })));
}

// ---- the crawler: sitemap (or sitemap index) -> pages -> the <script type="application/ld+json"> blocks ----
const get = async (url) => {
  const r = await fetch(url, { signal: AbortSignal.timeout(15_000), headers: { "user-agent": "hromada-sync-example/0.4 (+https://hromada.pages.dev/sync/)" } });
  if (!r.ok) throw new Error(`${r.status} ${url}`);
  return r.text();
};
async function pageUrls(sitemap, max) {
  const xml = await get(sitemap);
  const locs = [...xml.matchAll(/<loc>\s*([^<\s]+)\s*<\/loc>/g)].map((m) => m[1].replaceAll("&amp;", "&"));
  if (!/<sitemapindex/i.test(xml)) return locs.slice(0, max);
  const out = [];
  for (const sm of locs) if (out.length < max) out.push(...(await pageUrls(sm, max - out.length)));
  return out;
}
const jsonLd = (html) => [...html.matchAll(/<script[^>]*application\/ld\+json[^>]*>([\s\S]*?)<\/script>/gi)].flatMap((m) => { try { return [JSON.parse(m[1].trim())]; } catch { return []; } });
async function crawl(urls) {
  const pages = [];
  let next = 0;
  await Promise.all(Array.from({ length: 4 }, async () => { // at most 4 requests at a time: polite to any site
    while (next < urls.length) {
      const i = next++, u = new URL(urls[i]);
      // one retry; a page still not reached is marked, so it never reads as "no JSON-LD" (a slow page would alert)
      const ld = await get(urls[i]).catch(() => get(urls[i])).then(jsonLd, () => null);
      pages[i] = ld ? { url: u.pathname + u.search, ld } : { url: u.pathname + u.search, ld: [], failed: true };
    }
  }));
  return pages;
}

// what repeats on many pages: the bytes a shared block with an @id would save
function repeats(pages) {
  const count = new Map(), walk = (o, f) => { if (o && typeof o === "object" && f(o) !== false) for (const v of Object.values(o)) walk(v, f); };
  for (const p of pages) walk(p.ld, (o) => { if (o["@type"]) { const k = JSON.stringify(o); count.set(k, (count.get(k) ?? 0) + 1); } });
  const seen = new Set(), types = new Map();
  let bytes = 0;
  for (const p of pages) walk(p.ld, (o) => {
    const k = o["@type"] && JSON.stringify(o);
    if (!k || count.get(k) < 2) return;
    types.set(o["@type"], (types.get(o["@type"]) ?? 0) + 1);
    if (seen.has(k)) bytes += Buffer.byteLength(k); else seen.add(k);
    return false; // the outermost repeat only
  });
  return { bytes, top: [...types].sort((a, b) => b[1] - a[1]).slice(0, 3).map(([t, n]) => `${t} x${n}`).join(", ") };
}
const prices = (ld) => { const out = []; const walk = (o) => { if (o && typeof o === "object") { if (/Offer/.test(o["@type"] ?? "") && (o.price ?? o.lowPrice) !== undefined) out.push(o.price ?? o.lowPrice); Object.values(o).forEach(walk); } }; walk(ld); return out; };
const save = (file, data) => { const p = pack(data); writeFileSync(file, Buffer.concat([Buffer.from([p.codec]), p.bytes])); return 1 + p.bytes.length; }; // codec byte + recpack block
const load = (file) => { const b = readFileSync(file); return unpack({ codec: b[0], bytes: b.subarray(1) }); };

// ---- day 1: crawl, look at the repeats, pack ----
const shop = args.some((a) => /^https?:/.test(a)) ? undefined : await demoShop();
const sitemap = args.find((a) => /^https?:/.test(a)) ?? shop.sitemap;
const urls = await pageUrls(sitemap, limit);
const day1 = await crawl(urls);
const raw = Buffer.byteLength(JSON.stringify(day1.map((p) => p.ld)));
const rep = repeats(day1);
console.log(`crawler: ${day1.length} pages, ${day1.filter((p) => p.ld.length).length} with JSON-LD, ${kb(raw)} as JSON${day1.some((p) => p.failed) ? `, ${day1.filter((p) => p.failed).length} not reached` : ""}`);
console.log(`repeats: ${kb(rep.bytes)} (${Math.round((100 * rep.bytes) / Math.max(raw, 1))}%) are blocks seen on many pages${rep.top ? ` - ${rep.top}: say them once, with an @id` : ""}`);

// the two machines: a crawler (a server, say) and a laptop, members of one mesh; the laptop may read the folder
const crawlerMesh = await createMesh({ dir: tmp("mesh-crawler-"), name: "crawler" });
const laptopMesh = await joinMesh(crawlerMesh.createInvite(), { dir: tmp("mesh-laptop-"), name: "laptop" });
await until(() => !!crawlerMesh.member("laptop"));
const meshId = new TextEncoder().encode(crawlerMesh.id), dirC = tmp("crawler-"), dirL = tmp("laptop-");
const crawler = await SyncFolder.create(dirC, { meshId });
const laptop = await SyncFolder.join(dirL, { meshId, folderId: crawler.replica.folder.folderId, owner: crawler.replica.folder.owner });
crawler.replica.grant(laptop.replica.principal, RIGHTS.read);
const links = [linkFolder(crawler, crawlerMesh), linkFolder(laptop, laptopMesh)];

const size1 = save(join(dirC, "catalog.rpk"), day1);
console.log(`recpack: catalog.rpk ${kb(size1)} (${(raw / size1).toFixed(0)}x smaller than the JSON)`);
await links[0].syncNow();
await until(() => existsSync(join(dirL, "catalog.rpk")));
const laptopDay1 = load(join(dirL, "catalog.rpk"));
console.log(`laptop: catalog.rpk arrived over the mesh, ${laptopDay1.length} pages, the same: ${JSON.stringify(laptopDay1) === JSON.stringify(day1)}`);

// ---- day 2: crawl again; only the pages that changed travel, as one small diff ----
shop?.nextDay();
// a page not reached today keeps yesterday's record: a timeout is not a change, and not a lost price
const fresh = await crawl(urls);
const day2 = fresh.map((p, i) => (p.failed ? day1[i] : p));
if (fresh.some((p) => p.failed)) console.log(`day 2: ${fresh.filter((p) => p.failed).length} pages not reached, kept as on day 1`);
const changes = day2.flatMap((p, i) => { const d = patch(day1[i], p, { deep: true }); return Object.keys(d).length ? [{ i, d }] : []; });
const size2 = save(join(dirC, "diff-day2.rpk"), changes);
console.log(`day 2 diff: diff-day2.rpk ${kb(size2)} (${changes.length} of ${day2.length} pages changed) - the only file that travels`);
await links[0].syncNow();
await until(() => existsSync(join(dirL, "diff-day2.rpk")));
const laptopDay2 = structuredClone(laptopDay1);
for (const { i, d } of load(join(dirL, "diff-day2.rpk"))) laptopDay2[i] = applyPatch(laptopDay2[i], d);
console.log(`laptop rebuilt day 2 exactly: ${JSON.stringify(laptopDay2) === JSON.stringify(day2)}`);
for (const { i } of changes) {
  const was = prices(laptopDay1[i].ld), now = prices(laptopDay2[i].ld);
  if (was.length && !now.length) console.log(`alert: ${laptopDay2[i].url} lost its price in JSON-LD (was ${was[0]})`);
  else if (String(was) !== String(now)) console.log(`price: ${laptopDay2[i].url} ${was[0]} -> ${now[0]}`);
  else console.log(`changed: ${laptopDay2[i].url}`);
}

for (const l of links) l.stop();
await crawler.close();
await laptop.close();
await crawlerMesh.stop();
await laptopMesh.stop();
shop?.close();
for (const d of [dirC, dirL]) rmSync(d, { recursive: true, force: true });
