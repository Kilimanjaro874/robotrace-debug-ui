"use strict";
// つなぎ先：実機（Web Bluetooth・RN4871 の透過 UART）とシミュレータ（WebSocket）。どちらも「1 行 1 指令」の文字列を流す。
// 決まりは ../protocol.md。

const BLE_SERVICE = "49535343-fe7d-4ae5-8fa9-9fafd205e455";
const BLE_NOTIFY = "49535343-1e4d-4bd9-ba61-23c647249616";
const BLE_WRITE = "49535343-8841-43f4-a8d4-ecbe34729bb3";

// 受け取った断片（BLE は 20 バイトずつ来る）を、改行で行にそろえる
class LineAssembler {
  constructor(onLine) { this.buf = ""; this.onLine = onLine; }
  push(text) {
    this.buf += text;
    let i;
    while ((i = this.buf.indexOf("\n")) >= 0) {
      const line = this.buf.slice(0, i).replace(/\r$/, "");
      this.buf = this.buf.slice(i + 1);
      if (line) this.onLine(line);
    }
    if (this.buf.length > 400) this.buf = "";   // 改行が来ない異常な流れは捨てる
  }
}

class WsLink {
  constructor(url, handlers) {
    this.kind = "sim";
    this.h = handlers;
    this.asm = new LineAssembler(l => this.h.onLine(l));
    this.url = url;
  }
  open() {
    return new Promise((resolve, reject) => {
      const ws = (this.ws = new WebSocket(this.url));
      ws.onopen = () => resolve();
      ws.onerror = () => reject(new Error("WebSocket につながらない（" + this.url + "）"));
      ws.onmessage = e => this.asm.push(typeof e.data === "string" ? e.data : "");
      ws.onclose = () => this.h.onClose();
    });
  }
  send(line) { if (this.ws && this.ws.readyState === 1) this.ws.send(line + "\n"); }
  close() { if (this.ws) this.ws.close(); }
}

class BleLink {
  constructor(handlers) {
    this.kind = "ble";
    this.h = handlers;
    this.asm = new LineAssembler(l => this.h.onLine(l));
    this.q = [];
    this.busy = false;
    this.dec = new TextDecoder();
    this.enc = new TextEncoder();
  }
  async open() {
    if (!navigator.bluetooth) throw new Error("このブラウザは Web Bluetooth に対応していない（PC の Chrome・Edge、Android の Chrome を使う。https か localhost で開く）");
    // 名前の接頭辞は仮（ファームの決め次第）。サービスでも探せるように両方
    const dev = await navigator.bluetooth.requestDevice({
      filters: [{ services: [BLE_SERVICE] }, { namePrefix: "RT" }, { namePrefix: "RN4871" }],
      optionalServices: [BLE_SERVICE],
    });
    this.dev = dev;
    dev.addEventListener("gattserverdisconnected", () => this.h.onClose());
    const srv = await dev.gatt.connect();
    const svc = await srv.getPrimaryService(BLE_SERVICE);
    this.rx = await svc.getCharacteristic(BLE_NOTIFY);
    this.tx = await svc.getCharacteristic(BLE_WRITE);
    this.rx.addEventListener("characteristicvaluechanged", e => this.asm.push(this.dec.decode(e.target.value)));
    await this.rx.startNotifications();
  }
  // 20 バイトずつ、前の書き込みが終わってから次を送る
  send(line) {
    const bytes = this.enc.encode(line + "\n");
    for (let i = 0; i < bytes.length; i += 20) this.q.push(bytes.slice(i, i + 20));
    this._pump();
  }
  async _pump() {
    if (this.busy) return;
    this.busy = true;
    while (this.q.length) {
      try { await this.tx.writeValueWithoutResponse(this.q.shift()); }
      catch (e) { await new Promise(r => setTimeout(r, 20)); }
    }
    this.busy = false;
  }
  close() { if (this.dev && this.dev.gatt.connected) this.dev.gatt.disconnect(); }
}
