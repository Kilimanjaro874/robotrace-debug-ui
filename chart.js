"use strict";
// 流れるグラフ（canvas に自前で描く）。外のライブラリは使わない。

class Chart {
  // series: [{name, color}]、window：横軸の長さ [s]
  constructor(canvas, series, opt = {}) {
    this.c = canvas;
    this.series = series;
    this.win = opt.window || 10;
    this.unit = opt.unit || "";
    this.fixed = opt.range || null;    // [min, max] を決めておくとき
    this.data = series.map(() => []);  // [{t, v}]
    this.t = 0;
  }
  push(t, values) {
    this.t = t;
    values.forEach((v, i) => { if (v != null) this.data[i].push({ t, v }); });
    for (const d of this.data) while (d.length && d[0].t < t - this.win - 1) d.shift();
  }
  draw() {
    const c = this.c, dpr = window.devicePixelRatio || 1;
    const w = c.clientWidth, h = c.clientHeight;
    if (!w) return;   // 隠れたタブの中（幅 0）。値は data にたまっていて、見えたときに描く
    if (c.width !== Math.round(w * dpr)) { c.width = Math.round(w * dpr); c.height = Math.round(h * dpr); }
    const g = c.getContext("2d");
    g.setTransform(dpr, 0, 0, dpr, 0, 0);
    g.clearRect(0, 0, w, h);
    let lo = Infinity, hi = -Infinity;
    if (this.fixed) { lo = this.fixed[0]; hi = this.fixed[1]; }
    else {
      for (const d of this.data) for (const p of d) { if (p.v < lo) lo = p.v; if (p.v > hi) hi = p.v; }
      if (!isFinite(lo)) { lo = -1; hi = 1; }
      if (hi - lo < 1e-6) { lo -= 0.5; hi += 0.5; }
      const pad = (hi - lo) * 0.1; lo -= pad; hi += pad;
    }
    const L = 38, B = 8, T = 8, R = 4;   // 上下 8 px：いちばん上・下の目盛りの数字が枠で切れないように
    const X = t => L + (w - L - R) * (1 - (this.t - t) / this.win);
    const Y = v => T + (h - T - B) * (1 - (v - lo) / (hi - lo));
    g.font = "11px sans-serif"; g.fillStyle = "#666"; g.strokeStyle = "#ddd"; g.lineWidth = 1;
    const step = niceStep((hi - lo) / 3);
    for (let v = Math.ceil(lo / step) * step; v <= hi; v += step) {
      g.beginPath(); g.moveTo(L, Y(v)); g.lineTo(w - R, Y(v)); g.stroke();
      g.fillText(fmtTick(v, step), 2, Y(v) + 4);
    }
    if (lo < 0 && hi > 0) { g.strokeStyle = "#999"; g.beginPath(); g.moveTo(L, Y(0)); g.lineTo(w - R, Y(0)); g.stroke(); }
    this.series.forEach((s, i) => {
      g.strokeStyle = s.color; g.lineWidth = 1.6; g.beginPath();
      let first = true;
      for (const p of this.data[i]) {
        if (p.t < this.t - this.win) continue;
        const x = X(p.t), y = Y(p.v);
        if (first) { g.moveTo(x, y); first = false; } else g.lineTo(x, y);
      }
      g.stroke();
    });
  }
}

function niceStep(raw) {
  const p = Math.pow(10, Math.floor(Math.log10(raw)));
  const m = raw / p;
  return (m < 1.5 ? 1 : m < 3.5 ? 2 : m < 7.5 ? 5 : 10) * p;
}
function fmtTick(v, step) { return step >= 1 ? v.toFixed(0) : v.toFixed(Math.min(3, Math.ceil(-Math.log10(step)))); }

// 16 個のセンサーの値（12 bit）の棒グラフ
function drawBars(canvas, values) {
  const dpr = window.devicePixelRatio || 1, w = canvas.clientWidth, h = canvas.clientHeight;
  if (!w) return;   // 隠れたタブの中。app.js がタブを替えたときに最後の値で描き直す
  if (canvas.width !== Math.round(w * dpr)) { canvas.width = Math.round(w * dpr); canvas.height = Math.round(h * dpr); }
  const g = canvas.getContext("2d");
  g.setTransform(dpr, 0, 0, dpr, 0, 0);
  g.clearRect(0, 0, w, h);
  const n = values.length, bw = w / n;
  g.font = "10px sans-serif";
  values.forEach((v, i) => {
    const bh = (h - 14) * v / 4095;
    g.fillStyle = "#3b82c4";
    g.fillRect(i * bw + 2, h - 12 - bh, bw - 4, bh);
    g.fillStyle = "#666";
    g.fillText(String(i), i * bw + bw / 2 - 3, h - 2);
  });
}
