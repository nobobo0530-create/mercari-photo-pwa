// メルカリ写真 — たくさんの写真を、正方形・明るく整えて、まとめ写真も使って10枚に収める
// すべてiPhoneの中で処理する。写真を外へ出すのは「📝 メルカリの下書きに保存」を押した時だけ（Mac の Claude が下書きを作るため。2026-12-06）
// と「✨ 白抜き」を押した時だけ（Mac の Vision で背景を白くして返す。見終わったら消す。2026-12-07）

const SIZE = 1080;            // メルカリ向けの出力サイズ
const OUT_COUNT = 10;         // 収める枚数
const JPEG_QUALITY = 0.92;
const MAX_PHOTOS = 80;
const SRC_LONG = 1440;        // 読み込んだ写真はこの大きさに縮めて持っておく（メモリ節約）
const GAP = 14;               // まとめ写真のすき間
const RADIUS = 14;            // まとめ写真の角の丸み

const state = {
  items: [],                  // { name, src: Blob, thumb: url, w, h, params, crop: {cx, cy, z}, fcrop?: {x, y, w, h}, rot, wb?, orig?, pt?: {key, url}（仕上がりの小さな写真）, sid（保存用の名前） }
  order: [],                  // 並び順（items の番号）
  outputs: [],                // { blob, url, name, count, key }
  selected: null,             // 並びの中で選んでいる位置
  picked: new Set(),          // 保存用に選んだ仕上がり写真の番号
  singles: null,              // 1枚で見せる写真の数（null = おまかせ）
  sizes: null,                // 自分で決めた分割数の並び（null = おまかせ）
  rats: {},                   // まとめ写真ごとの区切りの位置（何枚目 → { v: 上の段の高さ%, h: 左の列の幅% }。無ければ均等）
  dirs: {},                   // まとめ写真ごとの分け方（何枚目 → 'h' = 横の線で上下に分ける〔既定〕／'v' = 縦の線で左右に分ける）
  bright: 50,
  pink: 50,                   // 色味の強さ 0-100
  sat: null,                  // 鮮やかさ 0-100（50 = そのまま、null = おまかせ：黒い商品は控えめ）
  tint: 'pinkbeige',          // 色味（下の TINTS の id か 'custom'）
  custom: '#e8b4c8',          // 自分で選んだ色
  mode: 'normal',             // 'normal' = ふつう / 'black' = 黒い商品（色味で「ブラック」を選んだとき）
  busy: false,
  pending: false,             // 編集の直後で、仕上がりをまだ作り直していない（この間は保存・下書きに送らない。2026-12-13）
  runId: 0,
};

// 色味の候補。d = 強さ100のときの R,G,B のかけ算の増減（白い背景には効かない）
const TINTS = [
  { id: 'none', name: 'そのまま', swatch: null, d: [0, 0, 0] },
  { id: 'pinkbeige', name: 'ピンクベージュ', swatch: '#e9c3c3', d: [0.07, -0.03, 0.04] },
  { id: 'beige', name: 'ベージュ', swatch: '#e6d2b5', d: [0.05, 0.01, -0.06] },
  { id: 'brown', name: 'ブラウン', swatch: '#c49a74', d: [0.06, -0.01, -0.09] },
  { id: 'green', name: 'グリーン', swatch: '#a9c9a4', d: [-0.04, 0.05, -0.02] },
  { id: 'blue', name: 'ブルー', swatch: '#a8bfe0', d: [-0.05, -0.01, 0.07] },
  { id: 'black', name: 'ブラック', swatch: '#2b2b2b', d: [0, 0, 0] },   // 黒い商品用（暗部を持ち上げず、赤っぽさを抑える）
];

function hexToDelta(hex) {
  const v = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255);
  const mean = (v[0] + v[1] + v[2]) / 3 || 1;
  return v.map((x) => Math.max(-0.15, Math.min(0.15, 0.3 * (x / mean - 1))));
}

function currentDelta() {
  if (state.tint === 'custom') return hexToDelta(state.custom);
  const t = TINTS.find((x) => x.id === state.tint);
  return t ? t.d : [0, 0, 0];
}

const $ = (s) => document.querySelector(s);
const els = {};

function loadSettings() {
  try {
    const s = JSON.parse(localStorage.getItem('mp-settings') || '{}');
    if (typeof s.bright === 'number') state.bright = s.bright;
    if (typeof s.pink === 'number') state.pink = s.pink;
    if (typeof s.sat === 'number') state.sat = s.sat;

    if (s.tint && (s.tint === 'custom' || TINTS.some((t) => t.id === s.tint))) state.tint = s.tint;
    if (/^#[0-9a-f]{6}$/i.test(s.custom || '')) state.custom = s.custom;
    if (s.mode === 'black' && s.tint !== 'custom') state.tint = 'black';   // 前の「黒い商品」設定を引き継ぐ
    state.mode = state.tint === 'black' ? 'black' : 'normal';
  } catch (_) {}
}
function saveSettings() {
  try {
    localStorage.setItem('mp-settings', JSON.stringify({ bright: state.bright, pink: state.pink, sat: state.sat, mode: state.mode, tint: state.tint, custom: state.custom }));
  } catch (_) {}
}

// ---------- 分け方（10枚に収める） ----------

// 1枚で見せる写真の数の範囲
function singlesRange(n) {
  if (n <= OUT_COUNT) return { min: n, max: n, auto: n };
  // まとめ写真は1枚に2〜9枚。収まる「1枚で見せる数」の範囲を調べる
  let min = OUT_COUNT, max = 0;
  for (let s = 1; s < OUT_COUNT; s++) {
    const c = OUT_COUNT - s, r = n - s;
    if (r >= c * 2 && r <= c * 9) { min = Math.min(min, s); max = Math.max(max, s); }
  }
  if (!max) return { min: 1, max: 1, auto: 1 };
  // おまかせ：まとめ写真1枚に入れる数を 4 → 6 → 9 の順で増やして、1枚の写真をなるべく多く残す
  let auto = min;
  for (const cap of [4, 6, 9]) {
    const a = Math.floor((OUT_COUNT * cap - n) / (cap - 1));
    if (a >= 1) { auto = a; break; }
  }
  return { min, max, auto: Math.min(max, Math.max(min, auto)) };
}

// 写真の番号を、10枚ぶんのグループに分ける
function makeGroups(n, singles) {
  if (n <= OUT_COUNT) return Array.from({ length: n }, (_, i) => [i]);
  const groups = [];
  for (let i = 0; i < singles; i++) groups.push([i]);
  const c = OUT_COUNT - singles;
  const r = n - singles;
  const base = Math.floor(r / c), extra = r % c;
  let idx = singles;
  for (let k = 0; k < c; k++) {
    const size = base + (k >= c - extra ? 1 : 0);   // 多いほうを後ろに
    const g = [];
    for (let j = 0; j < size; j++) g.push(idx++);
    groups.push(g);
  }
  return groups;
}

// まとめ写真のレイアウト（縦の列に分けて、列の中を上下に分ける）
function columnsFor(n) {
  const cols = n <= 5 ? Math.min(n, 2) : 3;
  const per = Array(cols).fill(Math.floor(n / cols));
  for (let i = 0; i < n % cols; i++) per[cols - 1 - i]++;   // 左の列を少なく（大きく見せる）
  return per;
}

// dir 'h'（既定。2026-12-08 ユーザー「基本は横に線が入る分割に」）= 横の段に分けて、段の中を左右に分ける。上の段を少なく（大きく見せる）
// dir 'v' = 縦の列に分けて、列の中を上下に分ける（前からの形）
// 1つの向きを k 個に分ける。p = 最初の1つの割合（%）、残りは均等。p が無ければぜんぶ均等。[始まり, 長さ] の並び
// （2026-12-08 ユーザー「分割の幅も、上下左右、変えられるようにしてほしい」）
function splitAxis(k, p) {
  const avail = SIZE - GAP * (k + 1);
  const sh = (k === 1 || p == null) ? Array(k).fill(1 / k)
    : [p / 100, ...Array(k - 1).fill((1 - p / 100) / (k - 1))];
  let at = GAP;
  return sh.map((f) => { const seg = [at, avail * f]; at += avail * f + GAP; return seg; });
}

function panelRects(n, dir, rat) {
  const per = columnsFor(n);
  const rv = rat && rat.v != null ? rat.v : null, rh0 = rat && rat.h != null ? rat.h : null;
  if (dir !== 'v') {
    const out = [];
    const ys = splitAxis(per.length, rv);
    per.forEach((cols, ri) => {
      splitAxis(cols, rh0).forEach(([x, w]) => out.push({ x, y: ys[ri][0], w, h: ys[ri][1] }));
    });
    return out;   // 読む順（上の段の左から）
  }
  const rects = [];
  const xs = splitAxis(per.length, rh0);
  per.forEach((rows, ci) => {
    splitAxis(rows, rv).forEach(([y, h]) => rects.push({ x: xs[ci][0], y, w: xs[ci][1], h }));
  });
  // 読む順番（左上 → 右上 → 左下 → 右下）に並べる
  rects.sort((a, b) => (Math.abs(a.y - b.y) > 1 ? a.y - b.y : a.x - b.x));
  return rects;
}

// ---------- 画像処理 ----------

function percentile95(d, gr = 1, gg = 1, gb = 1) {
  const hist = new Uint32Array(1024);
  let n = 0;
  for (let i = 0; i < d.length; i += 16) {
    const m = (d[i] * gr + d[i + 1] * gg + d[i + 2] * gb) / 3;
    hist[Math.min(1023, Math.max(0, Math.round(m * 4)))]++;
    n++;
  }
  const target = n * 0.95;
  let acc = 0;
  for (let k = 0; k < 1024; k++) {
    acc += hist[k];
    if (acc >= target) return k / 4 / 255;
  }
  return 1;
}

// 写真1枚まるごとを見て、白の基準と明るさを決める
function analyze(d) {
  const thr = percentile95(d);
  let sr = 0, sg = 0, sb = 0, cnt = 0;
  for (let i = 0; i < d.length; i += 16) {
    const m = (d[i] + d[i + 1] + d[i + 2]) / 3 / 255;
    if (m >= thr) { sr += d[i]; sg += d[i + 1]; sb += d[i + 2]; cnt++; }
  }
  let gr = 1, gg = 1, gb = 1, hasWhite = false;
  if (cnt > 0) {
    const r = sr / cnt, g = sg / cnt, b = sb / cnt, mean = (r + g + b) / 3;
    const chroma = (Math.max(r, g, b) - Math.min(r, g, b)) / mean;
    // 明るくて色の薄い背景があるときだけ、それを白の基準にする（アップ写真で商品の色を消さない）
    if (mean / 255 > 0.7 && chroma < 0.15) {
      hasWhite = true;
      gr = 1 + 0.8 * (mean / r - 1);
      gg = 1 + 0.8 * (mean / g - 1);
      gb = 1 + 0.8 * (mean / b - 1);
    }
  }
  const bright = percentile95(d, gr, gg, gb) || 1;
  const expo = Math.min(0.985 / bright, hasWhite ? 1.2 : 1.1);
  return { gr: gr * expo / 255, gg: gg * expo / 255, gb: gb * expo / 255 };
}

function currentSat() {
  return state.sat == null ? (state.mode === 'black' ? 25 : 50) : state.sat;
}

function apply(d, w, h, params, brightV, strengthV, mode, delta, satV) {
  const { gr, gg, gb } = params;
  const gamma = 1 - 0.4 * (brightV / 100);
  const isBlack = mode === 'black';
  const LUT_N = 4096;
  const lut = new Float32Array(LUT_N + 1);
  for (let k = 0; k <= LUT_N; k++) {
    const x = k / LUT_N;
    if (isBlack) {
      // 黒い商品：暗いところは持ち上げず、明るい背景だけ白く。黒は少し締める
      let t = (x - 0.35) / 0.45; t = t < 0 ? 0 : t > 1 ? 1 : t; t = t * t * (3 - 2 * t);
      const y = Math.pow(x, 1 + (gamma - 1) * t);
      lut[k] = Math.max(0, (y - 0.025) / 0.975);
    } else {
      lut[k] = Math.pow(x, gamma);
    }
  }
  const p = strengthV / 100;
  const dr = delta[0] * p, dg = delta[1] * p, db = delta[2] * p;
  const hasTint = p > 0 && (dr || dg || db);
  const sf = satV / 50;                    // 0〜2（1 = そのまま）
  const s = isBlack ? 0.08 : 0.05;
  const curve = (v) => {
    v = v < 0 ? 0 : v > 1 ? 1 : v;
    v = lut[(v * LUT_N) | 0];
    return v + s * (v - 0.5) * (1 - Math.abs(2 * v - 1));
  };

  for (let i = 0; i < d.length; i += 4) {
    let r = curve(d[i] * gr), g = curve(d[i + 1] * gg), b = curve(d[i + 2] * gb);
    if (isBlack) {
      const m = (r + g + b) / 3;
      // 黒・濃い色の赤っぽさを抑える（暗いほど強く）
      if (m < 0.55) { const k = 0.7 * (1 - m / 0.55); r += (m - r) * k; g += (m - g) * k; b += (m - b) * k; }
    }
    if (hasTint) {
      // 色のある部分（商品）と、白くない部分（黒・グレーの商品）にだけ色味をのせる。白い背景はそのまま
      const mx = Math.max(r, g, b), mn = Math.min(r, g, b), m = (r + g + b) / 3;
      let ws = (mx - mn - 0.04) / 0.15;
      ws = ws < 0 ? 0 : ws > 1 ? 1 : ws;
      let wd = 1 - (m - 0.62) / 0.16;
      wd = wd < 0 ? 0 : wd > 1 ? 1 : wd;
      const wt = Math.max(ws, wd);
      if (wt > 0) {
        const lift = 0.12 * (1 - m);           // 暗い色にも少し色が見えるように
        r += (Math.min(1, r * (1 + dr) + dr * lift) - r) * wt;
        g += (Math.min(1, g * (1 + dg) + dg * lift) - g) * wt;
        b += (Math.min(1, b * (1 + db) + db * lift) - b) * wt;
      }
    }
    if (sf !== 1) {
      // 鮮やかさ（白い背景はもともと色がないので、ほぼ変わらない）
      const m = (r + g + b) / 3;
      r = m + (r - m) * sf; g = m + (g - m) * sf; b = m + (b - m) * sf;
      r = r < 0 ? 0 : r > 1 ? 1 : r; g = g < 0 ? 0 : g > 1 ? 1 : g; b = b < 0 ? 0 : b > 1 ? 1 : b;
    }
    d[i] = r * 255 + 0.5; d[i + 1] = g * 255 + 0.5; d[i + 2] = b * 255 + 0.5;
  }
  sharpen(d, w, h, 0.4);
}

function sharpen(d, w, h, amount) {
  const src = new Uint8ClampedArray(d);
  const row = w * 4;
  for (let y = 1; y < h - 1; y++) {
    for (let x = 1; x < w - 1; x++) {
      const i = y * row + x * 4;
      for (let c = 0; c < 3; c++) {
        const k = i + c;
        const blur = (src[k - 4] + src[k + 4] + src[k - row] + src[k + row]) / 4;
        const diff = src[k] - blur;
        if (diff > 3 || diff < -3) d[k] = src[k] + diff * amount;
      }
    }
  }
}

// 写真を w×h の枠いっぱいに（真ん中で切り抜いて）描いて、仕上げをかける
async function renderPanel(item, w, h) {
  w = Math.round(w); h = Math.round(h);
  const bmp = await createImageBitmap(item.src);
  const c = document.createElement('canvas');
  c.width = w; c.height = h;
  const ctx = c.getContext('2d', { willReadFrequently: true });
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = 'high';
  const { sx, sy, sw, sh } = srcRect(bmp.width, bmp.height, w, h, item);
  // 引きの時は写真の外が枠に入るので、白で塗ってから写真のある所だけ描く（Safari は写真の外を指すと描かないことがある）
  const k = w / sw;
  const x0 = Math.max(0, sx), y0 = Math.max(0, sy), x1 = Math.min(bmp.width, sx + sw), y1 = Math.min(bmp.height, sy + sh);
  const tilt = (item.crop && item.crop.a) || 0;
  if (tilt) {
    // 傾きの直し（2026-12-17）。枠の真ん中を軸に回す。四隅に出る写真の外は白
    ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, w, h);
    ctx.save();
    ctx.translate(w / 2, h / 2); ctx.rotate(tilt * Math.PI / 180); ctx.scale(k, k); ctx.translate(-(sx + sw / 2), -(sy + sh / 2));
    ctx.drawImage(bmp, 0, 0);
    ctx.restore();
  } else {
    if (x0 > sx + 0.01 || y0 > sy + 0.01 || x1 < sx + sw - 0.01 || y1 < sy + sh - 0.01) { ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, w, h); }
    ctx.drawImage(bmp, x0, y0, x1 - x0, y1 - y0, (x0 - sx) * k, (y0 - sy) * k, (x1 - x0) * k, (y1 - y0) * k);
  }
  try { bmp.close(); } catch (_) {}
  const img = ctx.getImageData(0, 0, w, h);
  apply(img.data, w, h, item.params, state.bright, state.pink, state.mode, currentDelta(), currentSat());
  ctx.putImageData(img, 0, 0);
  return c;
}

