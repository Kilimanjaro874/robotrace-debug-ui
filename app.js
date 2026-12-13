"use strict";
// 画面の本体。指令の決まりは ../protocol.md（版 0、仮）。
// 流れ：つなぐ → HELLO → HB を 0.2 秒ごと → T（ようす）を受けて表示 → 試験・ログ・パラメータは request() で 1 往復

const $ = id => document.getElementById(id);
const HB_MS = 200;        // HB を送る間隔
const SILENT_MS = 500;    // これだけ何も来なければ「切れた」と大きく出す（T が 20 Hz で来るので）
const ENC_PER_REV = 4096 * 4.5;   // 車輪 1 回転あたりのカウント（Simulator/sim/params.py。ログの速さの目安にだけ使う）
const TIRE_R = 0.016;

const S = {
  link: null, seq: 0, pending: new Map(), connected: false, lastRx: 0, hbTimer: null, watchTimer: null,
  name: "", armed: false, running: false, dump: null, logRows: null, logName: "log", simName: false,
  racing: false,   // ! MODE RACE を受けた。このあとの切断は異常ではない（機体が BLE の電源を切る）
};

// ---- 通信 ----
function sendRaw(text) { if (S.link) S.link.send(text); }
function nextSeq() { S.seq = (S.seq % 60000) + 1; return S.seq; }

// 1 往復。返事は {ok, text}。時間切れは ok=false
function request(cmd, timeout = 3000) {
  return new Promise(resolve => {
    const n = nextSeq();
    const t = setTimeout(() => { S.pending.delete(n); resolve({ ok: false, text: "返事が来ない" }); }, timeout);
    S.pending.set(n, { resolve, t });
    sendRaw(n + " " + cmd);
  });
}

function onLine(line) {
  S.lastRx = performance.now();
  const sp = line.indexOf(" ");
  const head = sp < 0 ? line : line.slice(0, sp);
  const rest = sp < 0 ? "" : line.slice(sp + 1);
  if (head === "T") return onT(rest.split(" "));
  if (head === "!") return onEvent(rest);
  if (head === "D") return onD(rest);
  if (head === "DEND") return onDend(rest);
  if (head === "S") return onSense(rest);
  if (/^\d+$/.test(head)) {
    const p = S.pending.get(+head);
    if (p) { clearTimeout(p.t); S.pending.delete(+head); p.resolve({ ok: rest.startsWith("OK"), text: rest }); }
  }
}

function onClose() {
  if (!S.connected) return;
  S.connected = false;
  clearInterval(S.hbTimer); clearInterval(S.watchTimer);
  $("connect").disabled = false; $("disconnect").disabled = true; $("race").disabled = true;
  if (S.racing) {   // 本番走行モードに入って機体が BLE を切った。予定どおりなので赤い画面は出さない
    setChip("本番走行モード", "run");
    $("connmsg").textContent = "本番走行モードに入って BLE が切れた（予定どおり）";
    $("connmsg").className = "msg ok";
  } else {
    setChip("未接続", "off");
    $("lost").hidden = false;
    $("connmsg").textContent = "つながりが切れた";
  }
  S.link = null;
}

async function connect() {
  const kind = document.querySelector("input[name=kind]:checked").value;
  $("connmsg").textContent = "つないでいる…"; $("connmsg").className = "msg";
  $("connect").disabled = true;
  const h = { onLine, onClose };
  try {
    S.link = kind === "ble" ? new BleLink(h) : new WsLink($("wsurl").value.trim(), h);
    await S.link.open();
  } catch (e) {
    $("connmsg").textContent = String(e.message || e);
    $("connect").disabled = false; S.link = null;
    return;
  }
  S.connected = true; S.lastRx = performance.now(); S.racing = false;
  $("race").closest(".race").classList.remove("done"); $("racemsg").textContent = "";
  $("lost").hidden = true;
  $("disconnect").disabled = false; $("race").disabled = false;
  const r = await request("HELLO");
  if (!r.ok) {
    $("connmsg").textContent = "HELLO に答えない：" + r.text;
    S.link.close(); return;
  }
  const f = r.text.split(" ");   // OK <名前> <版> <モード> <許可>
  S.name = f[1]; S.simName = (f[1] || "").startsWith("SIM");
  $("v-name").textContent = f[1];
  $("v-mode").textContent = f[3] + "（指令の版 " + f[2] + "）";
  setArm(f[4] === "1");
  $("simarm").hidden = !S.simName;
  $("armhint").textContent = S.simName
    ? "シミュレータでは、機体のボタンの代わりに「仮のボタン（許可）」を押す。許可は 1 回の試験で切れる。"
    : "動く試験は、機体のボタンで許可したときだけ始められる。許可は 1 回の試験で切れる。";
  $("connmsg").textContent = "つながった"; $("connmsg").className = "msg ok";
  clearInterval(S.hbTimer);
  S.hbTimer = setInterval(() => sendRaw(nextSeq() + " HB"), HB_MS);   // 0.5 秒届かないと機体はモーターを止める
  clearInterval(S.watchTimer);
  S.watchTimer = setInterval(() => {
    if (S.connected) $("lost").hidden = S.racing || performance.now() - S.lastRx < SILENT_MS;
  }, 100);
}

