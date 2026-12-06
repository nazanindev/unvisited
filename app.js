'use strict';

const SDSS = 'https://skyserver.sdss.org/dr18/SkyServerWS/SearchTools/SqlSearch';
const CUTOUT = 'https://www.legacysurvey.org/viewer/cutout.jpg';
const LAYER = 'ls-dr9';
const TILE_MAX = 14;          // deepest tile level with real detail
const Z_MIN = 6, Z_MAX = 16;
const Z_DEEP = 30;            // how far inferred detail lets you zoom before passing through to what is behind
const Z_NOTEX = 17;           // the limit while the detail layer has no photograph to work from yet
const LOG_KEY = 'unvisited.log';
const D2R = Math.PI / 180;

const $ = (id) => document.getElementById(id);
const sky = $('sky'), map = $('map'), bloom = $('bloom'), ring = $('ring'), tip = $('tip'), statusEl = $('status');
const ctx = map.getContext('2d'), bctx = bloom.getContext('2d');
const depth = $('depth'), dctx = depth.getContext('2d');
const reduced = window.matchMedia('(prefers-reduced-motion: reduce)').matches;

// The view is a centre in world coordinates (the survey's Mercator tiling of the sky) and a zoom level.
const view = { x: 0.5, y: 0.5, z: 12 };
let target = null;       // the object the panel describes
let objs = [];           // catalogued objects around the view
let catKey = null;
let W = 0, H = 0, DPR = 1;

// ---------- sky <-> world ----------

const wxOf = (ra) => (((360 - ra) / 360) % 1 + 1) % 1;
const wyOf = (dec) => (1 - Math.asinh(Math.tan(dec * D2R)) / Math.PI) / 2;
const raOf = (x) => (((360 - x * 360) % 360) + 360) % 360;
const decOf = (y) => Math.atan(Math.sinh(Math.PI * (1 - 2 * y))) / D2R;
const wrap = (d) => (d > 0.5 ? d - 1 : d < -0.5 ? d + 1 : d);
const clamp = (v, a, b) => Math.max(a, Math.min(b, v));

function scaleAt(z) { return 256 * Math.pow(2, z); }                       // css px per world unit
function arcsecPerPx(z, dec) { return 1296000 * Math.cos(dec * D2R) / scaleAt(z); }
function toScreen(o) {
  const s = scaleAt(view.z);
  return { x: W / 2 + wrap(o.wx - view.x) * s, y: H / 2 + (o.wy - view.y) * s };
}
function zoomFor(o) {
  const fov = clamp(28 * o.r90, 110, 320);                                  // frame height in arcsec
  return clamp(Math.log2(1296000 * Math.cos(o.dec * D2R) * H / (256 * fov)), Z_MIN, 15.6);
}
function sepArcsec(a, b) {
  let dra = a.ra - b.ra;
  if (dra > 180) dra -= 360; else if (dra < -180) dra += 360;
  return Math.hypot(dra * Math.cos(a.dec * D2R), a.dec - b.dec) * 3600;
}

// ---------- cosmology (flat, H0 = 67.7, Om = 0.31) ----------

const H0 = 67.7, OM = 0.31, OL = 1 - OM;
const HUBBLE_GYR = 977.8 / H0, HUBBLE_MPC = 299792.458 / H0, LY_PER_MPC = 3.2616e6;
const AGE = HUBBLE_GYR * (2 / (3 * Math.sqrt(OL))) * Math.asinh(Math.sqrt(OL / OM));

function cosmo(z) {
  const n = 200, dz = z / n;
  let t = 0, d = 0;
  for (let i = 0; i < n; i++) {
    const zz = (i + 0.5) * dz, e = Math.sqrt(OM * Math.pow(1 + zz, 3) + OL);
    t += dz / ((1 + zz) * e); d += dz / e;
  }
  return { lookbackGyr: t * HUBBLE_GYR, daMpc: (d * HUBBLE_MPC) / (1 + z) };
}

// ---------- formatting ----------

function sig(x, n) {
  if (x === 0) return 0;
  const p = Math.pow(10, n - 1 - Math.floor(Math.log10(Math.abs(x))));
  return Math.round(x * p) / p;
}
function years(gyr) {
  if (gyr >= 1) return sig(gyr, 2).toLocaleString('en-US') + ' billion years';
  return Math.round(sig(gyr * 1000, 2)).toLocaleString('en-US') + ' million years';
}
function bigNumber(x) {
  if (x >= 1e9) return sig(x / 1e9, 2) + ' billion';
  if (x >= 1e6) return sig(x / 1e6, 2) + ' million';
  return Math.round(sig(x, 2)).toLocaleString('en-US');
}
function pad(n, w) { return String(n).padStart(w, '0'); }
function designation(ra, dec) {   // IAU style: truncated, not rounded
  const h = ra / 15, hh = Math.floor(h), hm = Math.floor((h - hh) * 60);
  const hs = Math.floor(((h - hh) * 60 - hm) * 60 * 100) / 100;
  const a = Math.abs(dec), dd = Math.floor(a), dm = Math.floor((a - dd) * 60);
  const ds = Math.floor(((a - dd) * 60 - dm) * 60 * 10) / 10;
  return 'SDSS J' + pad(hh, 2) + pad(hm, 2) + pad(hs.toFixed(2), 5) + (dec < 0 ? '-' : '+') + pad(dd, 2) + pad(dm, 2) + pad(ds.toFixed(1), 4);
}
function dateStr(t) { return new Date(t).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' }); }
function esc(s) { return String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c])); }

// ---------- catalog ----------

async function sql(q) {
  const r = await fetch(SDSS + '?format=json&cmd=' + encodeURIComponent(q));
  if (!r.ok) throw new Error('catalog ' + r.status);
  const d = await r.json();
  return d[0].Rows || [];
}