// 枠(w×h)に入れるとき、元写真のどこを使うか（アップの倍率 z と中心 cx, cy）
function cropRect(bw, bh, w, h, crop) {
  const z = crop ? crop.z : 1;
  const scale = Math.max(w / bw, h / bh) * z;
  const sw = w / scale, sh = h / scale;
  const cx = crop ? crop.cx : 0.5, cy = crop ? crop.cy : 0.5;
  // z が 1 より小さい＝引き（2026-12-15）。写真が枠より小さくなった向きは真ん中に置き、まわりは白
  const sx = sw >= bw ? (bw - sw) / 2 : Math.min(bw - sw, Math.max(0, cx * bw - sw / 2));
  const sy = sh >= bh ? (bh - sh) / 2 : Math.min(bh - sh, Math.max(0, cy * bh - sh / 2));
  return { sx, sy, sw, sh, scale };
}

// 自由な切り取り（fcrop）があればそれを、無ければアップ（crop）を使う
function srcRect(bw, bh, w, h, item) {
  const f = item.fcrop;
  if (!f) return cropRect(bw, bh, w, h, item.crop);
  // 切り取った範囲を、枠いっぱいに（真ん中で）はめる。範囲の外には出ない
  const fx = f.x * bw, fy = f.y * bh, fw = f.w * bw, fh = f.h * bh;
  const scale = Math.max(w / fw, h / fh);
  const sw = w / scale, sh = h / scale;
  return { sx: fx + (fw - sw) / 2, sy: fy + (fh - sh) / 2, sw, sh, scale };
}

// 1枚だけで見せる写真の出力サイズ。切り取りがあれば、その縦横比で長い辺が SIZE
function singleSize(item) {
  const f = item.fcrop;
  if (!f) return [SIZE, SIZE];
  const a = (f.w * item.w) / (f.h * item.h);
  return a >= 1 ? [SIZE, Math.max(1, Math.round(SIZE / a))] : [Math.max(1, Math.round(SIZE * a)), SIZE];
}

function roundRectPath(ctx, x, y, w, h, r) {
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.arcTo(x + w, y, x + w, y + h, r);
  ctx.arcTo(x + w, y + h, x, y + h, r);
  ctx.arcTo(x, y + h, x, y, r);
  ctx.arcTo(x, y, x + w, y, r);
  ctx.closePath();
}

function groupDir(gi) { return (state.dirs && state.dirs[gi] === 'v') ? 'v' : 'h'; }
function groupRat(gi) { return (state.rats && state.rats[gi]) || {}; }
// その分け方で、上下の線・左右の線があるか
function axesFor(n, dir) {
  const per = columnsFor(n), many = per.some((c) => c >= 2);
  return dir === 'v' ? { h: per.length >= 2, v: many } : { v: per.length >= 2, h: many };
}
function defaultShare(n, dir, ax) {
  const per = columnsFor(n);
  const k = (dir === 'v') === (ax === 'h') ? per.length : Math.max(...per);
  return Math.round(100 / k);
}
function setRat(gi, ax, val) {
  if (!state.rats) state.rats = {};
  const r = { ...groupRat(gi) };
  if (val == null) delete r[ax]; else r[ax] = val;
  state.rats[gi] = r;
  state.selected = null;
  scheduleReprocess();
}

// まとめ写真の分け方（上下／左右）を変える
function setDir(gi, d) {
  if (!state.dirs) state.dirs = {};
  if (groupDir(gi) === d) return;
  state.dirs[gi] = d;
  state.selected = null;
  scheduleReprocess();
}

async function composeGroup(group, gi) {
  const out = document.createElement('canvas');
  out.width = out.height = SIZE;
  const ctx = out.getContext('2d');
  if (group.length === 1) {
    const it = state.items[state.order[group[0]]];
    const [ow, oh] = singleSize(it);
    out.width = ow; out.height = oh;
    ctx.drawImage(await renderPanel(it, ow, oh), 0, 0);
  } else {
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, SIZE, SIZE);
    const rects = panelRects(group.length, groupDir(gi), groupRat(gi));
    for (let i = 0; i < group.length; i++) {
      const r = rects[i];
      const x = Math.round(r.x), y = Math.round(r.y);
      const panel = await renderPanel(state.items[state.order[group[i]]], r.w, r.h);
      ctx.save();
      roundRectPath(ctx, x, y, panel.width, panel.height, RADIUS);
      ctx.clip();
      ctx.drawImage(panel, x, y);
      ctx.restore();
    }
  }
  return new Promise((res) => out.toBlob(res, 'image/jpeg', JPEG_QUALITY));
}

const nextFrame = () => new Promise((r) => setTimeout(r, 0));

function currentSingles() {
  const n = state.order.length;
  const rg = singlesRange(n);
  if (state.singles == null) return rg.auto;
  return Math.min(rg.max, Math.max(rg.min, state.singles));
}

function autoSizes() {
  return makeGroups(state.order.length, currentSingles()).map((g) => g.length);
}

// 1枚ごとに何枚の写真を入れるか（1 = 1枚の写真、2〜9 = まとめ写真）
function currentSizes() {
  const n = state.order.length;
  if (state.sizes && state.sizes.reduce((a, b) => a + b, 0) === n) return state.sizes;
  state.sizes = null;
  return autoSizes();
}

function currentGroups() {
  let p = 0;
  return currentSizes().map((s) => Array.from({ length: s }, () => p++));
}

// まとめ写真の分割数を変える（前後の写真の並びはそのまま、区切りだけ動かす）
function changeSize(gi, delta) {
  const s = [...currentSizes()];
  const ps = pickSig();
  if (delta > 0) {
    if (s[gi] >= 9) return;
    if (gi + 1 >= s.length) { setStatus('うしろに写真がないので増やせません。「写真を追加」で足せます'); return; }
    s[gi]++; s[gi + 1]--;
    if (s[gi + 1] === 0) s.splice(gi + 1, 1);
  } else {
    if (s[gi] <= 1) return;
    s[gi]--;
    s.splice(gi + 1, 0, 1);              // はみ出た写真は、すぐうしろの1枚の写真になる
  }
  state.sizes = s;
  state.selected = null;
  if (pickCheck(ps)) setStatus(PICK_MSG);
  scheduleReprocess();
}

// 分割数を数字で決める（2026-12-09 ユーザー「分割枚数も指定できるように」）
// 増やす分はうしろの写真から順に取りこみ、減らした分はうしろの1枚ずつの写真になる
function setSizeTo(gi, n) {
  const s = [...currentSizes()];
  if (gi >= s.length) return;
  const ps = pickSig();
  let msg = '';
  n = Math.max(1, Math.min(9, n));
  while (s[gi] < n) {
    if (gi + 1 >= s.length) { msg = 'うしろに写真が足りないので、そこまで増やせません。「写真を追加」で足せます'; break; }
    s[gi]++; s[gi + 1]--;
    if (s[gi + 1] === 0) s.splice(gi + 1, 1);
  }
  while (s[gi] > n) { s[gi]--; s.splice(gi + 1, 0, 1); }
  state.sizes = s;
  state.selected = null;
  if (pickCheck(ps)) msg = (msg ? msg + '　' : '') + PICK_MSG;
  if (msg) setStatus(msg);
  scheduleReprocess();
}

// ○（保存・白抜きに選んだ印）は「何枚目か」で覚えている。並べ替え・分割・外す・追加で、○の付いた場所の写真が
// 変わる時は、別の写真が選ばれたままにならないように○を全部外して知らせる（2026-12-13。○が無い時は何もしない）
const PICK_MSG = '並びを変えたので、○を外しました。選び直してください';
let pickNote = '';   // ○を外した知らせ。すぐ後の「○枚に収めました」で消えないように、作り直しが終わった時の文にも付ける
function pickSig() {
  if (!state.picked.size) return null;
  const g = currentGroups();
  return [...state.picked].sort((a, b) => a - b).map((i) => i + ':' + (g[i] || []).map((pos) => state.order[pos]).join(',')).join('|');
}
// before = 変える前の pickSig()。変えた後に呼ぶ。○を外したら true
function pickCheck(before) {
  if (before == null || !state.picked.size) return false;
  if (pickSig() === before) return false;
  state.picked.clear();
  pickNote = PICK_MSG;
  return true;
}

// うしろに何枚あるか（分割を増やせる上限を出すため）
function sizeLimit(groups, gi) {
  let rest = 0;
  for (let k = gi + 1; k < groups.length; k++) rest += groups[k].length;
  return Math.min(9, groups[gi].length + rest);
}

// 分割数を選ぶ部品（− 数字 ＋）。数字を押すと 1〜上限 から選べる
function splitCtl(groups, gi) {
  const g = groups[gi];
  const lim = sizeLimit(groups, gi);
  const ctl = document.createElement('span');
  ctl.className = 'split';
  const minus = document.createElement('button');
  minus.type = 'button'; minus.className = 'ghost'; minus.textContent = '−';
  minus.setAttribute('aria-label', `${gi + 1}枚目の分割を減らす`);
  minus.disabled = g.length <= 1;
  minus.addEventListener('click', () => changeSize(gi, -1));
  const sel = document.createElement('select');
  sel.className = 'splitsel';
  sel.setAttribute('aria-label', `${gi + 1}枚目の分割数`);
  for (let k = 1; k <= Math.max(lim, g.length); k++) {
    const o = document.createElement('option');
    o.value = String(k); o.textContent = k === 1 ? '1枚' : `${k}分割`;
    if (k === g.length) o.selected = true;
    sel.appendChild(o);
  }
  sel.addEventListener('change', () => setSizeTo(gi, Number(sel.value)));
  const plus = document.createElement('button');
  plus.type = 'button'; plus.className = 'ghost'; plus.textContent = '＋';
  plus.setAttribute('aria-label', `${gi + 1}枚目の分割を増やす`);
  plus.disabled = g.length >= lim;
  plus.addEventListener('click', () => changeSize(gi, 1));
  if (g.length > 1) ctl.append(minus, sel, plus); else ctl.append(sel, plus);   // 1枚の時は − を出さない（幅を取らない）
  return ctl;
}

function lookKey() { return `${state.mode}|${state.bright}|${state.pink}|${currentSat()}|${currentDelta().join(',')}`; }

// まとめ写真の中の1枚ぶんの「仕上がりの小さな写真」の目印（変わったら作り直す）
function itemKey(it) {
  const c = it.crop, f = it.fcrop;
  const fk = f ? `f${f.x.toFixed(4)},${f.y.toFixed(4)},${f.w.toFixed(4)},${f.h.toFixed(4)}` : '';
  return `${lookKey()}|r${it.rot || 0}w${it.wb ? 1 : 0}s${it.src.size}${fk}:${c.cx.toFixed(3)},${c.cy.toFixed(3)},${c.z.toFixed(2)},a${(c.a || 0).toFixed(1)}`;
}

// まとめ写真の中の写真を、仕上がりの色味で小さく作る（2026-12-09。1つの画面にまとめるため）
async function makeThumbs(run, groups) {
  for (const g of groups) {
    if (g.length < 2) continue;
    let made = false;
    for (const pos of g) {
      const it = state.items[state.order[pos]];
      if (!it) continue;
      const key = itemKey(it);
      if (it.pt && it.pt.key === key) continue;
      await nextFrame();
      if (run !== state.runId) return;
      let url = null;
      try {
        const c = await renderPanel(it, 300, 300);
        const blob = await new Promise((res) => c.toBlob(res, 'image/jpeg', 0.8));
        if (blob) url = URL.createObjectURL(blob);
      } catch (e) { console.error(e); }
      if (run !== state.runId) { if (url) URL.revokeObjectURL(url); return; }
      if (url) {
        if (it.pt && it.pt.url) URL.revokeObjectURL(it.pt.url);
        it.pt = { key, url };
        made = true;
      }
    }
    if (made) renderArrange();
  }
}

function groupKey(g, gi) {
  const rt = groupRat(gi);
  const look = `${g.length > 1 ? groupDir(gi) + (rt.v ?? '') + ',' + (rt.h ?? '') : ''}|${lookKey()}`;
  return look + '|' + g.map((pos) => {
    const id = state.order[pos], c = state.items[id].crop, f = state.items[id].fcrop;
    const fk = f ? `f${f.x.toFixed(4)},${f.y.toFixed(4)},${f.w.toFixed(4)},${f.h.toFixed(4)}` : '';
    return `${id}r${state.items[id].rot || 0}w${state.items[id].wb ? 1 : 0}${fk}:${c.cx.toFixed(3)},${c.cy.toFixed(3)},${c.z.toFixed(2)},a${(c.a || 0).toFixed(1)}`;
  }).join(';');
}

async function processAll() {
  const n = state.order.length;
  state.pending = false;
  if (!n) { state.busy = false; clearOutputs(); render(); renderArrange(); sessSoon(); return; }
  const run = ++state.runId;
  state.busy = true;
  const groups = currentGroups();
  // 変わっていないまとめ写真は作り直さない
  const cache = new Map();
  for (const o of state.outputs) if (o.blob) cache.set(o.key, o);
  const used = new Set();
  state.outputs = groups.map((g, i) => {
    const key = groupKey(g, i);
    const hit = cache.get(key);
    if (hit) used.add(hit);
    return { blob: hit ? hit.blob : null, url: hit ? hit.url : null, name: `mercari_${i + 1}.jpg`, count: g.length, key, ids: g.map((pos) => state.order[pos]).join(',') };
  });
  for (const o of cache.values()) if (!used.has(o) && o.url) URL.revokeObjectURL(o.url);
  render();
  renderArrange();
  const todo = state.outputs.filter((o) => !o.blob).length;
  let done = 0;
  for (let i = 0; i < groups.length; i++) {
    const o = state.outputs[i];
    if (o.blob) continue;
    setStatus(`仕上げ中… ${++done} / ${todo}`);
    await nextFrame();
    let blob = null;
    try { blob = await composeGroup(groups[i], i); } catch (e) { console.error(e); }
    if (run !== state.runId) return;            // 途中で設定が変わったらやり直し
    o.blob = blob;
    o.url = blob ? URL.createObjectURL(blob) : null;
    renderArrange();
  }
  state.busy = false;
  const failed = state.outputs.filter((o) => !o.blob).length;
  setStatus((failed
    ? `${failed}枚が仕上げられませんでした（その写真は保存・下書きに入りません）。色味を少し動かすか、写真を選び直してください`
    : n > groups.length
      ? `${n}枚の写真を${groups.length}枚に収めました`
      : `${groups.length}枚できました`) + (pickNote ? '　' + pickNote : ''));
  pickNote = '';
  render();
  renderArrange();
  sessSoon();
  await makeThumbs(run, groups);
}

// ---------- 読み込み ----------

function imageFiles(fileList) {
  return Array.from(fileList).filter((f) => f.type.startsWith('image/') || /\.(heic|heif|jpe?g|png)$/i.test(f.name));
}

// 写真1枚を読み込んで、縮小した元写真・サムネイル・明るさの基準を作る
async function readPhoto(f) {
  const bmp = await createImageBitmap(f, { imageOrientation: 'from-image' }).catch(() => createImageBitmap(f));
  const s = Math.min(1, SRC_LONG / Math.max(bmp.width, bmp.height));
  const c = document.createElement('canvas');
  c.width = Math.round(bmp.width * s); c.height = Math.round(bmp.height * s);
  const ctx = c.getContext('2d', { willReadFrequently: true });
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(bmp, 0, 0, c.width, c.height);
  try { bmp.close(); } catch (_) {}
  const params = analyze(ctx.getImageData(0, 0, c.width, c.height).data);
  const { src, thumb } = await encodePhoto(c);
  return { name: f.name, src, thumb, w: c.width, h: c.height, params, rot: 0, crop: { cx: 0.5, cy: 0.5, z: 1 } };
}

async function encodePhoto(c) {
  const src = await new Promise((res) => c.toBlob(res, 'image/jpeg', 0.95));
  const t = document.createElement('canvas');
  const ts = 240 / Math.min(c.width, c.height);
  t.width = Math.round(c.width * ts); t.height = Math.round(c.height * ts);
  t.getContext('2d').drawImage(c, 0, 0, t.width, t.height);
  const thumb = URL.createObjectURL(await new Promise((res) => t.toBlob(res, 'image/jpeg', 0.8)));
  return { src, thumb };
}

