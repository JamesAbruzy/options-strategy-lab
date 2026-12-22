// Chart specs for the Strategy Lab: pure functions that turn numbers into a list of SVG elements
// ({ tag, attrs, text }). The page draws them with createElementNS + textContent (lab-app.js), the HTML report
// writes them as escaped markup (lab-report.js), so both show the same charts. Colours come from CSS classes.

const W = 760;

export function niceTicks(lo, hi, count = 5) {
  if (!(hi > lo)) { const pad = Math.abs(lo) * 0.1 || 1; lo -= pad; hi += pad; }
  const raw = (hi - lo) / count;
  const p = 10 ** Math.floor(Math.log10(raw));
  const step = [1, 2, 2.5, 5, 10].map((m) => m * p).find((s) => s >= raw) ?? 10 * p;
  const out = [];
  for (let v = Math.ceil(lo / step) * step; v <= hi + step * 1e-9; v += step) out.push(Math.round(v / step) * step);
  return out;
}

export function compactUsd(x) {
  const a = Math.abs(x);
  const s = a >= 1e9 ? `${+(a / 1e9).toFixed(2)}B` : a >= 1e6 ? `${+(a / 1e6).toFixed(2)}M` : a >= 1e3 ? `${+(a / 1e3).toFixed(1)}k` : `${+a.toFixed(0)}`;
  return `${x < 0 ? "−" : ""}$${s}`;
}

function frame(h, pad) {
  return { w: W, h, x0: pad.l, x1: W - pad.r, y0: pad.t, y1: h - pad.b };
}

function yAxis(els, f, ticks, y, label) {
  for (const v of ticks) {
    const yy = y(v);
    els.push({ tag: "line", attrs: { x1: f.x0, x2: f.x1, y1: yy, y2: yy, class: v === 0 ? "c-zero" : "c-grid" } });
    els.push({ tag: "text", attrs: { x: f.x0 - 6, y: yy + 4, "text-anchor": "end", class: "c-tick" }, text: label(v) });
  }
}

function xDateLabels(els, f, t0, t1, x) {
  if (t1 - t0 < 62 * 86400000) {
    // Days or hours (the paper trade): a tick a day (MM-DD), or every 6 hours under two days (HH:00, MM-DD at midnight).
    const stepMs = t1 - t0 < 2 * 86400000 ? 6 * 3600000 : 86400000;
    const ticks = [];
    for (let t = Math.ceil(t0 / stepMs) * stepMs; t <= t1 && ticks.length < 400; t += stepMs) ticks.push(t);
    const every = Math.max(1, Math.ceil(ticks.length / 8));
    ticks.forEach((t, i) => {
      if (i % every) return;
      const iso = new Date(t).toISOString();
      const label = stepMs < 86400000 && iso.slice(11, 13) !== "00" ? `${iso.slice(11, 13)}:00` : iso.slice(5, 10);
      els.push({ tag: "text", attrs: { x: x(t), y: f.y1 + 16, "text-anchor": "middle", class: "c-tick" }, text: label });
    });
    return;
  }
  const years = t1 - t0 > 500 * 86400000;
  const ticks = [];
  const d = new Date(t0);
  let y = d.getUTCFullYear();
  let m = years ? 0 : d.getUTCMonth();
  for (let guard = 0; guard < 400; guard++) {
    const t = Date.UTC(y, m, 1);
    if (t > t1) break;
    if (t >= t0) ticks.push(t);
    if (years) y++; else if (++m > 11) { m = 0; y++; }
  }
  const step = Math.max(1, Math.ceil(ticks.length / 8));
  ticks.forEach((t, i) => {
    if (i % step) return;
    const label = years ? String(new Date(t).getUTCFullYear()) : new Date(t).toISOString().slice(0, 7);
    els.push({ tag: "text", attrs: { x: x(t), y: f.y1 + 16, "text-anchor": "middle", class: "c-tick" }, text: label });
  });
}

function pathOf(points, x, y) {
  return points.map((p, i) => `${i ? "L" : "M"}${x(p.t).toFixed(1)},${y(p.v).toFixed(1)}`).join("");
}

// Equity over time, with an optional comparison line (buy and hold). points: [{ t, v }].
export function lineChart({ series, height = 260, yLabel = compactUsd, aria = "Equity over time" }) {
  const pad = { l: 62, r: 14, t: 12, b: 26 };
  const f = frame(height, pad);
  const all = series.flatMap((s) => s.points);
  const els = [];
  if (all.length < 2) return { width: W, height, aria, els };
  const t0 = Math.min(...all.map((p) => p.t));
  const t1 = Math.max(...all.map((p) => p.t));
  const vs = all.map((p) => p.v);
  const ticks = niceTicks(Math.min(...vs), Math.max(...vs));
  const lo = Math.min(ticks[0], Math.min(...vs));
  const hi = Math.max(ticks.at(-1), Math.max(...vs));
  const x = (t) => f.x0 + ((t - t0) / (t1 - t0 || 1)) * (f.x1 - f.x0);
  const y = (v) => f.y1 - ((v - lo) / (hi - lo || 1)) * (f.y1 - f.y0);
  yAxis(els, f, ticks, y, yLabel);
  xDateLabels(els, f, t0, t1, x);
  for (const s of series) els.push({ tag: "path", attrs: { d: pathOf(s.points, x, y), class: `c-line ${s.cls}`, fill: "none" } });
  return { width: W, height, aria, els };
}

