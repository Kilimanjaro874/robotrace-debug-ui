"use strict";
// 走行の位置（P 行）と地図（MAP DUMP、形 M7）を 1 枚の canvas に重ねて描く。外のライブラリは使わない。
// 座標は ../protocol.md の P 行・6 節と同じ：原点はスタートマーカー、x はそこでの機体の前、y は左、向きは左回りが正。
// 画面では x を右、y を上にする（左カーブが画面でも左回りに見える）。

const MAP_MAGIC = 0x52544D37;   // "RTM7"
const MAP_BYTES = 8516;         // rt::CourseMap の大きさ（protocol.md 6 節の表）

// rt::CourseMap（リトルエンディアン）を読み、形を (0,0,0) から θ += κ·ds、x += cosθ·ds、y += sinθ·ds で積む
function decodeMap(bytes) {
  if (bytes.length < MAP_BYTES) return null;
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (dv.getUint32(0, true) !== MAP_MAGIC) return null;
  const nseg = Math.max(0, Math.min(dv.getInt32(4, true), 128));
  const segs = [];
  for (let i = 0; i < nseg; i++) segs.push([dv.getFloat32(8 + 8 * i, true), dv.getFloat32(12 + 8 * i, true)]);
  const ds = dv.getFloat32(1032, true);
  const n = Math.max(0, Math.min(dv.getInt32(1036, true), 2400));
  const pts = [[0, 0]];
  let x = 0, y = 0, th = 0;
  for (let i = 0; i < n; i++) {
    th += dv.getInt8(1040 + i) / 10 * ds;   // κ × 10 [1/m]
    x += Math.cos(th) * ds; y += Math.sin(th) * ds;
    pts.push([x, y]);
  }
  // マーカー（区間の境目）：区間の長さを足した s の点
  const marks = [];
  let s = 0;
  for (const sg of segs) {
    s += sg[0];
    const k = Math.round(s / ds);
    if (k >= 0 && k < pts.length) marks.push(pts[k]);
  }
  return {
    nseg, ds, n, pts, marks, length: n * ds, endTheta: th,
    hasPath: dv.getInt32(3440, true) === 1, hasLine: dv.getInt32(6104, true) === 1,
    stage: dv.getInt32(8508, true), stageMax: dv.getInt32(8512, true),
  };
}

class CourseView {
  constructor(canvas) {
    this.c = canvas;
    this.map = null;
    this.trail = [];       // [{x, y, lost}]（m）
    this.pose = null;      // {x, y, th}
    this.dirty = true;
  }
  setMap(m) { this.map = m; this.dirty = true; }
  clearTrail() { this.trail = []; this.pose = null; this.dirty = true; }
  add(x, y, th, lost) { this.trail.push({ x, y, lost }); this.pose = { x, y, th }; this.dirty = true; }

  // 地図・跡・機体の全部が入る範囲 [m]。何も無いときは原点のまわり 1 × 0.3 m
  bounds() {
    let x0 = Infinity, x1 = -Infinity, y0 = Infinity, y1 = -Infinity;
    const take = (x, y) => { if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y; };
    take(0, 0);
    if (this.map) for (const p of this.map.pts) take(p[0], p[1]);
    for (const p of this.trail) take(p.x, p.y);
    // 縦・横とも 0.3 m より狭くしない（走り出しの直線で縮尺が大きくなりすぎないように）。長いほうは 1 m 以上。
    // 縦横を両方 1 m にすると、家の試験コース test3（約 1.2 × 0.45 m）で上下が空く
    const widen = (a, b, d) => { const m = (a + b) / 2; return b - a < d ? [m - d / 2, m + d / 2] : [a, b]; };
    [x0, x1] = widen(x0, x1, 0.3); [y0, y1] = widen(y0, y1, 0.3);
    if (Math.max(x1 - x0, y1 - y0) < 1) [x0, x1] = widen(x0, x1, 1);
    return [x0, x1, y0, y1];
  }