async function readInto(files) {
  let added = 0;
  for (const [idx, f] of files.entries()) {
    setStatus(`読み込み中… ${idx + 1} / ${files.length}`);
    await nextFrame();
    try {
      const it = await readPhoto(f);
      state.order.push(state.items.length);
      state.items.push(it);
      added++;
    } catch (e) {
      console.error('読み込めない画像', f.name, e);
    }
  }
  return added;
}

async function loadFiles(fileList) {
  const files = imageFiles(fileList);
  if (!files.length) return;
  state.runId++;
  clearOutputs();
  for (const it of state.items) freeItem(it);
  state.items = [];
  state.order = [];
  state.selected = null;
  state.picked.clear(); pickNote = '';
  state.singles = null;
  state.sizes = null;
  state.rats = {}; state.dirs = {};
  els.empty.hidden = true; els.work.hidden = false;
  wbHot();
  sessUnhold();                          // 「前回の続きを開く」を使わずに新しい写真を選んだ
  sess.hold++;                           // 読み込み中は保存しない（前回の保存は、新しい写真が出来上がるまで残る）
  try { await readInto(files.slice(0, MAX_PHOTOS)); } finally { sess.hold--; }
  await processAll();
  if (files.length > MAX_PHOTOS) setStatus(`多すぎるので、最初の${MAX_PHOTOS}枚だけ使いました`);
}

// 今の写真のうしろに追加する
async function addFiles(fileList) {
  const room = MAX_PHOTOS - state.order.length;
  const files = imageFiles(fileList).slice(0, Math.max(0, room));
  if (!files.length) { if (room <= 0) setStatus(`写真は${MAX_PHOTOS}枚までです`); return; }
  state.runId++;
  const manual = state.sizes ? [...currentSizes()] : null;
  const ps = pickSig();
  sess.hold++;
  let added = 0;
  try { added = await readInto(files); } finally { sess.hold--; }
  if (manual) {
    // 自分で分け方を決めていたら、それは残して、追加分だけうしろに4枚ずつのまとめ写真で足す
    let left = added;
    while (left > 0) { const s = left === 5 ? 3 : Math.min(4, left); manual.push(s); left -= s; }
    state.sizes = manual;
  }
  setStatus(`${added}枚追加しました` + (pickCheck(ps) ? '　' + PICK_MSG : ''));
  await processAll();
}

// アプリの一覧から外す（写真アプリの写真は消えない）
function removePos(pos) {
  const ps = pickSig();
  if (state.sizes) {
    const s = [...currentSizes()];
    let p = 0;
    for (let gi = 0; gi < s.length; gi++) {
      if (pos < p + s[gi]) { s[gi]--; if (!s[gi]) s.splice(gi, 1); break; }
      p += s[gi];
    }
    state.order.splice(pos, 1);
    state.sizes = s;
  } else {
    state.order.splice(pos, 1);
  }
  state.selected = null;
  setStatus('1枚外しました（写真アプリの写真は消えません）' + (pickCheck(ps) ? '　' + PICK_MSG : ''));
  if (!state.order.length) {
    state.items = [];
    state.picked.clear();
  }
  scheduleReprocess();
}

// 右に90度まわす
async function rotatePos(pos) {
  const id = state.order[pos];
  const it = state.items[id];
  const bmp = await createImageBitmap(it.src);
  const c = document.createElement('canvas');
  c.width = bmp.height; c.height = bmp.width;
  const ctx = c.getContext('2d');
  ctx.translate(c.width, 0);
  ctx.rotate(Math.PI / 2);
  ctx.drawImage(bmp, 0, 0);
  try { bmp.close(); } catch (_) {}
  const { src, thumb } = await encodePhoto(c);
  URL.revokeObjectURL(it.thumb);
  if (it.orig) { URL.revokeObjectURL(it.orig.thumb); delete it.orig; it._bo = null; }   // 回した後は、白抜きを戻せない（向きが合わなくなるため）
  Object.assign(it, { src, thumb, w: c.width, h: c.height, rot: ((it.rot || 0) + 1) % 4, crop: { cx: 0.5, cy: 0.5, z: 1 } });
  delete it.fcrop;                       // 回すと切り取りの位置が合わなくなるので解除
  setStatus('右に回しました');
  scheduleReprocess();
}

function freeItem(it) {
  try {
    if (it.thumb) URL.revokeObjectURL(it.thumb);
    if (it.pt && it.pt.url) URL.revokeObjectURL(it.pt.url);
    if (it.orig && it.orig.thumb) URL.revokeObjectURL(it.orig.thumb);
  } catch (_) {}
}

function clearOutputs() {
  for (const o of state.outputs) if (o.url) URL.revokeObjectURL(o.url);
  state.outputs = [];
}

// ---------- 保存 ----------

// 保存に使う仕上がり写真（出来上がっている物だけ。○があればその分だけ）。ボタンの枚数もこれで数える（2026-12-13）
function readyOutputs() { return state.outputs.filter((o, i) => o.blob && (!state.picked.size || state.picked.has(i))); }
// 下書きに送る仕上がり写真（メルカリは10枚まで。11枚目からは入らない）
// ○は見ない。白抜きや保存のために付けた○が残っていて、下書きが1枚だけになった（2026-12-13 バーバリーのトレンチ）
function draftOutputs() { return state.outputs.filter((o) => o.blob).slice(0, OUT_COUNT); }

async function saveAll() {
  if (state.busy || state.pending) return;   // 作り直しの前の古い写真を保存しない
  const ready = readyOutputs();
  if (!ready.length) return;
  const files = ready.map((o) => new File([o.blob], o.name, { type: 'image/jpeg' }));

  if (navigator.canShare && navigator.canShare({ files })) {
    try {
      await navigator.share({ files });
      setStatus('共有画面で「画像を保存」を選ぶと写真アプリに入ります');
    } catch (e) {
      if (e && e.name === 'AbortError') setStatus('キャンセルしました');
      else setStatus('保存できませんでした。もう一度押してください');
    }
    return;
  }

  // 共有に対応していないブラウザ（パソコンなど）はダウンロード
  for (const o of ready) {
    const a = document.createElement('a');
    a.href = o.url; a.download = o.name;
    document.body.appendChild(a); a.click(); a.remove();
    await new Promise((r) => setTimeout(r, 250));
  }
  setStatus('ダウンロードしました');
}

// ---------- メルカリの下書きへ渡す（2026-12-06） ----------
// 仕上がり写真（○に関係なく最初の10枚）を端末の中の箱（IndexedDB）に入れて、下書きの画面（shitagaki/）を開く。
// 下書きの画面は同じアプリの中のページで、送る・結果を見る・通知を受け持つ。
function toDraft() {
  if (state.busy || state.pending) return;   // 作り直しの前の古い写真を送らない
  const ready = draftOutputs();
  if (!ready.length) return;
  const miss = state.outputs.filter((o) => !o.blob).length;
  if (miss) { setStatus(`${miss}枚が仕上がっていないので、下書きに送りませんでした。色味を少し動かして作り直してください`); return; }
  // 写真は Blob ではなく中身（ArrayBuffer）で渡す。iPhone は箱に入れた Blob を、箱を空にした時に読めなくすることがあり、
  // 下書きに1枚だけ入った（2026-12-13 バーバリーのトレンチ、2026-12-17 バーバリーズのミニボストン）。枚数 'n' も添えて、受け取る側で数を確かめる
  if (toDraft.going && Date.now() - toDraft.going < 8000) return;   // 2回押しで2回渡さない
  toDraft.going = Date.now();
  Promise.all(ready.map((o) => o.blob.arrayBuffer())).then((bufs) => handOff(ready, bufs), () => { toDraft.going = 0; setStatus('下書きの画面へ渡せませんでした。もう一度押してください'); });
}

function handOff(ready, bufs) {
  const req = indexedDB.open('draftHandoff', 1);
  req.onupgradeneeded = () => req.result.createObjectStore('x');
  req.onerror = () => { toDraft.going = 0; setStatus('下書きの画面へ渡せませんでした。もう一度押してください'); };
  req.onsuccess = async () => {
    const db = req.result;
    // 採寸用の白抜き前の写真も、先に中身にしておく（箱の書き込みの途中で待てないため）
    let refBuf = null;
    // 1枚目のが無い・読めない時は、ほかの白抜きした写真のを使う（2026-12-24）
    for (const id of ready.map((o) => String(o.ids || '')).join(',').split(',')) {
      const it = id === '' ? null : state.items[Number(id)];
      if (!it || !it.orig || !it.orig.src) continue;
      try { refBuf = await it.orig.src.arrayBuffer(); if (refBuf && refBuf.byteLength > 1000) break; } catch (e) { /* 次の写真へ */ }
      refBuf = null;
    }
    const tx = db.transaction('x', 'readwrite');
    tx.objectStore('x').put(bufs, 'photos');
    tx.objectStore('x').put(bufs.length, 'n');
    // 採寸の物差し用に、白抜き前の写真を1枚だけ添える（床の板目＝1枚15cmで Mac が測る。出品の写真には入らない。
    // 2026-12-10 ユーザー「白抜き前のデータも正面の撮った画像だけでも残しておけばいいかも」）。1枚目の中で最初の白抜き済みの写真
    if (refBuf) tx.objectStore('x').put(refBuf, 'ref'); else tx.objectStore('x').delete('ref');
    tx.oncomplete = () => { db.close(); location.href = 'shitagaki/'; };
    tx.onerror = () => { toDraft.going = 0; setStatus('下書きの画面へ渡せませんでした。もう一度押してください'); };
  };
}