function nearbyQuery(ra, dec, radiusArcmin, maxMag, top, galaxiesOnly) {
  return 'SELECT TOP ' + top + ' p.ra,p.dec,p.type,p.r,p.g,p.petroR90_r AS r90,p.fracDeV_r AS dev,p.expAB_r AS ab,p.expPhi_r AS phi,p.deVAB_r AS dab,p.deVPhi_r AS dphi,' +
    'z.z AS pz,z.zErr AS pzerr,s.z AS sz,s.class AS cls,s.subClass AS sub,zs.nvote AS nv1,zn.nvote AS nv2 ' +
    'FROM dbo.fGetNearbyObjEq(' + ra.toFixed(6) + ',' + dec.toFixed(6) + ',' + radiusArcmin.toFixed(3) + ') n ' +
    'JOIN PhotoPrimary p ON p.objid=n.objid ' +
    'LEFT JOIN Photoz z ON z.objid=p.objid ' +
    'LEFT JOIN SpecObj s ON s.bestobjid=p.objid AND s.sciencePrimary=1 ' +
    'LEFT JOIN zooSpec zs ON zs.objid=p.objid ' +
    'LEFT JOIN zooNoSpec zn ON zn.objid=p.objid ' +
    'WHERE p.r>0 AND p.r<' + maxMag + (galaxiesOnly ? ' AND p.type=3 AND p.clean=1' : ' AND p.type IN (3,6) AND (p.clean=1 OR p.r<15.5)') +
    ' ORDER BY p.r';
}

function tidy(o) {
  const cls = (o.cls || '').trim();
  const hasSpec = o.sz != null && cls !== '';
  const kind = cls === 'QSO' ? 'quasar' : cls === 'STAR' ? 'star' : cls === 'GALAXY' ? 'galaxy' : (o.type === 6 ? 'star' : 'galaxy');
  let z = null, zErr = null, spec = false;
  if (kind !== 'star') {
    if (hasSpec && o.sz > 0.0005) { z = o.sz; zErr = 0; spec = true; }
    else if (o.type === 3 && o.pz != null && o.pz > 0.005 && o.pz < 1.5) { z = o.pz; zErr = o.pzerr > 0 ? o.pzerr : null; }
  }
  return {
    ra: o.ra, dec: o.dec, wx: wxOf(o.ra), wy: wyOf(o.dec),
    kind, r: o.r, gr: (o.g > 0 && o.r > 0) ? o.g - o.r : null,
    r90: o.r90 > 0 && o.r90 < 120 ? o.r90 : 1.5,
    dev: o.dev, ab: o.ab, phi: o.phi, dab: o.dab, dphi: o.dphi, z, zErr, spec, hasSpec,
    sub: (o.sub || '').trim(),
    lb: z != null ? cosmo(z).lookbackGyr : null,
    votes: o.nv1 || o.nv2 || 0,
    name: designation(o.ra, o.dec),
  };
}

let catTimer = null, catSeq = 0;
function scheduleCatalog() { clearTimeout(catTimer); catTimer = setTimeout(loadCatalog, 260); }

async function loadCatalog() {
  const ra = raOf(view.x), dec = decOf(view.y);
  const asp = arcsecPerPx(view.z, dec);
  const half = Math.hypot(W, H) / 2 * asp / 60;                    // arcmin to the corner
  const radius = clamp(half * 1.25, 0.5, 7);
  const maxMag = half > 14 ? 19.5 : half > 7 ? 21 : 22.5;
  if (catKey && catKey.maxMag === maxMag && sepArcsec({ ra, dec }, catKey) / 60 + Math.min(half, 7) <= catKey.radius) return;
  const seq = ++catSeq;
  try {
    const rows = await sql(nearbyQuery(ra, dec, radius, maxMag, 700, false));
    if (seq !== catSeq) return;
    objs = rows.map(tidy);
    catKey = { ra, dec, radius, maxMag };
    if (target) {
      const t = objs.find((o) => sepArcsec(o, target) < 1);
      if (t) target = t; else objs.push(target);
    }
    catFailed = false;
  } catch (e) {
    if (seq !== catSeq) return;
    catFailed = true;
  }
  refreshPanel(); drawDepth();
}
let catFailed = false;

// ---------- tiles ----------

const tiles = new Map();
let inflight = 0, tick = 0;
let preload = [];          // views whose tiles should be fetched ahead of arrival

function tileUrl(l, x, y) {
  return 'https://' + 'abcd'[(x + y) % 4] + '.legacysurvey.org/viewer/' + LAYER + '/1/' + l + '/' + x + '/' + y + '.jpg';
}

function startTile(l, x, y) {
  const key = l + '/' + x + '/' + y;
  if (tiles.has(key)) return;
  const img = new Image();
  const t = { img, ready: false, failed: false, used: tick };
  tiles.set(key, t);
  inflight++;
  img.onload = () => { t.ready = true; inflight--; invalidate(); };
  img.onerror = () => { t.failed = true; inflight--; setTimeout(() => { if (tiles.get(key) === t) tiles.delete(key); }, 8000); invalidate(); };
  img.src = tileUrl(l, x, y);
}

function tilesFor(v, wants, basePrio) {
  const l = clamp(Math.round(v.z + (DPR > 1 ? 0.5 : 0.15)), 0, TILE_MAX);
  const n = Math.pow(2, l), ts = scaleAt(v.z) / n;
  const x0 = v.x * n - (W / 2) / ts, y0 = v.y * n - (H / 2) / ts;
  for (let ty = Math.floor(y0); ty <= Math.floor(y0 + H / ts); ty++) {
    if (ty < 0 || ty >= n) continue;
    for (let tx = Math.floor(x0); tx <= Math.floor(x0 + W / ts); tx++) {
      const x = ((tx % n) + n) % n;
      const d = Math.hypot(tx + 0.5 - v.x * n, ty + 0.5 - v.y * n);
      wants.push({ l, x, y: ty, prio: basePrio + d });
      // one coarse tile under each area loads first and stands in until the sharp ones arrive
      if (l >= 3) wants.push({ l: l - 3, x: x >> 3, y: ty >> 3, prio: basePrio - 50 });
    }
  }
}

function pump(wants) {
  if (inflight >= 20) return;
  wants.sort((a, b) => a.prio - b.prio);
  for (const w of wants) {
    if (inflight >= 20) break;
    if (!tiles.has(w.l + '/' + w.x + '/' + w.y)) startTile(w.l, w.x, w.y);
  }
  if (tiles.size > 700) {
    const old = [...tiles.entries()].filter(([, t]) => t.ready && t.used < tick - 120).sort((a, b) => a[1].used - b[1].used);
    for (const [k] of old.slice(0, tiles.size - 500)) tiles.delete(k);
  }
}

// ---------- drawing ----------

let dirty = true, rafOn = false;
function invalidate() { dirty = true; if (!rafOn) { rafOn = true; requestAnimationFrame(frame); } }

