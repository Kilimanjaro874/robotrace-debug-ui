"use strict";
// 画面の本体。指令の決まりは ../protocol.md（版 1、仮。版 0 の D 行［検査の数なし］も読む）。
// 流れ：つなぐ → HELLO → HB を 0.2 秒ごと → T（ようす）を受けて表示 → 試験・ログ・パラメータは request() で 1 往復

const $ = id => document.getElementById(id);
const HB_MS = 200;        // HB を送る間隔
const SILENT_MS = 500;    // これだけ何も来なければ「切れた」と大きく出す（T が 20 Hz で来るので）
const ENC_PER_REV = 4096 * 4.5;   // 車輪 1 回転あたりのカウント（Simulator/sim/params.py。ログの速さの目安にだけ使う）
const TIRE_R = 0.01575;   // [m] 外径 31.5 mm（シリコンシートに張り替えたあとの実測、2026-12-14）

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
  if (head === "P") return onP(rest.split(" "));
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
  S.proto = +f[2] || 0;   // 指令の版。1 以上なら D 行は検査の数つき（4 欄）だけを受ける
  $("v-name").textContent = f[1];
  $("v-mode").textContent = f[3] + "（指令の版 " + f[2] + "）";
  setArm(f[4] === "1");
  $("simarm").hidden = !S.simName;
  $("armhint").textContent = S.simName
    ? "シミュレータでは、機体のボタンの代わりに「仮のボタン（許可）」を押す。許可は 1 回の試験で切れる。"
    : "動く試験は、機体の SW2 と SW3 を同時に短く押して離して許可する（仮）。許可は 1 回の試験で切れ、30 秒でも切れる。";
  // 実機（第 3 段）は SPIN・ACCEL がまだ無い（protocol.md 3 節の「実機での違い」）ので、押せないボタンを出さない
  $("t-spin").hidden = $("t-accel").hidden = !S.simName;
  $("realhint").hidden = S.simName;
  $("laphint").textContent = S.simName
    ? "シミュレータは test3 を DLL の既定の速さ（1.0 m/s）で 1 周する（指令の速さは範囲の検査だけ）。走ると「走行」タブの「走行（位置と地図）」に位置が出る。"
    : "実機は機体の走行モードが探索のときだけ（SW2 で合わせる。違うと断られる）。速さは 0.2〜2.0 m/s。走ると「走行」タブの「走行（位置と地図）」に位置が出る。";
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
  // 実機でボタンから始めた走行（試験でない）は「RUN RUN 0」（protocol.md 3 節の「実機での違い」）。進みは無い
  const btnRun = st === "RUN" && f[6] === "RUN";
  // FAULT の後ろは止まった理由（実機の第 6 段から。SLIP・NOSTART・LOST・ABORT、無ければ -）
  $("v-state").textContent = btnRun ? "走行中（ボタンで始めた）"
    : st === "FAULT" && FAULT_JA[f[6]] ? "異常（" + FAULT_JA[f[6]] + "）"
    : ({ IDLE: "待機", ARMED: "許可済み", RUN: "試験中", FAULT: "異常" }[st] || st);
  setArm(st === "ARMED");
  S.running = st === "RUN";
  if (!S.racing) setChip(btnRun ? "走行中" : S.running ? "試験中" : "つながっている", S.running ? "run" : "on");
  const prog = f[7] != null ? +f[7] : 0;
  $("bar").style.width = (S.running && !btnRun ? prog : 0) + "%";
  $("bartext").textContent = btnRun ? "走行中（ボタンで始めた。ログを取っている）" : S.running ? (f[6] + "  " + prog + " %") : "待機";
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
  if (f[0] === "FAULT") { $("testmsg").textContent = "機体が安全の止めで止まった（" + (FAULT_JA[f[1]] || f[1]) + "）"; $("testmsg").className = "msg"; }
  if (f[0] === "MODE" && f[1] === "RACE") onRace();
}
// 止まった理由（T 行の FAULT の後ろ・! FAULT の出来事。protocol.md 2・4 節、第 6 段）
const FAULT_JA = { SLIP: "滑り：エンコーダーとジャイロが合わない", NOSTART: "スタートマーカーを読めないまま進みすぎた", LOST: "ラインを見失った", ABORT: "非常停止" };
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