// ---------- 背景の白抜き（2026-12-07） ----------
// 仕上がりで選んだ写真（まとめ写真なら中の写真ぜんぶ）を Mac へ送る → Mac が Vision で背景を白くして返す →
// 元の写真と並べて見比べ、「使う」にした写真だけ差し替える。差し替えた写真は「並べ替え・編集」で「白抜きを戻す」ができる。
const wb = { wid: null, ids: [], results: [], urls: [], use: new Set(), lost: new Set(), stop: false, gpt: false, note: '' };
function wbKey() { try { return localStorage.getItem('shitagakiKey') || localStorage.getItem('nesageKey') || ''; } catch (e) { return ''; } }
async function wbApi(method, body, qs) {
  const r = await fetch('/api/shitagaki' + (qs || ''), { method, headers: { 'Content-Type': 'application/json', 'x-nesage-key': wbKey() }, body: body ? JSON.stringify(body) : undefined, cache: 'no-store' });
  const j = await r.json().catch(() => ({}));
  if (!r.ok || !j.ok) throw new Error(j.error || ('エラー ' + r.status));
  return j;
}
const blobToB64 = (blob) => new Promise((res, rej) => { const fr = new FileReader(); fr.onload = () => res(String(fr.result).split(',')[1]); fr.onerror = rej; fr.readAsDataURL(blob); });
function b64ToBlob(b64) { const bin = atob(b64); const a = new Uint8Array(bin.length); for (let i = 0; i < bin.length; i++) a[i] = bin.charCodeAt(i); return new Blob([a], { type: 'image/jpeg' }); }
// 端末に控えた写真（IndexedDB から読んだ Blob）は、控えを書き替えると iPhone で読めなくなる。白抜き前の写真として残す時は、先に中身をメモリに写す
// （2026-12-24 アプリを開き直した後に白抜きしたコートで、採寸用の白抜き前の写真が付かず、サイズが空の下書きになった）
async function memBlob(b) { try { return new Blob([await b.arrayBuffer()], { type: b.type || 'image/jpeg' }); } catch (e) { return b; } }
async function wbShrink(blob) {
  if (blob.size < 2000000) return blob;
  const bmp = await createImageBitmap(blob);
  const c = document.createElement('canvas'); c.width = bmp.width; c.height = bmp.height;
  c.getContext('2d').drawImage(bmp, 0, 0); try { bmp.close(); } catch (_) {}
  return new Promise((res) => c.toBlob(res, 'image/jpeg', 0.85));
}
// 全画面の窓を出している間、後ろの画面を動かさない（2026-12-24）。
// body に overflow:hidden を付けると、iPhone では窓を閉じた後に下の帯が画面の途中に浮いたままになるため、指の動きのほうを止める
var lockEl = null;
function lockScroll(el) { lockEl = el; }
function unlockScroll() { lockEl = null; barFix(true); }
document.addEventListener('touchmove', function (e) {
  if (!lockEl || lockEl.hidden || e.touches.length > 1) return;
  for (var t = e.target; t && t.nodeType === 1; t = t.parentElement) {
    if (t.tagName === 'INPUT' || t.tagName === 'CANVAS' || t.tagName === 'TEXTAREA' || t.tagName === 'SELECT') return;
    var o = getComputedStyle(t);
    if (/auto|scroll/.test(o.overflowY) && t.scrollHeight > t.clientHeight + 1) return;
    if (/auto|scroll/.test(o.overflowX) && t.scrollWidth > t.clientWidth + 1) return;
    if (t === lockEl) break;
  }
  if (e.cancelable) e.preventDefault();
}, { passive: false });
// 下の帯を、いちばん下に置き直す（位置の描き直しをさせる）
function barFix(nudge) {
  requestAnimationFrame(function () {
    var b = document.querySelector('.bar'); if (!b) return;
    b.style.transform = b.style.transform ? '' : 'translateZ(0)';
    if (nudge) { var y = window.scrollY; window.scrollTo(0, y > 0 ? y - 1 : 1); requestAnimationFrame(function () { window.scrollTo(0, y); }); }
  });
}
document.addEventListener('visibilitychange', function () { if (document.visibilityState === 'visible') barFix(false); });
function wbTargets() {
  const groups = currentGroups(), ids = [];
  [...state.picked].sort((a, b) => a - b).forEach((i) => (groups[i] || []).forEach((pos) => { const id = state.order[pos]; if (!ids.includes(id)) ids.push(id); }));
  return ids.slice(0, 20);
}
function wbShow(title, msg) {
  $('#wb-title').textContent = title; $('#wb-msg').textContent = msg || '';
  $('#wb-list').innerHTML = ''; $('#wb-ok').hidden = true;
  els.wb.hidden = false; lockScroll(els.wb);
}
function wbClose() {
  els.wb.hidden = true; unlockScroll();
  wb.urls.forEach((u) => URL.revokeObjectURL(u)); wb.urls = [];
}
function wbFail(msg) { $('#wb-title').textContent = '白くできませんでした'; $('#wb-msg').textContent = msg + '　自分で白くする時は、写真をタップして「✏️ 指で白く」で、背景をなぞってください'; $('#wb-ok').hidden = true; $('#wb-cancel').textContent = '閉じる'; }
// 「今アプリを使っている」と Mac に知らせる（2026-12-07）。Mac はこの合図から15分、3秒おきに白抜きの依頼を見に来る。
// 写真を入れた時・選んだ時に送る（2分に1回まで）。合言葉が無い時は送らない
let wbHotAt = 0;
function wbHot() {
  if (!wbKey() || Date.now() - wbHotAt < 2 * 60 * 1000) return;
  wbHotAt = Date.now();
  wbApi('POST', { action: 'wbhot' }).catch(() => { wbHotAt = 0; });
}
// 合言葉が無い時（ホーム画面に追加し直した直後など）は、その場で貼り付けてもらう（2026-12-07。前は上に小さく出るだけで「反応ない」に見えた）
async function wbAskKey() {
  const k = (window.prompt('最初の1回だけ合言葉が要ります。\n「値下げ&出品」アプリの右上「🔑 合言葉をコピー」→ ここに貼り付けてください') || '').trim();
  if (!k) { setStatus('合言葉が入っていないので、白抜きできません'); return false; }
  try {
    const r = await fetch('/api/shitagaki?wbq=1', { headers: { 'x-nesage-key': k }, cache: 'no-store' });
    const j = await r.json().catch(() => ({}));
    if (!r.ok || !j.ok) throw new Error('ng');
  } catch (e) { window.alert('合言葉が違うようです。もう一度コピーして、白抜きを押し直してください'); return false; }
  try { localStorage.setItem('shitagakiKey', k); } catch (e) {}
  return true;
}
// only = 写真の番号の並び（「並べ替え・編集」で選んだ1枚だけを白抜きする時。2026-12-09 ユーザー「分割したやつも、白抜きできるように」）
// 白抜きの方法を選ぶ（2026-12-14 ユーザー「chatgpt を利用した白抜きも、選択できる機能を」）。
// Mac ＝ 今までの白抜き（写真をそのまま切り抜く・10秒ほど）／ ChatGPT ＝ Mac が ChatGPT に頼む（絵を描き直す・3枚まとめて頼んで全部で3分ほど・1回3枚まで）。
// 部品は JS で作る（古い index.html・style.css のままでも動く）
function wbChoose(ids) {
  wb.stop = true; wb.wid = null;
  $('#wb-cancel').textContent = 'やめる';
  wbShow('どちらで白抜きしますか？', `写真${ids.length}枚の背景を白くします`);
  const mk = (cls, title, sub, fn, dis) => {
    const b = document.createElement('button'); b.type = 'button'; b.className = cls; b.disabled = !!dis;
    b.style.cssText = 'display:flex;flex-direction:column;align-items:flex-start;gap:5px;text-align:left;padding:14px 16px;border-radius:14px;width:100%;line-height:1.5;' + (dis ? 'opacity:.55;' : '');
    const t = document.createElement('b'); t.textContent = title; t.style.fontSize = '16px';
    const d = document.createElement('span'); d.textContent = sub; d.style.cssText = 'font-size:12.5px;font-weight:400;';
    b.append(t, d); if (fn && !dis) b.addEventListener('click', fn);
    return b;
  };
  const many = ids.length > 3;
  $('#wb-list').append(
    mk('primary', '✨ Mac で白抜き', '10秒ほど。写真をそのまま切り抜きます（今までの白抜き）', () => wbStart(ids, 'mac')),
    mk('ghost', '🤖 ChatGPT で白抜き（実験）', many ? 'ChatGPT は1回に3枚までです。写真を3枚までにして、押し直してください'
      : '3枚でも全部で3分ほど。ChatGPT が絵を描き直すので、仕上がりはきれいですが、柄・毛並み・タグが元と少し変わります。出来た絵は、元の写真と見比べてから使うかを選べます', () => wbStart(ids, 'gpt'), many));
}
async function wbStart(only, mode) {
  const ids = Array.isArray(only) ? only : wbTargets();
  if (!ids.length) return;
  // 仕上げ中は始めない。前は何も出さずに無視していて「押しても反応がない」に見えた（2026-12-13）
  if (state.busy || state.pending) { setStatus('仕上げが終わってから、もう一度「白抜き」を押してください'); return; }
  if (!wbKey() && !(await wbAskKey())) return;
  if (mode !== 'mac' && mode !== 'gpt') { wbChoose(ids); return; }
  const gpt = mode === 'gpt' && ids.length <= 3;
  Object.assign(wb, { stop: false, gpt, note: '', ids, results: [], use: new Set(), lost: new Set(), wid: 'w' + Date.now().toString(36) + Math.random().toString(36).slice(2, 5) });
  $('#wb-cancel').textContent = 'やめる';
  wbShow(`${ids.length}枚を Mac へ送っています…`, '');
  try {
    // 3枚ずつ同時に送る（2026-12-07。1枚ずつだと遅い）
    let sent = 0, next = 0;
    const worker = async () => {
      while (next < ids.length && !wb.stop) {
        const k = next++;
        await wbApi('POST', { action: 'wbphoto', wid: wb.wid, n: k + 1, data: await blobToB64(await wbShrink(state.items[ids[k]].src)) });
        $('#wb-msg').textContent = `${++sent} / ${ids.length}枚`;
      }
    };
    await Promise.all([worker(), worker(), worker()]);
    if (wb.stop) return;
    await wbApi('POST', Object.assign({ action: 'wbsubmit', wid: wb.wid, count: ids.length }, gpt ? { gpt: true } : {}));
  } catch (e) { wbFail('送れませんでした（' + e.message + '）。電波のよい所でもう一度押してください'); return; }
  wbPoll(Date.now(), wb.wid);
}
async function wbPoll(t0, wid) {
  if (wb.stop || wid !== wb.wid) return;
  let j = null;
  try { j = (await wbApi('GET', null, '?wb=' + wid)).job; } catch (e) {}
  if (wb.stop || wid !== wb.wid) return;
  if (j) {
    if (j.status === 'waiting') { $('#wb-title').textContent = 'Mac が受け取るのを待っています…'; $('#wb-msg').textContent = wb.gpt ? 'Mac が ChatGPT に頼みます。ふつうは1分以内に始まります。Mac が値下げなど、ほかの仕事をしている時は、それが終わるまで待ちます。この画面のまま待ってください' : 'ふつうは数秒。Mac が眠っている時や、写真を入れてすぐの時は、1分ほどかかることがあります。この画面のまま待ってください'; }
    else if (j.status === 'running') { $('#wb-title').textContent = wb.gpt ? 'ChatGPT が白抜きの絵を作っています…' : 'Mac が背景を白くしています…'; $('#wb-msg').textContent = `${j.done || 0} / ${j.count}枚` + (wb.gpt ? '（3枚まとめて頼んでいます。全部で3分ほど。この画面のまま待ってください）' : ''); }
    else if (j.status === 'done') { wb.note = j.note || ''; wbFetch(j); return; }
    else { wbFail(j.note || 'もう一度押してください'); return; }
  }
  const lim = wb.gpt ? 40 : 15;
  if (Date.now() - t0 > lim * 60 * 1000) { wbFail(lim + '分たっても' + (wb.gpt ? '終わりませんでした（Mac が眠っているか、ほかの仕事が長引いているかもしれません）' : ' Mac が受け取りませんでした（Mac が眠っているかもしれません）') + '。あとでもう一度押してください'); wbApi('POST', { action: 'wbpurge', wid }).catch(() => {}); return; }
  setTimeout(() => wbPoll(t0, wid), wb.gpt ? 4000 : 1500);
}
async function wbFetch(j) {
  $('#wb-title').textContent = '仕上がりを受け取っています…'; $('#wb-msg').textContent = '';
  const none = new Set(j.none || []);
  // 3枚ずつ同時に受け取る
  let next = 0;
  const worker = async () => {
    while (next < wb.ids.length && !wb.stop) {
      const k = next++;
      let blob = null;
      if (!none.has(k + 1)) { try { blob = b64ToBlob((await wbApi('GET', null, `?wbres=1&wid=${wb.wid}&n=${k + 1}`)).data); } catch (e) { wb.lost.add(k); } }
      wb.results[k] = blob;
      if (blob && !wb.gpt) wb.use.add(k);   // ChatGPT の絵は描き直しなので、最初は「使わない」。見比べてから自分で選ぶ
    }
  };
  await Promise.all([worker(), worker(), worker()]);
  if (wb.stop) return;
  wbApi('POST', { action: 'wbpurge', wid: wb.wid }).catch(() => {});   // 受け取ったら、預けた写真は消す
  wbReview();
}
function wbOkLabel() { const n = wb.use.size; $('#wb-ok').disabled = !n; $('#wb-ok').textContent = n ? `${n}枚を白い写真にする` : '使う写真を選んでください'; }
function wbReview() {
  $('#wb-title').textContent = '見比べて、使う写真を選んでください';
  $('#wb-msg').textContent = wb.gpt ? '左が元の写真、右が ChatGPT の絵です。ChatGPT は絵を描き直します。柄・毛並み・タグの文字・傷や汚れが元と同じかを見てから、使う絵の右をタップしてください' + (wb.note ? '（' + wb.note + '）' : '')
    : '左が元の写真、右が白くした写真です。右をタップすると「使う／使わない」が切り替わります';
  const list = $('#wb-list'); list.innerHTML = '';
  wb.ids.forEach((id, k) => {
    const row = document.createElement('div'); row.className = 'wbrow';
    const a = document.createElement('img'); a.src = state.items[id].thumb; a.alt = `${k + 1}枚目の元の写真`;
    const r = document.createElement('button'); r.type = 'button';
    if (wb.results[k]) {
      r.className = 'wbafter' + (wb.use.has(k) ? ' on' : '');
      const u = URL.createObjectURL(wb.results[k]); wb.urls.push(u);
      const im = document.createElement('img'); im.src = u; im.alt = `${k + 1}枚目の白くした写真`;
      const t = document.createElement('span'); t.className = 'wbtag';
      const paint = () => { r.classList.toggle('on', wb.use.has(k)); t.textContent = wb.use.has(k) ? '✓ 使う' : '使わない'; r.setAttribute('aria-pressed', wb.use.has(k) ? 'true' : 'false'); };
      r.append(im, t); paint();
      r.addEventListener('click', () => { if (wb.use.has(k)) wb.use.delete(k); else wb.use.add(k); paint(); wbOkLabel(); });
    } else {
      r.className = 'wbafter'; r.disabled = true;
      // 通信で受け取れなかった時と、品物が見つからなかった時を分けて出す（2026-12-13）
      r.textContent = wb.lost && wb.lost.has(k) ? '受け取れませんでした（通信がうまくいきませんでした）。閉じて、もう一度「白抜き」を押してください' : wb.gpt ? 'ChatGPT の絵は使えませんでした' + (wb.note ? '（' + wb.note + '）' : '') : '白くできませんでした（品物が見つからない写真）';
    }
    row.append(a, r);
    if (wb.results[k] && !wb.gpt) {   // ChatGPT の絵は置き方が元と変わるので、元の写真でなぞって直す道具は出さない
      // 2026-12-08 ユーザー「この画面の段階で、指で、白抜きしない箇所を修正できるといいね」
      const fb = document.createElement('button');
      fb.type = 'button'; fb.className = 'ghost wbfixbtn'; fb.textContent = '✏️ 指で直す';
      fb.addEventListener('click', () => fixOpenWith(wb.results[k], state.items[id].src, async (cv) => {
        const blob = await new Promise((res) => cv.toBlob(res, 'image/jpeg', 0.95));
        if (!blob) return;
        wb.results[k] = blob;
        const u = URL.createObjectURL(blob); wb.urls.push(u);
        const im = r.querySelector('img'); if (im) im.src = u;
        wb.use.add(k);
        r.classList.add('on'); const t = r.querySelector('.wbtag'); if (t) t.textContent = '✓ 使う（直した）';
        r.setAttribute('aria-pressed', 'true');
        wbOkLabel();
      }));
      row.appendChild(fb);
    }
    list.appendChild(row);
  });
  $('#wb-cancel').textContent = 'やめる（元のまま）';
  $('#wb-ok').hidden = false; wbOkLabel();
}
async function wbApply() {
  const pairs = [...wb.use].map((k) => [wb.ids[k], wb.results[k]]).filter((p) => p[1] && state.items[p[0]]);
  wbClose();
  setStatus('白い写真に差し替えています…');
  for (const [id, blob] of pairs) {
    const it = state.items[id];
    const bmp = await createImageBitmap(blob);
    const c = document.createElement('canvas'); c.width = bmp.width; c.height = bmp.height;
    const ctx = c.getContext('2d', { willReadFrequently: true }); ctx.drawImage(bmp, 0, 0);
    try { bmp.close(); } catch (_) {}
    const params = analyze(ctx.getImageData(0, 0, c.width, c.height).data);
    const { src, thumb } = await encodePhoto(c);
    if (!it.orig) it.orig = { src: await memBlob(it.src), thumb: it.thumb, w: it.w, h: it.h, params: it.params };
    else URL.revokeObjectURL(it.thumb);
    Object.assign(it, { src, thumb, w: c.width, h: c.height, params, wb: 1 });
    // ChatGPT の絵は大きさも置き方も元と違うので、アップ・切り取りは解除する
    if (wb.gpt) { it.crop = { cx: 0.5, cy: 0.5, z: 1 }; delete it.fcrop; }
  }
  state.picked.clear();
  state.selected = null;
  setStatus(`${pairs.length}枚の背景を白くしました。戻す時は「並べ替え・編集」でその写真を選んで「白抜きを戻す」`);
  scheduleReprocess();
}
function wbUndo() {
  if (state.selected == null) return;
  const it = state.items[state.order[state.selected]];
  if (!it || !it.orig) return;
  URL.revokeObjectURL(it.thumb);
  Object.assign(it, it.orig, { wb: 0 }); delete it.orig;
  state.selected = null;
  setStatus('白抜きを戻しました');
  scheduleReprocess();
}

// ---------- 白抜きを直す（指でなぞって、白くなりすぎた所を元の写真に戻す／白く残った所を白くする） ----------
// 2026-12-08 ユーザー「白抜き後に、首元内側が白くなってしまってるから、白抜きの範囲指定できるようにして」。
// 画面の部品はここで作る（iPhone に古い index.html が残っても止まらないように）。写真は外へ送らない。
const fix = { el: null, it: null, W: 0, H: 0, base: null, orig: null, out: null, strokes: [], cur: null, mode: 'back', size: 28, z: 1, tx: 0, ty: 0 };

function fixBuild() {
  if (fix.el) return fix.el;
  const el = document.createElement('div');
  el.className = 'editor fixbox'; el.hidden = true;
  el.innerHTML = `
    <p class="etitle" id="fx-title">白くなりすぎた所を、指でなぞって戻す</p>
    <div class="fxwrap" id="fx-wrap"><div class="fxin" id="fx-in"><canvas id="fx-cv"></canvas></div></div>
    <div class="fxseg" id="fx-mode">
      <button type="button" data-m="back">🖌 元に戻す</button>
      <button type="button" data-m="white">⬜ 白くする</button>
      <button type="button" data-m="pan">✋ 動かす</button>
    </div>
    <div class="fxrow">
      <span class="fxlb">筆の太さ</span><input id="fx-size" type="range" min="8" max="160" step="1"><i class="fxdot" id="fx-dot"></i>
    </div>
    <div class="fxrow">
      <span class="fxlb">拡大</span>
      <span class="fxseg fxz" id="fx-zoom"><button type="button" data-z="1">1倍</button><button type="button" data-z="2">2倍</button><button type="button" data-z="3">3倍</button></span>
      <button type="button" class="ghost fxsm" id="fx-undo">1つ戻す</button>
    </div>
    <div class="erow">
      <button type="button" class="ghost" id="fx-cancel">やめる</button>
      <button type="button" class="primary" id="fx-ok">OK</button>
    </div>`;
  document.body.appendChild(el);
  fix.el = el;
  const q = (id) => el.querySelector('#' + id);
  q('fx-mode').addEventListener('click', (e) => { const b = e.target.closest('button'); if (b) { fix.mode = b.dataset.m; fixUi(); } });
  q('fx-zoom').addEventListener('click', (e) => { const b = e.target.closest('button'); if (b) fixZoom(+b.dataset.z); });
  q('fx-size').addEventListener('input', (e) => { fix.size = +e.target.value; fixUi(); });
  q('fx-undo').addEventListener('click', () => { fix.strokes.pop(); fixRedraw(); fixUi(); });
  q('fx-cancel').addEventListener('click', () => fixClose(false));
  q('fx-ok').addEventListener('click', () => fixClose(true));
  const wrap = q('fx-wrap');
  let pan = null;
  const toImg = (e) => { const r = fix.out.getBoundingClientRect(); return [(e.clientX - r.left) / r.width * fix.W, (e.clientY - r.top) / r.height * fix.H, fix.W / r.width]; };
  wrap.addEventListener('pointerdown', (e) => {
    e.preventDefault();
    try { wrap.setPointerCapture(e.pointerId); } catch (_) {}
    if (fix.mode === 'pan') { pan = { x: e.clientX, y: e.clientY, tx: fix.tx, ty: fix.ty }; return; }
    const [x, y, k] = toImg(e);
    fix.cur = { m: fix.mode, r: fix.size / 2 * k, pts: [[x, y]] };
    fix.strokes.push(fix.cur);
    fixSeg(fix.cur, 0);
  });
  wrap.addEventListener('pointermove', (e) => {
    if (pan) { fix.tx = pan.tx + (e.clientX - pan.x); fix.ty = pan.ty + (e.clientY - pan.y); fixPlace(); return; }
    if (!fix.cur) return;
    e.preventDefault();
    const [x, y] = toImg(e);
    fix.cur.pts.push([x, y]);
    fixSeg(fix.cur, fix.cur.pts.length - 1);
  });
  const end = () => { if (fix.cur) fixUi(); pan = null; fix.cur = null; };
  wrap.addEventListener('pointerup', end);
  wrap.addEventListener('pointercancel', end);
  return el;
}