function resize() {
  W = window.innerWidth; H = window.innerHeight; DPR = Math.min(window.devicePixelRatio || 1, 2);
  map.width = Math.round(W * DPR); map.height = Math.round(H * DPR);
  bloom.width = Math.max(1, Math.round(W / 4)); bloom.height = Math.max(1, Math.round(H / 4));
  const r = depth.getBoundingClientRect();
  depth.width = Math.round(r.width * DPR); depth.height = Math.round(r.height * DPR);
  invalidate(); drawDepth();
}

function frame(now) {
  rafOn = false;
  if (anim) stepAnim(now);
  if (dirty) { dirty = false; draw(); }
  if (anim) invalidate();
}

function draw() {
  tick++;
  const cw = map.width, ch = map.height;
  ctx.fillStyle = '#000';
  ctx.fillRect(0, 0, cw, ch);
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = 'high';

  const l = clamp(Math.round(view.z + (DPR > 1 ? 0.5 : 0.15)), 0, TILE_MAX);
  const n = Math.pow(2, l), ts = scaleAt(view.z) * DPR / n;
  const x0 = view.x * n - (cw / 2) / ts, y0 = view.y * n - (ch / 2) / ts;
  if (view.z <= 21) for (let ty = Math.floor(y0); ty <= Math.floor(y0 + ch / ts); ty++) {
    if (ty < 0 || ty >= n) continue;
    const py = Math.round((ty - y0) * ts), ph = Math.round((ty + 1 - y0) * ts) - py;
    for (let tx = Math.floor(x0); tx <= Math.floor(x0 + cw / ts); tx++) {
      const x = ((tx % n) + n) % n;
      const px = Math.round((tx - x0) * ts), pw = Math.round((tx + 1 - x0) * ts) - px;
      const t = tiles.get(l + '/' + x + '/' + ty);
      if (t && t.ready) { t.used = tick; ctx.drawImage(t.img, px, py, pw, ph); continue; }
      for (let k = 1; k <= 7 && l - k >= 0; k++) {       // nearest loaded ancestor, cropped and enlarged
        const a = tiles.get((l - k) + '/' + (x >> k) + '/' + (ty >> k));
        if (a && a.ready) {
          a.used = tick;
          const size = 256 / Math.pow(2, k);
          ctx.drawImage(a.img, (x - ((x >> k) << k)) * size, (ty - ((ty >> k) << k)) * size, size, size, px, py, pw, ph);
          break;
        }
      }
    }
  }

  bctx.drawImage(map, 0, 0, bloom.width, bloom.height);


  const t = drawDetail();
  if (t > 0) bctx.drawImage(Art.canvas, 0, 0, bloom.width, bloom.height);
  bloom.style.opacity = (0.6 + 0.2 * clamp(view.z - (Z_MAX - 0.6), 0, 1.6)).toFixed(3);
  $('artnote').hidden = t < 0.5;

  const wants = [];
  tilesFor(view, wants, 0);
  for (const p of preload) tilesFor(p, wants, 100);
  pump(wants);
}

// ---------- depth strip ----------

const strip = { top: 34, bottom: 30, marks: [] };

function inFrame(o) {
  const s = toScreen(o);
  return s.x >= 0 && s.x <= W && s.y >= 0 && s.y <= H;
}

function drawDepth() {
  const w = depth.width / DPR, h = depth.height / DPR;
  if (!w || !h) return;
  dctx.setTransform(DPR, 0, 0, DPR, 0, 0);
  dctx.clearRect(0, 0, w, h);
  const ax = w - 34, y0 = strip.top, y1 = h - strip.bottom;
  const yOf = (gyr) => y0 + (gyr / AGE) * (y1 - y0);

  dctx.strokeStyle = 'rgba(235,230,218,0.35)';
  dctx.lineWidth = 1;
  dctx.beginPath(); dctx.moveTo(ax + 0.5, y0); dctx.lineTo(ax + 0.5, y1); dctx.stroke();
  dctx.font = '10px ui-monospace, Menlo, monospace';
  dctx.fillStyle = 'rgba(163,157,144,0.9)';
  dctx.textAlign = 'left'; dctx.textBaseline = 'middle';
  for (const g of [0, 5, 10]) {
    const y = Math.round(yOf(g)) + 0.5;
    dctx.beginPath(); dctx.moveTo(ax, y); dctx.lineTo(ax + 5, y); dctx.stroke();
    dctx.fillText(g === 0 ? 'now' : String(g), ax + 9, y);
  }
  dctx.beginPath(); dctx.moveTo(ax, Math.round(y1) + 0.5); dctx.lineTo(ax + 5, Math.round(y1) + 0.5); dctx.stroke();
  dctx.fillText('13.8', ax + 9, y1);
  dctx.textAlign = 'right';
  dctx.fillText('billion years ago', w - 6, y1 + 18);
  dctx.fillText('nearby stars', w - 6, 8);

  strip.marks = [];
  const shown = objs.filter(inFrame);
  let si = 0;
  for (const o of shown) {
    const isT = target && o === target, isH = hovered && o === hovered;
    const a = isT || isH ? 1 : clamp(0.25 + (22.5 - o.r) * 0.09, 0.25, 0.8);
    if (o.kind === 'star') {
      // stars sit in a row above the scale
      const x = ax - 4 - (si++ % 12) * 6, y = 20 + Math.floor((si - 1) / 12) * 5;
      if (y > y0 - 4) continue;
      dctx.fillStyle = 'rgba(190,205,235,' + a + ')';
      dctx.beginPath(); dctx.arc(x, y, isT || isH ? 2.6 : 1.4, 0, 7); dctx.fill();
      strip.marks.push({ o, x, y });
    } else if (o.lb != null) {
      const y = yOf(o.lb), len = isT ? 30 : isH ? 24 : (o.kind === 'quasar' ? 16 : 10);
      dctx.strokeStyle = o.kind === 'quasar' ? 'rgba(150,200,255,' + a + ')' : 'rgba(235,230,218,' + a + ')';
      dctx.lineWidth = isT ? 2 : 1;
      dctx.beginPath(); dctx.moveTo(ax - len, y); dctx.lineTo(ax - 2, y); dctx.stroke();
      strip.marks.push({ o, x: ax - 6, y });
    }
  }
  if (target && target.lb != null && inFrame(target)) {
    const y = yOf(target.lb);
    dctx.fillStyle = '#ebe6da'; dctx.textAlign = 'right'; dctx.textBaseline = 'middle';
    dctx.fillText(sig(target.lb, 2) + '', ax - 36, y);
  }
}