  draw() {
    const c = this.c, dpr = window.devicePixelRatio || 1;
    const w = c.clientWidth;
    if (!w) return;
    const [x0, x1, y0, y1] = this.bounds();
    // 高さはコースの縦横比に合わせる（横長のコースで上下が空かないように）。低すぎ・高すぎは画面の高さで抑える
    const want = Math.round(Math.max(180, Math.min(w * (y1 - y0) / (x1 - x0) + 32, window.innerHeight * 0.7, w * 1.2)));
    if (Math.abs(c.clientHeight - want) > 2) { c.style.height = want + "px"; this.dirty = true; }
    const h = c.clientHeight;
    const resized = c.width !== Math.round(w * dpr) || c.height !== Math.round(h * dpr);
    if (!resized && !this.dirty) return;   // 20 Hz の P が来たときと大きさが変わったときだけ描く
    this.dirty = false;
    if (resized) { c.width = Math.round(w * dpr); c.height = Math.round(h * dpr); }
    const g = c.getContext("2d");
    g.setTransform(dpr, 0, 0, dpr, 0, 0);
    g.clearRect(0, 0, w, h);

    const PAD = 16;
    const k = Math.min((w - 2 * PAD) / (x1 - x0), (h - 2 * PAD) / (y1 - y0));   // [px/m]、縦横の縮尺は同じ
    const cx = (x0 + x1) / 2, cy = (y0 + y1) / 2;
    const X = x => w / 2 + (x - cx) * k;
    const Y = y => h / 2 - (y - cy) * k;

    // 方眼（0.5 m・1 m など）と縮尺の目安
    const step = niceStep(80 / k);
    g.strokeStyle = "#e3e8ee"; g.lineWidth = 1;
    for (let v = Math.ceil((cx - w / 2 / k) / step) * step; X(v) <= w; v += step) { g.beginPath(); g.moveTo(X(v), 0); g.lineTo(X(v), h); g.stroke(); }
    for (let v = Math.ceil((cy - h / 2 / k) / step) * step; Y(v) >= 0; v += step) { g.beginPath(); g.moveTo(0, Y(v)); g.lineTo(w, Y(v)); g.stroke(); }
    g.font = "12px sans-serif"; g.fillStyle = "#5a6778";
    g.fillText("方眼 " + (step >= 1 ? step.toFixed(0) : step.toFixed(step >= 0.1 ? 1 : 2)) + " m", 6, h - 6);

    // 地図の形（探索で機体が通った道）：太い灰色
    if (this.map) {
      g.strokeStyle = "#b8c2ce"; g.lineWidth = 7; g.lineJoin = g.lineCap = "round";
      g.beginPath();
      this.map.pts.forEach((p, i) => (i ? g.lineTo(X(p[0]), Y(p[1])) : g.moveTo(X(p[0]), Y(p[1]))));
      g.stroke();
      g.fillStyle = "#e08a00";
      for (const p of this.map.marks) { g.beginPath(); g.arc(X(p[0]), Y(p[1]), 4, 0, 2 * Math.PI); g.fill(); }
    }
    // スタートマーカー（原点）：緑の短い横線と、前（x）を指す印
    g.strokeStyle = "#1a9850"; g.lineWidth = 3; g.lineCap = "butt";
    g.beginPath(); g.moveTo(X(0), Y(0) - 10); g.lineTo(X(0), Y(0) + 10); g.stroke();

    // 走った跡（P 行）：青。見失った所は赤い点
    if (this.trail.length) {
      g.strokeStyle = "#2563eb"; g.lineWidth = 2; g.lineJoin = "round";
      g.beginPath();
      this.trail.forEach((p, i) => (i ? g.lineTo(X(p.x), Y(p.y)) : g.moveTo(X(p.x), Y(p.y))));
      g.stroke();
      g.fillStyle = "#dc2626";
      for (const p of this.trail) if (p.lost) { g.beginPath(); g.arc(X(p.x), Y(p.y), 3.5, 0, 2 * Math.PI); g.fill(); }
    }
    // いまの機体：向きを指す三角
    if (this.pose) {
      const { x, y, th } = this.pose, px = X(x), py = Y(y), s = 11;
      const a = -th;   // 画面は y が下向きなので角度の符号が逆
      g.fillStyle = "#d62828"; g.strokeStyle = "#fff"; g.lineWidth = 1.5;
      g.beginPath();
      g.moveTo(px + s * Math.cos(a), py + s * Math.sin(a));
      g.lineTo(px + s * 0.6 * Math.cos(a + 2.5), py + s * 0.6 * Math.sin(a + 2.5));
      g.lineTo(px + s * 0.6 * Math.cos(a - 2.5), py + s * 0.6 * Math.sin(a - 2.5));
      g.closePath(); g.fill(); g.stroke();
    }
  }
}