// ---- 走っている間の位置（P 行、protocol.md 2 節）----
// P <ms> <x mm> <y mm> <向き mrad> <速さ mm/s> <状態> <距離 mm> <ライン 0.1mm> <見失い> <電池 V>
const course = new CourseView($("course"));
const P_STATE = { WAIT: "待機", ARM: "構え（ジャイロのゼロ点）", APPROACH: "スタートまで", RUN: "走行", STOPPING: "減速",
  FINISHED: "走り終え", FAULT: "異常" };
const P_IDLE = new Set(["WAIT", "FINISHED", "FAULT"]);   // この状態では P は来ない（止まった直後の 1 回を除く）
let lastP = null;
function onP(f) {
  if (f.length < 9) return;
  const ms = +f[0], x = +f[1], y = +f[2], th = +f[3], v = +f[4], st = f[5], dist = +f[6], line = +f[7], lost = f[8] === "1";
  // 跡を消す時：新しい走り出し（前の P が止まった状態か、1 秒より空いた）と、スタートマーカーで原点と距離が 0 に戻ったとき。
  // スタートマーカーまでの跡は走り出した所が原点で、地図と座標が違うので残さない
  const newRun = !lastP || (P_IDLE.has(lastP.st) && !P_IDLE.has(st)) || ms - lastP.ms > 1000;
  const reset = lastP && !newRun && (dist < lastP.dist - 50 || (lastP.st === "APPROACH" && st === "RUN"));
  if (newRun || reset) course.clearTrail();
  course.add(x / 1000, y / 1000, th / 1000, lost);
  lastP = { ms, st, dist };
  $("p-state").textContent = P_STATE[st] || st;
  $("p-state").className = st === "FAULT" ? "bad" : "";
  $("p-v").textContent = (v / 1000).toFixed(2) + " m/s";
  $("p-s").textContent = (dist / 1000).toFixed(2) + " m";
  $("p-line").textContent = lost ? "見失い" : (line / 10).toFixed(1) + " mm";
  $("p-line").className = lost ? "bad" : "";
  $("p-xy").textContent = x + ", " + y + " mm";
  $("p-th").textContent = (th / 1000 * 180 / Math.PI).toFixed(0) + "°";
  if (f[9] != null) $("p-bat").textContent = (+f[9]).toFixed(2) + " V";
  $("p-ms").textContent = (ms / 1000).toFixed(1) + " s";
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
  NOMAP: "地図が無い（探索走行をまだしていない・消した）",
};
function errText(t) {
  const f = t.split(" ");
  // 実機の LAP は探索モードのときだけ（protocol.md 3 節）
  if (f[0] === "ERR" && f[1] === "RANGE" && f[2] === "mode") return "断られた：機体の走行モードが探索でない（SW2 で探索に合わせる）";
  if (f[0] === "ERR" && f[1] === "BUSY") return "断られた：機体が試験・走行・経路の計算・送り出しの最中";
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

// 1 行 25 バイト（L0）・27 バイト（L1＝L0 ＋ 電池の電圧、第 6 段）・31 バイト（L2＝L1 ＋ ω の指令・曲率の見積もり、第 7 段）、リトルエンディアン（protocol.md の「ログの形」）。LSB は倍率
const LOG_COLS = [
  ["t_ms", 1], ["enc_l_cnt_per_ms", 1], ["enc_r_cnt_per_ms", 1], ["gyro_z_rad_s", 1e-3], ["acc_x_m_s2", 1e-2], ["acc_y_m_s2", 1e-2],
  ["duty_l_pct", 0.1], ["duty_r_pct", 0.1], ["v_cmd_m_s", 1e-3], ["line_pos_mm", 1e-2], ["marks", null],
  ["s_m", 2e-3], ["ey_mm", 1e-2], ["epsi_rad", 1e-4],
  // 印（marks）から取り出した列。marks はそのまま残す。bit4〜6 は core の状態、bit7 はデューティを切った（実機のみ、シミュレータは 0）
  ["run_state", null], ["duty_clip", null],
  // L1 から：行ごとの電池の電圧（L0 のログは空欄）
  ["vbat_v", 1e-2],
  // L2 から：ω の指令（ARC は目標の角速度）・core の曲率の見積もり（L0・L1 のログは空欄）
  ["w_cmd_rad_s", 1e-3], ["kappa_1_m", 1e-3],
];
const RUN_STATE_JA = ["待機", "構え", "近づき", "走行", "減速", "走り終え", "異常", "安全の止め"];
// 区間の表 "0:50,500:1000,…"（何行目から何 Hz か）→ [[行, Hz], …]
function parseSegs(text) {
  return (text || "0:1000").split(",").map(x => x.split(":").map(Number));
}
// 1 行目の時刻は 0。行ごとに 1000/Hz ms ずつ進める（区間の表で Hz が変わる）
function decodeLog(bytes, segs, rowLen = 25) {
  const n = Math.floor(bytes.length / rowLen), dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength), rows = [];
  let si = 0, t = 0;
  for (let i = 0; i < n; i++) {
    while (si + 1 < segs.length && segs[si + 1][0] <= i) si++;
    const o = i * rowLen, r = [t];
    t += 1000 / segs[si][1];
    for (let k = 0; k < 9; k++) r.push(dv.getInt16(o + 2 * k, true));
    r.push(dv.getUint8(o + 18));
    for (let k = 0; k < 3; k++) r.push(dv.getInt16(o + 19 + 2 * k, true));
    const mk = dv.getUint8(o + 18);
    r.push((mk >> 4) & 7, (mk >> 7) & 1);
    r.push(rowLen >= 27 ? dv.getInt16(o + 25, true) : null);
    r.push(rowLen >= 31 ? dv.getInt16(o + 27, true) : null, rowLen >= 31 ? dv.getInt16(o + 29, true) : null);
    rows.push(r);
  }
  return rows;
}
function scaled(v, c) { if (v == null) return ""; const s = LOG_COLS[c][1]; return s == null ? v : +(v * s).toFixed(5); }