function stripObjectAt(cx, cy) {
  let best = null, bd = 9;
  for (const m of strip.marks) {
    const d = m.o.kind === 'star' ? Math.hypot(m.x - cx, m.y - cy) : Math.abs(m.y - cy) + (cx < m.x - 40 ? 99 : 0);
    if (d < bd) { bd = d; best = m.o; }
  }
  return best;
}

// ---------- movement ----------

let anim = null;
const ease = (t) => (t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2);

function stepAnim(now) {
  const a = anim, t = clamp((now - a.t0) / a.ms, 0, 1), e = ease(t);
  view.x = ((a.sx + a.dx * e) % 1 + 1) % 1;
  view.y = a.sy + a.dy * e;
  view.z = a.sz + (a.tz - a.sz) * e - a.dip * Math.sin(Math.PI * t);
  dirty = true;
  if (t >= 1) { anim = null; preload = []; if (a.done) a.done(); settle(); }
}

// Glide to a point. Long hops pull back first so the ground covered stays readable.
function flyTo(x, y, z, done, ms) {
  hideHover();
  z = clamp(z, Z_MIN, deepLimit());
  const dx = wrap(x - view.x), dy = y - view.y;
  const px = Math.hypot(dx, dy) * scaleAt(Math.min(view.z, z));
  const dip = clamp(Math.log2(px / Math.max(W, H)) + 0.6, 0, 4);
  if (reduced) { view.x = x; view.y = y; view.z = z; invalidate(); if (done) done(); settle(); return; }
  preload = [{ x, y, z }];
  anim = { t0: performance.now(), ms: ms || (850 + 320 * dip), sx: view.x, sy: view.y, sz: view.z, dx, dy, tz: z, dip, done };
  invalidate();
}

// A jump too far to fly: dim, move, and drift in.
function jumpTo(x, y, z, done) {
  hideHover();
  anim = null;
  preload = [{ x, y, z }];
  invalidate();
  const arrive = () => {
    view.x = x; view.y = y; view.z = reduced ? z : z - 0.9;
    objs = target ? [target] : []; catKey = null;
    sky.classList.remove('out');
    invalidate(); drawDepth(); refreshOnward();
    if (reduced) { if (done) done(); settle(); } else flyTo(x, y, z, done, 2200);
  };
  if (!sky.classList.contains('out')) { sky.classList.add('out'); setTimeout(arrive, reduced ? 0 : 330); } else arrive();
}

function travel(x, y, z, done) {
  const px = Math.hypot(wrap(x - view.x), y - view.y) * scaleAt(Math.min(view.z, z));
  if (px > Math.max(W, H) * 14) jumpTo(x, y, z, done);
  else { sky.classList.remove('out'); flyTo(x, y, z, done); }
}

let settleTimer = null;
function settle() {
  clearTimeout(settleTimer);
  settleTimer = setTimeout(() => {
    history.replaceState(null, '', hashFor());
    scheduleCatalog(); drawDepth(); ensureDetail(false);
    if (!target) renderField(); else refreshOnward();
  }, 120);
}
function hashFor() { return '#' + raOf(view.x).toFixed(5) + ',' + decOf(view.y).toFixed(5) + ',' + view.z.toFixed(2); }

function goToObject(o, push) {
  target = o;
  if (!objs.includes(o)) objs.push(o);
  renderTarget(o); recordVisit(o);
  const z = zoomFor(o);
  travel(o.wx, o.wy, z, () => {
    if (push !== false) history.pushState(null, '', hashFor()); else history.replaceState(null, '', hashFor());
    flashRing(o); queueNextPick(); ensureDetail(true);
  });
  drawDepth();
}

// Go to a bare position and adopt whatever the catalog has there.
function goToPoint(ra, dec, z, push) {
  target = null; renderField();
  const here = { ra, dec };
  travel(wxOf(ra), wyOf(dec), z, async () => {
    if (push) history.pushState(null, '', hashFor());
    await loadCatalog();
    let best = null, bd = 1e9;
    for (const o of objs) { const d = sepArcsec(o, here); if (d < bd) { bd = d; best = o; } }
    if (best && bd < Math.max(2.5, best.r90 * 0.6) && sepArcsec({ ra: raOf(view.x), dec: decOf(view.y) }, here) < 5) {
      target = best; renderTarget(best); recordVisit(best); flashRing(best); drawDepth();
    }
  });
}

// ---------- random picks ----------

function randomPoint() {
  // Northern galactic cap, inside both the Sloan catalog and the Legacy Surveys imaging.
  const ra = 130 + Math.random() * 100;
  const s1 = Math.sin(2 * D2R), s2 = Math.sin(58 * D2R);
  return { ra, dec: Math.asin(s1 + Math.random() * (s2 - s1)) / D2R };
}

async function pickRandom() {
  for (let attempt = 0; attempt < 6; attempt++) {
    const p = randomPoint();
    let rows;
    try { rows = await sql(nearbyQuery(p.ra, p.dec, 2.5, 20.8, 60, true)); }
    catch (e) { if (attempt < 5) continue; throw e; }
    const cands = rows.map(tidy).filter((o) => o.r > 15.5);
    if (!cands.length) continue;
    // Lean toward galaxies large enough to show some shape, without excluding the small ones.
    const weights = cands.map((o) => clamp(o.r90, 1.5, 8));
    let pick = Math.random() * weights.reduce((a, b) => a + b, 0);
    for (let i = 0; i < cands.length; i++) { pick -= weights[i]; if (pick <= 0) return cands[i]; }
    return cands[0];
  }
  return null;
}

// The next random galaxy is chosen and its tiles fetched while you look at the current one.
let nextPick = null, nextTimer = null;
function queueNextPick() {
  clearTimeout(nextTimer);
  if (nextPick) return;
  nextTimer = setTimeout(() => {
    nextPick = pickRandom().then((o) => {
      if (o) { const img = { x: o.wx, y: o.wy, z: zoomFor(o) }; const wants = []; tilesFor(img, wants, 200); tilesFor({ x: img.x, y: img.y, z: img.z - 0.9 }, wants, 220); pump(wants); }
      return o;
    }).catch(() => null);
  }, 900);
}