// なぞった線の1区間を描く（元に戻す＝元の写真の柄で塗る／白くする＝白で塗る）
function fixSeg(st, i) {
  const ctx = fix.out.getContext('2d');
  ctx.save();
  ctx.lineCap = 'round'; ctx.lineJoin = 'round'; ctx.lineWidth = st.r * 2;
  const paint = st.m === 'back' ? ctx.createPattern(fix.orig, 'no-repeat') : '#ffffff';
  ctx.strokeStyle = paint; ctx.fillStyle = paint;
  const [x, y] = st.pts[i];
  if (i === 0) { ctx.beginPath(); ctx.arc(x, y, st.r, 0, Math.PI * 2); ctx.fill(); }
  else { const [px, py] = st.pts[i - 1]; ctx.beginPath(); ctx.moveTo(px, py); ctx.lineTo(x, y); ctx.stroke(); }
  ctx.restore();
}
function fixRedraw() {
  const ctx = fix.out.getContext('2d');
  ctx.drawImage(fix.base, 0, 0);
  fix.strokes.forEach((st) => st.pts.forEach((_, i) => fixSeg(st, i)));
}
function fixZoom(z) {
  const wrap = fix.el.querySelector('#fx-wrap');
  const cw = wrap.clientWidth / 2, ch = wrap.clientHeight / 2;
  // 真ん中を保ったまま拡大
  fix.tx = cw - (cw - fix.tx) * z / fix.z; fix.ty = ch - (ch - fix.ty) * z / fix.z;
  fix.z = z;
  if (z === 1) { fix.tx = 0; fix.ty = 0; }
  fixPlace(); fixUi();
}
function fixPlace() {
  const wrap = fix.el.querySelector('#fx-wrap'), inn = fix.el.querySelector('#fx-in');
  const W = wrap.clientWidth, H = wrap.clientHeight;
  const minX = W - W * fix.z, minY = H - H * fix.z;
  fix.tx = Math.min(0, Math.max(minX, fix.tx)); fix.ty = Math.min(0, Math.max(minY, fix.ty));
  inn.style.transform = `translate(${fix.tx}px, ${fix.ty}px) scale(${fix.z})`;
}
function fixUi() {
  const el = fix.el;
  el.querySelectorAll('#fx-mode button').forEach((b) => { b.className = b.dataset.m === fix.mode ? 'on' : 'ghost'; });
  el.querySelectorAll('#fx-zoom button').forEach((b) => { b.className = +b.dataset.z === fix.z ? 'on' : 'ghost'; });
  el.querySelector('#fx-size').value = fix.size;
  const d = el.querySelector('#fx-dot'); d.style.width = d.style.height = fix.size + 'px';
  el.querySelector('#fx-undo').disabled = !fix.strokes.length;
  el.querySelector('#fx-title').textContent = fix.mode === 'pan' ? '指で動かして、直したい所を出す'
    : fix.mode === 'white' ? '白く残った所を、指でなぞって白くする' : '白くなりすぎた所を、指でなぞって戻す';
  el.querySelector('#fx-wrap').classList.toggle('pan', fix.mode === 'pan');
}

async function fixOpen() {
  if (state.selected == null) return;
  const it = state.items[state.order[state.selected]];
  if (!it || !it.orig) return;
  await fixOpenWith(it.src, it.orig.src, async (cv) => {
    const ctx = cv.getContext('2d', { willReadFrequently: true });
    const params = analyze(ctx.getImageData(0, 0, cv.width, cv.height).data);
    const { src, thumb } = await encodePhoto(cv);
    URL.revokeObjectURL(it.thumb);
    Object.assign(it, { src, thumb, params });
    setStatus('白抜きを直しました。全部やり直す時は「白抜きを戻す」');
    state.selected = null;
    scheduleReprocess();
  });
}

// 白抜きしていない写真を、自分で指でなぞって白くする（2026-12-09 ユーザー「白抜きはできなければ、自分で指で背景を白抜きできるように」）。
// 白抜きと同じ扱い（元の写真は残すので「白抜きを戻す」で戻せる。「元に戻す」の筆で元の柄に戻せる）
async function handOpen() {
  if (state.selected == null) return;
  const it = state.items[state.order[state.selected]];
  if (!it) return;
  await fixOpenWith(it.src, it.orig ? it.orig.src : it.src, async (cv) => {
    const ctx = cv.getContext('2d', { willReadFrequently: true });
    const params = analyze(ctx.getImageData(0, 0, cv.width, cv.height).data);
    const { src, thumb } = await encodePhoto(cv);
    if (!it.orig) it.orig = { src: await memBlob(it.src), thumb: it.thumb, w: it.w, h: it.h, params: it.params };
    else URL.revokeObjectURL(it.thumb);
    Object.assign(it, { src, thumb, params, wb: 1 });
    setStatus('背景を白くしました。戻す時は、その写真を選んで「白抜きを戻す」');
    state.selected = null;
    scheduleReprocess();
  }, 'white');
}

// whiteBlob = 白くした写真、origBlob = 元の写真。OK でなぞった所があれば done(仕上がりの canvas) を呼ぶ
async function fixOpenWith(whiteBlob, origBlob, done, mode) {
  const el = fixBuild();
  fix.done = done;
  const bw = await createImageBitmap(whiteBlob), bo = await createImageBitmap(origBlob);
  const W = bw.width, H = bw.height;
  const mk = (b) => { const c = document.createElement('canvas'); c.width = W; c.height = H; c.getContext('2d').drawImage(b, 0, 0, W, H); return c; };
  Object.assign(fix, { W, H, base: mk(bw), orig: mk(bo), strokes: [], cur: null, z: 1, tx: 0, ty: 0, mode: mode || 'back' });
  try { bw.close(); bo.close(); } catch (_) {}
  fix.out = el.querySelector('#fx-cv');
  fix.out.width = W; fix.out.height = H;
  fixRedraw();
  el.hidden = false;
  lockScroll(el);
  // 写真の縦横比に合わせて枠を決める（画面の幅いっぱい・高さは画面の6割まで）
  const wrap = el.querySelector('#fx-wrap');
  const maxW = Math.min(window.innerWidth - 32, 640), maxH = window.innerHeight * 0.58;
  const s = Math.min(maxW / W, maxH / H);
  wrap.style.width = Math.round(W * s) + 'px'; wrap.style.height = Math.round(H * s) + 'px';
  fixPlace(); fixUi();
}

async function fixClose(ok) {
  const el = fix.el;
  if (fix.saving) return;
  if (ok && fix.strokes.length) {
    fix.saving = true;
    const okb = el.querySelector('#fx-ok'); okb.disabled = true; okb.textContent = '保存中…';
    try { if (fix.done) await fix.done(fix.out); } catch (e) { console.error(e); } finally { fix.saving = false; okb.disabled = false; okb.textContent = 'OK'; }
  }
  el.hidden = true;
  unlockScroll();
  fix.base = fix.orig = null; fix.strokes = [];
}

// ---------- 画面 ----------

// お知らせ。前からの1行（#status）は下のバーの裏や画面の外になって、作業中はほぼ見えなかった。
// 同じ文を、下のバーのすぐ上に数秒出す帯にも出す（2026-12-13）。帯はここで作る（古い index.html・古い CSS が残っていても出る）
const toast = { el: null, timer: null };
function setStatus(t) {
  if (els.status) els.status.textContent = t;
  try { showToast(t); } catch (_) {}
}
// 帯の高さを、下のバーのすぐ上に合わせる（写真を選ぶとバーの高さが変わるので、並びを描き直した時にも呼ぶ）
function placeToast() {
  if (!toast.el || toast.el.hidden) return;
  const bar = document.querySelector('footer.bar');
  const bh = bar ? Math.round(bar.getBoundingClientRect().height) : 0;   // 最初の画面ではバーが出ていない（0）
  toast.el.style.bottom = bh ? `${bh + 10}px` : 'calc(16px + env(safe-area-inset-bottom, 0px))';
}
function showToast(t) {
  clearTimeout(toast.timer);
  if (!t) { if (toast.el) toast.el.hidden = true; return; }
  if (!toast.el) {
    const el = document.createElement('div');
    el.className = 'toast';
    el.setAttribute('aria-hidden', 'true');          // 読み上げは #status（aria-live）に任せる
    el.style.cssText = 'position:fixed;left:50%;transform:translateX(-50%);z-index:20;box-sizing:border-box;width:max-content;max-width:min(92vw,560px);padding:9px 14px;border-radius:14px;background:rgba(45,34,31,.94);color:#fff;font-size:13.5px;font-weight:700;line-height:1.45;text-align:center;pointer-events:none;box-shadow:0 6px 18px rgba(0,0,0,.25)';
    document.body.appendChild(el);
    toast.el = el;
  }
  toast.el.textContent = t;
  toast.el.hidden = false;
  placeToast();
  // 途中経過（…で終わる・○ / ○）は長めに、ほかは文の長さに合わせて数秒
  const ms = /…$|\d+ \/ \d+/.test(t) ? 15000 : Math.min(9000, 3500 + t.length * 90);
  toast.timer = setTimeout(() => { if (toast.el) toast.el.hidden = true; }, ms);
}

// 仕上がり一覧と「並べ替え・編集」は1つにまとめた（2026-12-09）。古い呼び出しのために名前だけ残す
function renderGrid() { renderArrange(); }

function togglePick(i) {
  wbHot();
  if (state.picked.has(i)) state.picked.delete(i); else state.picked.add(i);
  renderArrange();
  render();
  sessSoon();
}

function render() {
  const n = state.order.length;
  const has = n > 0;
  els.empty.hidden = has;
  els.work.hidden = !has;
  const outN = state.outputs.length;
  for (const i of [...state.picked]) if (i >= outN) state.picked.delete(i);
  const pickN = state.picked.size;
  // 仕上げ中と、編集の直後（作り直し待ち）は押せない。古い仕上がりを保存・送信しないため（2026-12-13）
  const wait = state.busy || state.pending;
  // ボタンの枚数は、saveAll・toDraft が実際に使う物と同じ関数で数える（出来上がった写真だけ。下書きは10枚まで）
  const saveN = readyOutputs().length, draftN = draftOutputs().length;
  els.saveAll.disabled = wait || !saveN;
  els.toDraft.disabled = wait || !draftN;
  if (wait && outN) {
    els.saveAll.textContent = '仕上げ中…';
    els.toDraft.textContent = '📝 仕上げ中…';
  } else {
    const allN = state.outputs.filter((o) => o.blob).length;
    const missN = state.outputs.length - allN;   // 仕上げられなかった写真。あるうちは下書きに送らない（足りないまま送らない。2026-12-13）
    if (missN) els.toDraft.disabled = true;
    els.toDraft.textContent = missN ? `📝 ${missN}枚が仕上がっていません（色味を少し動かすと作り直します）`
      : !draftN ? '📝 メルカリの下書きに保存'
      : allN > draftN ? `📝 最初の${draftN}枚でメルカリの下書きに保存`
        : `📝 ${draftN}枚でメルカリの下書きに保存`;
    els.saveAll.textContent = !saveN ? 'まとめて保存' : pickN ? `選んだ${saveN}枚を保存` : `${saveN}枚まとめて保存`;
  }
  els.clearPick.hidden = !pickN;
  if (els.wbPick) {
    els.wbPick.hidden = !pickN;
    els.wbPick.disabled = wait;
    els.wbPick.textContent = `✨ 写真${wbTargets().length}枚を白抜き`;   // まとめ写真は中の写真ぜんぶを数える
  }
  els.bright.value = state.bright;
  els.pink.value = state.pink;
  els.brightVal.textContent = state.bright;
  els.pinkVal.textContent = state.pink;
  els.sat.value = currentSat();
  els.satVal.textContent = currentSat();
  els.pinkWrap.hidden = state.tint === 'none' || state.tint === 'black';
  document.querySelectorAll('[name="tint"]').forEach((r) => { r.checked = r.value === state.tint; });
  if (els.customColor) els.customColor.value = state.custom;
  if (els.customDot) els.customDot.style.background = state.custom;

  const rg = singlesRange(n);
  const s = currentSingles();
  els.singlesWrap.hidden = n <= OUT_COUNT;
  els.singlesVal.textContent = state.sizes ? '自分で' : s;
  els.singlesMinus.disabled = !state.sizes && s <= rg.min;
  els.singlesPlus.disabled = !state.sizes && s >= rg.max;
  if (n) {
    const sizes = currentSizes();
    const ones = sizes.filter((x) => x === 1).length;
    const total = sizes.length;
    // 11枚以上の時、下書きに入るのは最初の10枚だけ（toDraft）。黙って落とさず、ここに書く（2026-12-13）
    const over = total <= OUT_COUNT ? ''
      : ` ※${OUT_COUNT}枚を超えています。下書きには最初の${OUT_COUNT}枚だけ入ります（${OUT_COUNT + 1}枚目からは入りません）`;
    els.summary.textContent = `写真${n}枚 → 1枚ずつ${ones}枚 ＋ まとめ写真${total - ones}枚（全部で${total}枚）` + over;
    els.summary.classList.toggle('over', total > OUT_COUNT);
  } else {
    els.summary.textContent = '';
  }
}

// ---------- 色味の選択 ----------

// 色味を選ぶ。ブラックを選んだときだけ黒い商品向けの仕上げにする
function setTint(id) {
  const mode = id === 'black' ? 'black' : 'normal';
  if (mode !== state.mode) state.sat = null;   // 鮮やかさはその種類のおすすめ値に戻す
  state.mode = mode;
  state.tint = id;
  scheduleReprocess();
}

function buildTints() {
  const box = els.tints;
  box.innerHTML = '';
  const add = (id, name, color) => {
    const l = document.createElement('label');
    l.className = 'tint';
    const i = document.createElement('input');
    i.type = 'radio'; i.name = 'tint'; i.value = id; i.id = 'tint-' + id;
    i.addEventListener('change', () => setTint(id));
    const dot = document.createElement('span');
    dot.className = 'dot' + (color ? '' : ' none');
    if (color) dot.style.background = color;
    const t = document.createElement('span');
    t.className = 'tname'; t.textContent = name;
    l.append(i, dot, t);
    box.appendChild(l);
    return { i, dot };
  };
  TINTS.forEach((t) => add(t.id, t.name, t.swatch));
  const c = add('custom', '自分で選ぶ', state.custom);
  els.customDot = c.dot;
  const picker = document.createElement('input');
  picker.type = 'color'; picker.id = 'custom-color'; picker.value = state.custom;
  picker.className = 'picker';
  picker.setAttribute('aria-label', '色を選ぶ');
  picker.addEventListener('click', () => { if (state.tint !== 'custom') setTint('custom'); });
  picker.addEventListener('input', (e) => { state.custom = e.target.value; setTint('custom'); });
  c.i.closest('label').appendChild(picker);
  els.customColor = picker;
}

// ---------- 並べ替え・アップ ----------