function disconnect() { if (S.link) S.link.close(); onClose(); $("lost").hidden = true; }

// 止める：1 回では BLE で落ちるかもしれないので、続けて 3 回送る
function stopNow() {
  for (let i = 0; i < 3; i++) sendRaw(nextSeq() + " STOP");
}

// ---- 表示 ----
function setChip(text, cls) { const c = $("chip"); c.textContent = text; c.className = "chip " + cls; }
function setArm(on) { S.armed = on; $("v-arm").textContent = on ? "あり（1 回の試験で切れる）" : "なし"; }

const charts = {
  v: new Chart($("ch-v"), [{ name: "左", color: "#2563eb" }, { name: "右", color: "#dc2626" }], { window: 10 }),
  g: new Chart($("ch-g"), [{ name: "gz", color: "#7c3aed" }], { window: 10 }),
  b: new Chart($("ch-b"), [{ name: "V", color: "#059669" }], { window: 10 }),
};
let t0ms = null;

function onT(f) {
  // T <ms> <左 m/s> <右 m/s> <gz rad/s> <電池 V> <状態> [<試験名> <進み %>]
  const ms = +f[0];
  if (t0ms === null) t0ms = ms;
  const t = (ms - t0ms) / 1000;
  charts.v.push(t, [+f[1], +f[2]]);
  charts.g.push(t, [+f[3]]);
  charts.b.push(t, [+f[4]]);
  $("v-bat").textContent = (+f[4]).toFixed(2) + " V";
  const st = f[5];
  $("v-state").textContent = { IDLE: "待機", ARMED: "許可済み", RUN: "試験中", FAULT: "異常" }[st] || st;
  setArm(st === "ARMED");
  S.running = st === "RUN";
  if (!S.racing) setChip(S.running ? "試験中" : "つながっている", S.running ? "run" : "on");
  const prog = f[7] != null ? +f[7] : 0;
  $("bar").style.width = (S.running ? prog : 0) + "%";
  $("bartext").textContent = S.running ? (f[6] + "  " + prog + " %") : "待機";
}

function onEvent(text) {
  const ev = $("events");
  ev.textContent = (new Date().toLocaleTimeString() + "  " + text + "\n" + ev.textContent).slice(0, 4000);
  const f = text.split(" ");
  if (f[0] === "ARMED") setArm(true);
  if (f[0] === "DISARMED") setArm(false);
  if (f[0] === "TEST" && f[1] === "START") { $("testmsg").textContent = f[2] + " を始めた"; $("testmsg").className = "msg ok"; }
  if (f[0] === "TEST" && f[1] === "END") {
    const good = f[3] === "DONE";
    $("testmsg").textContent = f[2] + " が終わった（" + endReason(f[3]) + "）";
    $("testmsg").className = good ? "msg ok" : "msg";
  }
  if (f[0] === "HBLOST") $("testmsg").textContent = "機体が HB の切れを見つけて止まった";
  if (f[0] === "MODE" && f[1] === "RACE") onRace();
}
function endReason(r) {
  return { DONE: "最後まで走った", STOP: "止めた", HBLOST: "HB が切れた", LIMIT: "上限で止まった", FAULT: "異常" }[r] || r;
}

function onSense(text) {
  const hex = text.split(" ")[1] || "";
  const vals = [];
  for (let i = 0; i + 3 <= hex.length; i += 3) vals.push(parseInt(hex.slice(i, i + 3), 16));
  drawBars($("sensebars"), vals);
  S.senseLast = vals;
}

// ---- 本番走行モード（protocol.md の MODE RACE）----
const RACE_CONFIRM = "本番走行モードに入ります。\n\n機体は BLE の電源を切り、この画面からは戻せません。電源を切っても本番走行モードのままです。\n"
  + "デバッグモードに戻すには、SW2（左）を押したまま電源を入れます。\n\n入りますか？";