let picking = false;
async function another() {
  if (picking) return;
  picking = true;
  const slow = setTimeout(() => setStatus('Picking a galaxy.'), 500);
  try {
    let o = nextPick ? await nextPick : null;
    nextPick = null;
    if (!o) o = await pickRandom();
    clearTimeout(slow);
    if (!o) setStatus('No galaxy turned up in six tries.', another);
    else { setStatus(null); goToObject(o); }
  } catch (e) {
    clearTimeout(slow);
    setStatus('The catalog did not answer.', another);
  }
  picking = false;
}

// ---------- panel ----------

function starColor(gr) {
  if (gr == null) return null;
  if (gr < 0.2) return 'It is blue-white, hotter than the Sun.';
  if (gr < 0.6) return 'It is yellow-white, about as hot as the Sun.';
  if (gr < 1.1) return 'It is orange, cooler than the Sun.';
  return 'It is red and cool, most likely a red dwarf, the most common kind of star.';
}

function distanceLines(o, out, verb) {
  let sub;
  if (o.spec) sub = 'Measured from its spectrum.';
  else if (o.zErr) sub = 'Estimated from its colors. The range is ' + years(cosmo(Math.max(0.001, o.z - o.zErr)).lookbackGyr) + ' to ' + years(cosmo(o.z + o.zErr).lookbackGyr) + '.';
  else sub = 'Estimated from its colors.';
  out.push('<p class="lead">' + verb + ' about ' + years(o.lb) + ' ago.</p>');
  out.push('<p class="small">' + sub + '</p>');
}

function faintLine(o, out) {
  if (o.r > 6.5) out.push('<p>About ' + bigNumber(Math.pow(10, 0.4 * (o.r - 6))) + ' times too faint to see without a telescope.</p>');
}

function renderTarget(o) {
  $('name').textContent = o.name;
  const out = [];

  if (o.kind === 'star') {
    out.push('<p class="lead">A star in our own galaxy.</p>');
    if (o.sub === 'WD' || /^WD/.test(o.sub)) out.push('<p>Its spectrum shows a white dwarf, the leftover core of a star that has stopped burning.</p>');
    else if (/^[OBAFGKMLT]\d/.test(o.sub)) out.push('<p>Its spectrum puts it in class ' + esc(o.sub.split(/\s/)[0]) + '.</p>');
    else if (!o.hasSpec) out.push('<p class="small">It appears as a point of light, which is how the survey tells stars from galaxies.</p>');
    const c = starColor(o.gr);
    if (c) out.push('<p>' + c + '</p>');
    faintLine(o, out);
    out.push('<p>It is inside the Milky Way, far closer than any galaxy in the frame.</p>');
  } else if (o.kind === 'quasar') {
    if (o.lb != null) distanceLines(o, out, 'A quasar. Its light left');
    else out.push('<p class="lead">A quasar.</p>');
    out.push('<p>The light comes from gas falling into a black hole at the centre of a galaxy. It is often brighter than the whole galaxy around it.</p>');
    faintLine(o, out);
  } else {
    if (o.lb != null) {
      distanceLines(o, out, 'The light in this picture left it');
      const ly = 2 * o.r90 / 206265 * cosmo(o.z).daMpc * LY_PER_MPC;
      if (ly > 3000 && ly < 2e6) out.push('<p>About ' + bigNumber(ly) + ' light-years across.</p>');
    } else out.push('<p class="lead">A galaxy. The survey has no distance estimate for it.</p>');
    faintLine(o, out);
    if (o.dev != null) {
      if (o.dev >= 0.7) out.push('<p>Its light is concentrated toward the middle, like an elliptical galaxy.</p>');
      else if (o.dev <= 0.3) out.push('<p>Its light is spread out, like a disk galaxy' + (o.ab > 0 && o.ab < 0.35 ? ' seen close to edge-on' : '') + '.</p>');
    }
    if (o.votes) out.push('<p>' + o.votes + ' Galaxy Zoo volunteers classified it by eye between 2007 and 2009.</p>');
    else out.push('<p>It was catalogued by software. It is not among the galaxies Galaxy Zoo volunteers classified by eye.</p>');
  }

  if (arrivalNote) out.push('<p class="small">' + arrivalNote + '</p>');
  const prev = findVisit(o.name);
  if (prev && Date.now() - prev.t > 60000) out.push('<p class="small">You were here on ' + dateStr(prev.t) + '.</p>');
  $('facts').innerHTML = out.join('');
  refreshOnward();
}

function renderField() {
  $('name').textContent = 'RA ' + raOf(view.x).toFixed(4) + '  Dec ' + (decOf(view.y) >= 0 ? '+' : '') + decOf(view.y).toFixed(4);
  const n = objs.filter(inFrame).length;
  let html = '<p class="lead">Open sky.</p>';
  if (catFailed) html += '<p class="small">The catalog did not answer for this frame. Moving or zooming will ask again.</p>';
  else if (!catKey) html += '<p class="small">Checking the catalog.</p>';
  else if (n === 0) html += '<p>The Sloan catalog lists nothing in this frame. The image is deeper than the catalog.</p>';
  else html += '<p>' + n + ' catalogued ' + (n === 1 ? 'object' : 'objects') + ' in this frame. Click one to go to it.</p>';
  $('facts').innerHTML = html;
  refreshOnward();
}

function refreshPanel() { if (!target) renderField(); else refreshOnward(); }

// Steps along the depth strip: the next object in the frame whose light is older, or younger.
function stepTarget(dir) {
  const here = target && target.lb != null ? target.lb : (target && target.kind === 'star' ? -1 : null);
  let best = null;
  for (const o of objs) {
    if (o === target || !inFrame(o)) continue;
    const v = o.lb != null ? o.lb : (o.kind === 'star' ? -1 : null);
    if (v == null) continue;
    if (here == null) { if (dir > 0 && (!best || v < best.v)) best = { o, v }; continue; }
    if (dir > 0 ? v > here : v < here) {
      if (v === -1 && best && best.v === -1) { if (o.r < best.o.r) best = { o, v }; }   // among stars, the brightest
      else if (!best || (dir > 0 ? v < best.v : v > best.v)) best = { o, v };
    }
  }
  return best ? best.o : null;
}
function refreshOnward() {
  $('farther').disabled = !stepTarget(1);
  $('nearer').disabled = !stepTarget(-1);
}