// 仕上がりの写真と並べ替え・編集を1つにした画面（2026-12-09 ユーザー「上が編集した色味なのか、下がなのか、わかりづらい」）。
// 1枚ずつの写真は仕上がり写真をそのまま、まとめ写真は枠の中に「まとめた仕上がり」と「中の写真（仕上がりの色味）」を並べる。
function renderArrange() {
  const box = els.arrange;
  box.innerHTML = '';
  if (!state.order.length) { els.actions.hidden = true; document.body.classList.remove('has-actions'); return; }
  const hint = els.actions && els.actions.querySelector(':scope > span');
  if (hint) hint.textContent = '移したい場所の写真をタップ'; // 古い index.html が残っていても文言をそろえる
  const groups = currentGroups();
  // その仕上がり写真（今の設定のもの。まだなら、同じ写真で作った古いもの）
  const outFor = (g, gi) => {
    const o = state.outputs[gi];
    if (!o || !o.url) return null;
    const ids = g.map((pos) => state.order[pos]).join(',');
    if (o.key === groupKey(g, gi)) return { url: o.url, stale: false };
    return o.ids === ids && o.count === g.length ? { url: o.url, stale: true } : null;
  };
  const pickBtn = (gi) => {
    const ck = document.createElement('button');
    ck.type = 'button'; ck.className = 'check';
    ck.textContent = '✓';
    ck.setAttribute('aria-pressed', state.picked.has(gi) ? 'true' : 'false');
    ck.setAttribute('aria-label', `${gi + 1}枚目を保存・白抜きに選ぶ`);
    ck.addEventListener('click', (e) => { e.stopPropagation(); togglePick(gi); });
    return ck;
  };
  const badges = (b, it) => {
    if (it.wb) {
      const w = document.createElement('span');
      w.className = 'wbbadge'; w.textContent = '白抜き';
      b.appendChild(w);
    }
    if (it.fcrop || Math.abs(it.crop.z - 1) > 0.001 || it.crop.a) {
      const z = document.createElement('span');
      z.className = 'zbadge'; z.textContent = it.fcrop ? '切り取り' : it.crop.z < 1 ? '引き' : Math.abs(it.crop.z - 1) > 0.001 ? 'アップ' : '傾き';
      b.appendChild(z);
    }
  };
  const srcButton = (pos, label, num, url, stale) => {
    const it = state.items[state.order[pos]];
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'src' + (state.selected === pos ? ' sel' : '') + (it.fcrop || Math.abs(it.crop.z - 1) > 0.001 || it.crop.a ? ' zoomed' : '') + (url ? '' : ' pending') + (stale ? ' stale' : '');
    b.setAttribute('aria-label', label);
    if (url) {
      const img = document.createElement('img');
      img.src = url; img.alt = '';
      b.appendChild(img);
    }
    if (num) {
      const n = document.createElement('span');
      n.className = 'snum'; n.textContent = num;
      b.appendChild(n);
    }
    badges(b, it);
    b.addEventListener('click', () => onSourceTap(pos));
    return b;
  };
  groups.forEach((g, gi) => {
    const picked = state.picked.has(gi);
    if (g.length === 1) {
      const it = state.items[state.order[g[0]]];
      const out = outFor(g, gi);
      const tile = document.createElement('div');
      tile.className = 'atile' + (picked ? ' picked' : '');
      tile.appendChild(srcButton(g[0], `${gi + 1}枚目の写真`, gi + 1, out ? out.url : null, out && out.stale));
      tile.appendChild(pickBtn(gi));
      // 1枚の写真の下の「1枚 ＋」（うしろの写真を取りこむ）は外した（2026-12-16 ユーザー「写真の下の1枚っていうタブいらない。謎機能すぎる」）。
      // まとめ写真の枚数は、まとめ写真の見出しの − ＋ で変える
      if (false && sizeLimit(groups, gi) > 1) {
        const bar = document.createElement('div');
        bar.className = 'tilesplit';
        bar.appendChild(splitCtl(groups, gi));
        tile.appendChild(bar);
      }
      box.appendChild(tile);
      return;
    }
    const sec = document.createElement('div');
    sec.className = 'agroup multi' + (picked ? ' picked' : '');
    const h = document.createElement('div');
    h.className = 'ahead';
    const t = document.createElement('span');
    t.textContent = `${gi + 1}枚目・${g.length}枚まとめ`;
    h.appendChild(t);
    // 分割数を − ＋ か、数字を選んで変える
    const ctl = splitCtl(groups, gi);
    // 上下に分ける（横の線）／左右に分ける（縦の線）
    const seg = document.createElement('span');
    seg.className = 'dirseg';
    [['h', '上下'], ['v', '左右']].forEach(([d, lb]) => {
      const b = document.createElement('button');
      b.type = 'button'; b.textContent = lb;
      b.className = groupDir(gi) === d ? 'on' : 'ghost';
      b.setAttribute('aria-label', `${gi + 1}枚目を${lb}に分ける`);
      b.addEventListener('click', () => setDir(gi, d));
      seg.appendChild(b);
    });
    h.append(seg, ctl);
    sec.append(h);
    // まとめた仕上がり（小さく）と、区切りの位置
    const mid = document.createElement('div');
    mid.className = 'gmid';
    const out = outFor(g, gi);
    const prev = document.createElement('div');
    prev.className = 'gprev' + (out ? '' : ' pending') + (out && out.stale ? ' stale' : '');
    if (out) { const im = document.createElement('img'); im.src = out.url; im.alt = `${gi + 1}枚目の仕上がり`; prev.appendChild(im); }
    mid.append(prev, ratioBox(gi, g.length));
    sec.append(mid);
    const row = document.createElement('div');
    row.className = 'arow';
    g.forEach((pos) => {
      const it = state.items[state.order[pos]];
      const cell = document.createElement('div');
      cell.className = 'acell';
      // 写真ごとの白抜きボタンは外した（2026-12-15 ユーザー「それぞれの写真の下に白抜きのタブはいらない」）。1枚だけは写真を選んで下の操作から
      cell.append(srcButton(pos, `${gi + 1}枚目のまとめ写真に入る写真`, null, it.pt ? it.pt.url : null, it.pt && it.pt.key !== itemKey(it)));
      row.appendChild(cell);
    });
    sec.append(row);
    // まとめ写真の中を全部白抜き（2026-12-10 ユーザー「分割後の写真を白抜きできるようにして」）
    const rest = g.map((pos) => state.order[pos]).filter((id) => !state.items[id].orig);
    if (rest.length > 1 && els.wb) {
      const all = document.createElement('button');
      all.type = 'button'; all.className = 'ghost wball';
      all.textContent = `✨ この中の写真${rest.length}枚を白抜き`;
      all.addEventListener('click', () => wbStart(rest));
      sec.append(all);
    }
    sec.appendChild(pickBtn(gi));
    box.appendChild(sec);
  });
  els.actions.hidden = state.selected == null;
  document.body.classList.toggle('has-actions', state.selected != null);
  try { tapModeBar(); } catch (_) {}
  const selIt = state.selected != null ? state.items[state.order[state.selected]] : null;
  if ($('#act-unwb')) $('#act-unwb').hidden = !(selIt && selIt.orig);
  if ($('#act-wbfix')) $('#act-wbfix').hidden = !(selIt && selIt.orig);
  if ($('#act-wbone')) $('#act-wbone').hidden = !selIt || !!selIt.orig || !els.wb;
  if ($('#act-hand')) $('#act-hand').hidden = !selIt || !!selIt.orig;
  try { placeToast(); } catch (_) {}
}

// 写真の下の白抜きボタン。白抜き済みの写真は「白抜き済み」と出す（戻す・直すは写真を選んで下の操作から）
function wbMini(id, label) {
  const it = state.items[id];
  const b = document.createElement('button');
  b.type = 'button';
  if (it && it.orig) {
    b.className = 'wbmini done'; b.textContent = '白抜き済み'; b.disabled = true;
    return b;
  }
  b.className = 'wbmini'; b.textContent = label;
  b.hidden = !els.wb;
  b.addEventListener('click', (e) => { e.stopPropagation(); wbStart([id]); });
  return b;
}

// まとめ写真の区切りの位置を動かす（上下の線・左右の線）。動かしている間は小さな図だけ変え、指を離したら作り直す
function ratioBox(gi, n) {
  const dir = groupDir(gi), ax = axesFor(n, dir), rat = groupRat(gi);
  const wrap = document.createElement('div');
  wrap.className = 'ratbox';
  const fig = document.createElement('div');
  fig.className = 'ratfig';
  const cur = { ...rat };
  const draw = () => {
    fig.innerHTML = '';
    panelRects(n, dir, cur).forEach((r, i) => {
      const c = document.createElement('i');
      c.style.cssText = `left:${r.x / SIZE * 100}%;top:${r.y / SIZE * 100}%;width:${r.w / SIZE * 100}%;height:${r.h / SIZE * 100}%`;
      c.textContent = i + 1;
      fig.appendChild(c);
    });
  };
  draw();
  const sliders = document.createElement('div');
  sliders.className = 'ratsl';
  [['v', '上下の幅', '上'], ['h', '左右の幅', '左']].forEach(([k, name, side]) => {
    if (!ax[k]) return;
    const lab = document.createElement('label');
    const t = document.createElement('span');
    const def = defaultShare(n, dir, k);
    const show = (v) => { t.textContent = `${name}　${side} ${v}%`; };
    const inp = document.createElement('input');
    inp.type = 'range'; inp.min = 20; inp.max = 80; inp.step = 1;
    inp.value = rat[k] != null ? rat[k] : def;
    inp.setAttribute('aria-label', `${gi + 1}枚目の${name}`);
    show(inp.value);
    inp.addEventListener('input', () => { cur[k] = +inp.value; show(inp.value); draw(); });
    inp.addEventListener('change', () => setRat(gi, k, +inp.value === def ? null : +inp.value));
    lab.append(t, inp);
    sliders.appendChild(lab);
  });
  if (rat.v != null || rat.h != null) {
    const rs = document.createElement('button');
    rs.type = 'button'; rs.className = 'ghost ratreset'; rs.textContent = '均等に戻す';
    rs.addEventListener('click', () => { state.rats[gi] = {}; state.selected = null; scheduleReprocess(); });
    sliders.appendChild(rs);
  }
  wrap.append(fig, sliders);
  return wrap;
}

// タップした場所への動かし方：'swap'＝2枚を入れ替え（既定）／'move'＝そこへ移して、ほかを1つずつずらす。端末に覚える
function tapMode() {
  try { return localStorage.getItem('mp-tapmode') === 'move' ? 'move' : 'swap'; } catch (_) { return 'swap'; }
}
// 選んだ時に出る帯の「移したい場所の写真をタップ」を、入れ替え／移す の切り替えにする（index.html は変えずにここで作る）
function tapModeBar() {
  const sp = els.actions && els.actions.querySelector('span');
  if (!sp) return;
  if (!sp.querySelector('.tapmode')) {
    sp.innerHTML = '<span class="tmlabel"></span><span class="tapmode"><button type="button" data-m="swap">入れ替え</button><button type="button" data-m="move">移す</button></span>';
    sp.querySelectorAll('.tapmode button').forEach((b) => b.addEventListener('click', () => {
      try { localStorage.setItem('mp-tapmode', b.dataset.m); } catch (_) {}
      tapModeBar();
    }));
  }
  const m = tapMode();
  sp.querySelector('.tmlabel').textContent = m === 'swap' ? '入れ替える写真をタップ' : '移したい場所の写真をタップ';
  sp.querySelectorAll('.tapmode button').forEach((b) => b.classList.toggle('on', b.dataset.m === m));
}

function onSourceTap(pos) {
  if (state.selected == null) {
    state.selected = pos;
  } else if (state.selected === pos) {
    state.selected = null;
  } else {
    const ps = pickSig();
    const o = state.order;
    const from = state.selected;
    let msg;
    if (tapMode() === 'swap') {
      // 選んだ写真とタップした写真の場所だけを入れ替える（ほかは動かない。2026-12-15 ユーザー「タッチした写真の位置を入れ替える機能が欲しい」）
      [o[from], o[pos]] = [o[pos], o[from]];
      msg = `${from + 1}枚目と${pos + 1}枚目を入れ替えました`;
    } else {
      // 選んだ写真を、タップした場所へ移す（ほかの写真は1つずつずれる。2026-12-08 ユーザー「10枚目を1枚目に持ってきて、ほかのが2枚目以降に」）
      const [moved] = o.splice(from, 1);
      o.splice(pos, 0, moved);
      msg = `${pos + 1}枚目に移しました`;
    }
    state.selected = null;
    setStatus(msg + (pickCheck(ps) ? '　' + PICK_MSG : ''));
    scheduleReprocess();
    return;
  }
  renderArrange();
}

// アップ（拡大と位置）の調整
const editor = { pos: null, id: null, crop: null, fw: 0, fh: 0, img: null, drag: null };

function frameAspectFor(pos) {
  const groups = currentGroups();
  for (let gi = 0; gi < groups.length; gi++) {
    const g = groups[gi];
    const k = g.indexOf(pos);
    if (k >= 0) {
      if (g.length === 1) return 1;
      const r = panelRects(g.length, groupDir(gi), groupRat(gi))[k];
      return r.w / r.h;
    }
  }
  return 1;
}

function openEditor() {
  const pos = state.selected;
  if (pos == null) return;
  const id = state.order[pos];
  const it = state.items[id];
  editor.pos = pos; editor.id = id;
  editor.crop = { ...it.crop };
  const aspect = frameAspectFor(pos);
  const max = Math.min(window.innerWidth - 32, 420);
  editor.fw = aspect >= 1 ? max : Math.round(max * aspect);
  editor.fh = aspect >= 1 ? Math.round(max / aspect) : max;
  els.frame.style.width = editor.fw + 'px';
  els.frame.style.height = editor.fh + 'px';
  els.editImg.src = URL.createObjectURL(it.src);
  // 引き（2026-12-15 ユーザー「ズームアウトもできるように。分割した時に写真全体が見えないものがある」）。
  // 写真全体が枠に収まる倍率の少し下まで下げられる
  const cover = Math.max(editor.fw / it.w, editor.fh / it.h), contain = Math.min(editor.fw / it.w, editor.fh / it.h);
  editor.zmin = Math.max(0.2, Math.floor(contain / cover * 0.9 * 100) / 100);
  els.zoom.min = editor.zmin;
  els.zoom.value = editor.crop.z;
  if (els.tilt) els.tilt.value = editor.crop.a || 0;
  const tt = els.editor.querySelector('.etitle');
  if (tt) tt.textContent = it.fcrop ? '切り取りは解除して、正方形のアップで合わせます（OKで確定）' : '指で動かして、見せたいところに合わせる';
  els.editor.hidden = false;
  drawEditor();
}

function drawEditor() {
  const it = state.items[editor.id];
  const { sx, sy, scale } = cropRect(it.w, it.h, editor.fw, editor.fh, editor.crop);
  els.editImg.style.width = it.w * scale + 'px';
  els.editImg.style.height = it.h * scale + 'px';
  const { sw, sh } = cropRect(it.w, it.h, editor.fw, editor.fh, editor.crop);
  const a = editor.crop.a || 0;
  // 回す軸は枠の真ん中（仕上がりと同じ）
  els.editImg.style.transformOrigin = `${(sx + sw / 2) * scale}px ${(sy + sh / 2) * scale}px`;
  els.editImg.style.transform = `translate(${-sx * scale}px, ${-sy * scale}px)` + (a ? ` rotate(${a}deg)` : '');
  els.zoomVal.textContent = `${editor.crop.z.toFixed(1)}倍`;
  if (els.tiltVal) els.tiltVal.textContent = a ? `${a > 0 ? '右' : '左'}に${Math.abs(a).toFixed(1)}度` : 'まっすぐ';
  if (els.egrid) els.egrid.hidden = !a && !editor.tiltTouch;
}

function clampCrop() {
  const it = state.items[editor.id];
  const { sx, sy, sw, sh } = cropRect(it.w, it.h, editor.fw, editor.fh, editor.crop);
  editor.crop.cx = (sx + sw / 2) / it.w;
  editor.crop.cy = (sy + sh / 2) / it.h;
}

function closeEditor(apply) {
  if (apply) {
    const it = state.items[editor.id];
    it.crop = { ...editor.crop };
    delete it.fcrop;                     // アップで決めた時は、自由な切り取りは解除
    setStatus('アップを変えました');
  }
  URL.revokeObjectURL(els.editImg.src);
  els.editor.hidden = true;
  state.selected = null;
  if (apply) scheduleReprocess(); else renderArrange();
}

function initEditor() {
  const f = els.frame;
  const pts = new Map();
  let pinch = null;
  f.addEventListener('pointerdown', (e) => {
    f.setPointerCapture(e.pointerId);
    pts.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (pts.size === 2) {
      const [a, b] = [...pts.values()];
      pinch = { d: Math.hypot(a.x - b.x, a.y - b.y), z: editor.crop.z };
    }
  });
  f.addEventListener('pointermove', (e) => {
    const prev = pts.get(e.pointerId);
    if (!prev) return;
    const cur = { x: e.clientX, y: e.clientY };
    pts.set(e.pointerId, cur);
    const it = state.items[editor.id];
    if (pts.size === 2 && pinch) {
      const [a, b] = [...pts.values()];
      const d = Math.hypot(a.x - b.x, a.y - b.y);
      editor.crop.z = Math.min(4, Math.max(editor.zmin || 1, pinch.z * d / pinch.d));
      els.zoom.value = editor.crop.z;
    } else if (pts.size === 1) {
      const { scale } = cropRect(it.w, it.h, editor.fw, editor.fh, editor.crop);
      editor.crop.cx -= (cur.x - prev.x) / (it.w * scale);
      editor.crop.cy -= (cur.y - prev.y) / (it.h * scale);
    }
    clampCrop();
    drawEditor();
  });
  const end = (e) => { pts.delete(e.pointerId); if (pts.size < 2) pinch = null; };
  f.addEventListener('pointerup', end);
  f.addEventListener('pointercancel', end);
  els.zoom.addEventListener('input', (e) => { editor.crop.z = +e.target.value; clampCrop(); drawEditor(); });
  $('#edit-reset').addEventListener('click', () => { editor.crop = { cx: 0.5, cy: 0.5, z: 1 }; els.zoom.value = 1; if (els.tilt) els.tilt.value = 0; drawEditor(); });
  buildTilt();
  $('#edit-ok').addEventListener('click', () => closeEditor(true));
  $('#edit-cancel').addEventListener('click', () => closeEditor(false));
}