async function raceMode() {
  if (!S.connected) return;
  if (!window.confirm(RACE_CONFIRM)) return;
  const m = $("racemsg");
  m.className = "msg"; m.textContent = "切り替えている…";
  const r = await request("MODE RACE");
  if (r.ok) { if (!S.racing) m.textContent = "受け付けた"; return; }
  m.textContent = r.text.startsWith("ERR BUSY") ? "試験中なので切り替えられない（試験が終わってから、または「止める」のあとで）" : errText(r.text);
}
function onRace() {
  S.racing = true;
  $("lost").hidden = true;
  $("race").disabled = true;
  $("race").closest(".race").classList.add("done");
  $("racemsg").className = "msg ok";
  $("racemsg").textContent = "本番走行モードに入った（もうすぐ BLE が切れる）。戻すには SW2 を押したまま電源を入れる"
    + (S.simName ? "。シミュレータは切れないので「切る」で終える" : "");
  setChip("本番走行モード", "run");
}

// ---- 試験 ----
async function startTest(kind) {
  let cmd;
  if (kind === "step") cmd = `TEST STEP ${$("step-side").value} ${$("step-duty").value.replace(/\s+/g, "")} ${$("step-ms").value}`;
  else if (kind === "spin") cmd = `TEST SPIN ${$("spin-n").value} ${$("spin-w").value}`;
  else if (kind === "sense") cmd = `TEST SENSE ${$("sense-s").value}`;
  else if (kind === "accel") cmd = `TEST ACCEL ${$("acc-a").value} ${$("acc-v").value}`;
  else cmd = `TEST LAP ${$("lap-v").value}`;
  if (!S.connected) { $("testmsg").textContent = "つながっていない"; return; }
  const r = await request(cmd);
  $("testmsg").className = r.ok ? "msg ok" : "msg";
  $("testmsg").textContent = r.ok ? "受け付けた" : errText(r.text);
}
const ERR_JA = {
  NOTARMED: "許可が無い（機体のボタンで許可する）", NOHB: "HB が届いていない", BUSY: "ほかの試験の最中", RANGE: "上限・範囲の外",
  BADARG: "引数の形が違う", BADCMD: "知らない指令", TOOLONG: "1 行が長すぎる", NOPARAM: "そんなパラメータは無い", READONLY: "書き換えられない",
};
function errText(t) {
  const f = t.split(" ");
  return f[0] === "ERR" ? `断られた：${ERR_JA[f[1]] || f[1]}${f[2] ? "（" + f.slice(2).join(" ") + "）" : ""}` : t;
}

// ---- ログ ----
const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xEDB88320 ^ (c >>> 1) : c >>> 1; t[n] = c >>> 0; }
  return t;
})();
function crc32(bytes) {
  let c = 0xFFFFFFFF;
  for (let i = 0; i < bytes.length; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xFF] ^ (c >>> 8);
  return (c ^ 0xFFFFFFFF) >>> 0;
}
function b64bytes(s) { const b = atob(s), a = new Uint8Array(b.length); for (let i = 0; i < b.length; i++) a[i] = b.charCodeAt(i); return a; }

// 1 行 25 バイト、リトルエンディアン（protocol.md の「ログの形」）。LSB は倍率
const LOG_COLS = [
  ["t_ms", 1], ["enc_l_cnt_per_ms", 1], ["enc_r_cnt_per_ms", 1], ["gyro_z_rad_s", 1e-3], ["acc_x_m_s2", 1e-2], ["acc_y_m_s2", 1e-2],
  ["duty_l_pct", 0.1], ["duty_r_pct", 0.1], ["v_cmd_m_s", 1e-3], ["line_pos_mm", 1e-2], ["marks", null],
  ["s_m", 2e-3], ["ey_mm", 1e-2], ["epsi_rad", 1e-4],
];
// 区間の表 "0:50,500:1000,…"（何行目から何 Hz か）→ [[行, Hz], …]
function parseSegs(text) {
  return (text || "0:1000").split(",").map(x => x.split(":").map(Number));
}
// 1 行目の時刻は 0。行ごとに 1000/Hz ms ずつ進める（区間の表で Hz が変わる）
function decodeLog(bytes, segs) {
  const n = Math.floor(bytes.length / 25), dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength), rows = [];
  let si = 0, t = 0;
  for (let i = 0; i < n; i++) {
    while (si + 1 < segs.length && segs[si + 1][0] <= i) si++;
    const o = i * 25, r = [t];
    t += 1000 / segs[si][1];
    for (let k = 0; k < 9; k++) r.push(dv.getInt16(o + 2 * k, true));
    r.push(dv.getUint8(o + 18));
    for (let k = 0; k < 3; k++) r.push(dv.getInt16(o + 19 + 2 * k, true));
    rows.push(r);
  }
  return rows;
}
function scaled(v, c) { const s = LOG_COLS[c][1]; return s == null ? v : +(v * s).toFixed(5); }