function setStatus(msg, retry) {
  if (!msg) { statusEl.hidden = true; return; }
  statusEl.textContent = msg;
  if (retry) {
    const b = document.createElement('button');
    b.textContent = 'try again';
    b.onclick = () => { setStatus(null); retry(); };
    statusEl.appendChild(b);
  }
  statusEl.hidden = false;
}

// ---------- visit log (this browser only) ----------

function readLog() {
  try { const l = JSON.parse(localStorage.getItem(LOG_KEY)); return Array.isArray(l) ? l : []; }
  catch (e) { return []; }
}
function writeLog(l) {
  try { localStorage.setItem(LOG_KEY, JSON.stringify(l.slice(0, 500))); } catch (e) { /* storage unavailable */ }
  $('count').textContent = l.length;
}
function findVisit(name) { return readLog().find((v) => v.n === name); }

function recordVisit(o) {
  const l = readLog();
  if (l.some((v) => v.n === o.name)) return;
  l.unshift({ n: o.name, ra: +o.ra.toFixed(5), dec: +o.dec.toFixed(5), fov: Math.round(clamp(28 * o.r90, 110, 320)), t: Date.now(), k: o.kind, lb: o.lb != null ? +o.lb.toFixed(3) : null });
  writeLog(l);
}

function renderLog() {
  const l = readLog(), list = $('loglist');
  list.innerHTML = '';
  if (!l.length) { list.innerHTML = '<li class="empty">None yet.</li>'; return; }
  for (const v of l) {
    const li = document.createElement('li');
    const src = CUTOUT + '?ra=' + v.ra + '&dec=' + v.dec + '&layer=' + LAYER + '&pixscale=' + (v.fov / 2 / 112).toFixed(4) + '&size=112';
    const what = v.k === 'star' ? 'A star in our galaxy. ' : (v.lb != null ? (v.k === 'quasar' ? 'A quasar, ' : '') + esc(years(v.lb)) + ' away in light travel time. ' : '');
    li.innerHTML = '<img loading="lazy" alt="" src="' + esc(src) + '"><div><div class="n">' + esc(v.n) + '</div><div class="d">' + what + 'Visited ' + esc(dateStr(v.t)) + '.</div></div>';
    li.onclick = () => { closeDrawers(); goToPoint(v.ra, v.dec, zoomFor({ r90: v.fov / 28, dec: v.dec }), true); };
    list.appendChild(li);
  }
}

// ---------- hover ----------

let hovered = null, ringTimer = null;

function placeRing(o) {
  const s = toScreen(o);
  const d = Math.max(22, 2.6 * o.r90 / arcsecPerPx(view.z, o.dec));
  ring.style.left = s.x + 'px'; ring.style.top = s.y + 'px';
  ring.style.width = d + 'px'; ring.style.height = d + 'px';
  ring.classList.remove('fade');
  ring.hidden = d > 1.5 * Math.max(W, H);
  return { s, d };
}
function flashRing(o) {
  clearTimeout(ringTimer);
  placeRing(o);
  ringTimer = setTimeout(() => ring.classList.add('fade'), 1400);
}
function hideHover() {
  clearTimeout(ringTimer); ring.hidden = true; tip.hidden = true;
  if (hovered) { hovered = null; drawDepth(); }
}

function tipText(o) {
  if (o.kind === 'star') return 'star, in our galaxy';
  const what = o.kind === 'quasar' ? 'quasar' : 'galaxy';
  return o.lb != null ? what + ', ' + years(o.lb) : what + ', no distance estimate';
}

function setHover(o) {
  if (o === hovered) return;
  hovered = o;
  drawDepth();
  if (!o) { ring.hidden = true; tip.hidden = true; return; }
  clearTimeout(ringTimer);
  const { s, d } = placeRing(o);
  tip.textContent = tipText(o);
  tip.hidden = false;
  const tw = tip.offsetWidth;
  const left = s.x + d / 2 + 8 + tw > W - 124 ? s.x - d / 2 - 8 - tw : s.x + d / 2 + 8;
  tip.style.left = Math.max(4, left) + 'px';
  tip.style.top = (s.y - 10) + 'px';
}

function objectAt(x, y) {
  let best = null, bd = 1e9;
  for (const o of objs) {
    const s = toScreen(o), d = Math.hypot(s.x - x, s.y - y);
    const reach = Math.max(14, 1.4 * o.r90 / arcsecPerPx(view.z, o.dec));
    if (d < reach && d < bd) { bd = d; best = o; }
  }
  return best;
}

// ---------- input ----------

const pointers = new Map();
let drag = null, pinch = null;

function zoomAbout(cx, cy, dz) {
  if (passing) return;
  const limit = deepLimit();
  const z = clamp(view.z + dz, Z_MIN, limit);
  const s0 = scaleAt(view.z), s1 = scaleAt(z);
  const wx = view.x + (cx - W / 2) / s0, wy = view.y + (cy - H / 2) / s0;
  view.x = ((wx - (cx - W / 2) / s1) % 1 + 1) % 1;
  view.y = clamp(wy - (cy - H / 2) / s1, 0.02, 0.98);
  view.z = z;
  anim = null; hideHover(); invalidate(); settle();
  if (z > Z_DEEP - 1.5) prepareBehind(cx, cy);
  if (z >= Z_DEEP && dz > 0) passThrough(cx, cy);
}

// ---------- inferred detail ----------
// One photograph of the area at the survey's native resolution, fetched from the cutout service
// (which allows its pixels to be read), is what the detail layer works from.

const DET = { size: 768, pix: 0.262 };
const detail = { ready: false, loading: false, wx: 0, wy: 0 };

function deepLimit() { return detail.ready ? Z_DEEP : Z_NOTEX; }

function ensureDetail(early) {
  if (!Art.ok() || detail.loading || (!early && view.z < 15)) return;
  const dec = decOf(view.y), asp = arcsecPerPx(view.z, dec);
  if (detail.ready) {
    const s = toScreen(detail);
    if (Math.hypot(s.x - W / 2, s.y - H / 2) * asp < DET.size * DET.pix * 0.22) return;
  }
  const ra = raOf(view.x);
  detail.loading = true;
  const img = new Image();
  img.crossOrigin = 'anonymous';
  img.onload = () => {
    detail.loading = false;
    if (Art.setTexture(img)) { detail.ready = true; detail.wx = wxOf(ra); detail.wy = wyOf(dec); }
    invalidate();
  };
  img.onerror = () => { detail.loading = false; };
  img.src = CUTOUT + '?ra=' + ra.toFixed(6) + '&dec=' + dec.toFixed(6) + '&layer=' + LAYER + '&pixscale=' + DET.pix + '&size=' + DET.size;
}