// 傾きの直し（2026-12-17 ユーザー「写真の傾きも手動で少し直せるようにしたい」）。
// 古い index.html でも動くよう、つまみと方眼は JS で足す。角度は crop.a（度、右回りが＋、±10度）
function buildTilt() {
  if (els.tilt || !els.zoom) return;
  const zl = els.zoom.closest('label') || els.zoom.parentNode;
  const box = document.createElement('div');
  box.className = 'slider ezoom';
  box.style.marginTop = '6px';
  box.innerHTML = `<span>傾き（まっすぐに直す） <b id="tilt-val">まっすぐ</b></span>
    <div style="display:flex;align-items:center;gap:8px">
      <button type="button" class="ghost" data-t="-0.2" style="flex:none;width:44px;padding:8px 0" aria-label="左に少し回す">↺</button>
      <input id="tilt" type="range" min="-10" max="10" step="0.1" value="0" style="flex:1;min-width:0">
      <button type="button" class="ghost" data-t="0.2" style="flex:none;width:44px;padding:8px 0" aria-label="右に少し回す">↻</button>
    </div>`;
  zl.after(box);
  els.tilt = box.querySelector('#tilt');
  els.tiltVal = box.querySelector('#tilt-val');
  const set = (v) => {
    v = Math.round(Math.max(-10, Math.min(10, v)) * 10) / 10;
    if (Math.abs(v) < 0.05) v = 0;
    if (v) editor.crop.a = v; else delete editor.crop.a;
    els.tilt.value = v;
    drawEditor();
  };
  els.tilt.addEventListener('input', (e) => set(+e.target.value));
  const touch = (on) => { editor.tiltTouch = on; drawEditor(); };
  els.tilt.addEventListener('pointerdown', () => touch(true));
  ['pointerup', 'pointercancel', 'change'].forEach((ev) => els.tilt.addEventListener(ev, () => touch(false)));
  box.querySelectorAll('button[data-t]').forEach((b) => b.addEventListener('click', () => set((editor.crop.a || 0) + +b.dataset.t)));
  // 方眼（まっすぐの目安）。傾けている間だけ出す
  const g = document.createElement('div');
  g.hidden = true;
  g.style.cssText = 'position:absolute;inset:0;pointer-events:none;z-index:1;'
    + 'background-image:linear-gradient(to right, rgba(220,80,110,.45) 1px, transparent 1px),linear-gradient(to bottom, rgba(220,80,110,.45) 1px, transparent 1px);'
    + 'background-size:25% 25%;background-position:-1px -1px';
  els.frame.appendChild(g);
  els.egrid = g;
}

// ---------- 自由な切り取り ----------

const cropper = { pos: null, id: null, r: null, square: false, W: 0, H: 0, drag: null, url: null };
const CMIN = 0.1, CPAD = 18;   // 最小は各辺の10%。CPAD は枠の外に出す持ち手の余白(px)

function openCropper() {
  const box = $('#cropper');
  if (!box || state.selected == null) return;
  const it = state.items[state.order[state.selected]];
  cropper.pos = state.selected; cropper.id = state.order[state.selected];
  const maxW = Math.min(window.innerWidth - 32, 420) - CPAD * 2;
  const maxH = Math.max(160, window.innerHeight - 300) - CPAD * 2;
  const sc = Math.min(maxW / it.w, maxH / it.h);
  cropper.W = Math.round(it.w * sc); cropper.H = Math.round(it.h * sc);
  $('#cbox').style.width = cropper.W + 'px';
  $('#cbox').style.height = cropper.H + 'px';
  cropper.url = URL.createObjectURL(it.src);
  $('#cimg').src = cropper.url;
  if (it.fcrop) {
    cropper.r = { ...it.fcrop };
  } else {                               // 最初は真ん中の正方形（今の標準と同じ範囲）
    const s = Math.min(cropper.W, cropper.H);
    cropper.r = { x: (1 - s / cropper.W) / 2, y: (1 - s / cropper.H) / 2, w: s / cropper.W, h: s / cropper.H };
  }
  cropper.square = false;
  const clr = $('#crop-clear'); if (clr) clr.hidden = !it.fcrop;
  box.hidden = false;
  drawCropper();
}

function drawCropper() {
  const { r, W, H } = cropper;
  const rc = $('#crect');
  rc.style.left = (CPAD + r.x * W) + 'px'; rc.style.top = (CPAD + r.y * H) + 'px';
  rc.style.width = (r.w * W) + 'px'; rc.style.height = (r.h * H) + 'px';
  const l = r.x * 100, t = r.y * 100, rr = (r.x + r.w) * 100, b = (r.y + r.h) * 100;
  // 外側を暗く（真ん中だけ穴をあける）
  $('#cshade').style.clipPath = `polygon(evenodd, 0 0, 100% 0, 100% 100%, 0 100%, 0 0, ${l}% ${t}%, ${l}% ${b}%, ${rr}% ${b}%, ${rr}% ${t}%, ${l}% ${t}%)`;
  $('#crop-free').classList.toggle('primary', !cropper.square);
  $('#crop-free').classList.toggle('ghost', cropper.square);
  $('#crop-sq').classList.toggle('primary', cropper.square);
  $('#crop-sq').classList.toggle('ghost', !cropper.square);
}

const clamp = (v, a, b) => Math.min(b, Math.max(a, v));

// ドラッグ中の矩形を計算（start = ドラッグ開始時の矩形、dx dy は 0〜1 に直した移動量）
function cropDrag(h, start, dx, dy) {
  const { W, H } = cropper;
  if (h === 'move') {
    return { ...start, x: clamp(start.x + dx, 0, 1 - start.w), y: clamp(start.y + dy, 0, 1 - start.h) };
  }
  const hasW = h.includes('w'), hasE = h.includes('e'), hasN = h.includes('n'), hasS = h.includes('s');
  if (!cropper.square) {
    let l = start.x, r = start.x + start.w, t = start.y, b = start.y + start.h;
    if (hasW) l = clamp(l + dx, 0, r - CMIN);
    if (hasE) r = clamp(r + dx, l + CMIN, 1);
    if (hasN) t = clamp(t + dy, 0, b - CMIN);
    if (hasS) b = clamp(b + dy, t + CMIN, 1);
    return { x: l, y: t, w: r - l, h: b - t };
  }
  // 正方形のまま：反対側の角（辺）を止めて、縦横同じ長さ(px)で大きさを変える
  const sw0 = start.w * W, sh0 = start.h * H;
  const cand = [];
  if (hasE) cand.push(sw0 + dx * W); if (hasW) cand.push(sw0 - dx * W);
  if (hasS) cand.push(sh0 + dy * H); if (hasN) cand.push(sh0 - dy * H);
  const cx = start.x + start.w / 2, cy = start.y + start.h / 2;
  const maxX = hasW ? (start.x + start.w) * W : hasE ? (1 - start.x) * W : 2 * Math.min(cx, 1 - cx) * W;
  const maxY = hasN ? (start.y + start.h) * H : hasS ? (1 - start.y) * H : 2 * Math.min(cy, 1 - cy) * H;
  const s = clamp(Math.max(...cand), CMIN * Math.max(W, H), Math.min(maxX, maxY));
  const w = s / W, hh = s / H;
  const x = hasW ? start.x + start.w - w : hasE ? start.x : cx - w / 2;
  const y = hasN ? start.y + start.h - hh : hasS ? start.y : cy - hh / 2;
  return { x, y, w, h: hh };
}

function cropperSquare() {
  const { r, W, H } = cropper;
  const s = Math.min(r.w * W, r.h * H);
  const w = s / W, h = s / H;
  cropper.r = { x: r.x + (r.w - w) / 2, y: r.y + (r.h - h) / 2, w, h };
  cropper.square = true;
  drawCropper();
}

function closeCropper(mode) {   // mode: 'ok' | 'clear' | 'cancel'
  const it = state.items[cropper.id];
  if (cropper.url) URL.revokeObjectURL(cropper.url);
  cropper.url = null;
  $('#cropper').hidden = true;
  state.selected = null;
  if (mode === 'cancel' || !it) { renderArrange(); return; }
  if (mode === 'clear') {
    delete it.fcrop;
    setStatus('切り取りをやめました（正方形に戻しました）');
  } else {
    const r = cropper.r;
    it.fcrop = { x: +r.x.toFixed(4), y: +r.y.toFixed(4), w: +r.w.toFixed(4), h: +r.h.toFixed(4) };
    setStatus('切り取りを変えました');
  }
  scheduleReprocess();
}

function initCropper() {
  const rc = $('#crect');
  if (!rc || !$('#cbox') || !$('#cimg') || !$('#cshade') || !$('#crop-free') || !$('#crop-sq') || !$('#crop-ok') || !$('#crop-cancel')) return false;
  rc.addEventListener('pointerdown', (e) => {
    e.preventDefault();
    const h = (e.target.dataset && e.target.dataset.h) || 'move';
    rc.setPointerCapture(e.pointerId);
    cropper.drag = { id: e.pointerId, h, sx: e.clientX, sy: e.clientY, start: { ...cropper.r } };
  });
  rc.addEventListener('pointermove', (e) => {
    const d = cropper.drag;
    if (!d || d.id !== e.pointerId) return;
    cropper.r = cropDrag(d.h, d.start, (e.clientX - d.sx) / cropper.W, (e.clientY - d.sy) / cropper.H);
    drawCropper();
  });
  const end = (e) => { if (cropper.drag && cropper.drag.id === e.pointerId) cropper.drag = null; };
  rc.addEventListener('pointerup', end);
  rc.addEventListener('pointercancel', end);
  $('#crop-cancel').textContent = 'やめる'; $('#crop-ok').textContent = 'OK';   // ほかの画面と同じ言葉に（2026-12-13）
  $('#crop-free').addEventListener('click', () => { cropper.square = false; drawCropper(); });
  $('#crop-sq').addEventListener('click', cropperSquare);
  if ($('#crop-clear')) $('#crop-clear').addEventListener('click', () => closeCropper('clear'));
  $('#crop-cancel').addEventListener('click', () => closeCropper('cancel'));
  $('#crop-ok').addEventListener('click', () => closeCropper('ok'));
  return true;
}

let reTimer = null;
function scheduleReprocess() {
  saveSettings();
  state.pending = true;                  // 作り直すまで、保存・下書きボタンを押せなくする（processAll が下ろす）
  render();
  renderArrange();
  sessSoon();
  clearTimeout(reTimer);
  reTimer = setTimeout(processAll, 350);
}

// ---------- 作業の保存（2026-12-09） ----------
// ユーザー「ほかのアプリと行き来したり、時間たったりすると、はじめからになる」。iOS はバックグラウンドのアプリを止めるので、
// 写真と編集を端末の中の箱（IndexedDB 'mpSession'）に入れておき、開き直したら続きから出す。外へは送らない。
// 重い写真（Blob）は、変わった時だけ書く（'b:名前'）。軽い編集の内容は 'meta' にまとめて毎回書く。使えない時（プライベートモードなど）は黙って保存なしで動く。
const sess = { dbp: null, timer: null, ready: false, hold: 0, saving: false, again: false, dead: false };
const SESS_MAX_AGE = 7 * 24 * 3600 * 1000;
function sessDb() {
  if (sess.dead) return Promise.reject(new Error('保存なし'));
  if (sess.dbp) return sess.dbp;
  sess.dbp = new Promise((res, rej) => {
    try {
      if (!window.indexedDB) throw new Error('indexedDB なし');
      const rq = indexedDB.open('mpSession', 1);
      rq.onupgradeneeded = () => rq.result.createObjectStore('x');
      rq.onsuccess = () => res(rq.result);
      rq.onerror = () => rej(rq.error || new Error('開けない'));
      rq.onblocked = () => rej(new Error('blocked'));
    } catch (e) { rej(e); }
  }).catch((e) => { sess.dead = true; throw e; });
  return sess.dbp;
}
const idbReq = (r) => new Promise((res, rej) => { r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); });
const idbDone = (tx) => new Promise((res, rej) => { tx.oncomplete = () => res(); tx.onerror = () => rej(tx.error); tx.onabort = () => rej(tx.error || new Error('中止')); });

function sessSoon() {
  if (!sess.ready || sess.hold || sess.dead) return;
  clearTimeout(sess.timer);
  sess.timer = setTimeout(sessSaveNow, 500);
}

async function sessSaveNow() {
  clearTimeout(sess.timer); sess.timer = null;
  if (!sess.ready || sess.hold || sess.dead) return;
  if (sess.saving) { sess.again = true; return; }
  sess.saving = true;
  try {
    const db = await sessDb();
    const list = state.order.map((id) => state.items[id]).filter(Boolean);   // 外した写真は残さない
    list.forEach((it) => { if (!it.sid) it.sid = Date.now().toString(36) + Math.random().toString(36).slice(2, 8); });
    const tx = db.transaction('x', 'readwrite');
    const st = tx.objectStore('x');
    const wrote = [];
    if (!list.length) {
      st.clear();
    } else {
      const meta = JSON.parse(JSON.stringify({
        v: 1, savedAt: Date.now(),
        items: list.map((it) => ({ sid: it.sid, name: it.name, w: it.w, h: it.h, params: it.params, rot: it.rot || 0, crop: it.crop, fcrop: it.fcrop || null, wb: it.wb ? 1 : 0, hasOrig: !!it.orig })),
        singles: state.singles, sizes: state.sizes, rats: state.rats || {}, dirs: state.dirs || {}, picked: [...state.picked],
      }));
      const keep = new Set(list.map((it) => 'b:' + it.sid));
      const kr = st.getAllKeys();
      kr.onsuccess = () => {
        for (const k of kr.result) if (typeof k === 'string' && k.startsWith('b:') && !keep.has(k)) st.delete(k);
        for (const it of list) {
          const osrc = it.orig ? it.orig.src : null;
          if (it._bs === it.src && it._bo === osrc) continue;
          st.put({ src: it.src, orig: it.orig ? { src: it.orig.src, w: it.orig.w, h: it.orig.h, params: it.orig.params } : null }, 'b:' + it.sid);
          wrote.push([it, it.src, osrc]);
        }
        st.put(meta, 'meta');
      };
    }
    await idbDone(tx);
    for (const [it, a, b] of wrote) { it._bs = a; it._bo = b; }
  } catch (e) {
    console.error('作業の保存に失敗', e);
  } finally {
    sess.saving = false;
    if (sess.again) { sess.again = false; sessSaveNow(); }
  }
}

async function sessClearDb() {
  try {
    const db = await sessDb();
    const tx = db.transaction('x', 'readwrite');
    tx.objectStore('x').clear();
    await idbDone(tx);
  } catch (_) {}
}

async function thumbOf(blob) {
  const bmp = await createImageBitmap(blob);
  const t = document.createElement('canvas');
  const ts = 240 / Math.min(bmp.width, bmp.height);
  t.width = Math.max(1, Math.round(bmp.width * ts)); t.height = Math.max(1, Math.round(bmp.height * ts));
  t.getContext('2d').drawImage(bmp, 0, 0, t.width, t.height);
  try { bmp.close(); } catch (_) {}
  return URL.createObjectURL(await new Promise((res) => t.toBlob(res, 'image/jpeg', 0.8)));
}