async function logInfo() {
  const r = await request("LOG INFO");
  const f = r.text.split(" ");   // OK <行数> <試験名> <形式> <区間表>
  $("logmsg").className = r.ok ? "msg ok" : "msg";
  $("logmsg").textContent = r.ok ? `機体のログ：${f[1]} 行、試験 ${f[2]}、形式 ${f[3]}、区間 ${f[4]}` : errText(r.text);
  if (r.ok) S.logName = f[2];
}

async function logDump() {
  if (!S.connected) return;
  $("logsave").disabled = true; $("ch-log").hidden = true;
  S.dump = { chunks: new Map(), expect: 0, got: 0 };
  $("logmsg").className = "msg"; $("logmsg").textContent = "受け取っている…";
  const r = await request("LOG DUMP", 5000);
  if (!r.ok) { $("logmsg").textContent = errText(r.text); S.dump = null; return; }
  // 記録が 0 行だと、返事と DEND が 1 つの塊で届き、ここより先に onDend が済んで S.dump が消えている（2026-12-13 に見つけた）
  if (!S.dump) return;
  const f = r.text.split(" ");   // OK <行数> <バイト数> <区間表>
  S.dump.segs = parseSegs(f[3]);
  S.dump.expect = +f[2];
  S.dump.rows = +f[1];
  $("dumptext").textContent = "0 / " + f[2] + " バイト";
  // DEND が来ないまま止まったときのために見張る
  clearTimeout(S.dump.timer);
  S.dump.timer = setTimeout(() => { if (S.dump) { $("logmsg").textContent = "途中で止まった（DEND が来ない）"; S.dump = null; } }, 15000 + S.dump.rows * 2);
}
function onD(text) {
  if (!S.dump) return;
  const [seq, b64] = text.split(" ");
  const b = b64bytes(b64);
  if (!S.dump.chunks.has(+seq)) { S.dump.chunks.set(+seq, b); S.dump.got += b.length; }
  if (S.dump.expect) {
    const pc = Math.min(100, 100 * S.dump.got / S.dump.expect);
    $("dumpbar").style.width = pc + "%";
    $("dumptext").textContent = S.dump.got + " / " + S.dump.expect + " バイト";
  }
}
function onDend(text) {
  const d = S.dump;
  if (!d) return;
  clearTimeout(d.timer);
  S.dump = null;
  const [crcHex, nRows] = text.split(" ");
  const keys = [...d.chunks.keys()].sort((a, b) => a - b);
  let missing = 0;
  keys.forEach((k, i) => { if (k !== i) missing++; });
  const total = keys.reduce((s, k) => s + d.chunks.get(k).length, 0);
  const all = new Uint8Array(total);
  let o = 0;
  for (const k of keys) { all.set(d.chunks.get(k), o); o += d.chunks.get(k).length; }
  const crc = crc32(all).toString(16).toUpperCase().padStart(8, "0");
  const ok = crc === crcHex.toUpperCase() && !missing && total === 25 * +nRows;
  const msg = $("logmsg");
  msg.className = ok ? "msg ok" : "msg";
  if (!ok) {
    msg.textContent = `CRC が合わない（機体 ${crcHex}、受け取り ${crc}、行の抜け ${missing}）。保存しない。もう一度受け取る`;
    $("logsave").disabled = true; return;
  }
  S.logRows = decodeLog(all, d.segs || parseSegs(""));
  msg.textContent = `受け取った：${S.logRows.length} 行（${(S.logRows.length ? S.logRows[S.logRows.length - 1][0] / 1000 : 0).toFixed(1)} 秒）、CRC32 ${crc} が合った`;
  $("logsave").disabled = S.logRows.length === 0;
  drawLogChart();
}
function drawLogChart() {
  const cv = $("ch-log"), rows = S.logRows;
  if (!rows.length) return;
  cv.hidden = false;
  const k = 1000 / ENC_PER_REV * 2 * Math.PI * TIRE_R;   // カウント/ms → m/s（目安）
  const c = new Chart(cv, [{ name: "v", color: "#2563eb" }, { name: "gz", color: "#7c3aed" }], { window: 1 });
  const step = Math.max(1, Math.floor(rows.length / 800));
  for (let i = 0; i < rows.length; i += step) c.push(rows[i][0] / 1000, [(rows[i][1] + rows[i][2]) / 2 * k, rows[i][3] * 1e-3]);
  c.t = rows[rows.length - 1][0] / 1000; c.win = c.t || 1;
  c.draw();
}
function saveCsv() {
  if (!S.logRows) return;
  const head = LOG_COLS.map(c => c[0]).join(",");
  const lines = S.logRows.map(r => r.map((v, i) => i === 0 ? +v.toFixed(3) : scaled(v, i)).join(","));
  const blob = new Blob(["﻿" + head + "\n" + lines.join("\n") + "\n"], { type: "text/csv" });
  const a = document.createElement("a");
  const d = new Date(), p = n => String(n).padStart(2, "0");
  a.href = URL.createObjectURL(blob);
  a.download = `${S.logName}_${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}_${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}.csv`;
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 5000);
}