function starColor3(gr, r) {
  const b = clamp(1.5 - 0.1 * (r - 14), 0.55, 1.5);
  const t = gr == null ? 0.5 : clamp((gr - 0.1) / 1.2, 0, 1);
  const c = t < 0.4 ? [0.74 + 0.65 * t, 0.84 + 0.3 * t, 1.0] : [1.0, 0.96 - 0.45 * (t - 0.4), 1.0 - 0.9 * (t - 0.4)];
  return [c[0] * b, c[1] * b, c[2] * b];
}
function seedOf(name) { let h = 2166136261; for (let i = 0; i < name.length; i++) h = Math.imul(h ^ name.charCodeAt(i), 16777619); return (h >>> 0) / 4294967296; }

// Returns how far the detail layer has faded in, 0 to 1.
function drawDetail() {
  if (!detail.ready || view.z <= 15.6) { Art.hide(); return 0; }
  const t = clamp((view.z - 15.6) / 0.9, 0, 1);
  const asp = arcsecPerPx(view.z, decOf(view.y));
  const s = toScreen(detail);
  const stars = [], gals = [];
  for (const o of objs) {
    const p = toScreen(o);
    if (o.kind !== 'galaxy') {
      const rm = (2.4 + 0.9 * Math.max(0, 19 - o.r)) / asp;
      if (p.x < -2 * rm || p.x > W + 2 * rm || p.y < -2 * rm || p.y > H + 2 * rm) continue;
      const c = starColor3(o.gr, o.r);
      stars.push([p.x, p.y, rm, clamp(1.2 + 0.3 * (19 - o.r), 1.2, 3.6), c[0], c[1], c[2], o.r]);
    } else if ((o.dev == null || o.dev < 0.55) && o.ab > 0) {
      const R = 1.1 * o.r90 / asp;
      if (R < 24 || p.x < -2 * R || p.x > W + 2 * R || p.y < -2 * R || p.y > H + 2 * R) continue;
      const h = seedOf(o.name), h2 = (h * 7.31) % 1, h3 = (h * 13.7) % 1;
      const arms = (h < 0.6 ? 2 : h < 0.85 ? 3 : 4) * (h2 < 0.5 ? 1 : -1);
      gals.push([p.x, p.y, R, Math.PI / 2 - (o.phi || 0) * D2R, clamp(o.ab, 0.15, 1), arms, 0.24 + 0.2 * h3, t * clamp((R - 24) / 40, 0, 1), o.r]);
    }
  }
  stars.sort((a, b) => a[7] - b[7]);
  gals.sort((a, b) => a[8] - b[8]);
  const ok = Art.draw({
    alpha: t, dpr: DPR, texC: [s.x, s.y], texScale: DET.pix / asp, cell0: 256 * Math.pow(2, view.z - 22),
    viewX: view.x, viewY: view.y, stars, gals,
  });
  if (!ok) { Art.hide(); return 0; }
  return t;
}

// ---------- passing through ----------
// The pictures run out of detail at about a quarter of an arcsecond. Zooming in past that point
// carries on to the nearest catalogued galaxy that is farther back in the same direction,
// and when there is none, to a new random part of the sky.

const wait = (ms) => new Promise((r) => setTimeout(r, ms));
let passing = false, behind = null, arrivalNote = '';

function enteredObject(cx, cy) {
  const o = objectAt(cx, cy);
  if (o) return o;
  if (target && inFrame(target)) return target;
  return null;
}

function prepareBehind(cx, cy) {
  const o = enteredObject(cx, cy);
  const ra = raOf(view.x), dec = decOf(view.y);
  const key = o ? o.name : ra.toFixed(3) + ',' + dec.toFixed(3);
  if (behind && behind.key === key) return behind.promise;
  const here = o && o.lb != null ? o.lb : 0;
  const centre = o || { ra, dec };
  const promise = sql(nearbyQuery(centre.ra, centre.dec, 2.5, 21.5, 300, true)).then((rows) => {
    const c = rows.map(tidy).filter((g) => g.lb != null && g.lb > here + 0.3 && g.r > 15);
    c.sort((a, b) => sepArcsec(a, centre) - sepArcsec(b, centre));
    if (c[0]) {   // fetch the pictures for the far side before you get there
      const z = zoomFor(c[0]), wants = [];
      tilesFor({ x: c[0].wx, y: c[0].wy, z: z - 3 }, wants, 150);
      tilesFor({ x: c[0].wx, y: c[0].wy, z: z - 2.4 }, wants, 170);
      pump(wants);
    }
    return c[0] ? { o: c[0], from: o, gap: c[0].lb - here } : null;
  }).catch(() => null);
  behind = { key, promise };
  return promise;
}

async function passThrough(cx, cy) {
  if (passing) return;
  passing = true;
  hideHover(); anim = null;
  const p = prepareBehind(cx, cy);
  sky.classList.add('out');
  const found = (await Promise.all([p, wait(reduced ? 0 : 330)]))[0];
  let next = found ? found.o : null, note;
  if (found) note = found.from && found.from.lb != null
    ? 'It is behind the last one, about ' + years(found.gap) + ' farther back.'
    : 'It is the nearest catalogued galaxy behind the place you zoomed into.';
  else {
    try { next = nextPick ? await nextPick : null; nextPick = null; if (!next) next = await pickRandom(); } catch (e) { next = null; }
    note = 'Nothing farther back is catalogued in that direction. This is a different part of the sky.';
  }
  if (!next) {
    view.z = Z_MAX; sky.classList.remove('out'); invalidate(); passing = false;
    setStatus('The catalog did not answer.', () => passThrough(cx, cy));
    return;
  }
  behind = null;
  target = next; objs = [next]; catKey = null;
  arrivalNote = note;
  renderTarget(next); recordVisit(next);
  arrivalNote = '';
  const z = zoomFor(next);
  view.x = next.wx; view.y = next.wy; view.z = z - 3;
  sky.classList.remove('out');
  invalidate(); drawDepth(); refreshOnward();
  history.pushState(null, '', hashFor());
  flyTo(next.wx, next.wy, z - 2.4, queueNextPick, 2600);
  setTimeout(() => { passing = false; }, 450);
}