// 前回の続きを出す。出せたら true
// 最初の画面（2026-12-10 ユーザー「開いて、これはテンション上がらないよね」）：大きな「下書きをつくる」と、さいきんの下書き（売る写真つき）
function buildHome() {
  const em = els.empty;
  if (!em || em.querySelector('.home')) return;
  const big = em.querySelector('.bigpick');
  if (big) big.innerHTML = '<span class="hico" aria-hidden="true">📷</span><span class="hsm">写真ライブラリから選んで</span><span class="hbig">下書きをつくる</span><span class="hnote">何枚でもOK・10枚に収めます</span>';
  const home = document.createElement('div');
  home.className = 'home';
  home.innerHTML = '<p class="hstat" hidden></p><div class="hrecent" hidden><div class="hrh"><b>さいきんの下書き</b><a href="shitagaki/#jobs">すべて見る ›</a></div><div class="hgrid"></div></div>';
  const link = em.querySelector('.seedrafts');
  if (link) link.before(home); else em.appendChild(home);
  // 下書きの一覧で「写真を入れ替える」を押して来た時（2026-12-10）
  const rid = homeRep();
  if (rid && big) {
    const ban = document.createElement('div');
    ban.className = 'repban';
    ban.innerHTML = '<b>📷 写真の入れ替え</b><span class="rpt">選んだ下書き</span>の写真を入れ替えます。新しい写真を選んで、白抜きしてから「📝 メルカリの下書きに保存」へ。<button type="button" class="ghost">やめる</button>';
    ban.querySelector('button').addEventListener('click', () => { try { localStorage.removeItem('shitagakiRep'); } catch (e) {} ban.remove(); });
    big.before(ban);
    const hb = big.querySelector('.hbig'); if (hb) hb.textContent = '入れ替える写真を選ぶ';
  }
  homeLoad(home, link);
}
function homeRep() { try { const v = JSON.parse(localStorage.getItem('shitagakiRep') || 'null'); return v && v.id && Date.now() - v.at < 2 * 3600 * 1000 ? v.id : ''; } catch (e) { return ''; } }
async function homeLoad(home, link) {
  if (!wbKey()) return;
  let j;
  try { j = await wbApi('GET'); } catch (e) { return; }
  const jobs = (j.jobs || []).filter((x) => x.status !== 'cancelled');
  const rt = jobs.find((x) => x.id === homeRep()), rpt = document.querySelector('.repban .rpt');
  if (rt && rpt) rpt.textContent = '「' + String((rt.result && (rt.result.title || rt.result.item)) || '選んだ下書き') + '」';
  const esc = (t) => String(t == null ? '' : t).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  const day = (d) => { const t = new Date(d); return t.getFullYear() + '-' + t.getMonth() + '-' + t.getDate(); };
  const today = day(Date.now());
  // できた下書きだけ数える（順番待ち・作成中は「いま○件つくっています」の方。写真の入れ替えは数えない。2026-12-13）
  const nToday = jobs.filter((x) => x.createdAt && day(x.createdAt) === today && x.status === 'done' && !x.replaceOf).length;
  const busy = jobs.filter((x) => x.status === 'running' || x.status === 'waiting').length;
  const st = home.querySelector('.hstat');
  const parts = [];
  if (nToday) parts.push(`今日は <b>${nToday}件</b> つくりました`);
  if (busy) parts.push(`<span class="hbusy">いま ${busy}件 つくっています</span>`);
  if (parts.length) { st.innerHTML = parts.join('・'); st.hidden = false; }
  const list = jobs.slice(0, 6);
  if (!list.length) return;
  const lab = { waiting: ['順番待ち', 'w'], running: ['作成中', 'r'], done: ['できた', 'd'], failed: ['できず', 'f'] };
  home.querySelector('.hgrid').innerHTML = list.map((x) => {
    // 仕入れの選び直し中・写真の入れ替え中は「編集中」（2026-12-12 ユーザー「できた、じゃなくて編集中にしても」）
    const editing = x.status === 'done' && (x.pickState === 'waiting' || jobs.some((y) => y.replaceOf === x.id && (y.status === 'waiting' || y.status === 'running')));
    const r = x.result || {}, [tx, cl] = editing ? ['編集中', 'r'] : (lab[x.status] || ['', '']);
    const price = r.price || x.price;
    const img = /^data:image\/jpeg;base64,[A-Za-z0-9+/=]+$/.test(String(x.thumb || '')) ? `<img src="${x.thumb}" alt="">` : '<span class="hnoimg">📝</span>';
    return `<a class="hcard" href="shitagaki/${/^d[0-9a-z]{6,14}$/.test(String(x.id || '')) ? '#job-' + x.id : '#jobs'}">${img}${tx ? `<span class="hchip ${cl}">${tx}</span>` : ''}${price ? `<span class="hprice">¥${Number(price).toLocaleString('ja-JP')}</span>` : ''}<span class="httl">${esc(r.title || r.item || x.memo || '')}</span></a>`;
  }).join('');
  home.querySelector('.hrecent').hidden = false;
  if (link) link.hidden = true;
}
function sessUnhold() { if (sess.resumeHold) { sess.resumeHold = false; sess.hold--; } }
// 前回の保存の時刻（無ければ 0）
async function sessPeek() {
  const db = await sessDb();
  const meta = await idbReq(db.transaction('x').objectStore('x').get('meta'));
  if (!meta || meta.v !== 1 || !Array.isArray(meta.items) || !meta.items.length) return 0;
  if (!(Date.now() - meta.savedAt < SESS_MAX_AGE)) { sessClearDb(); return 0; }
  return meta.savedAt;
}
async function sessRestore() {
  const r0 = state.runId;
  const db = await sessDb();
  const meta = await idbReq(db.transaction('x').objectStore('x').get('meta'));
  if (!meta || meta.v !== 1 || !Array.isArray(meta.items) || !meta.items.length) return false;
  if (!(Date.now() - meta.savedAt < SESS_MAX_AGE)) { sessClearDb(); return false; }
  const st2 = db.transaction('x').objectStore('x');
  const blobs = await Promise.all(meta.items.map((m) => idbReq(st2.get('b:' + m.sid))));
  els.empty.hidden = true; els.work.hidden = false;
  const items = [];
  try {
    for (let i = 0; i < meta.items.length; i++) {
      const m = meta.items[i], b = blobs[i];
      if (!b || !(b.src instanceof Blob) || !m.params || !m.crop || !(m.w > 0) || !(m.h > 0)) continue;
      setStatus(`前回の続きを開いています… ${i + 1} / ${meta.items.length}`);
      await nextFrame();
      const it = { name: m.name, src: b.src, thumb: await thumbOf(b.src), w: m.w, h: m.h, params: m.params, rot: m.rot || 0, crop: m.crop, sid: m.sid };
      if (m.fcrop) it.fcrop = m.fcrop;
      if (m.wb) it.wb = 1;
      if (m.hasOrig && b.orig && b.orig.src instanceof Blob) it.orig = { src: await memBlob(b.orig.src), thumb: await thumbOf(b.orig.src), w: b.orig.w, h: b.orig.h, params: b.orig.params };
      it._bs = it.src; it._bo = it.orig ? it.orig.src : null;
      items.push(it);
    }
  } catch (e) { items.forEach(freeItem); throw e; }
  if (!items.length || state.runId !== r0 || state.items.length) { items.forEach(freeItem); if (!state.items.length) els.work.hidden = true, els.empty.hidden = false; return false; }
  state.items = items;
  state.order = items.map((_, i) => i);
  state.singles = typeof meta.singles === 'number' ? meta.singles : null;
  state.sizes = Array.isArray(meta.sizes) && meta.sizes.every((x) => Number.isInteger(x) && x > 0) ? meta.sizes : null;
  state.rats = meta.rats && typeof meta.rats === 'object' ? meta.rats : {};
  state.dirs = meta.dirs && typeof meta.dirs === 'object' ? meta.dirs : {};
  state.picked = new Set(Array.isArray(meta.picked) ? meta.picked.filter((x) => Number.isInteger(x)) : []);
  state.selected = null;
  return true;
}

// 「最初からやり直す」（画面の中で確かめる。window.confirm は使わない）
function doReset() {
  state.runId++;
  clearTimeout(reTimer); clearTimeout(sess.timer);
  clearOutputs();
  for (const it of state.items) freeItem(it);
  state.items = []; state.order = []; state.selected = null;
  state.picked.clear(); state.singles = null; state.sizes = null; state.rats = {}; state.dirs = {};
  state.busy = false; state.pending = false; pickNote = '';
  els.actions.hidden = true; document.body.classList.remove('has-actions');
  setStatus('');
  render(); renderArrange();
  sessClearDb();
}

function buildReset() {
  const row = document.querySelector('#work .controls .row');
  if (!row || document.getElementById('reset-box')) return;
  const wrap = document.createElement('div');
  wrap.id = 'reset-box'; wrap.className = 'resetbox';
  const btn = document.createElement('button');
  btn.type = 'button'; btn.className = 'ghost small'; btn.textContent = '最初からやり直す';
  const ask = document.createElement('div');
  ask.className = 'resetask'; ask.hidden = true;
  const msg = document.createElement('p');
  msg.textContent = '今の写真と編集をすべて消して、最初の画面に戻します。よろしいですか？';
  const no = document.createElement('button');
  no.type = 'button'; no.className = 'ghost small'; no.textContent = 'やめる';
  const yes = document.createElement('button');
  yes.type = 'button'; yes.className = 'primary small'; yes.textContent = '消してやり直す';
  btn.addEventListener('click', () => { btn.hidden = true; ask.hidden = false; });
  no.addEventListener('click', () => { ask.hidden = true; btn.hidden = false; });
  yes.addEventListener('click', () => { ask.hidden = true; btn.hidden = false; doReset(); });
  const bs = document.createElement('div'); bs.className = 'resetbtns'; bs.append(no, yes);
  ask.append(msg, bs);
  wrap.append(btn, ask);
  row.after(wrap);
}

// 写真を上へ（2026-12-13）：色味の列だけ上に残し、明るさ・鮮やかさ・色味の強さ・1枚で見せる写真・写真の追加／選び直し・
// 最初からやり直す は、折りたたみの中へ移す（部品は無くさず、場所を変えるだけ。開け閉めは覚えておく）。
// index.html は変えず、ここで組み替える。形が違って組み替えられない時（古い index.html など）は、前の並びのまま動く
function buildCompact() {
  const ctl = document.querySelector('#work .controls');
  if (!ctl || !els.tints || ctl.querySelector('details.more')) return;
  const keep = els.tints.parentElement;              // 色味の列（見出しつき）
  if (!keep || keep.parentElement !== ctl) return;
  const det = document.createElement('details');
  det.className = 'more';
  const sm = document.createElement('summary');
  sm.textContent = '明るさ・鮮やかさ・枚数・写真の追加';
  const body = document.createElement('div');
  body.className = 'morebody';
  for (const ch of [...ctl.children]) if (ch !== keep) body.appendChild(ch);
  det.append(sm, body);
  ctl.appendChild(det);
  try { det.open = localStorage.getItem('mp-more') === '1'; } catch (_) {}
  det.addEventListener('toggle', () => { try { localStorage.setItem('mp-more', det.open ? '1' : '0'); } catch (_) {} });
  const h = document.querySelector('#work .h2 + .hint2');
  if (h) h.textContent = '写真をタップして選び、もう1枚をタップすると入れ替わります（下の帯で「移す」にもできます）。選ぶと下に「アップ・引き・切り取り・回転・外す」が出ます。';
  if (els.status) els.status.classList.add('sronly');   // お知らせは下の帯に出るので、この1行は場所を取らない（読み上げ用に残す）
}

function init() {
  loadSettings();
  Object.assign(els, {
    empty: $('#empty'), work: $('#work'), status: $('#status'),
    input: $('#file'), saveAll: $('#save-all'), toDraft: $('#to-draft'),
    bright: $('#bright'), pink: $('#pink'), brightVal: $('#bright-val'), pinkVal: $('#pink-val'), pinkWrap: $('#pink-wrap'), sat: $('#sat'), satVal: $('#sat-val'), tints: $('#tints'),
    singlesWrap: $('#singles-wrap'), singlesVal: $('#singles-val'), singlesMinus: $('#singles-minus'), singlesPlus: $('#singles-plus'),
    summary: $('#summary'), clearPick: $('#clear-pick'), arrange: $('#arrange'), actions: $('#actions'), wbPick: $('#wb-pick'), wb: $('#wb'),
    editor: $('#editor'), frame: $('#frame'), editImg: $('#edit-img'), zoom: $('#zoom'), zoomVal: $('#zoom-val'),
  });
  // 画面（index.html）だけ古いのが残っていると、新しい部品が無くて止まる（2026-12-07 iPhone で発生）。
  // その時は1回だけ読み直して新しい画面にする。読み直しても無ければ、白抜き無しで動かす。
  if (!els.wbPick || !$('#act-unwb') || !$('#act-crop')) {
    let tried = false;
    try { tried = sessionStorage.getItem('mp-reload') === '1'; sessionStorage.setItem('mp-reload', '1'); } catch (_) {}
    if (!tried) { location.reload(); return; }
  } else {
    try { sessionStorage.removeItem('mp-reload'); } catch (_) {}
  }
  { const og = $('#grid'); if (og) og.hidden = true; }     // 古い index.html に残った仕上がり一覧は使わない（2026-12-09 に1つにまとめた）
  initEditor();
  $('#act-zoom').addEventListener('click', openEditor);
  if ($('#act-crop') && initCropper()) $('#act-crop').addEventListener('click', openCropper);
  $('#act-rotate').addEventListener('click', () => { if (state.selected != null) rotatePos(state.selected); });
  $('#act-remove').addEventListener('click', () => { if (state.selected != null) removePos(state.selected); });
  $('#add-file').addEventListener('change', (e) => { addFiles(e.target.files); e.target.value = ''; });
  $('#add-photos').addEventListener('click', () => $('#add-file').click());
  $('#act-cancel').addEventListener('click', () => { state.selected = null; renderArrange(); });

  els.input.addEventListener('change', (e) => { loadFiles(e.target.files); e.target.value = ''; });
  document.querySelectorAll('.pick').forEach((b) => b.addEventListener('click', () => els.input.click()));
  els.saveAll.addEventListener('click', saveAll);
  els.toDraft.addEventListener('click', toDraft);
  els.clearPick.addEventListener('click', () => { state.picked.clear(); renderArrange(); render(); sessSoon(); });
  if (els.wbPick && els.wb) {
    els.wbPick.addEventListener('click', () => wbStart());
    $('#wb-ok').addEventListener('click', wbApply);
    $('#wb-cancel').addEventListener('click', () => { const w = wb.wid; wb.stop = true; wbClose(); if (w) wbApi('POST', { action: 'wbpurge', wid: w }).catch(() => {}); });
  }
  if ($('#act-unwb')) {
    $('#act-unwb').addEventListener('click', wbUndo);
    // 「白抜きを直す」ボタン（index.html を変えずにここで足す）
    const fb = document.createElement('button');
    fb.type = 'button'; fb.id = 'act-wbfix'; fb.className = 'ghost'; fb.hidden = true; fb.textContent = '白抜きを直す';
    fb.addEventListener('click', fixOpen);
    $('#act-unwb').after(fb);
    // 選んだ1枚だけ白抜き／指で白く（まとめ写真の中の写真もこれで。2026-12-09）
    const w1 = document.createElement('button');
    w1.type = 'button'; w1.id = 'act-wbone'; w1.className = 'ghost'; w1.hidden = true; w1.textContent = '✨ 白抜き';
    w1.addEventListener('click', () => { if (state.selected != null) wbStart([state.order[state.selected]]); });
    const hd = document.createElement('button');
    hd.type = 'button'; hd.id = 'act-hand'; hd.className = 'ghost'; hd.hidden = true; hd.textContent = '✏️ 指で白く';
    hd.addEventListener('click', handOpen);
    fb.after(w1, hd);
  }

  els.bright.addEventListener('input', (e) => { state.bright = +e.target.value; scheduleReprocess(); });
  els.pink.addEventListener('input', (e) => { state.pink = +e.target.value; scheduleReprocess(); });
  els.sat.addEventListener('input', (e) => { state.sat = +e.target.value; scheduleReprocess(); });
  buildTints();
  const stepSingles = (d) => {
    const ps = pickSig();
    state.singles = state.sizes ? currentSizes().filter((x) => x === 1).length : currentSingles() + d;
    state.sizes = null; state.selected = null;
    if (pickCheck(ps)) setStatus(PICK_MSG);
    scheduleReprocess();
  };
  els.singlesMinus.addEventListener('click', () => stepSingles(-1));
  els.singlesPlus.addEventListener('click', () => stepSingles(1));

  buildReset();
  try { buildCompact(); } catch (e) { console.error('並びの組み替え', e); }
  try { buildHome(); } catch (e) { console.error('最初の画面', e); }
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'hidden') sessSaveNow(); });
  window.addEventListener('pagehide', () => { sessSaveNow(); });
  render();
  // 前回の続き（IndexedDB に入れておいた写真と編集）を出す。使えない時は黙って最初の画面のまま
  // 下書きを送ったあとの「📷 次の下書きの写真を選ぶ」から来た時は、前の写真を出さずに最初の画面（2026-12-09）
  let goNext = false;
  try { goNext = new URLSearchParams(location.search).get('next') === '1'; if (goNext) history.replaceState(null, '', location.pathname); } catch (_) {}
  // 開いた時は写真を選ぶ画面（2026-12-10 ユーザー「開いた段階で写真ライブラリから選ぶ感じで」）。
  // ほかのアプリを見て戻った時（iOS が読み直す）のために、30分以内の続きだけは自動で出す。それより前は「前回の続きを開く」で
  const openRecent = async () => {
    const at = await sessPeek();
    if (!at) return false;
    if (Date.now() - at < 30 * 60 * 1000) return sessRestore();
    // ボタンを出している間は、空の画面の保存で前回の分を消さない
    sess.hold++; sess.resumeHold = true;
    const em = els.empty, again = document.createElement('button');
    again.type = 'button'; again.className = 'ghost resume';
    const d = new Date(at);
    again.textContent = `前回の続きを開く（${d.getMonth() + 1}/${d.getDate()} ${d.getHours()}:${String(d.getMinutes()).padStart(2, '0')}）`;
    again.addEventListener('click', async () => {
      again.disabled = true;
      try { if (await sessRestore()) { sessUnhold(); await processAll(); setStatus('前回の続きから開きました'); } else again.remove(); }
      catch (e) { console.error(e); again.remove(); }
    });
    const big = em && em.querySelector('.bigpick');
    if (big) big.after(again);
    return false;
  };
  (goNext ? sessClearDb().then(() => false) : openRecent()).then(async (ok) => {
    if (goNext) setStatus('次の下書きの写真を選んでください');
    sess.ready = true;
    if (ok) {
      await processAll();
      setStatus('前回の続きから開きました');
    } else render();
  }).catch((e) => { sess.ready = true; console.error('前回の続きを開けない', e); setStatus(''); render(); });
}

if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init); else init();
