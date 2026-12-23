// 窓どうし・アプリ本体とのやり取り（window.host）
//
// このアプリは、最初に開いたタブ（role=main）で「アプリ本体」（js/app/core.js）が動く。
// パネルを別の窓に分けると、その窓（role=sub&win=…）も同じ index.html を開き、出すパネルだけが違う。
// 窓どうしは BroadcastChannel（同じブラウザーの、同じサイトのタブ・窓だけに届く）でやり取りする。
//   ・状態（board）：どの窓で変えても、すべての窓に送る。アプリ本体は自動保存・APIキーの確認・AIチャットの返事をする
//   ・ドラッグ中のもの：ほかの窓にも知らせる（落とした先の窓で受け取れるように）
//   ・元に戻すの記録と Ctrl + Z：最初のタブに集める
//   ・パネルを分ける（splitPanel）・合体する（dockPanel）・分けた窓を閉じたら戻す
// 画面（board.js・host.js）からは、window.host を通してだけ使う（Electron 版と同じ形）
"use strict";
(() => {
  const params = new URLSearchParams(location.search);
  const ROLE = params.get("role") === "sub" ? "sub" : "main";
  const WID = ROLE === "main" ? "main" : String(params.get("win") || "");
  const ch = new BroadcastChannel("interview-classifier");

  const listeners = {};
  const emit = (ev, v) => (listeners[ev] || []).forEach((fn) => fn(v));
  const on = (ev) => (fn) => { (listeners[ev] = listeners[ev] || []).push(fn); };
  const post = (msg) => ch.postMessage({ ...msg, from: WID });

  let core = null;            // 最初のタブのアプリ本体（core.js が attachCore で入れる）
  const early = [];           // アプリ本体の準備ができる前に届いたもの

  // 届いたものを、この窓の画面に渡す（to が付いていれば、その窓あてのものだけ）
  function deliver(m) {
    if (m.to && m.to !== WID) return;
    switch (m.t) {
      case "update": case "board": emit("board", m.state); break;      // 状態（画面は、自分のものより新しいときだけ使う）
      case "init": emit("panels", m.panels); emit("board", m.state); if (m.itemBase) emit("itemBase", m.itemBase); break;
      case "panels": emit("panels", m.panels); break;
      case "drag": emit("dragState", m.obj); break;
      case "same": emit("same", m.ids); break;
      case "itemBase": emit("itemBase", m.v); break;
      case "busy": emit("busy", m.text); break;                          // 並べ替えの進み具合など
      case "close": if (ROLE === "sub") { closing = true; window.close(); } break;
      case "mainGone":                                                   // 最初のタブを閉じた：分けた窓も閉じる
        if (ROLE === "sub") { closing = true; window.close(); setTimeout(() => emit("orphan"), 300); }
        break;
    }
    if (ROLE === "main") {
      if (m.t === "undo") emit("undoCmd", m.redo);
      if (m.t === "history") emit("history", m.rec);
    }
  }
  ch.onmessage = (e) => {
    const m = e.data;
    if (!m || typeof m !== "object") return;
    deliver(m);
    if (ROLE === "main") { if (core) core.handle(m); else early.push(m); }
  };
  // この窓で起きたことを、アプリ本体（最初のタブなら同じ窓の中）とほかの窓に送る
  //   同じタブの中のアプリ本体へは、写しを渡す（画面とアプリ本体が同じものを書き換えないように。窓どうしは自動で写しになる）
  function send(msg) {
    post(msg);
    if (ROLE === "main") { const m = structuredClone({ ...msg, from: WID }); if (core) core.handle(m); else early.push(m); }
  }

  let closing = false;
  window.addEventListener("pagehide", () => {
    if (ROLE === "sub" && !closing) post({ t: "bye" });                  // 分けた窓を閉じた：パネルを最初のタブに戻す
  });

  window.host = {
    role: ROLE,
    wid: WID,
    // 画面 → アプリ本体・ほかの窓
    update: (state) => send({ t: "update", state }),
    dragStart: (obj) => post({ t: "drag", obj }),
    dragEnd: () => post({ t: "drag", obj: null }),
    undo: (redo) => send({ t: "undo", redo: !!redo }),
    pushHistory: (rec) => send({ t: "history", rec }),
    same: (ids) => post({ t: "same", ids }),
    itemBase: (v) => send({ t: "itemBase", v }),
    // パネルを別の窓に分ける：押した窓で新しい窓を開く（ブラウザーは、押したときにしか窓を開かせないため）
    splitPanel: (panel) => {
      const win = "w" + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
      send({ t: "split", panel, win });
      const size = { result: [1000, 700], list: [1000, 450], chat: [520, 850] }[panel];
      const left = Math.max(0, window.screenX + window.outerWidth - size[0] / 2);
      const top = Math.max(0, window.screenY + 60);
      const w = window.open(`${location.pathname}?role=sub&win=${win}`, win,
        `popup=yes,width=${size[0]},height=${size[1]},left=${Math.round(left)},top=${Math.round(top)}`);
      if (!w) send({ t: "splitFailed", panel, win });   // ポップアップを止められた：元に戻す
    },
    // ほかの窓のパネルを、この窓に合体する
    dockPanel: (panel) => send({ t: "dock", panel }),
    // 画面が受け取るもの
    onBoard: on("board"),
    onToast: on("toast"),
    onPanels: on("panels"),
    onDragState: on("dragState"),
    onUndoCmd: on("undoCmd"),
    onHistory: on("history"),
    onSame: on("same"),
    onItemBase: on("itemBase"),
    onOrphan: on("orphan"),
    onBusy: on("busy"),
    onBlocked: on("blocked"),
    // アプリ本体（core.js）だけが使う
    _attachCore: (c) => { core = c; early.splice(0).forEach((m) => core.handle(m)); },
    _post: (msg) => post(msg),
    _emit: (ev, v) => emit(ev, v === undefined || v === null ? v : structuredClone(v)),
  };

  // 分けた窓：開いたら、出すパネルと今の状態をアプリ本体に聞く
  //   画面のスクリプトがすべて動いてから聞く（先に返事が届くと、受け取る側がまだ無く、取りこぼすため）
  if (ROLE === "sub") {
    let ready = false;
    on("panels")(() => { ready = true; });
    const hello = () => { if (!ready) post({ t: "hello" }); };
    document.addEventListener("DOMContentLoaded", () => {
      hello();
      setTimeout(hello, 800);    // 届かなかったときに、もう一度聞く
      setTimeout(hello, 2000);
    });
  }
})();