// Monte Carlo fan: p5–p95 and p25–p75 bands and the median. fan: [{ t, p5, p25, p50, p75, p95 }].
export function fanChart({ fan, height = 260, base = null, aria = "Range of simulated equity" }) {
  const pad = { l: 62, r: 14, t: 12, b: 26 };
  const f = frame(height, pad);
  const els = [];
  if (fan.length < 2) return { width: W, height, aria, els };
  const t0 = fan[0].t;
  const t1 = fan.at(-1).t;
  const vs = fan.flatMap((r) => [r.p5, r.p95]).concat(base != null ? [base] : []);
  const ticks = niceTicks(Math.min(...vs), Math.max(...vs));
  const lo = Math.min(ticks[0], Math.min(...vs));
  const hi = Math.max(ticks.at(-1), Math.max(...vs));
  const x = (t) => f.x0 + ((t - t0) / (t1 - t0 || 1)) * (f.x1 - f.x0);
  const y = (v) => f.y1 - ((v - lo) / (hi - lo || 1)) * (f.y1 - f.y0);
  yAxis(els, f, ticks, y, compactUsd);
  xDateLabels(els, f, t0, t1, x);
  const band = (a, b, cls) => {
    const up = fan.map((r) => `${x(r.t).toFixed(1)},${y(r[b]).toFixed(1)}`);
    const down = [...fan].reverse().map((r) => `${x(r.t).toFixed(1)},${y(r[a]).toFixed(1)}`);
    els.push({ tag: "path", attrs: { d: `M${up.join("L")}L${down.join("L")}Z`, class: cls } });
  };
  band("p5", "p95", "c-band-outer");
  band("p25", "p75", "c-band-inner");
  if (base != null) els.push({ tag: "line", attrs: { x1: f.x0, x2: f.x1, y1: y(base), y2: y(base), class: "c-base" } });
  els.push({ tag: "path", attrs: { d: pathOf(fan.map((r) => ({ t: r.t, v: r.p50 })), x, y), class: "c-line c-main", fill: "none" } });
  return { width: W, height, aria, els };
}

// Bars per month (income), optional whiskers lo–hi. rows: [{ label, v, lo?, hi?, muted? }].
export function barChart({ rows, height = 220, aria = "Income per month", yLabel = compactUsd }) {
  const pad = { l: 62, r: 14, t: 12, b: 26 };
  const f = frame(height, pad);
  const els = [];
  if (!rows.length) return { width: W, height, aria, els };
  const vs = rows.flatMap((r) => [r.v, r.lo ?? r.v, r.hi ?? r.v, 0]);
  const ticks = niceTicks(Math.min(...vs), Math.max(...vs));
  const lo = Math.min(ticks[0], Math.min(...vs));
  const hi = Math.max(ticks.at(-1), Math.max(...vs));
  const y = (v) => f.y1 - ((v - lo) / (hi - lo || 1)) * (f.y1 - f.y0);
  yAxis(els, f, ticks, y, yLabel);
  const bw = (f.x1 - f.x0) / rows.length;
  const every = Math.max(1, Math.ceil(rows.length / 12));
  rows.forEach((r, i) => {
    const xm = f.x0 + bw * (i + 0.5);
    const top = y(Math.max(r.v, 0));
    const bot = y(Math.min(r.v, 0));
    els.push({ tag: "rect", attrs: { x: xm - Math.max(bw * 0.36, 0.6), y: top, width: Math.max(bw * 0.72, 1.2), height: Math.max(bot - top, 0.5),
      class: `${r.v < 0 ? "c-neg" : "c-pos"}${r.muted ? " c-muted" : ""}` }, title: `${r.label}: ${yLabel(r.v)}` });
    if (r.lo != null && r.hi != null) {
      els.push({ tag: "line", attrs: { x1: xm, x2: xm, y1: y(r.lo), y2: y(r.hi), class: "c-whisker" } });
    }
    if (i % every === 0) els.push({ tag: "text", attrs: { x: xm, y: f.y1 + 16, "text-anchor": "middle", class: "c-tick" }, text: r.label });
  });
  return { width: W, height, aria, els };
}

// Keep at most n points (every k-th, always the last).
export function thin(points, n = 400) {
  if (points.length <= n) return points;
  const k = Math.ceil(points.length / n);
  const out = points.filter((_, i) => i % k === 0);
  if (out.at(-1) !== points.at(-1)) out.push(points.at(-1));
  return out;
}