async function logInfo() {
  const r = await request("LOG INFO");
  const f = r.text.split(" ");   // OK <行数> <試験名> <形式> <区間表> [<電池 始め V> <最低 V> <終わり V>]（電池は実機だけ）
  $("logmsg").className = r.ok ? "msg ok" : "msg";
  const bat = f.length >= 8 ? `、電池 始め ${(+f[5]).toFixed(2)} V・最低 ${(+f[6]).toFixed(2)} V・終わり ${(+f[7]).toFixed(2)} V` : "";
  $("logmsg").textContent = r.ok ? `機体のログ：${f[1]} 行、試験 ${f[2]}、形式 ${f[3]}、区間 ${f[4]}${bat}` : errText(r.text);
  if (r.ok) S.logName = f[2];
}

// D 行・DEND は LOG DUMP と MAP DUMP で同じ形。いま出している要求（S.dump.kind）で振り分ける。同時には 1 つだけ
function dumpBusy(msgId) {
  if (!S.dump) return false;
  $(msgId).className = "msg";
  $(msgId).textContent = (S.dump.kind === "map" ? "地図" : "ログ") + "を受け取っている最中。終わってから";
  return true;
}
async function logDump() {
  if (!S.connected || dumpBusy("logmsg")) return;
  $("logsave").disabled = true; $("ch-log").hidden = true;
  S.dump = { kind: "log", bar: "dumpbar", text: "dumptext", chunks: new Map(), expect: 0, got: 0 };
  $("logmsg").className = "msg"; $("logmsg").textContent = "受け取っている…";
  const r = await request("LOG DUMP", 5000);
  if (!r.ok) { $("logmsg").textContent = errText(r.text); if (S.dump && S.dump.kind === "log") S.dump = null; return; }
  // 記録が 0 行だと、返事と DEND が 1 つの塊で届き、ここより先に onDend が済んで S.dump が消えている（2026-12-13 に見つけた）
  if (!S.dump || S.dump.kind !== "log") return;
  const f = r.text.split(" ");   // OK <行数> <バイト数> <区間表>
  S.dump.segs = parseSegs(f[3]);
  S.dump.expect = +f[2];
  S.dump.rows = +f[1];
  S.dump.rowLen = +f[1] > 0 ? Math.round(+f[2] / +f[1]) : 25;   // L0 は 25、L1 は 27、L2 は 31（バイト数 ÷ 行数）
  $("dumptext").textContent = "0 / " + f[2] + " バイト";
  // DEND が来ないまま止まったときのために見張る。D 行が届くたびに延ばす（3600 行の L2 は約 21 秒かかり、固定の時間では先に切れた）
  dumpWatch(15000);
}
// 受け取りの見張り：ms のあいだ D 行も DEND も来なければ、止まったとみなす
function dumpWatch(ms) {
  const d = S.dump;
  if (!d) return;
  clearTimeout(d.timer);
  d.timer = setTimeout(() => {
    if (S.dump !== d) return;
    $(d.kind === "map" ? "mapmsg" : "logmsg").textContent = "途中で止まった（DEND が来ない）";
    S.dump = null;
  }, ms);
}
// 版 1（2026-12-15）：D 行の終わりの検査の数。「D <番号> <base64>」の文字の CRC-16/CCITT-FALSE（0x1021・初め 0xFFFF）
function crc16(str) {
  let c = 0xFFFF;
  for (let i = 0; i < str.length; i++) {
    c ^= (str.charCodeAt(i) & 0xFF) << 8;
    for (let k = 0; k < 8; k++) c = (c & 0x8000) ? ((c << 1) ^ 0x1021) & 0xFFFF : (c << 1) & 0xFFFF;
  }
  return c;
}
function onD(text) {
  if (!S.dump) return;
  dumpWatch(5000);   // D 行が届くたびに見張りを延ばす（壊れた行でも、流れが続いている印）
  const f = text.split(" ");
  const [seq, b64] = f;
  if (!/^\d+$/.test(seq || "") || !b64) return;   // 壊れた行は捨てる（欠けとして DEND の検査で分かる）
  if (f.length > 3) return;
  if (f.length === 3) {
    // 版 1 の検査の数：16 進 4 桁（大文字）で、合わなければ捨てる
    if (!/^[0-9A-F]{4}$/.test(f[2]) || crc16("D " + seq + " " + b64) !== parseInt(f[2], 16)) return;
    S.dump.v1 = true;
  } else if (S.proto >= 1 || S.dump.v1) {
    return;   // 版 1 の機体、またはこの DUMP で 4 欄の行を見たあと：検査の数の欠けた行は、壊れた行として捨てる
  }
  let b;
  try { b = b64bytes(b64); } catch (e) { return; }
  if (!S.dump.chunks.has(+seq)) { S.dump.chunks.set(+seq, b); S.dump.got += b.length; }
  if (S.dump.expect) {
    const pc = Math.min(100, 100 * S.dump.got / S.dump.expect);
    $(S.dump.bar).style.width = pc + "%";
    $(S.dump.text).textContent = S.dump.got + " / " + S.dump.expect + " バイト";
  }
}
function onDend(text) {
  const d = S.dump;
  if (!d) return;
  clearTimeout(d.timer);
  S.dump = null;
  const [crcHex, nCount] = text.split(" ");   // LOG は行数、MAP はバイト数
  const keys = [...d.chunks.keys()].sort((a, b) => a - b);
  let missing = 0;
  keys.forEach((k, i) => { if (k !== i) missing++; });
  const total = keys.reduce((s, k) => s + d.chunks.get(k).length, 0);
  const all = new Uint8Array(total);
  let o = 0;
  for (const k of keys) { all.set(d.chunks.get(k), o); o += d.chunks.get(k).length; }
  const crc = crc32(all).toString(16).toUpperCase().padStart(8, "0");
  // 返事と D 行が 1 つの塊で届くと、返事を読む前に D が済んで進みが出ないので、ここで出しなおす
  $(d.bar).style.width = "100%";
  $(d.text).textContent = total + " バイト（受け取り済み）";
  if (d.kind === "map") return onMapDone(all, crc, crcHex, missing, total === +nCount);
  const ok = crc === crcHex.toUpperCase() && !missing && total === (d.rowLen || 25) * +nCount;
  const msg = $("logmsg");
  msg.className = ok ? "msg ok" : "msg";
  if (!ok) {
    msg.textContent = `CRC が合わない（機体 ${crcHex}、受け取り ${crc}、行の抜け ${missing}）。保存しない。もう一度受け取る`;
    $("logsave").disabled = true; return;
  }
  S.logRows = decodeLog(all, d.segs || parseSegs(""), d.rowLen || 25);
  msg.textContent = `受け取った：${S.logRows.length} 行（${(S.logRows.length ? S.logRows[S.logRows.length - 1][0] / 1000 : 0).toFixed(1)} 秒）、CRC32 ${crc} が合った`
    + markSummary(S.logRows);
  $("logsave").disabled = S.logRows.length === 0;
  drawLogChart();
}
// 印の bit4〜6（core の状態）・bit7（デューティを切った）のまとめ。どれも 0（シミュレータ・古いファーム）なら何も出さない
function markSummary(rows) {
  const ci = LOG_COLS.findIndex(c => c[0] === "run_state");
  const cnt = new Array(8).fill(0);
  let clip = 0;
  for (const r of rows) { cnt[r[ci]]++; clip += r[ci + 1]; }
  if (!clip && cnt[0] === rows.length) return "";
  const st = cnt.map((n, i) => n ? `${RUN_STATE_JA[i]} ${n}` : "").filter(Boolean).join("・");
  return `。core の状態：${st} 行。デューティを切った行：${clip}（${(100 * clip / rows.length).toFixed(1)} %）`;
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

// ---- 地図（MAP DUMP、protocol.md 6 節の M7）----
async function mapDump() {
  if (!S.connected || dumpBusy("mapmsg")) return;
  S.dump = { kind: "map", bar: "mapbar", text: "maptext", chunks: new Map(), expect: 0, got: 0 };
  $("mapbar").style.width = "0"; $("maptext").textContent = "-";
  $("mapmsg").className = "msg"; $("mapmsg").textContent = "受け取っている…";
  const r = await request("MAP DUMP", 5000);
  if (!r.ok) { $("mapmsg").textContent = errText(r.text); if (S.dump && S.dump.kind === "map") S.dump = null; return; }
  if (!S.dump || S.dump.kind !== "map") return;   // DEND まで先に済んだ
  const f = r.text.split(" ");   // OK <バイト数> M7
  S.dump.expect = +f[1];
  if (f[2] !== "M7") $("mapmsg").textContent = `地図の形が ${f[2]}（画面が読めるのは M7）。受け取りは続ける`;
  // 最初の D 行まで 15 秒、あとは D 行が届くたびに 5 秒延ばす（ログと同じ見張り）
  dumpWatch(15000);
}
function onMapDone(all, crc, crcHex, missing, sizeOk) {
  const msg = $("mapmsg");
  if (crc !== crcHex.toUpperCase() || missing || !sizeOk) {
    msg.className = "msg";
    msg.textContent = `CRC が合わない（機体 ${crcHex}、受け取り ${crc}、行の抜け ${missing}）。もう一度受け取る`;
    return;
  }
  const m = decodeMap(all);
  if (!m) { msg.className = "msg"; msg.textContent = "地図の印が RTM7 でない・大きさが違う（形が変わった？ protocol.md 6 節）"; return; }
  course.setMap(m);
  msg.className = "msg ok";
  msg.textContent = `地図：区間 ${m.nseg}、長さ ${m.length.toFixed(2)} m（点 ${m.n}、${(m.ds * 1000).toFixed(0)} mm おき）、`
    + `終わりの向き ${(m.endTheta * 180 / Math.PI).toFixed(0)}°、経路 ${m.hasPath ? "あり（段 " + m.stage + "／" + m.stageMax + "）" : "なし"}、CRC32 ${crc} が合った`;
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
$("mapdump").onclick = mapDump;
$("trailclear").onclick = () => { course.clearTrail(); lastP = null; };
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

// ---- タブ（走行／試験）----
// 隠れたタブの canvas は幅が 0 になる。流れるグラフ・地図は毎フレーム描くので、見えれば大きさを取り直す。
// 1 回だけ描くもの（センサーの棒・ログのグラフ）は、ここで最後の値から描き直す。試験・受け取りの動きはタブと関係なく続く
function showTab(id) {
  document.querySelectorAll(".tabs button").forEach(b => b.setAttribute("aria-selected", String(b.dataset.tab === id)));
  document.querySelectorAll("[role=tabpanel]").forEach(p => { p.hidden = p.id !== id; });
  window.scrollTo(0, 0);
  if (id === "tab-test" && S.senseLast) drawBars($("sensebars"), S.senseLast);
  if (id === "tab-run") { course.dirty = true; if (S.logRows && !$("ch-log").hidden) drawLogChart(); }
}
document.querySelectorAll(".tabs button").forEach(b => b.onclick = () => showTab(b.dataset.tab));

(function loop() {
  for (const c of Object.values(charts)) c.draw();
  course.draw();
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