sky.addEventListener('pointerdown', (e) => {
  if (e.pointerType === 'mouse' && e.button !== 0) return;
  sky.setPointerCapture(e.pointerId);
  pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
  if (pointers.size === 1) drag = { x: e.clientX, y: e.clientY, vx: view.x, vy: view.y, moved: false };
  else if (pointers.size === 2) {
    const [a, b] = [...pointers.values()];
    pinch = { d: Math.hypot(a.x - b.x, a.y - b.y), z: view.z };
    if (drag) drag.moved = true;
  }
});

sky.addEventListener('pointermove', (e) => {
  if (!pointers.has(e.pointerId)) {
    if (e.pointerType === 'mouse' && !anim) setHover(objectAt(e.clientX, e.clientY));
    return;
  }
  pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
  if (pinch && pointers.size === 2) {
    const [a, b] = [...pointers.values()];
    const d = Math.hypot(a.x - b.x, a.y - b.y);
    zoomAbout((a.x + b.x) / 2, (a.y + b.y) / 2, pinch.z + Math.log2(d / pinch.d) - view.z);
    return;
  }
  if (!drag) return;
  const dx = e.clientX - drag.x, dy = e.clientY - drag.y;
  if (!drag.moved && Math.hypot(dx, dy) < 6) return;
  if (!drag.moved) { drag.moved = true; sky.classList.add('dragging'); hideHover(); anim = null; }
  const s = scaleAt(view.z);
  view.x = ((drag.vx - dx / s) % 1 + 1) % 1;
  view.y = clamp(drag.vy - dy / s, 0.02, 0.98);
  invalidate();
});

function endPointer(e) {
  if (!pointers.has(e.pointerId)) return;
  pointers.delete(e.pointerId);
  if (pointers.size < 2) pinch = null;
  if (pointers.size > 0 || !drag) return;
  const d = drag; drag = null;
  sky.classList.remove('dragging');
  if (d.moved) { settle(); return; }
  if (e.type !== 'pointerup') return;
  const o = objectAt(e.clientX, e.clientY);
  if (o) { if (o !== target) goToObject(o); else flyTo(o.wx, o.wy, view.z + 2, null, 1500); return; }
  const s = scaleAt(view.z);
  const wx = view.x + (e.clientX - W / 2) / s, wy = view.y + (e.clientY - H / 2) / s;
  goToPoint(raOf(((wx % 1) + 1) % 1), decOf(wy), view.z, false);
}
sky.addEventListener('pointerup', endPointer);
sky.addEventListener('pointercancel', endPointer);
sky.addEventListener('pointerleave', (e) => { if (!pointers.has(e.pointerId)) setHover(null); });

sky.addEventListener('wheel', (e) => {
  e.preventDefault();
  zoomAbout(e.clientX, e.clientY, -clamp(e.deltaY, -80, 80) * 0.006);
}, { passive: false });

function zoomStep(dz) {
  if (dz > 0 && view.z >= Z_DEEP - 0.05) { passThrough(W / 2, H / 2); return; }
  flyTo(view.x, view.y, view.z + dz, null, 420);
}

// the depth strip answers to the same hover and click as the picture
const depthwrap = $('depthwrap');
function stripPos(e) { const r = depth.getBoundingClientRect(); return { x: e.clientX - r.left, y: e.clientY - r.top }; }
depthwrap.addEventListener('pointermove', (e) => { const p = stripPos(e); setHover(stripObjectAt(p.x, p.y)); });
depthwrap.addEventListener('pointerleave', () => setHover(null));
depthwrap.addEventListener('click', (e) => { const p = stripPos(e); const o = stripObjectAt(p.x, p.y); if (o && o !== target) goToObject(o); });

$('in').onclick = () => zoomStep(0.8);
$('out').onclick = () => zoomStep(-0.8);
$('another').onclick = another;
$('farther').onclick = () => { const o = stepTarget(1); if (o) goToObject(o); };
$('nearer').onclick = () => { const o = stepTarget(-1); if (o) goToObject(o); };

function closeDrawers() { $('log').hidden = true; $('about').hidden = true; }
$('logbtn').onclick = () => { const open = $('log').hidden; closeDrawers(); if (open) { renderLog(); $('log').hidden = false; } };
$('aboutbtn').onclick = () => { const open = $('about').hidden; closeDrawers(); $('about').hidden = !open; };
for (const b of document.querySelectorAll('[data-close]')) b.onclick = closeDrawers;
$('clearlog').onclick = () => { writeLog([]); renderLog(); };

window.addEventListener('keydown', (e) => {
  if (e.metaKey || e.ctrlKey || e.altKey) return;
  if (e.key === ' ' || e.key === 'r') { if (e.target.tagName === 'BUTTON' && e.key === ' ') return; e.preventDefault(); another(); }
  else if (e.key === '+' || e.key === '=') zoomStep(0.8);
  else if (e.key === '-' || e.key === '_') zoomStep(-0.8);
  else if (e.key === 'ArrowDown') { e.preventDefault(); $('farther').click(); }
  else if (e.key === 'ArrowUp') { e.preventDefault(); $('nearer').click(); }
  else if (e.key === 'l') $('logbtn').click();
  else if (e.key === 'Escape') closeDrawers();
});

function fromHash() {
  const m = location.hash.slice(1).split(',').map(Number);
  if (m.length >= 2 && m.every((v) => isFinite(v)) && m[0] >= 0 && m[0] < 360 && Math.abs(m[1]) < 85) {
    let z = 14.5;
    if (m[2] > 0 && m[2] <= Z_DEEP) z = Math.max(Z_MIN, m[2]);
    else if (m[2] > 40) z = clamp(Math.log2(1296000 * Math.cos(m[1] * D2R) * window.innerHeight / (256 * m[2])), Z_MIN, Z_MAX);   // older links carried a frame height in arcsec
    return { ra: m[0], dec: m[1], z };
  }
  return null;
}

window.addEventListener('popstate', () => { const h = fromHash(); if (h) goToPoint(h.ra, h.dec, h.z, false); });
window.addEventListener('resize', () => { resize(); settle(); });

// ---------- start ----------

resize();
writeLog(readLog());
const start = fromHash();
if (start) {
  view.x = wxOf(start.ra); view.y = wyOf(start.dec); view.z = start.z;
  renderField(); invalidate();
  goToPoint(start.ra, start.dec, start.z, false);
} else {
  sky.classList.add('out');
  another();
}