// ---- パラメータ ----
async function pcmd(cmd) {
  if (!S.connected) return;
  const r = await request(cmd);
  $("pmsg").className = r.ok ? "msg ok" : "msg";
  $("pmsg").textContent = r.ok ? r.text.replace(/^OK /, "") : errText(r.text);
  return r;
}

// ---- 起動 ----
// https の置き場所（GitHub Pages）から開いたときは、シミュレータはそこに居ないので、実機（BLE）を先に選んでおく
const HOSTED = location.protocol === "https:" && !/^(localhost|127\.0\.0\.1)$/.test(location.hostname);
$("wsurl").value = location.protocol === "http:" ? `ws://${location.host}/ws` : "ws://localhost:8765/ws";
if (HOSTED) { document.querySelector("input[name=kind][value=ble]").checked = true; $("wsrow").hidden = true; }
document.querySelectorAll("input[name=kind]").forEach(el => el.addEventListener("change", () => {
  $("wsrow").hidden = document.querySelector("input[name=kind]:checked").value !== "sim";
}));
$("connect").onclick = connect;
$("disconnect").onclick = disconnect;
$("stop").addEventListener("pointerdown", e => { e.preventDefault(); stopNow(); });
$("simarm").onclick = () => request("SIM ARM");
$("race").onclick = raceMode;
// 正本の「状態：…」（たたき台（仮）など）を、閉じたままでも見えるよう見出しに出す。写しは tools/sync_button_guide.py が作る
{ const st = [...$("guide").querySelectorAll("strong")].find(e => e.textContent.startsWith("状態："));
  $("guidestate").textContent = st ? st.textContent.replace("状態：", "") : ""; }
document.querySelectorAll("button[data-test]").forEach(b => b.onclick = () => startTest(b.dataset.test));
$("loginfo").onclick = logInfo;
$("logdump").onclick = logDump;
$("logsave").onclick = saveCsv;
$("plist").onclick = async () => {
  const r = await pcmd("PARAM LIST");
  if (r && r.ok) { const names = r.text.split(" ")[1].split(","); $("pname").value = names.find(n => n.startsWith("spin")) || names[0]; }
};
$("pget").onclick = async () => {
  const r = await pcmd("PARAM GET " + $("pname").value.trim());
  if (r && r.ok) $("pval").value = r.text.split(" ")[2];
};
$("pset").onclick = () => pcmd(`PARAM SET ${$("pname").value.trim()} ${$("pval").value.trim()}`);
window.addEventListener("keydown", e => { if (e.key === "Escape") stopNow(); });

(function loop() {
  for (const c of Object.values(charts)) c.draw();
  requestAnimationFrame(loop);
})();

// ?auto=sim と付けて開くと、ホーム画面から開いてすぐつなぐ（BLE は利用者の操作が要るので sim だけ）
if (/[?&]auto=sim/.test(location.search)) connect();

// 画面のファイルを端末にしまう（sw.js）。ホーム画面から、ネットの無い所でも開ける。https か localhost のときだけ動く
if ("serviceWorker" in navigator && window.isSecureContext) {
  navigator.serviceWorker.register("sw.js").catch(e => { $("appver").textContent = "オフライン用の登録に失敗：" + e.message; });
  // しまってある箱の名前（rt-debug-v<版>）を出す。版は sw.js の VERSION
  const showVer = () => caches.keys().then(k => {
    const v = k.filter(x => x.startsWith("rt-debug-")).sort().pop();
    $("appver").textContent = v ? `オフライン用にしまってある（${v.replace("rt-debug-", "")}）` : "オフライン用はまだしまっていない";
  });
  navigator.serviceWorker.ready.then(showVer);
} else {
  $("appver").textContent = "オフライン用は使えない（https か localhost で開く）";
}
