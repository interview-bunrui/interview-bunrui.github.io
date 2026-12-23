// ===== アプリ本体（最初のタブで動く js/app/core.js。js/bridge.js 経由）とのやり取り =====
//   この画面の中では、アプリ本体を「Python」と書いているところがある（前の版の名残。同じ役目）
// state = {rev, answers: [{id: 回答の番号, serial: 回答ID（Excel の値。出力に使う）, text: 回答内容, respondent: 回答者ID,
//                          split_from: 分けてできた回答なら、分けた元の回答の回答ID,
//                          merged: 合体で取り込んだ回答のリスト [{serial: 回答ID, respondent: 回答者ID, split_from（分けてできた回答だったとき）}...]}...], boxes: [{name, items: [{id: 回答の番号}]}],
//          list_order（回答一覧の並び順：回答の番号のリスト。null なら番号順）,
//          label_w（カテゴリー名のボックスの幅（px）。無ければ 130px）,
//          item_scale（分類結果の回答のボックスの大きさの倍率。回答一覧のボックスに対して。無ければ 1）,
//          item_wr（分類結果の回答のボックスの幅だけに掛ける倍率。無ければ 1）,
//          item_lines（分類結果の回答のボックスに、回答内容を何行まで出すか。無ければ 2）,
//          chat: [{role, content, （作成の候補）creates（[{category, candidates: [回答の番号...]}...]）・create_status・create_result, （変更の提案）proposals・status・result}],
//          new_key（送るときだけ）, key_hint（末尾4文字）, key_note, key_status, models, model}
//   boxes：Tier表の行（1行＝1カテゴリー）。並び順がそのまま上からの行の順番
//   items：行の中の回答。並び順がそのまま左からの順番
let state = null;
let drag = null;   // ドラッグ中のもの（回答一覧 → 行、行 → 行の回答、行そのもの）

function send(type, data) {
  if (type === "streamlit:setComponentValue") window.host.update(data.value);   // 変わった状態をアプリ本体に送る
}

// Python から状態を受け取る（自分が持っている状態より新しいときだけ反映）
window.addEventListener("message", (e) => {
  if (e.source !== window || !e.data || e.data.type !== "streamlit:render") return;
  const incoming = e.data.args.state;
  if (!state || incoming.rev > state.rev) {
    // AIチャットは、メッセージが増えたときだけ一番下までスクロールする（ほかの窓での操作で届いたときは、見ている位置のまま）
    const grew = !state || incoming.chat.length !== state.chat.length;
    const resetFrom = incoming.reset_from;
    delete incoming.reset_from;   // 一度受け取ったら消す（次に Python へ送るときには付けない）
    state = incoming;
    render();
    if (resetFrom) {
      // 「分類をやり直す」「初期状態に戻す」を押した：押す前の状態を Ctrl + Z の記録に入れる（1回の Ctrl + Z で、まとめて元に戻せる）
      undoStack.push({ type: "reset", before: resetFrom, after: savedFields() });
      if (undoStack.length > 100) undoStack.shift();
      redoStack = [];
      openGroups.clear();
      lastSaved = snapshotOf();
    } else {
      recordHistory();   // AIチャットで行が増えたとき・ほかの窓で操作したときも、元に戻せるように記録する
    }
    renderChat(!grew);
  }
});

// 変更があったら Python に送る
function save() {
  state.rev = Math.max(Date.now(), state.rev + 1);
  render();
  recordHistory();
  send("streamlit:setComponentValue", { value: state, dataType: "json" });
}

// ===== 元に戻す（Ctrl + Z）・やり直す（Ctrl + Shift + Z） =====
// 分類結果（行と回答）と回答一覧の並び順（list_order）の状態を、変わるたびに記録しておく。AIチャットの履歴とモデルの選択は対象外
// 並び順は、ドラッグでの入れ替え・「番号順に戻す」・AIチャットでの並べ替えのどれで変えても戻せる
// ただし、作成前の候補カードのチェック・追加・削除も記録する（{type: "candidate", ...}。editCandidate）。
// 作成・中止したあとの候補の記録は、戻すときに飛ばす
const undoStack = [];   // 元に戻すための、これまでの状態
let redoStack = [];     // やり直すための、戻す前の状態
let lastSaved = null;   // 今の状態（文字列にしたもの）

// 「分類をやり直す」で消える項目（Python の SAVED_KEYS と同じ）。「分類をやり直す」を Ctrl + Z で戻すときに使う
const SAVED_FIELDS = ["answers", "boxes", "chat", "list_order", "label_w", "item_scale", "item_wr", "item_lines"];
function savedFields() {
  const o = {};
  SAVED_FIELDS.forEach((k) => { o[k] = JSON.parse(JSON.stringify(state[k] ?? null)); });
  return o;
}
function applyFields(fields) {
  SAVED_FIELDS.forEach((k) => { state[k] = JSON.parse(JSON.stringify(fields[k] ?? null)); });
  openGroups.clear();
  lastSaved = snapshotOf();   // この変更は、ふつうの記録には入れない（"reset" の記録で戻す）
  state.rev = Math.max(Date.now(), state.rev + 1);
  render();
  renderChat();
  send("streamlit:setComponentValue", { value: state, dataType: "json" });
}

function snapshotOf() {
  return JSON.stringify({ boxes: state.boxes, list_order: state.list_order || null, answers: state.answers });
}

// 元に戻す・やり直すの記録は、最初の窓（IS_MAIN）にまとめる。ほかの窓で押した Ctrl + Z や、
// ほかの窓で付けた特別な記録（候補・分ける表・回答の合体）は、アプリ本体を通して最初の窓に送る
const IS_MAIN = new URLSearchParams(location.search).get("role") !== "sub";
// この窓に出しているパネル（"result"：分類結果、"list"：回答一覧、"chat"：AIチャット）。アプリ本体から届く（applyPanels）
let panels = ["result", "list", "chat"];
function hasPanel(p) { return panels.includes(p); }
function pushHistory(rec) {
  if (!IS_MAIN) { window.host.pushHistory(rec); return; }
  undoStack.push(rec);
  if (undoStack.length > 100) undoStack.shift();   // 記録は最大 100 回分
  redoStack = [];
}
window.host.onHistory((rec) => {
  pushHistory(rec);
  // 回答の合体の記録：このあと届く状態を、ふつうの記録として二重に入れないようにする
  if (rec.type === "reset") lastSaved = JSON.stringify({ boxes: rec.after.boxes, list_order: rec.after.list_order || null, answers: rec.after.answers });
});
window.host.onUndoCmd((isRedo) => { if (isRedo) redo(); else undo(); });

function recordHistory() {
  const now = snapshotOf();
  if (lastSaved !== null && now !== lastSaved) {
    undoStack.push(lastSaved);
    if (undoStack.length > 100) undoStack.shift();   // 記録は最大 100 回分
    redoStack = [];   // 新しく操作したら、やり直しの記録は消す
  }
  lastSaved = now;
}

function restore(snapshot) {
  const snap = JSON.parse(snapshot);
  state.boxes = snap.boxes;
  state.list_order = snap.list_order;
  if (snap.answers) state.answers = snap.answers;   // 回答の編集・分割も戻す
  lastSaved = snapshot;
  state.rev = Math.max(Date.now(), state.rev + 1);
  render();
  renderChat(true);   // 候補カードの「割当済」などを、今の分類結果に合わせる
  send("streamlit:setComponentValue", { value: state, dataType: "json" });
}

function undo() {
  while (undoStack.length) {
    const top = undoStack.pop();
    if (typeof top === "string") { redoStack.push(lastSaved); restore(top); return; }
    if (top.type === "reset") { redoStack.push(top); applyFields(top.before); return; }   // 「分類をやり直す」を戻す
    if (top.type === "split") {   // 分ける表のラジオボタン：作成・中止したあとなら飛ばす
      if (!splitAt(top)) continue;
      redoStack.push(top); applySplitChoice(top, top.before); return;
    }
    const c = candidateAt(top);   // 候補の変更：作成・中止したあとの候補なら、戻さずに飛ばす
    if (!c) continue;
    redoStack.push(top);
    applyCandidate(c, top.before);
    return;
  }
}

function redo() {
  while (redoStack.length) {
    const top = redoStack.pop();
    if (typeof top === "string") { undoStack.push(lastSaved); restore(top); return; }
    if (top.type === "reset") { undoStack.push(top); applyFields(top.after); return; }
    if (top.type === "split") {
      if (!splitAt(top)) continue;
      undoStack.push(top); applySplitChoice(top, top.after); return;
    }
    const c = candidateAt(top);
    if (!c) continue;
    undoStack.push(top);
    applyCandidate(c, top.after);
    return;
  }
}

document.addEventListener("keydown", (e) => {
  if (!e.ctrlKey || e.key.toLowerCase() !== "z") return;
  // 文字を入力・編集している最中は、ふつうの文字の「元に戻す」にする
  const t = e.target;
  // （チェックボックスは文字の入力ではないので、ふつうに元に戻す・やり直すを行う）
  if (t.isContentEditable || t.tagName === "TEXTAREA" || (t.tagName === "INPUT" && t.type !== "checkbox")) return;
  e.preventDefault();
  if (!IS_MAIN) window.host.undo(e.shiftKey);   // 記録は最初の窓にある
  else if (e.shiftKey) redo(); else undo();
});

// ===== 分類結果と回答一覧の上下比（境目をドラッグ） =====
let TOTAL_H = 780;       // 分類結果＋回答一覧の高さの合計（px）。窓の高さに合わせる（fitHeight）
let resultH = 560;       // 分類結果の高さ（初期値。回答一覧は TOTAL_H - resultH = 220）

// 窓の高さが変わったら、分類結果と回答一覧の高さの比を保ったまま合わせ直す
function fitHeight() {
  const h = Math.max(400, document.getElementById("app").clientHeight - 10);
  resultH = Math.round(resultH * h / TOTAL_H);
  TOTAL_H = h;
}
fitHeight();

function applySplit() {
  // 分類結果と回答一覧の片方だけがこの窓にあるときは、その片方で高さいっぱいを使う
  const both = hasPanel("result") && hasPanel("list");
  document.querySelector(".result").style.height = (both ? resultH : TOTAL_H + 10) + "px";
  document.querySelector(".list").style.height = (both ? TOTAL_H - resultH : TOTAL_H + 10) + "px";
}
applySplit();

document.getElementById("hsplit").onpointerdown = (e) => {
  e.preventDefault();
  const startY = e.clientY, startH = resultH;
  const move = (ev) => {
    resultH = Math.min(TOTAL_H - 120, Math.max(150, startH + ev.clientY - startY));   // どちらも小さくなりすぎないように
    applySplit();
    if (state) render();   // 回答一覧の列数・文字の大きさを合わせ直す
  };
  const up = () => {
    window.removeEventListener("pointermove", move);
    window.removeEventListener("pointerup", up);
  };
  window.addEventListener("pointermove", move);
  window.addEventListener("pointerup", up);
};

// 幅が変わったら（左右比の変更など）回答一覧を合わせ直す
window.addEventListener("resize", () => { fitHeight(); applySplit(); if (state) render(); });

// ===== 画面の左右比（左：分類結果・回答一覧、右：AIチャット） =====
let leftPct = 75;   // 左の幅（%）。初期値は 3:1

function applyColumns() {
  // 左（分類結果・回答一覧）と右（AIチャット）の両方がこの窓にあるときだけ、比率で分ける
  const both = (hasPanel("result") || hasPanel("list")) && hasPanel("chat");
  document.getElementById("left").style.width = both ? `calc(${leftPct}% - 6px)` : "100%";
}
applyColumns();

// ===== パネルを別々の窓に分ける・合体する =====
// 3つのパネル（分類結果・回答一覧・AIチャット）は、見出しの右の「別の窓」ボタンで新しい窓に分かれる
// （ブラウザーは、ページが勝手に窓を開くことを止めるため、ドラッグで窓の外に出すことはできない）。
// 見出しをほかの窓の上までドラッグして離すと、その窓に合体する。分けた窓を閉じると、最初の窓（タブ）に戻る。
// どの窓でも並び方は同じ（左上：分類結果、左下：回答一覧、右：AIチャット）で、その窓にあるパネルだけを出す
const PANEL_EL = { result: ".panel.result", list: ".panel.list", chat: ".panel.chat" };
const PANEL_NAME = { result: "分類結果", list: "回答一覧", chat: "AIチャット" };
function applyPanels(list) {
  panels = list;
  const r = hasPanel("result"), l = hasPanel("list"), c = hasPanel("chat");
  document.querySelector(".panel.result").hidden = !r;
  document.querySelector(".panel.list").hidden = !l;
  document.getElementById("hsplit").hidden = !(r && l);
  document.getElementById("left").hidden = !(r || l);
  document.getElementById("vsplit").hidden = !((r || l) && c);
  document.querySelector(".right").hidden = !c;
  document.getElementById("app-empty").hidden = list.length > 0;
  // 「別の窓」ボタン：パネルが 2 つ以上ある窓、または最初の窓のときだけ出す（1 つだけの分けた窓では要らない）
  document.querySelectorAll(".panel-pop").forEach((btn) => { btn.hidden = !(IS_MAIN || list.length > 1); });
  applyColumns();
  fitHeight();
  applySplit();
  if (state) { render(); renderChat(true); }
}

// 見出しをドラッグできるようにする（ドラッグ中は、パネルの姿が付いてくる）
Object.entries(PANEL_EL).forEach(([name, sel]) => {
  const panelEl = document.querySelector(sel);
  const head = panelEl.querySelector("h3");
  head.classList.add("panel-grip");
  head.draggable = true;
  head.title = "ほかの窓の上までドラッグして離すと、その窓に合体します";
  const pop = document.createElement("button");
  pop.className = "panel-pop";
  pop.textContent = "⧉ 別の窓";
  pop.title = `「${PANEL_NAME[name]}」を別の窓に分けます（モニターが2台あれば、別々の画面に置けます）`;
  pop.onclick = () => window.host.splitPanel(name);
  pop.draggable = false;
  pop.ondragstart = (e) => { e.preventDefault(); e.stopPropagation(); };
  head.appendChild(pop);   // 見出しの中に置く（AIチャットのように、見出しの下に広がらないように）
  head.ondragstart = (e) => {
    drag = { type: "panel", panel: name };
    const b = panelEl.getBoundingClientRect();
    e.dataTransfer.setDragImage(panelEl, e.clientX - b.left, e.clientY - b.top);
  };
});

// ほかの窓のパネルをドラッグしてきたとき：この窓全体を「ここで離すと合体」の場所にする
const dock = document.getElementById("dock-hint");
function dockHint(on) { dock.hidden = !on; }
document.addEventListener("dragover", (e) => {
  if (!drag || drag.type !== "panel") return;
  e.stopPropagation();
  if (hasPanel(drag.panel)) return;   // ドラッグを始めた窓（自分のパネル）：何もしない
  e.preventDefault();
  e.dataTransfer.dropEffect = "move";
  dock.querySelector("span").textContent = `ここで離すと、「${PANEL_NAME[drag.panel]}」をこの窓に合体します`;
  dockHint(true);
}, true);
document.addEventListener("dragleave", (e) => { if (!e.relatedTarget) dockHint(false); });
document.addEventListener("drop", (e) => {
  if (!drag || drag.type !== "panel") return;
  e.preventDefault(); e.stopPropagation();
  dockHint(false);
  if (!hasPanel(drag.panel)) window.host.dockPanel(drag.panel);   // この窓に合体する
}, true);

document.getElementById("vsplit").onpointerdown = (e) => {
  e.preventDefault();
  const move = (ev) => {
    leftPct = Math.min(85, Math.max(40, ev.clientX / document.body.clientWidth * 100));   // 左は 40%〜85%
    applyColumns();
    if (state) render();   // 回答一覧の列数・文字の大きさを合わせ直す
  };
  const up = () => {
    window.removeEventListener("pointermove", move);
    window.removeEventListener("pointerup", up);
  };
  window.addEventListener("pointermove", move);
  window.addEventListener("pointerup", up);
};

// ===== 分類結果の拡大・縮小（ボタン、Ctrl + + / Ctrl + -） =====
let zoom = 1;   // 表示倍率（0.3倍〜2倍）

function setZoom(z) {
  zoom = Math.round(Math.min(2, Math.max(0.3, z)) * 10) / 10;   // 0.1 刻み
  document.getElementById("zoom-label").textContent = Math.round(zoom * 100) + "%";
  if (state) render();
}
document.getElementById("zoom-in").onclick = () => setZoom(zoom + 0.1);
document.getElementById("zoom-out").onclick = () => setZoom(zoom - 0.1);

// キーで拡大・縮小するのは、最後に「分類結果の中」を押したときだけ。
// それ以外（回答一覧・AIチャット・ボードの外など）を押したあとは、ふつうにブラウザ全体が拡大・縮小する。
let resultActive = false;
document.addEventListener("pointerdown", (e) => { resultActive = !!e.target.closest(".result"); });
window.addEventListener("blur", () => { resultActive = false; });   // アプリの外を押したとき

function onZoomKey(e) {
  if (!resultActive || !e.ctrlKey) return;
  // Ctrl + + ：キーボードによって「+」「;」「=」やテンキーの「+」になるので、どれでも拡大する
  if (["+", ";", "="].includes(e.key) || e.code === "NumpadAdd") { e.preventDefault(); setZoom(zoom + 0.1); }
  else if (e.key === "-" || e.code === "NumpadSubtract") { e.preventDefault(); setZoom(zoom - 0.1); }   // Ctrl + -
}
document.addEventListener("keydown", onZoomKey);

// ===== グラフ（カテゴリーごとの回答の件数の横棒グラフ） =====
// 分類結果の右上の「グラフ」ボタンで表示・非表示。表示中は行を触るとすぐにグラフも変わる
let showGraph = false;
document.getElementById("graph-btn").onclick = () => {
  showGraph = !showGraph;
  renderGraph();
};

function renderGraph() {
  const graph = document.getElementById("graph");
  document.getElementById("graph-btn").classList.toggle("on", showGraph);
  graph.hidden = !showGraph;
  if (!showGraph || !state) return;

  graph.innerHTML = "<h4>カテゴリーごとの回答の件数</h4>";
  // 回答の件数の多い順に並べる
  const rows = state.boxes
    .map((box) => ({ name: box.name, total: box.items.length }))
    .sort((a, b) => b.total - a.total);
  if (rows.length === 0) {
    graph.insertAdjacentHTML("beforeend", '<div class="graph-empty">まだカテゴリーがありません</div>');
    return;
  }
  const max = Math.max(...rows.map((r) => r.total), 1);
  rows.forEach((r) => {
    const row = document.createElement("div");
    row.className = "graph-row";
    const name = document.createElement("div");
    name.className = "graph-name";
    name.textContent = r.name;
    name.title = r.name;   // 名前が長くて切れたときは、マウスを乗せると全部見える
    const barWrap = document.createElement("div");
    const bar = document.createElement("div");
    bar.className = "graph-bar";
    bar.style.width = (r.total / max * 100) + "%";
    barWrap.appendChild(bar);
    const value = document.createElement("div");
    value.className = "graph-value";
    value.textContent = r.total;
    row.append(name, barWrap, value);
    graph.appendChild(row);
  });
}

// ===== カテゴリーを作る（AIチャットを使わない方法） =====
// 「＋ カテゴリーを作る」→ 名前を入力し、入れる回答をチェックして「作成」
const newModal = document.getElementById("new-modal");
const newName = document.getElementById("new-name");
const newMsg = document.getElementById("new-msg");

function openNewCategory() {
  newName.value = "";
  newMsg.textContent = "";
  const list = document.getElementById("new-list");
  list.innerHTML = "";
  state.answers.forEach((a) => {
    const row = document.createElement("label");
    const cb = document.createElement("input");
    cb.type = "checkbox";
    cb.value = a.id;
    const span = document.createElement("span");
    span.textContent = label(a.id);   // 「回答内容（回答者○）」
    row.append(cb, span);
    list.appendChild(row);
  });
  newModal.hidden = false;
  newName.focus();
}

function closeNewCategory() {
  newModal.hidden = true;
}

function createCategory() {
  const name = newName.value.trim();
  if (!name) { newMsg.textContent = "カテゴリー名を入力してください"; return; }
  if (state.boxes.some((b) => b.name === name)) { newMsg.textContent = "既にそのカテゴリー名はあります"; return; }
  const items = [...document.querySelectorAll("#new-list input:checked")].map((cb) => ({ id: Number(cb.value) }));
  // 置き場所は AIチャットで作るときと同じ（Tier表の一番下）
  state.boxes.push({ name: name, items: items });
  scrollToEnd = true;
  closeNewCategory();
  save();
}

document.getElementById("new-btn").onclick = openNewCategory;
newName.oninput = () => { newMsg.textContent = ""; };   // 入力し直したら注意の文を消す
document.getElementById("new-cancel").onclick = closeNewCategory;
document.getElementById("new-ok").onclick = createCategory;
newModal.onclick = (e) => { if (e.target === newModal) closeNewCategory(); };   // 画面の外側を押したら閉じる
newModal.onkeydown = (e) => {
  if (e.key === "Escape") closeNewCategory();
  if (e.key === "Enter" && e.target === newName && !e.isComposing) { e.preventDefault(); createCategory(); }
};

// ===== AIチャット（入力欄は 1 つ。会話・作成・移動などを同じ欄で受け付ける） =====
// 送った文章を chat に追加し、Python に送る → Python が AI に返事を作らせて、chat に追加して戻してくる
// 何をしたいのかは AI がメッセージから判断する。AI の返事には、必要なときだけ次のカードが付く
//   候補カード：新しく作るカテゴリーの回答の候補 → ✓ を付けた回答で行を作る（作るのは画面側。Ctrl + Z で戻せる）
//   提案カード：移動・統合・名前の変更などの提案 → ✓ を付けて「反映」を押したものだけ反映する
const chatText = document.getElementById("chat-text");
const chatSend = document.getElementById("chat-send");

function chat() { return state.chat; }

function waiting() {   // 最後が自分のメッセージなら、返事を待っている
  const c = state && chat();
  return !!c && c.length > 0 && c[c.length - 1].role === "user";
}

// ===== できることの例（押すと入力欄に入る） =====
// いつも入力欄のすぐ上に並べる（まだ何も送っていないときも同じ）
const HINTS = ["カテゴリー名を考えて", "回答を似た順に並べ替えて", "〇〇というカテゴリーを作って", "〇〇を△△と□□に分けて", "未分類の回答を振り分けて"];
function hintButtons(small) {
  const wrap = document.createElement("div");
  wrap.className = "hints" + (small ? " small" : "");
  HINTS.forEach((h) => {
    const b = document.createElement("button");
    b.className = "hint"; b.textContent = h;
    b.onclick = () => { chatText.value = h; fitInput(); chatText.focus(); };   // 入力欄に入れるだけ（書き換えてから送れる）
    wrap.appendChild(b);
  });
  return wrap;
}
function renderChat(keepScroll) {   // keepScroll：描き直しても、今見ている位置のままにする（候補の変更・元に戻すとき）
  const box = document.getElementById("messages");
  const prevScroll = box.scrollTop;
  box.innerHTML = "";
  const c = chat();
  if (c.length === 0) {
    const empty = document.createElement("div");
    empty.className = "chat-empty";
    empty.textContent = "回答について、質問や相談ができます。入力欄のすぐ上のボタンを押すと、頼めることの例が入力欄に入ります。";
    box.appendChild(empty);
  }
  c.forEach((m, i) => {
    const wrap = makeMessage(m.role, m.content);
    const bubble = wrap.querySelector(".bubble");
    if (m.role === "assistant" && !m.names) linkAnswersInText(bubble, m.content);
    if (m.answers) addAnswerList(bubble, m);
    if (m.names && !m.creates) addNameList(bubble, m);
    // カテゴリー名の案を候補として出したとき：説明の文だけにして、下に候補カード（人数つき）を出す
    else if (m.names) bubble.textContent = "カテゴリー名の案です。「回答を見る」で入れる回答を確かめて、「このカテゴリーを作成」を押すと作れます（名前か「それらを作って」を送っても作れます）。";
    if (m.creates) addCandidateCards(bubble, m, i);
    if (m.split) { addSplitTable(bubble, m, i); wrap.classList.add("wide"); }   // いくつかに分けたとき：回答ごとにラジオボタンで入れる先を選ぶ表   // 作成・中止のあとも、候補の一覧は残す（どれを採用したかが分かる形で）
    if (m.create_result) addResultLine(bubble, m.create_result);
    if (m.proposals) addProposalCards(bubble, m, i);
    box.appendChild(wrap);
  });
  if (waiting()) {
    const typing = makeMessage("assistant", "");
    typing.querySelector(".bubble").innerHTML = '<span class="typing"><span></span><span></span><span></span></span>';
    box.appendChild(typing);
  }
  box.scrollTop = keepScroll ? prevScroll : box.scrollHeight;   // ふだんは一番新しいメッセージを表示
  const area = document.querySelector(".input-area");
  area.querySelectorAll(".hints").forEach((o) => o.remove());
  area.insertBefore(hintButtons(true), area.firstChild);   // 例文のボタンは、まだ何も送っていないときも、入力欄のすぐ上に置く
  chatSend.disabled = waiting();
  renderModels();
}

// メッセージ 1 つ分
function makeMessage(role, text) {
  const wrap = document.createElement("div");
  wrap.className = "msg-wrap " + role;
  const row = document.createElement("div");
  row.className = "msg " + role;
  wrap.appendChild(row);
  if (role === "assistant") {
    const av = document.createElement("div");
    av.className = "avatar";
    av.textContent = "AI";
    row.appendChild(av);
  }
  const bubble = document.createElement("div");
  bubble.className = "bubble";
  bubble.textContent = text;
  row.appendChild(bubble);
  return wrap;
}

function sendChat() {
  const text = chatText.value.trim();
  if (!text || waiting()) return;
  chat().push({ role: "user", content: text });
  chatText.value = "";
  fitInput();
  save();
  renderChat();
}
chatSend.onclick = sendChat;
// 入力欄の高さを、書いた行数に合わせて伸び縮みさせる（上限は CSS の max-height）
function fitInput() {
  chatText.style.height = "auto";
  chatText.style.height = chatText.scrollHeight + 2 + "px";   // 2 は上下の枠の分
}
chatText.oninput = fitInput;
chatText.onkeydown = (e) => {   // Enter で送信、Shift+Enter で改行（日本語変換の確定 Enter では送らない）
  if (e.key === "Enter" && !e.shiftKey && !e.isComposing) { e.preventDefault(); sendChat(); }
};

// ===== 候補カード（カテゴリーの作成） =====
// AI が出した候補を、カテゴリーごとにチェック付きで並べる（最初はすべてオン）
//   カテゴリーが 1 つ：回答の一覧を出す
//   カテゴリーが複数：カテゴリー名ごとにチェックを付けて並べる（回答の一覧は「回答を見る」で開く）。
//                     カテゴリーのチェックを外すと、そのカテゴリーは作らない
//   カテゴリー名の案（msg.names）：案ごとに「回答を見る」の中の「このカテゴリーを作成」で 1 つずつ作る（addNameCandidates）
// 作成を押すと、チェックが付いた回答だけで作る。AI はここでは使わない。作成・中止のあとも、採用した回答が分かる形で残す
//
// 候補ごとの状態（c）：candidates（AI が出した候補）・added（回答一覧からドラッグして足した回答）・
//                     removed（×で消した回答）・unchecked（チェックを外した回答）
//   チェック・追加・削除は、作成するまでは Ctrl + Z で戻せる（作成・中止のあとは戻さない）
const focusedCandidates = new Set();   // すでに「作成」ボタンにフォーカスを当てた候補（何度も当て直さないように）
const openGroups = new Set();          // 「回答を見る」を開いているカテゴリー（描き直しても開いたままにする）

// 今、候補に並んでいる回答（AI が出した候補＋足した回答。×で消した回答は除く）
function visibleIds(c) {
  return [...c.candidates, ...(c.added || [])].filter((id) => !(c.removed || []).includes(id));
}
// 候補の回答者の人数（同じ人は 1 人）
function candidatePeople(c) {
  return new Set(visibleIds(c).map((id) => answerOf(id).respondent)).size;
}
// まだ作成・中止していない候補か
function candidateOpen(msg, c) {
  return msg.create_status !== "done" && !c.done;
}

// 候補を変える（チェック・追加・削除）。変える前と後を記録して、Ctrl + Z で戻せるようにする
function editCandidate(mi, ci, change, redraw) {
  const c = chat()[mi].creates[ci];
  const snap = () => JSON.stringify({ added: c.added || [], removed: c.removed || [], unchecked: c.unchecked || [] });
  const before = snap();
  change(c);
  const after = snap();
  if (before === after) return;
  pushHistory({ type: "candidate", mi: mi, ci: ci, before: before, after: after });
  save();
  if (redraw) renderChat(true);
}
// 記録した候補の状態に戻す（作成・中止したあとの候補には使わない）
function candidateAt(op) {
  const msg = chat()[op.mi];
  const c = msg && msg.creates && msg.creates[op.ci];
  return c && candidateOpen(msg, c) ? c : null;
}
function applyCandidate(c, snapshot) {
  Object.assign(c, JSON.parse(snapshot));
  save();
  renderChat(true);
}

// 回答 1 つ分のチェック付きカード
//   opts：done（作成・中止のあと）・adopted（採用した回答）・added（足した回答）・checked・onToggle・onRemove
function answerCard(id, opts) {
  const card = document.createElement("label");
  card.className = "card";
  const cb = document.createElement("input");
  cb.type = "checkbox";
  cb.value = id;
  cb.checked = opts.done ? opts.adopted.includes(id) : opts.checked !== false;
  card.dataset.id = id;
  if (opts.done) {
    cb.disabled = true;
    card.classList.add("done");
  } else {
    card.classList.add("cand-card");   // まだ作成していない候補（回答一覧・行の回答にカーソルを合わせると目立つ）
  }
  if (!opts.done && opts.onToggle) {
    cb.onchange = () => opts.onToggle(cb.checked);
  }
  const body = document.createElement("div");
  const desc = document.createElement("div");
  desc.className = "desc";
  desc.textContent = label(id);   // 「回答内容（回答者○）」
  body.appendChild(desc);
  if (opts.added) {
    const note = document.createElement("div");
    note.className = "reason added";
    note.textContent = "追加";
    body.appendChild(note);
  }
  // すでにほかのカテゴリーに入っている回答は、どこに入っているかを書く
  const owners = state.boxes.filter((b) => b.items.some((it) => it.id === id)).map((b) => `「${b.name}」`);
  if (owners.length && !opts.done) {
    const note = document.createElement("div");
    note.className = "reason assigned";
    note.textContent = owners.join("") + "に割当済";
    body.appendChild(note);
  }
  card.append(cb, body);
  // 右側の削除マーク（×）：押すと、この回答を候補から消す（チェックとは別）
  if (!opts.done && opts.onRemove) {
    const x = document.createElement("button");
    x.type = "button";
    x.className = "remove-cand";
    x.textContent = "×";
    x.title = "この回答を候補から消す（Ctrl + Z で戻せます）";
    x.onclick = (e) => { e.preventDefault(); e.stopPropagation(); opts.onRemove(); };
    card.appendChild(x);
  }
  linkAnswer(card, [id]);   // カーソルを合わせると、回答一覧・行の中の同じ回答を目立たせる
  return card;
}

// 候補の回答の一覧（カード）を作る。作成前は、チェック・×・ドラッグで足す場所が付く
function candidateItems(msg, mi, c, ci, done, className) {
  const items = document.createElement("div");
  items.className = className + " cand-list";   // カードどうしのすき間をなくして、1 つの表のようにつなげる
  const added = c.added || [];
  visibleIds(c).forEach((id) => {
    items.appendChild(answerCard(id, {
      done: done, adopted: c.adopted || [], added: added.includes(id),
      checked: !(c.unchecked || []).includes(id),
      // チェックの付け外し（描き直さない。Ctrl + Z で戻せる）
      onToggle: (on) => editCandidate(mi, ci, (x) => {
        x.unchecked = (x.unchecked || []).filter((v) => v !== id);
        if (!on) x.unchecked.push(id);
      }, false),
      // ×で消す（Ctrl + Z で戻せる）
      onRemove: () => editCandidate(mi, ci, (x) => {
        x.removed = (x.removed || []).concat([id]);
      }, true),
    }));
  });
  if (!done) {
    // ドラッグで足せることが分かるように、点線の枠の「足す場所」を出す
    const zone = document.createElement("div");
    zone.className = "cand-drop-zone";
    zone.textContent = "＋ 回答一覧の回答をここへドラッグすると、候補に追加できます";
    items.appendChild(zone);
  }
  return items;
}

// 回答一覧の回答を、候補（カテゴリー）の上へドラッグして足す
//   足した回答は c.added に残し、チェックが付いた状態で候補の最後に並べる（履歴には「＋追加」として残る）
//   ×で消していた回答なら、消したのを取り消す。すでに候補に並んでいる回答の上では、色を変えず、何もしない
function acceptAnswerDrop(el, msg, mi, c, ci, key) {
  el.classList.add("cand-target");   // ドラッグを始めると、足せる場所として点線で目立たせる
  el.ondragover = (e) => {
    if (!drag || drag.type !== "answer" || visibleIds(c).includes(drag.id)) return;
    e.preventDefault();
    if (!el.classList.contains("drop-target")) { clearDropTarget(); el.classList.add("drop-target"); }
  };
  el.ondragleave = (e) => { if (!el.contains(e.relatedTarget)) el.classList.remove("drop-target"); };
  el.ondrop = (e) => {
    e.preventDefault();
    clearDropTarget();
    document.body.classList.remove("dragging-answer");
    if (!drag || drag.type !== "answer" || visibleIds(c).includes(drag.id)) return;
    const id = drag.id;
    drag = null;
    if (key) openGroups.add(key);   // 足した先の「回答を見る」を開いておく
    editCandidate(mi, ci, (x) => {
      if ((x.removed || []).includes(id)) x.removed = x.removed.filter((v) => v !== id);
      else x.added = (x.added || []).concat([id]);
      x.unchecked = (x.unchecked || []).filter((v) => v !== id);
    }, true);
  };
}

// 「回答を見る」の開け閉め（開いているかは openGroups に覚えておく）
function groupToggle(items, key) {
  const toggle = document.createElement("button");
  toggle.className = "toggle";
  toggle.type = "button";
  const show = () => {
    items.hidden = !openGroups.has(key);
    toggle.textContent = items.hidden ? "回答を見る ▼" : "閉じる ▲";
  };
  toggle.onclick = (e) => {
    e.preventDefault();
    if (openGroups.has(key)) openGroups.delete(key); else openGroups.add(key);
    show();
  };
  show();
  return toggle;
}

function addCandidateCards(bubble, msg, index) {
  if (msg.names) { addNameCandidates(bubble, msg, index); return; }   // カテゴリー名の案は、案ごとに作成ボタンを付ける形で出す
  const many = msg.creates.length > 1;
  const done = msg.create_status === "done";   // 作成・中止のあと：採用した回答にだけチェックを付けて表示（変えられない）
  const cards = document.createElement("div");
  cards.className = "cards";
  msg.creates.forEach((c, ci) => {
    const key = `${index}:${ci}`;
    const items = candidateItems(msg, index, c, ci, done, many ? "group-items" : "cards");
    if (!many) {
      items.style.marginTop = "0";
      cards.appendChild(items);
      if (!done) acceptAnswerDrop(cards, msg, index, c, ci, null);
      return;
    }
    const group = document.createElement("div");
    group.className = "group";
    const head = document.createElement("label");
    head.className = "group-head";
    const cb = document.createElement("input");
    cb.type = "checkbox";
    cb.checked = done ? !!c.made : !c.skip;
    cb.disabled = done;
    cb.onchange = () => { c.skip = !cb.checked; group.classList.toggle("off", !cb.checked); save(); };
    if (!cb.checked) group.classList.add("off");
    const name = document.createElement("span");
    const total = visibleIds(c).length;
    const people = c.people != null ? `${candidatePeople(c)}人・` : "";
    name.textContent = done
      ? `${c.category}（${people}候補${total}件` + (c.made ? `中、${c.adopted.length}件で作成）` : "、作成しなかった）")
      : `${c.category}（${people}回答${total}件）`;
    head.append(cb, name, groupToggle(items, key));
    group.append(head, items);
    cards.appendChild(group);
    if (!done) acceptAnswerDrop(group, msg, index, c, ci, key);
  });

  if (done) { bubble.appendChild(cards); return; }   // 作成・中止のあとはボタンを出さない

  const buttons = document.createElement("div");
  buttons.className = "card-buttons";
  const cancel = document.createElement("button");
  cancel.textContent = "作成しない";
  cancel.onclick = () => {
    msg.creates.forEach((c) => { c.made = false; c.adopted = []; });
    finishCandidates(msg, many ? "カテゴリーは作成しませんでした" : `「${msg.creates[0].category}」は作成しませんでした`);
  };
  const ok = document.createElement("button");
  ok.className = "primary";
  ok.textContent = many ? "選んだカテゴリーを作成" : "選んだ回答で作成";
  ok.onclick = () => {
    const made = [], skipped = [];
    msg.creates.forEach((c) => { c.made = false; c.adopted = []; });   // 作らなかったカテゴリーは「作成しなかった」
    msg.creates.filter((c) => !c.skip).forEach((c) => {
      if (state.boxes.some((b) => b.name === c.category)) {   // 候補を出した後に同じ名前の行ができていた場合
        skipped.push(c.category);
        return;
      }
      const ids = visibleIds(c).filter((id) => !(c.unchecked || []).includes(id));
      c.made = true;      // 作ったカテゴリーと、採用した回答（履歴に残して、AI にも渡す）
      c.adopted = ids;
      state.boxes.push({ name: c.category, items: ids.map((id) => ({ id: id })) });   // 置き場所は Tier表の一番下（要件30）
      scrollToEnd = true;
      made.push(`「${c.category}」` + (many ? "" : `（回答${ids.length}件）`));
    });
    let result = made.length ? `${made.join("")}を作成しました` : "カテゴリーは作成しませんでした";
    if (skipped.length) result += `（${skipped.map((n) => `「${n}」`).join("")}は既にあるため、作成しませんでした）`;
    finishCandidates(msg, result);
  };
  buttons.append(cancel, ok);
  if (!many) bubble.appendChild(cards), bubble.appendChild(createLabel(msg.creates[0].category));   // 作成ボタンのすぐ上に、カテゴリー名を青字で出す
  else bubble.appendChild(cards);
  bubble.appendChild(buttons);

  // Enter でそのまま作成に進めるようにする
  //   ・新しく届いた候補では、作成ボタンを最初から選んだ状態（フォーカス）にしておく
  //   ・チェックを付け外ししたあと（チェックボックスにフォーカスがあるとき）も、Enter で作成する
  cards.onkeydown = (e) => {
    if (e.key === "Enter" && !e.isComposing && e.target.tagName === "INPUT") { e.preventDefault(); ok.click(); }
  };
  const key = String(index);
  if (index === chat().length - 1 && !focusedCandidates.has(key)) {
    focusedCandidates.add(key);
    setTimeout(() => ok.focus(), 0);   // 画面に表示されてからフォーカスする
  }
}

// ===== カテゴリー名の案の候補：案ごとに「回答を見る」の中で作る =====
//   案の名前の横のチェックと、全体の「作成しない／選んだカテゴリーを作成」は出さない
//   「回答を見る」を開くと、回答ごとのチェック・×と「このカテゴリーを作成」ボタンが出る。押した案だけを作る（ほかの案はそのまま）
//   作った案（c.done）は、採用した回答にだけチェックが付いた形で残す。全部の案を作り終えたら、メッセージも作成済みにする
function addNameCandidates(bubble, msg, index) {
  const cards = document.createElement("div");
  cards.className = "cards";
  msg.creates.forEach((c, ci) => {
    const key = `${index}:${ci}`;
    const done = !candidateOpen(msg, c);
    const group = document.createElement("div");
    group.className = "group" + (done && !c.made ? " off" : "");
    const head = document.createElement("div");
    head.className = "group-head";
    const name = document.createElement("span");
    const total = visibleIds(c).length;
    name.textContent = done
      ? `${c.category}（${candidatePeople(c)}人・候補${total}件` + (c.made ? `中、${c.adopted.length}件で作成）` : "、作成しなかった）")
      : `${c.category}（${candidatePeople(c)}人・回答${total}件）`;
    const items = candidateItems(msg, index, c, ci, done, "group-items");
    head.append(name, groupToggle(items, key));
    group.append(head, items);
    cards.appendChild(group);
    if (done) return;

    // 「回答を見る」の中の作成ボタン（チェックが付いた回答で、この案だけを作る）
    const buttons = document.createElement("div");
    buttons.className = "card-buttons";
    const ok = document.createElement("button");
    ok.className = "primary";
    ok.textContent = "このカテゴリーを作成";
    ok.onclick = () => {
      c.done = true;
      if (state.boxes.some((b) => b.name === c.category)) {   // 案を出した後に同じ名前の行ができていた場合
        c.made = false;
        c.adopted = [];
        addCreateResult(msg, `「${c.category}」は既にあるため、作成しませんでした`);
      } else {
        const ids = visibleIds(c).filter((id) => !(c.unchecked || []).includes(id));
        c.made = true;   // 作ったカテゴリーと、採用した回答（履歴に残して、AI にも渡す）
        c.adopted = ids;
        state.boxes.push({ name: c.category, items: ids.map((id) => ({ id: id })) });   // 置き場所は Tier表の一番下（要件30）
        scrollToEnd = true;
        addCreateResult(msg, `「${c.category}」（回答${ids.length}件）を作成しました`);
      }
      if (msg.creates.every((x) => x.done)) msg.create_status = "done";
      save();   // 行の作成は Ctrl + Z で戻せる
      renderChat(true);
    };
    buttons.appendChild(ok);
    items.appendChild(createLabel(c.category));   // 作成ボタンのすぐ上に、作るカテゴリー名を青字で出す
    items.appendChild(buttons);
    acceptAnswerDrop(group, msg, index, c, ci, key);
  });
  bubble.appendChild(cards);
}

// ===== いくつかに分けたとき（msg.split）：入れる先を選ぶ表 =====
// 1行が1件の回答、列は AI が出した案と、右端の「その他」。回答ごとにラジオボタンで入れる先を1つ選ぶ
//   最初の選択は AI が入れた案。どの案にも入らなかった回答は「その他」（split.choice：{回答の番号: 列の番号（その他は -1）}）
//   分け方の観点は決め打ちしない（前向き／後ろ向き以外の分け方でも同じ表）
//   ラジオボタンの選び直しは、作成・中止の前なら Ctrl + Z で戻せる
//   ボタンは 1 つにまとめる：分けた元がカテゴリーなら「「○○」を分けたカテゴリーに置き換える」
//   （元のカテゴリーを削除して、列ごとに新しいカテゴリーを作る。回答が 0 件の列は作らない。「その他」は「○○（その他）」という名前で作る）
//   ほかのカテゴリーにも入っている回答には「「○○」に割当済」と書く（分けた元のカテゴリーは書かない）
function splitAt(op) {
  const msg = chat()[op.mi];
  return msg && msg.split && msg.split.status !== "done" ? msg : null;
}
function applySplitChoice(op, snapshot) {
  chat()[op.mi].split.choice = JSON.parse(snapshot);
  save();
  renderChat(true);
}
function splitOtherName(sp) {
  return sp.source ? `${sp.source}（その他）` : "その他";
}
// 列（案と「その他」）ごとの回答の番号。最後が「その他」
function splitColumns(sp) {
  const cols = sp.groups.map(() => []).concat([[]]);
  sp.scope.forEach((id) => {
    const k = Number(sp.choice[id] ?? -1);
    cols[k >= 0 && k < sp.groups.length ? k : cols.length - 1].push(id);
  });
  return cols;
}
function addSplitTable(bubble, msg, index) {
  const sp = msg.split;
  const done = sp.status === "done";
  const cols = splitColumns(sp);
  const names = sp.groups.map((g) => g.name).concat(["その他"]);
  const wrap = document.createElement("div");
  wrap.className = "split-wrap";
  const table = document.createElement("table");
  table.className = "split-table" + (done ? " done" : "");
  const head = document.createElement("tr");
  head.appendChild(document.createElement("th"));
  names.forEach((n, k) => {
    const th = document.createElement("th");
    if (k === names.length - 1) th.className = "other";
    th.textContent = n;
    const count = document.createElement("span");
    count.className = "count";
    count.textContent = `${cols[k].length}件`;
    th.appendChild(count);
    head.appendChild(th);
  });
  table.appendChild(head);
  sp.scope.filter((id) => answerOf(id)).forEach((id) => {
    const tr = document.createElement("tr");
    tr.dataset.id = id;
    if (!done) tr.classList.add("cand-card");   // 回答一覧の回答にカーソルを合わせると、この行も目立つ
    const td = document.createElement("td");
    td.className = "answer-cell";
    td.textContent = label(id);
    const owners = state.boxes.filter((b) => b.name !== sp.source && b.items.some((it) => it.id === id)).map((b) => `「${b.name}」`);
    if (owners.length && !done) {
      const note = document.createElement("div");
      note.className = "assigned";
      note.textContent = owners.join("") + "に割当済";
      td.appendChild(note);
    }
    tr.appendChild(td);
    linkAnswer(td, [id]);
    const current = Number(sp.choice[id] ?? -1);
    names.forEach((_, k) => {
      const value = k === names.length - 1 ? -1 : k;
      const cell = document.createElement("td");
      cell.className = "radio";
      const rb = document.createElement("input");
      rb.type = "radio";
      rb.name = `split-${index}-${id}`;
      rb.checked = (current >= 0 && current < sp.groups.length ? current : -1) === value;
      rb.disabled = done;
      rb.onchange = () => {
        const before = JSON.stringify(sp.choice);
        sp.choice[id] = value;
        pushHistory({ type: "split", mi: index, before: before, after: JSON.stringify(sp.choice) });
        save();
        renderChat(true);   // 列の件数を数え直す
      };
      cell.onclick = (e) => { if (!done && e.target !== rb && !rb.checked) { rb.checked = true; rb.onchange(); } };   // マスのどこを押しても選べる
      cell.appendChild(rb);
      tr.appendChild(cell);
    });
    table.appendChild(tr);
  });
  wrap.appendChild(table);
  bubble.appendChild(wrap);
  if (done) return;

  const buttons = document.createElement("div");
  buttons.className = "card-buttons split-buttons-wrap";   // ボタンの文が長いので、入りきらなければ折り返す
  const cancel = document.createElement("button");
  cancel.textContent = "作成しない";
  cancel.onclick = () => {
    sp.status = "done";
    sp.made = false;
    msg.create_result = "分けたカテゴリーは作成しませんでした";
    save();
    renderChat(true);
    chatText.focus();
  };
  const source = sp.source && state.boxes.some((b) => b.name === sp.source) ? sp.source : "";
  const ok = document.createElement("button");
  ok.className = "primary";
  ok.textContent = source ? `「${source}」を分けたカテゴリーに置き換える` : "分けたカテゴリーを作成";
  ok.title = source ? `「${source}」を削除して、表の列ごとに新しいカテゴリーを作ります（Ctrl + Z で戻せます）` : "表の列ごとに新しいカテゴリーを作ります";
  ok.onclick = () => {
    const made = [], skipped = [];
    const finalNames = sp.groups.map((g) => g.name).concat([splitOtherName(sp)]);
    if (source) state.boxes = state.boxes.filter((b) => b.name !== source);   // 元のカテゴリーを削除
    splitColumns(sp).forEach((ids, k) => {
      if (!ids.length) return;   // 回答が 0 件の列は作らない
      const name = finalNames[k];
      if (state.boxes.some((b) => b.name === name)) { skipped.push(name); return; }
      state.boxes.push({ name: name, items: ids.map((id) => ({ id: id })) });   // 置き場所は Tier表の一番下（要件30）
      made.push(`「${name}」（回答${ids.length}件）`);
    });
    scrollToEnd = true;
    sp.status = "done";
    sp.made = made.length > 0;
    let result = (source ? `「${source}」を削除し、` : "") + (made.length ? `${made.join("")}を作成しました` : "カテゴリーは作成しませんでした");
    if (skipped.length) result += `（${skipped.map((n) => `「${n}」`).join("")}は既にあるため、作成しませんでした）`;
    msg.create_result = result;
    save();   // 元のカテゴリーの削除と、新しいカテゴリーの作成は、Ctrl + Z 1回でまとめて戻せる
    renderChat(true);
    chatText.focus();
  };
  buttons.append(cancel, ok);
  bubble.appendChild(buttons);
}

// 作成ボタンのすぐ上に出す、作るカテゴリー名（青字）
function createLabel(name) {
  const el = document.createElement("div");
  el.className = "create-label";
  el.textContent = name;
  return el;
}

// 作成の結果の 1 行を足す（カテゴリー名の案は 1 つずつ作るので、結果も 1 行ずつ増える）
function addCreateResult(msg, line) {
  msg.create_result = msg.create_result ? msg.create_result + "\n" + line : line;
}

function finishCandidates(msg, result) {
  msg.create_result = result;   // 結果の 1 行を出す（候補の一覧も、採用した回答にチェックが付いた形で残す）
  msg.create_status = "done";
  save();                       // 行の作成は Ctrl + Z で戻せる
  renderChat(true);
  chatText.focus();             // 続けて次のメッセージを入力できるように
}

// ===== 対話で挙げた回答 =====
// AI は回答の番号だけを返す。回答の文と件数は、ここで回答一覧から出す（回答一覧に無い回答は出ない）
function addAnswerList(bubble, msg) {
  const ids = msg.answers.filter((id) => answerOf(id));
  const list = document.createElement("div");
  list.className = "answer-list";
  const head = document.createElement("div");
  head.className = "answer-list-head";
  head.textContent = `回答 ${ids.length}件`;
  list.appendChild(head);
  ids.forEach((id) => {
    const a = document.createElement("div");
    a.textContent = answerOf(id).text;
    linkAnswer(a, [id]);   // カーソルを合わせると、回答一覧・行の中の同じ回答を目立たせる
    list.appendChild(a);
  });
  bubble.appendChild(list);
}

// ===== カテゴリー名の案 =====
// 「カテゴリー名（○人）」と「回答を見る」ボタンを並べる。ボタンを押すと、その案に当てはまる回答の一覧が開く
// （作るときは、名前か「それらを作って」を送る。そのときは、ここで見た回答がそのまま候補になる）
function addNameList(bubble, msg) {
  bubble.textContent = "カテゴリー名の案です。";
  const list = document.createElement("div");
  list.className = "name-list";
  msg.names.forEach((n) => {
    const head = document.createElement("div");
    head.className = "name-head";
    const name = document.createElement("span");
    name.textContent = `・${n.name}（${n.people}人）`;
    const toggle = document.createElement("button");
    toggle.className = "toggle";
    toggle.type = "button";
    toggle.textContent = "回答を見る ▼";
    const items = document.createElement("div");
    items.className = "name-items";
    items.hidden = true;
    n.answers.forEach((id) => {
      const a = document.createElement("div");
      a.textContent = "・" + answerOf(id).text;
      linkAnswer(a, [id]);
      items.appendChild(a);
    });
    toggle.onclick = () => {
      items.hidden = !items.hidden;
      toggle.textContent = items.hidden ? "回答を見る ▼" : `閉じる ▲（${n.answers.length}件）`;
    };
    head.append(name, toggle);
    list.append(head, items);
  });
  const foot = document.createElement("div");
  foot.textContent = "作るときは、作りたい名前を送るか、「それらを作って」と送ってください。";
  bubble.append(list, foot);
}

// 候補・提案をどうしたかの結果の 1 行
function addResultLine(bubble, text) {
  const line = document.createElement("div");
  line.className = "result-line";
  line.textContent = text;
  bubble.appendChild(line);
}

// ===== 提案カード（移動・統合・名前の変更など） =====
// まだ反映・却下していない提案はカードで並べる。反映・却下したら 1 行の結果にたたむ
function addProposalCards(bubble, msg, index) {
  if (msg.status === "done") { addResultLine(bubble, msg.result); return; }
  const cards = document.createElement("div");
  cards.className = "cards";
  msg.proposals.forEach((p) => {
    const card = document.createElement("label");
    card.className = "card";
    const cb = document.createElement("input");
    cb.type = "checkbox";
    cb.checked = true;
    cb.dataset.id = p.id;
    const body = document.createElement("div");
    const desc = document.createElement("div");
    desc.className = "desc";
    desc.textContent = p.desc;
    body.appendChild(desc);
    if (p.reason) {
      const reason = document.createElement("div");
      reason.className = "reason";
      reason.textContent = "理由：" + p.reason;
      body.appendChild(reason);
    }
    card.append(cb, body);
    cards.appendChild(card);
  });
  const buttons = document.createElement("div");
  buttons.className = "card-buttons";
  const skip = document.createElement("button");
  skip.textContent = "すべて見送る";
  skip.onclick = () => finishProposals(msg, [], 0);
  const ok = document.createElement("button");
  ok.className = "primary";
  ok.textContent = "選んだものを反映";
  ok.onclick = () => {
    const ids = [...cards.querySelectorAll("input:checked")].map((cb) => Number(cb.dataset.id));
    applyProposals(msg, ids);
  };
  buttons.append(skip, ok);
  bubble.append(cards, buttons);
}

// 選ばれた提案を順番に反映する（p.id は提案カードの番号、p.answer は回答の番号）。今の分類と合わなくなっているもの（行が無い・回答が無いなど）は飛ばす
function applyProposals(msg, ids) {
  const byName = {};   // 反映を始める前の名前で行を探せるようにしておく（途中で名前を変えても迷わないように）
  state.boxes.forEach((b) => { byName[b.name] = b; });
  const alive = (b) => b && state.boxes.includes(b);
  const has = (b, id) => b.items.some((it) => it.id === id);
  let done = 0;

  msg.proposals.filter((p) => ids.includes(p.id)).forEach((p) => {
    let ok = false;
    if (p.type === "move") {
      const f = byName[p.from], t = byName[p.to];
      if (alive(f) && alive(t) && has(f, p.answer)) {
        f.items = f.items.filter((it) => it.id !== p.answer);
        if (!has(t, p.answer)) t.items.push({ id: p.answer });   // 行の最後に足す
        ok = true;
      }
    } else if (p.type === "add") {
      const t = byName[p.to];
      if (alive(t) && !has(t, p.answer)) { t.items.push({ id: p.answer }); ok = true; }
    } else if (p.type === "remove") {
      const f = byName[p.from];
      if (alive(f) && has(f, p.answer)) { f.items = f.items.filter((it) => it.id !== p.answer); ok = true; }
    } else if (p.type === "merge") {
      const f = byName[p.from], t = byName[p.to];
      if (alive(f) && alive(t) && f !== t) {
        f.items.forEach((it) => { if (!has(t, it.id)) t.items.push({ id: it.id }); });
        t.name = p.new_name;
        state.boxes.splice(state.boxes.indexOf(f), 1);
        ok = true;
      }
    } else if (p.type === "rename") {
      const b = byName[p.box];
      if (alive(b)) { b.name = p.new_name; ok = true; }
    } else if (p.type === "create") {
      if (!state.boxes.some((b) => b.name === p.name)) {
        state.boxes.push({ name: p.name, items: (p.ids || []).map((id) => ({ id: id })) });   // 置き場所は一番下（要件30と同じ）
        scrollToEnd = true;
        ok = true;
      }
    } else if (p.type === "delete") {
      const b = byName[p.box];
      if (alive(b)) { state.boxes.splice(state.boxes.indexOf(b), 1); ok = true; }
    }
    if (ok) done++;
  });
  finishProposals(msg, ids, done);
}

function finishProposals(msg, ids, done) {
  const total = msg.proposals.length;
  if (ids.length === 0) msg.result = `${total}件の提案をすべて見送りました`;
  else {
    msg.result = `${total}件中${done}件を反映しました`;
    if (done < ids.length) msg.result += `（${ids.length - done}件は今の分類と合わず、反映できませんでした）`;
  }
  msg.status = "done";
  save();   // 分類結果の変更は Ctrl + Z でまとめて戻せる
  renderChat();
}

// ===== APIキーとモデルの選択 =====
// 「接続」を押す → 新しいキーを Python に送る（new_key）→ Python が使えるモデルの一覧を取ってきて、
// 接続できたら、「このブラウザーに保存する」にチェックがあればキーをこのブラウザーに保存する。画面には末尾4文字だけ出す
// 保存済みのキーがあるときは、開いたときに自動で接続し、「変更」ボタンで別のキーに変えられる
const apiKeyInput = document.getElementById("api-key");
const modelSelect = document.getElementById("model");
let editingKey = false;   // 「変更」を押して、新しいキーを入力しているところ

document.getElementById("filter").addEventListener("change", () => render());

function renderModels() {
  const ks = state.key_status;
  const isError = !!ks && ks !== "ok" && ks !== "checking";
  const hasKey = !!state.key_hint;                 // 使っている（保存済みの）キーがある
  // キーが無いとき・「変更」中・新しいキーで失敗したときは入力欄を出す
  const showInput = !hasKey || editingKey || isError;
  document.getElementById("key-saved-row").hidden = showInput;
  document.getElementById("key-input-row").hidden = !showInput;
  // 保存済みのキーがあるときだけ「キャンセル」（＝保存済みのキーに戻す）を出す
  document.getElementById("api-cancel").hidden = !(hasKey && showInput);
  document.getElementById("key-save-row").hidden = !showInput;
  document.getElementById("key-current").textContent =
    `${state.key_hint}${state.key_note ? "（" + state.key_note + "）" : ""}`;
  // マウスを乗せると詳しい説明（保存場所、または保存できなかった理由）を出す
  document.getElementById("key-current").title =
    state.key_note === "保存済み" ? "このブラウザーに保存されています（次からは自動で接続します。「消す」で消せます）"
    : state.key_note === "保存していません" ? "このブラウザーには保存していません（ページを閉じると、もう一度入力が必要です）" : state.key_note || "";

  const status = document.getElementById("key-status");
  status.className = "key-status" + (ks === "ok" ? " ok" : ks && ks !== "checking" ? " error" : "");
  status.textContent =
    ks === "" ? "未接続：AIチャットを使うには、APIキーを入力して「接続」を押してください"
    : ks === "checking" ? "確認中…"
    : ks === "ok" ? `接続済み（使えるモデル ${state.models.length} 個）`
    : ks;   // エラーのメッセージ

  modelSelect.innerHTML = "";
  if (state.models.length === 0) {
    modelSelect.add(new Option("APIキーを接続すると選べます", ""));
    modelSelect.disabled = true;
    return;
  }
  modelSelect.disabled = false;
  state.models.forEach((m) => modelSelect.add(new Option(`${m.name}（${m.id}）`, m.id)));
  modelSelect.value = state.model;
}

function connectKey() {
  const key = apiKeyInput.value.trim();
  if (!key) { apiKeyInput.focus(); return; }
  state.new_key = key;
  state.key_save = document.getElementById("api-save").checked;   // このブラウザーに保存するか
  state.key_status = "checking";
  apiKeyInput.value = "";
  editingKey = false;
  save();
  renderModels();
}

// 「消す」：このブラウザーに保存したキーを消して、接続を切る
document.getElementById("api-forget").onclick = () => {
  state.key_forget = true;
  state.key_status = "checking";
  save();
  renderModels();
};
// 「変更」：新しいキーの入力欄を出す
document.getElementById("api-change").onclick = () => {
  editingKey = true;
  renderModels();
  apiKeyInput.focus();
};
// 「キャンセル」：入力欄を閉じる。新しいキーで失敗していたときは、保存済みのキーでつなぎ直す
document.getElementById("api-cancel").onclick = () => {
  editingKey = false;
  apiKeyInput.value = "";
  if (state.key_status !== "ok" && state.key_status !== "checking") {
    state.new_key = "";
    state.key_status = "checking";
    save();
  }
  renderModels();
};
document.getElementById("api-connect").onclick = connectKey;
apiKeyInput.onkeydown = (e) => { if (e.key === "Enter" && !e.isComposing) { e.preventDefault(); connectKey(); } };

// モデルを選択：選んだモデルで AI を呼び出す
modelSelect.onchange = (e) => { state.model = e.target.value; save(); };

// Tier表のカテゴリー名のボックスの色（上の行から順に。行が多いときは繰り返す）
const TIER_COLORS = ["#ff7f7f", "#ffbf7f", "#ffdf7f", "#ffff7f", "#bfff7f", "#7fff7f", "#7fffff", "#7fbfff", "#bf7fff"];

// 回答一覧の文字の大きさの決まり
const MIN_FONT = 10;      // 全件を枠に収めるときの、文字の最小の大きさ（これより小さくなるならスクロールにする）
const SCROLL_FONT = 11;   // スクロールにしたときの文字の大きさ
const SCROLL_W = 170;     // スクロールにしたときの、ボックス 1 つの最小の幅（px）

// ===== 画面を描く =====
// カテゴリー名のボックスと回答の部分の境目（つまみ）。左右にドラッグすると、全部の行のカテゴリー名のボックスの幅が変わる
//   幅は state.label_w（px。拡大・縮小する前の大きさ）に保存する。60px 〜 表の幅の 60% まで。Ctrl + Z の対象外
function labelResizer(tier, cat) {
  const handle = document.createElement("div");
  handle.className = "label-resize";
  handle.title = "左右にドラッグして、カテゴリー名の幅を変えます";
  handle.onmousedown = (e) => {
    e.preventDefault();
    e.stopPropagation();
    cat.draggable = false;   // 行の並べ替えのドラッグが始まらないようにする
    hideTip();
    const startX = e.clientX, startW = cat.offsetWidth;
    const maxW = Math.max(60, tier.offsetWidth * 0.6);
    let w = startW;
    document.body.classList.add("label-resizing");
    const move = (ev) => {
      w = Math.round(Math.min(maxW, Math.max(60, startW + (ev.clientX - startX) / zoom)));   // 拡大・縮小しているときも、マウスの動きに合わせる
      tier.style.setProperty("--label-w", w + "px");
    };
    const up = () => {
      document.removeEventListener("mousemove", move);
      document.removeEventListener("mouseup", up);
      document.body.classList.remove("label-resizing");
      cat.draggable = true;
      if (w !== startW) { state.label_w = w; save(); }
    };
    document.addEventListener("mousemove", move);
    document.addEventListener("mouseup", up);
  };
  handle.onclick = (e) => e.stopPropagation();
  handle.ondblclick = (e) => e.stopPropagation();   // つまみのダブルクリックで名前の編集にならないようにする
  return handle;
}

function render() {
  // 分類結果（Tier表）：1行＝1カテゴリー。左端にカテゴリー名のボックス、右に回答のボックスを横に並べる
  const canvas = document.getElementById("canvas");
  canvas.innerHTML = "";
  const tier = document.createElement("div");
  tier.className = "tier";
  canvas.appendChild(tier);
  if (state.label_w) tier.style.setProperty("--label-w", state.label_w + "px");
  // どの行の上でもない場所：回答一覧の回答を落とすと、その回答だけを入れた新しい行を一番下に作る
  //                         （行の中の回答を落としても何も変わらない）
  canvas.ondragover = (e) => {
    clearDropTarget(); resetRowHover(); hideMarker();
    if (drag && drag.type === "answer") e.preventDefault();
  };
  canvas.ondrop = (e) => {
    if (!drag || drag.type !== "answer") return;
    e.preventDefault();
    createRowFromAnswer();
  };
  if (state.boxes.length === 0) {
    const empty = document.createElement("div");
    empty.className = "tier-empty";
    empty.textContent = "カテゴリーはまだありません。AIチャット・「＋ カテゴリーを作る」で作るか、回答一覧の回答をここへドラッグしてください";
    tier.appendChild(empty);
  }
  state.boxes.forEach((box, b) => {
    const rowEl = document.createElement("div");
    rowEl.className = "row";

    // カテゴリー名のボックス：カテゴリー名と、行の中の回答の件数・回答者の人数。ダブルクリックで名前だけ編集
    //   ドラッグして別の行のカテゴリー名の上下の端で離すとあいだに入れる、真ん中で離すと入れ替え、回答の部分で離すと合体
    const cat = document.createElement("div");
    cat.className = "category";
    cat.style.background = TIER_COLORS[b % TIER_COLORS.length];
    const catName = document.createElement("span");
    catName.textContent = box.name;
    // 名前の下に「回答 ○件」（行の中の回答のボックスの数）と「回答者 ○人」（その回答をした人の数）を 1 つずつ別の行に出す
    const catText = document.createElement("div");
    catText.appendChild(catName);
    // 回答者の人数：同じ人の回答が複数入っていても 1 人と数える
    const people = new Set(box.items.map((it) => answerOf(it.id).respondent)).size;
    [`回答 ${box.items.length}件`, `回答者 ${people}人`].forEach((s) => {
      const n = document.createElement("span");
      n.className = "cat-num";
      n.textContent = s;
      catText.appendChild(n);
    });
    cat.appendChild(catText);
    // ×：このカテゴリー（行）を削除する（Ctrl + Z で元に戻せる）
    const del = document.createElement("button");
    del.className = "delete-box";
    del.textContent = "×";
    del.title = "このカテゴリーを削除";
    del.onclick = () => { state.boxes.splice(state.boxes.indexOf(box), 1); save(); };
    cat.appendChild(del);
    cat.draggable = true;
    cat.ondragstart = (e) => {
      if (e.target !== cat) return;
      drag = { type: "row", from: b };
      hideTip();
    };
    cat.ondblclick = () => { cat.draggable = false; edit(catName, (text) => { box.name = text; }); };
    cat.appendChild(labelResizer(tier, cat));
    rowEl.appendChild(cat);

    // 回答のボックス：横に並べる（入りきらなければ折り返す）。×で行から外す
    const itemsEl = document.createElement("div");
    itemsEl.className = "items";
    box.items.forEach((it, i) => {
      const item = makeCard("item", it.id);
      item.querySelector(".card-text").classList.add("item-text");   // 回答内容は 2 行で省略する
      item.ondragstart = () => { drag = { type: "item", from: b, index: i }; };
      const x = document.createElement("button");
      x.className = "remove";
      x.textContent = "×";
      x.title = "行から外す";
      x.onclick = () => { box.items.splice(i, 1); save(); };
      item.appendChild(x);
      item.append(itemResizer(item, "w"), itemResizer(item, "h"), itemResizer(item, "both"));
      itemsEl.appendChild(item);
    });
    rowEl.appendChild(itemsEl);

    // この行へのドロップ
    rowEl.ondragover = (e) => {
      e.stopPropagation();   // 下の「どの行の上でもない場所」の処理を動かさない
      if (!drag) return;
      if (drag.type === "row") {
        e.preventDefault();
        clearDropTarget();
        // 重ねる場所で、することを分ける（行と行のあいだに余白が無いため、あいだに入れるのはカテゴリー名の上下の端で行う）
        //   ・カテゴリー名のボックスの上下の端（高さの 1/4、最大 16px）→ 行と行のあいだに入れる（緑の線）
        //   ・カテゴリー名のボックスの真ん中あたり → 2 つの行の位置を入れ替える（青の点線）
        //   ・回答の部分 → 2 つの行を合体する（オレンジの点線）
        //   自分の行の上では、何もしない
        resetRowHover();
        hideMarker();
        drag.at = null;
        if (drag.from === b) return;
        if (cat.contains(e.target)) {
          const cr = cat.getBoundingClientRect();
          const edge = Math.min(16, cr.height / 4);
          if (e.clientY < cr.top + edge || e.clientY > cr.bottom - edge) {
            const after = e.clientY > cr.top + cr.height / 2;
            const r = rowEl.getBoundingClientRect();
            drag.at = b + (after ? 1 : 0);
            showMarker(r.left, (after ? r.bottom : r.top) - 2, r.width, 4);
          } else {
            drag.swap = b;
            setSwap(rowEl);
          }
        } else {
          drag.merge = b;
          setMerge(rowEl);
        }
        return;
      }
      setMerge(null);
      const has = box.items.some((it) => it.id === (drag.type === "answer" ? drag.id : state.boxes[drag.from].items[drag.index].id));
      // 回答一覧からの回答で、この行にすでにある → 何も起きないので、色も線も出さない
      if (drag.type === "answer" && has) { clearDropTarget(); hideMarker(); return; }
      e.preventDefault();
      // 別の行から移動してくる回答・回答一覧から入れる回答なら、この行の色を変えて移動先を分かりやすくする
      //   （同じ行の中での並べ替えでは変えない）
      if (drag.type === "answer" || drag.from !== b) {
        if (!rowEl.classList.contains("drop-target")) { clearDropTarget(); rowEl.classList.add("drop-target"); }
      } else clearDropTarget();
      // 別の行から移動してくる回答が、この行にすでにある → 離すと 1 つにまとまる（入る位置の線は出さない）
      if (drag.type === "item" && drag.from !== b && has) { hideMarker(); return; }
      showInsertMarker(itemsEl, insertIndex(itemsEl, e.clientX, e.clientY));
    };
    rowEl.ondragleave = (e) => {
      if (!rowEl.contains(e.relatedTarget)) {
        rowEl.classList.remove("drop-target", "merge-target", "swap-target"); hideMarker();
        if (drag && (drag.swap === b || drag.merge === b)) resetRowHover();   // 重ねていた行から出たら、入れ替え・合体をやめる
      }
    };
    rowEl.ondrop = (e) => {
      e.preventDefault();
      e.stopPropagation();
      const at = insertIndex(itemsEl, e.clientX, e.clientY);
      clearDropTarget(); setMerge(null); hideMarker();
      if (!drag) return;
      if (drag.type === "row") {
        setSwap(null);
        if (drag.merge != null) mergeRows(drag.from, drag.merge);
        else if (drag.swap != null) swapRows(drag.from, drag.swap);
        else if (drag.at != null) moveRow(drag.from, drag.at);
        drag = null;
        return;
      }
      dropOnRow(b, at);
    };
    tier.appendChild(rowEl);
  });
  fitCanvas();
  renderGraph();

  // 回答一覧（回答の数に応じて大きさを調整）
  const listEl = document.getElementById("list");
  listEl.innerHTML = "";
  // 横長の枠に全件が収まるように、列数と行数を決める（1つのボックスが横:縦 = 4:1 に近くなる列数）
  const n = state.answers.length;
  const W = listEl.clientWidth, H = listEl.clientHeight;
  let cols = 1, best = Infinity;
  for (let c = 1; c <= n; c++) {
    const r = Math.ceil(n / c);
    const diff = Math.abs(Math.log((W / c) / (H / r) / 4));
    if (diff < best) { best = diff; cols = c; }
  }
  let rows = Math.ceil(n / cols);
  // 文字の大きさ：一番長い回答が 1 つのボックスに収まる大きさ（12px から少しずつ小さくして探す）
  //   回答内容の行数＋回答者IDの 1 行が入る大きさ
  const longest = Math.max(...state.answers.map((a) => a.text.length));
  const fits = (fs, cw, ch) => (Math.ceil(longest * fs / cw) + 1) * fs * 1.3 <= ch;
  let fs = 12;
  while (fs > MIN_FONT && !fits(fs, W / cols - 16, H / rows - 8)) fs -= 0.5;

  if (fits(fs, W / cols - 16, H / rows - 8)) {
    // 全件が枠に収まる：これまでどおり、枠を均等に割った大きさにする
    listEl.classList.remove("scroll");
    listEl.style.gridTemplateColumns = `repeat(${cols}, 1fr)`;
    listEl.style.gridTemplateRows = `repeat(${rows}, 1fr)`;
    listEl.style.gridAutoRows = "";
  } else {
    // 件数が多くて、文字を小さくしても収まらない：スクロールにする
    //   ボックスの幅は SCROLL_W 以上、文字は SCROLL_FONT で固定。高さは中身に合わせる（最低 3 行分：回答内容 2 行＋回答者ID）
    fs = SCROLL_FONT;
    cols = Math.max(1, Math.floor((W + 4) / (SCROLL_W + 4)));
    listEl.classList.add("scroll");
    listEl.style.gridTemplateColumns = `repeat(${cols}, 1fr)`;
    listEl.style.gridTemplateRows = "";
    listEl.style.gridAutoRows = `minmax(${Math.ceil(fs * 1.3 * 3 + 6)}px, auto)`;
  }
  listEl.style.fontSize = fs + "px";
  // 各回答が行で使われている回数 → 0：未使用、1：1回、2：2回以上
  const count = {};
  state.boxes.forEach((box) => box.items.forEach((it) => { count[it.id] = (count[it.id] || 0) + 1; }));
  const level = (id) => Math.min(2, count[id] || 0);

  // 並び順：並べ替えた順（list_order）があればその順、無ければ回答の番号の順
  const order = listOrder().map(answerOf);

  // 表示の絞り込み：選んだ種類の回答だけを表示（大きさは全件のときのまま）
  const filter = document.getElementById("filter").value;
  const shown = filter === "all" ? order : order.filter(({ id }) => level(id) === Number(filter));
  if (shown.length === 0) {
    const msg = document.createElement("div");
    msg.className = "empty-msg";
    msg.textContent = "該当する回答はありません";
    listEl.appendChild(msg);
  }

  shown.forEach(({ id }) => {
    const card = makeCard("answer used" + level(id), id);
    if (id === mergeSrc) card.classList.add("merge-src");   // 合体モード：合体させる回答
    if (mergeFrom != null && id === mergeFrom) card.classList.add("merge-from-answer");   // 合体の画面を開いている間：合体元
    if (mergeFrom != null && id === editId) card.classList.add("merge-to-answer");       // 合体の画面を開いている間：合体先
    card.ondragstart = () => {
      drag = { type: "answer", id: id, merge: id === mergeSrc };   // merge：ほかの回答に落とすと合体（並べ替えではなく）
      document.body.classList.add("dragging-answer");   // 候補カードの「足せる場所」を点線で目立たせる
    };
    listEl.appendChild(card);
  });

  // 行の回答を回答一覧にドロップしたら、行から外す
  // 回答一覧の回答を回答一覧の中でドロップしたら、並べ替える（回答の上：入れ替え、回答の左右の端：その間に入れる）
  const listBox = document.querySelector(".list");
  listBox.ondragover = (e) => {
    if (!drag) return;
    if (drag.type === "item") { e.preventDefault(); return; }
    if (drag.type !== "answer") return;
    e.preventDefault();
    if (drag.merge) { showMergeTarget(e); return; }
    showListTarget(listTarget(e));
  };
  listBox.ondragleave = (e) => { if (!listBox.contains(e.relatedTarget)) { showListTarget(null); showMergeTarget(null); } };
  listBox.ondrop = (e) => {
    if (!drag) return;
    e.preventDefault();
    if (drag.type === "item") {
      state.boxes[drag.from].items.splice(drag.index, 1);
    } else if (drag.type === "answer" && drag.merge) {
      // 合体モード：落とした先の回答と合体する画面を出す
      const el = e.target.closest && e.target.closest(".answer");
      const to = el ? Number(el.dataset.id) : null;
      const from = drag.id;
      showMergeTarget(null);
      drag = null;
      document.body.classList.remove("dragging-answer");
      if (to && to !== from) openMerge(from, to);
      return;
    } else if (drag.type === "answer") {
      const t = listTarget(e);
      showListTarget(null);
      if (!t) { drag = null; return; }
      const ord = listOrder().slice();
      const from = ord.indexOf(drag.id), to = ord.indexOf(t.id);
      if (t.mode === "swap") {
        [ord[from], ord[to]] = [ord[to], ord[from]];                 // 場所を入れ替える
      } else {
        ord.splice(from, 1);                                         // 取り出して、相手の前（後ろ）に入れる
        ord.splice(ord.indexOf(t.id) + (t.mode === "after" ? 1 : 0), 0, drag.id);
      }
      state.list_order = ord;
    }
    drag = null;
    save();
  };

  // 分類結果の回答のボックスの大きさを、回答一覧の回答のボックスに合わせる（幅と文字の大きさ）
  //   回答一覧のボックスは枠の幅や件数で変わるので、描くたびに測り直す（表示している回答が無いときは前の大きさのまま）
  //   利用者が右下のつまみで大きさを変えたときは、その倍率（state.item_scale）を掛ける
  //   回答一覧がこの窓に無いとき（別の窓に分けたとき）は、回答一覧の窓から届いた大きさを使う
  const sample = hasPanel("list") ? listEl.querySelector(".answer") : null;
  if (sample) {
    const nb = { w: sample.offsetWidth, font: parseFloat(getComputedStyle(sample).fontSize) };
    if (!itemBase || nb.w !== itemBase.w || nb.font !== itemBase.font) window.host.itemBase(nb);
    itemBase = nb;
  }
  if (!itemBase) itemBase = { w: 160, font: 12 };
  applyItemSize();

}

// 回答の番号（ID）から回答を探す：{id, text, respondent}（番号は 1, 2, 3, … の並び順）
function answerOf(id) {
  return state.answers[id - 1];
}
// 1 行で出すとき（チェックボックスの一覧など）：「回答内容（回答者○）」
function label(id) {
  const a = answerOf(id);
  return `${a.text}（回答者${a.respondent}）`;
}

// 回答のボックス：回答内容の下の行に、回答者ID「回答者 ○」を出す
//   同じ文でも回答者が違えば別の回答（別のボックス）。目立たせる・同じかどうかの判断は回答の番号で行う
// ===== 分類結果の回答のボックスの大きさ =====
// 全部の回答のボックスが、まとめて同じ大きさになる。3 つのつまみで変える
//   ・右下の角（both）：幅と文字の大きさを同じ倍率で変える（state.item_scale。高さも一緒に変わる）
//   ・右の端（w）：幅だけ変える（state.item_wr：幅だけに掛ける倍率）
//   ・下の端（h）：高さだけ変える（state.item_lines：回答内容を何行まで出すか。文字の大きさは変えない）
// 基準は回答一覧の回答のボックスの大きさ（itemBase）。どのつまみもダブルクリックで、その分を元に戻す。Ctrl + Z の対象外
let itemBase = null;   // 回答一覧の回答のボックスの幅（px）と文字の大きさ（px）
window.host.onItemBase((v) => { if (!hasPanel("list") && v) { itemBase = v; if (state) applyItemSize(); } });
const ITEM_SCALE_MIN = 0.5, ITEM_SCALE_MAX = 3;   // 角のつまみの倍率
const ITEM_WR_MIN = 0.4, ITEM_WR_MAX = 4;         // 右の端のつまみの倍率（幅だけ）
const ITEM_LINES_MIN = 1, ITEM_LINES_MAX = 10;    // 下の端のつまみの行数（回答内容）
function itemSize(over = {}) {
  return Object.assign({ scale: state.item_scale || 1, wr: state.item_wr || 1, lines: state.item_lines || 2 }, over);
}
function applyItemSize(size = itemSize()) {
  if (!itemBase) return;
  const canvas = document.getElementById("canvas");
  canvas.style.setProperty("--item-w", itemBase.w * size.scale * size.wr + "px");
  canvas.style.setProperty("--item-font", itemBase.font * size.scale + "px");
  canvas.style.setProperty("--item-lines", size.lines);
  fitCanvas();   // 回答のボックスの大きさが変わると行の高さも変わるので、分類結果の領域を合わせ直す
}
function itemResizer(item, mode) {
  const handle = document.createElement("div");
  handle.className = "item-resize " + mode;
  handle.title = {
    both: "ドラッグで、全部の回答のボックスの大きさを変えます（ダブルクリックで元の大きさ）",
    w: "左右にドラッグで、全部の回答のボックスの幅だけを変えます（ダブルクリックで元の幅）",
    h: "上下にドラッグで、全部の回答のボックスの高さ（回答を何行まで出すか）を変えます（ダブルクリックで元の高さ）",
  }[mode];
  handle.onmousedown = (e) => {
    e.preventDefault();
    e.stopPropagation();
    item.draggable = false;   // 回答の移動のドラッグが始まらないようにする
    hideTip();
    const startX = e.clientX, startY = e.clientY, start = itemSize();
    const startW = item.offsetWidth, startH = item.offsetHeight;
    const lineH = parseFloat(getComputedStyle(item).fontSize) * 1.3;   // 1 行の高さ
    let size = start;
    document.body.classList.add("item-resizing", mode);
    const move = (ev) => {
      const dx = (ev.clientX - startX) / zoom, dy = (ev.clientY - startY) / zoom;   // 拡大・縮小しているときも、マウスの動きに合わせる
      if (mode === "both") {
        // 右・下に引くと大きく、左・上に引くと小さく（縦横の動きの大きい方に合わせる）
        const rw = (startW + dx) / startW, rh = (startH + dy) / startH;
        const r = Math.abs(rw - 1) > Math.abs(rh - 1) ? rw : rh;
        size = itemSize({ scale: Math.round(Math.min(ITEM_SCALE_MAX, Math.max(ITEM_SCALE_MIN, start.scale * r)) * 100) / 100 });
      } else if (mode === "w") {
        const r = (startW + dx) / startW;
        size = itemSize({ wr: Math.round(Math.min(ITEM_WR_MAX, Math.max(ITEM_WR_MIN, start.wr * r)) * 100) / 100 });
      } else {
        size = itemSize({ lines: Math.min(ITEM_LINES_MAX, Math.max(ITEM_LINES_MIN, start.lines + Math.round(dy / lineH))) });
      }
      applyItemSize(size);
    };
    const up = () => {
      document.removeEventListener("mousemove", move);
      document.removeEventListener("mouseup", up);
      document.body.classList.remove("item-resizing", mode);
      item.draggable = true;
      if (JSON.stringify(size) !== JSON.stringify(start)) {
        state.item_scale = size.scale; state.item_wr = size.wr; state.item_lines = size.lines;
        save();
      }
    };
    document.addEventListener("mousemove", move);
    document.addEventListener("mouseup", up);
  };
  handle.onclick = (e) => e.stopPropagation();
  handle.ondblclick = (e) => {
    e.stopPropagation();
    if (mode === "both") { state.item_scale = 1; state.item_wr = 1; state.item_lines = 2; }   // 角：全部を元に戻す
    else if (mode === "w") state.item_wr = 1;
    else state.item_lines = 2;
    save();
  };
  return handle;
}

function makeCard(className, id) {
  const a = answerOf(id);
  const el = document.createElement("div");
  el.className = className;
  const t = document.createElement("span");
  t.className = "card-text";
  t.textContent = a.text;
  el.appendChild(t);
  const n = document.createElement("span");
  n.className = "card-num";
  n.textContent = `回答者 ${a.respondent}`;
  el.appendChild(n);
  el.draggable = true;
  // カーソルを合わせると、同じ回答のボックスを全部（別の行・回答一覧も）目立たせる
  el.dataset.id = id;
  el.onmouseenter = () => {
    if (drag) return;
    // まだ作成していない AIチャットの候補カード（.cand-card）に同じ回答があれば、それも目立たせる
    document.querySelectorAll(".item, .answer, .cand-card").forEach((o) => {
      if (Number(o.dataset.id) === id) o.classList.add("same");
    });
    showTip(el, `${a.text}\n回答者 ${a.respondent}`);
  };
  el.onmouseleave = () => { clearSame(); hideTip(); };
  if (className.split(" ").includes("answer")) {   // 回答一覧の回答だけ
    el.oncontextmenu = (e) => { e.preventDefault(); hideTip(); openCtxMenu(e.clientX, e.clientY, id); };
  }
  return el;
}

// ===== 回答の編集（回答一覧で右クリック →「回答を編集」） =====
//   回答内容を書き換える・1つの回答を複数の回答に分ける（例：「壁紙が白いし、電気は明るい」→「壁紙が白い」「電気は明るい」）
//   分けた回答：同じ回答者の回答として、番号は一番後ろ（回答の数＋1、＋2…）に付ける。回答一覧では元の回答のすぐ後ろに並べ、
//   元の回答が入っているカテゴリー（行）にも、元の回答のすぐ後ろに入れる。最初の欄の文が、元の回答の新しい内容になる
//   保存は Ctrl + Z で戻せる（回答の内容・分割・並び順・分類結果をまとめて戻す）
const ctxMenu = document.getElementById("ctx-menu");
let ctxId = null, ctxAt = 0;
function openCtxMenu(x, y, id) {
  ctxId = id;
  ctxAt = Date.now();
  ctxMenu.hidden = false;
  const w = ctxMenu.offsetWidth, h = ctxMenu.offsetHeight;
  ctxMenu.style.left = Math.min(x, window.innerWidth - w - 4) + "px";
  ctxMenu.style.top = Math.min(y, window.innerHeight - h - 4) + "px";
}
function closeCtxMenu() { ctxMenu.hidden = true; }
document.addEventListener("pointerdown", (e) => { if (!ctxMenu.contains(e.target)) closeCtxMenu(); });
document.addEventListener("scroll", () => { if (Date.now() - ctxAt > 300) closeCtxMenu(); }, true);   // 開いた直後のスクロールでは閉じない
window.addEventListener("blur", closeCtxMenu);
document.getElementById("ctx-edit").onclick = () => { closeCtxMenu(); openEdit(ctxId); };
document.getElementById("ctx-merge").onclick = () => { closeCtxMenu(); startMerge(ctxId); };

const editModal = document.getElementById("edit-modal");
const editParts = document.getElementById("edit-parts");
const editMsg = document.getElementById("edit-msg");
let editId = null;
let mergeFrom = null;   // 合体の画面のとき：合わせて消す回答の番号（null なら、ふつうの編集）
function editPartRow(text) {
  const row = document.createElement("div");
  row.className = "edit-part";
  const no = document.createElement("span");
  no.className = "part-no";
  const ta = document.createElement("textarea");
  ta.value = text;
  const del = document.createElement("button");
  del.className = "part-del";
  del.textContent = "×";
  del.title = "この欄を消す";
  del.onclick = () => {
    if (editParts.children.length <= 1) return;   // 欄は 1 つ以上残す
    row.remove();
    numberParts();
  };
  row.append(no, ta, del);
  return row;
}
// 欄が 2 つ以上のときだけ、番号（1, 2, …）と×を出す
function numberParts() {
  const rows = [...editParts.children];
  rows.forEach((r, i) => {
    r.querySelector(".part-no").textContent = rows.length > 1 ? i + 1 : "";
    r.querySelector(".part-del").style.visibility = rows.length > 1 ? "visible" : "hidden";
  });
}
function openEdit(id) {
  const a = answerOf(id);
  if (!a) return;
  editId = id;
  mergeFrom = null;
  document.getElementById("edit-title").textContent = "回答を編集";
  document.getElementById("edit-add").hidden = false;
  document.getElementById("edit-note").hidden = false;
  document.getElementById("edit-warn").hidden = true;
  document.getElementById("merge-pair").hidden = true;
  document.getElementById("edit-who").textContent = `回答者 ${a.respondent}`;
  editParts.innerHTML = "";
  editParts.appendChild(editPartRow(a.text));
  numberParts();
  editMsg.textContent = "";
  editModal.hidden = false;
  const ta = editParts.querySelector("textarea");
  ta.focus();
  ta.setSelectionRange(ta.value.length, ta.value.length);
}
function closeEdit() {
  const wasMerge = mergeFrom != null;
  editModal.querySelectorAll(".merge-spot").forEach((o) => o.remove());
  editModal.hidden = true; editId = null; mergeFrom = null;
  if (wasMerge) render();   // 回答一覧の合体元・合体先の枠を消す
}
// ===== 回答の合体（回答一覧で右クリック →「他の回答と合体」→ 合体させたい回答の上へドラッグ） =====
//   合体モードの間は、その回答をオレンジの枠で目立たせ、回答一覧の上に案内を出す（Esc か「やめる」で終わる）
//   ほかの回答の上に落とすと、合体の画面を出す（落とした先の回答の文の後ろに「、」でつないだ文。保存の前に直せる）
//   回答者が違う回答どうしのときは、警告を出す（合体はできる。合体後の回答者は、落とした先の回答の回答者）
//   保存すると、落とした先の回答の文が変わり、ドラッグした回答は消える。消えた回答が入っていたカテゴリーには、
//   落とした先の回答が代わりに入る。回答の番号は詰めて振り直す（removeAnswers）。Ctrl + Z 1 回で、合体の前にまとめて戻す
let mergeSrc = null;
const mergeBanner = document.getElementById("merge-banner");
function startMerge(id) {
  mergeSrc = id;
  const a = answerOf(id);
  mergeBanner.querySelector("span").textContent = `「${a.text}」を、合体させたい回答の上へドラッグしてください`;
  mergeBanner.hidden = false;
  render();
}
function endMerge() {
  if (mergeSrc == null) return;
  mergeSrc = null;
  mergeBanner.hidden = true;
  document.querySelectorAll(".merge-target-answer").forEach((o) => o.classList.remove("merge-target-answer"));
  render();
}
document.getElementById("merge-cancel").onclick = endMerge;
document.addEventListener("keydown", (e) => { if (e.key === "Escape" && mergeSrc != null && editModal.hidden) endMerge(); });
function openMerge(fromId, toId) {
  const from = answerOf(fromId), to = answerOf(toId);
  endMerge();
  editId = toId;
  mergeFrom = fromId;
  document.getElementById("edit-title").textContent = "回答を合体";
  document.getElementById("edit-who").textContent = `回答者 ${to.respondent}`;
  document.getElementById("edit-add").hidden = true;
  document.getElementById("edit-note").hidden = true;
  const warn = document.getElementById("edit-warn");
  warn.hidden = from.respondent === to.respondent;
  warn.textContent = `回答者が違う回答です（回答者 ${from.respondent} と 回答者 ${to.respondent}）。` +
    `合体すると、回答者は「回答者 ${to.respondent}」になり、回答者 ${from.respondent} のこの回答はなくなります。`;
  editParts.innerHTML = "";
  document.getElementById("merge-to-text").textContent = `${to.text}（回答者 ${to.respondent}）`;
  document.getElementById("merge-from-text").textContent = `${from.text}（回答者 ${from.respondent}）`;
  document.getElementById("merge-pair").hidden = false;
  editParts.appendChild(editPartRow(to.text.replace(/[、。\s]+$/u, "") + "、" + from.text));
  numberParts();
  editMsg.textContent = "";
  editModal.hidden = false;
  render();   // 回答一覧の合体元・合体先も同じ色で囲む
  showMergeSpots();
  editParts.querySelector("textarea").focus();
}
// 後ろの回答一覧の合体元・合体先を、暗い幕の上に同じ位置・同じ見た目で写す（見えていなければ、見える位置までスクロールしてから）
function showMergeSpots() {
  editModal.querySelectorAll(".merge-spot").forEach((o) => o.remove());
  [[mergeFrom, "from"], [editId, "to"]].forEach(([id, kind]) => {
    const card = document.querySelector(`.list .answer[data-id="${id}"]`);
    if (!card) return;
    card.scrollIntoView({ block: "nearest" });
  });
  [[mergeFrom, "from"], [editId, "to"]].forEach(([id, kind]) => {
    const card = document.querySelector(`.list .answer[data-id="${id}"]`);
    if (!card) return;
    const r = card.getBoundingClientRect();
    const spot = card.cloneNode(true);
    spot.classList.remove("merge-from-answer", "merge-to-answer");
    spot.classList.add("merge-spot", kind);
    spot.removeAttribute("id");
    const cs = getComputedStyle(card);   // 文字の大きさなどは回答一覧の設定から決まるので、そのまま写す
    ["fontSize", "lineHeight", "padding", "display", "flexDirection", "alignItems", "justifyContent", "borderRadius", "fontFamily"].forEach((k) => { spot.style[k] = cs[k]; });
    Object.assign(spot.style, { left: r.left + "px", top: r.top + "px", width: r.width + "px", height: r.height + "px" });
    editModal.insertBefore(spot, editModal.firstChild);
  });
}
// 分けてできた回答の回答ID：「元の回答ID_2」「_3」…（同じ回答を何度か分けても重ならないように、まだ無い番号を使う）
//   合体で消えた回答の回答IDも使わない（Excel への出力で「回答ID○○に合体」と書くため）
function nextSerial(base) {
  const used = new Set(state.answers.flatMap((a) => [String(a.serial), ...(a.merged || []).map((m) => String(m.serial))]));
  let k = 2;
  while (used.has(`${base}_${k}`)) k++;
  return `${base}_${k}`;
}
// 回答を消して番号を詰める。gone：消す番号 → 代わりに使う番号（合わせた先）
//   回答・分類結果・回答一覧の並び順・AIチャットの履歴の中の番号を、新しい番号に直す
function removeAnswers(gone) {
  const map = {};
  let n = 0;
  state.answers.forEach((a) => { if (!(a.id in gone)) map[a.id] = ++n; });
  Object.entries(gone).forEach(([oldId, to]) => { map[oldId] = map[to]; });
  const f = (id) => map[id] ?? id;
  const fl = (ids) => (Array.isArray(ids) ? [...new Set(ids.map(f))] : ids);
  state.answers = state.answers.filter((a) => !(a.id in gone)).map((a) => ({ ...a, id: f(a.id) }));
  state.boxes.forEach((b) => {
    const seen = new Set();
    b.items = b.items.filter((it) => {
      const id = f(it.id);
      if (seen.has(id)) return false;   // 合わせた先の回答がすでにある：1 つにまとめる
      seen.add(id);
      it.id = id;
      return true;
    });
  });
  if (state.list_order) state.list_order = fl(state.list_order);
  chat().forEach((m) => {
    if (m.answers) m.answers = fl(m.answers);
    (m.creates || []).forEach((c) => ["candidates", "added", "removed", "adopted"].forEach((k) => { if (c[k]) c[k] = fl(c[k]); }));
    (m.names || []).forEach((x) => ["answers", "ids"].forEach((k) => { if (x[k]) x[k] = fl(x[k]); }));
    (m.proposals || []).forEach((p) => {
      if (p.answer != null) p.answer = f(p.answer);
      if (p.ids) p.ids = fl(p.ids);
    });
    if (m.split) {
      m.split.scope = fl(m.split.scope);
      const ch = {};
      Object.entries(m.split.choice || {}).forEach(([k, v]) => { ch[f(Number(k))] = v; });
      m.split.choice = ch;
    }
  });
}

document.getElementById("edit-add").onclick = () => {
  const row = editPartRow("");
  editParts.appendChild(row);
  numberParts();
  row.querySelector("textarea").focus();
};
document.getElementById("edit-cancel").onclick = closeEdit;
editModal.onkeydown = (e) => { if (e.key === "Escape") closeEdit(); };
document.getElementById("edit-ok").onclick = () => {
  const parts = [...editParts.querySelectorAll("textarea")].map((t) => t.value.trim()).filter(Boolean);
  if (!parts.length) { editMsg.textContent = "回答が空です。文字を入力してください。"; return; }
  const a = answerOf(editId);
  if (mergeFrom != null) {
    // 合体：チャットの履歴の番号も変わるので、まとめて記録して Ctrl + Z 1 回で戻せるようにする
    const before = savedFields();
    a.text = parts.join("、");
    // 合体で消える回答の回答IDを、合わせた先の回答に覚えておく（Excel への出力で「回答ID○○に合体」と書くため。
    //   消える回答がそれまでに合体で受け取っていた回答IDも引き継ぐ）
    const from = answerOf(mergeFrom);
    const rec = { serial: from.serial ?? from.id, respondent: from.respondent };
    if (from.split_from != null) rec.split_from = from.split_from;
    a.merged = [...(a.merged || []), rec, ...(from.merged || [])];
    removeAnswers({ [mergeFrom]: editId });
    closeEdit();
    pushHistory({ type: "reset", before: before, after: savedFields() });
    applyFields(savedFields());   // 描き直して Python に送る（ふつうの記録には入れない）
    return;
  }
  if (parts.length === 1 && parts[0] === a.text) { closeEdit(); return; }   // 変わっていない
  const baseOrder = listOrder();   // 回答を足す前の並び（足すと数が合わなくなるので、先に取っておく）
  a.text = parts[0];
  const newIds = parts.slice(1).map((text) => {
    const id = state.answers.length + 1;
    // split_from：分けた元の回答の回答ID（Excel への出力で、元の回答のすぐ下に書くため）
    state.answers.push({ id: id, serial: nextSerial(a.serial ?? a.id), split_from: a.serial ?? a.id, text: text, respondent: a.respondent });
    return id;
  });
  if (newIds.length) {
    // 回答一覧の並び：元の回答のすぐ後ろ
    const order = baseOrder.slice();
    order.splice(order.indexOf(editId) + 1, 0, ...newIds);
    state.list_order = order;
    // 元の回答が入っているカテゴリーにも、元の回答のすぐ後ろに入れる
    state.boxes.forEach((b) => {
      const k = b.items.findIndex((it) => it.id === editId);
      if (k >= 0) b.items.splice(k + 1, 0, ...newIds.map((id) => ({ id: id })));
    });
  }
  closeEdit();
  save();
  renderChat(true);
};

// ===== 回答内容の拡大表示 =====
// 回答のボックスにカーソルを合わせると、すぐ下（入りきらなければ上）に回答内容を読みやすい大きさで出す
// （縮小したり、2行で省略されたりして文字が小さいときでも読めるように）
const tip = document.getElementById("tip");
function showTip(el, text) {
  tip.textContent = text;
  tip.hidden = false;
  const r = el.getBoundingClientRect(), t = tip.getBoundingClientRect();
  let top = r.bottom + 6;
  if (top + t.height > window.innerHeight - 4) top = r.top - t.height - 6;   // 下に入りきらなければ上に出す
  const left = Math.min(Math.max(4, r.left + r.width / 2 - t.width / 2), window.innerWidth - t.width - 4);
  tip.style.top = Math.max(4, top) + "px";
  tip.style.left = left + "px";
}
function hideTip() { tip.hidden = true; }
document.addEventListener("dragstart", hideTip);

function clearDropTarget() {
  document.querySelectorAll(".drop-target, .swap-target").forEach((o) => o.classList.remove("drop-target", "swap-target"));
}

// ===== 回答一覧の並べ替え =====
// 並び順：並べ替えた順（state.list_order：回答の番号のリスト）。無いとき・数が合わないときは番号の順
function listOrder() {
  const ids = state.answers.map((a) => a.id);
  const o = state.list_order;
  return o && o.length === ids.length ? o : ids;
}
// ドラッグしている回答を、どの回答のどこに落とそうとしているか
//   回答の左右の端（4 分の 1 ずつ）：その前・後ろに入れる（before / after）　真ん中：場所を入れ替える（swap）
function listTarget(e) {
  const el = e.target.closest && e.target.closest(".answer");
  if (!el || Number(el.dataset.id) === drag.id) return null;
  const r = el.getBoundingClientRect();
  const x = (e.clientX - r.left) / r.width;
  return { id: Number(el.dataset.id), el: el, mode: x < 0.25 ? "before" : x > 0.75 ? "after" : "swap" };
}
// 合体モードで、落とすと合体する相手の回答をオレンジの点線で示す
function showMergeTarget(e) {
  const el = e && e.target.closest && e.target.closest(".answer");
  document.querySelectorAll(".merge-target-answer").forEach((o) => { if (o !== el) o.classList.remove("merge-target-answer"); });
  if (el && Number(el.dataset.id) !== mergeSrc) el.classList.add("merge-target-answer");
}
// 入れ替える相手は緑の枠、間に入れるときは緑の線で示す
function showListTarget(t) {
  document.querySelectorAll(".swap-target").forEach((o) => { if (!t || o !== t.el) o.classList.remove("swap-target"); });
  if (!t) { hideMarker(); return; }
  if (t.mode === "swap") {
    t.el.classList.add("swap-target");
    hideMarker();
  } else {
    t.el.classList.remove("swap-target");
    const r = t.el.getBoundingClientRect();
    showMarker(t.mode === "before" ? r.left - 4 : r.right + 1, r.top, 3, r.height);
  }
}
document.getElementById("order-reset").onclick = () => { state.list_order = null; save(); };
document.addEventListener("dragend", clearDropTarget);

// ===== AIチャットに出てきた回答と、回答一覧の回答を結び付ける =====
// カーソルを合わせると、回答一覧・行の中の同じ回答をオレンジの枠で目立たせ、回答一覧で見えていなければ見える所までスクロールする
function linkAnswer(el, ids) {
  el.classList.add("answer-link");
  el.onmouseenter = () => {
    if (drag) return;
    showSame(ids);
    window.host.same(ids);   // ほかの窓（分けた回答一覧・分類結果）でも目立たせる
  };
  el.onmouseleave = () => { clearSame(); window.host.same([]); };
}
function showSame(ids) {
  clearSame();
  let first = null;
  document.querySelectorAll(".item, .answer").forEach((o) => {
    if (ids.includes(Number(o.dataset.id))) {
      o.classList.add("same");
      if (!first && o.classList.contains("answer")) first = o;
    }
  });
  if (first) first.scrollIntoView({ block: "nearest", inline: "nearest" });
}
window.host.onSame(showSame);

// AI の返事の文の中から、回答一覧の回答の文とそのまま一致する部分を探して、点線の下線を付けて結び付ける
//   長い回答から先に探す（短い回答が長い回答の一部になっているときに、短い方で切れないように）
//   同じ文の回答が複数あるとき（回答者が違う）は、全部を目立たせる
function linkAnswersInText(bubble, text) {
  if (!text) return;
  const byText = {};
  state.answers.forEach((a) => { (byText[a.text] = byText[a.text] || []).push(a.id); });
  const found = [];   // [開始位置, 終了位置, 回答の番号...]
  Object.keys(byText).sort((a, b) => b.length - a.length).forEach((t) => {
    let i = text.indexOf(t);
    while (i !== -1) {
      const end = i + t.length;
      if (!found.some(([s, e]) => i < e && s < end)) found.push([i, end, byText[t]]);
      i = text.indexOf(t, end);
    }
  });
  if (found.length === 0) return;
  found.sort((a, b) => a[0] - b[0]);
  bubble.textContent = "";
  let pos = 0;
  found.forEach(([start, end, ids]) => {
    bubble.append(text.slice(pos, start));
    const span = document.createElement("span");
    span.className = "answer-text";
    span.textContent = text.slice(start, end);
    linkAnswer(span, ids);
    bubble.appendChild(span);
    pos = end;
  });
  bubble.append(text.slice(pos));
}

function clearSame() {
  document.querySelectorAll(".same").forEach((o) => o.classList.remove("same"));
}
document.addEventListener("dragstart", clearSame);

// 分類結果の領域の大きさを決める
//   ・行の幅は枠の幅に合わせる（縮小すると 1 行に並ぶ回答が増え、拡大すると減る）
//   ・行が多くて枠からはみ出すときは、縦にスクロールして見る
let scrollToEnd = false;   // 新しい行を一番下に作ったとき、その行が見えるところまでスクロールする
function fitCanvas() {
  const canvas = document.getElementById("canvas");
  const wrap = document.getElementById("zoom-wrap");
  const scroll = document.getElementById("result-scroll");
  const availW = scroll.clientWidth - 12;    // 枠の中で見えている幅（余白の分を引く）
  const availH = scroll.clientHeight - 12;   // 枠の中で見えている高さ
  canvas.style.width = availW / zoom + "px";
  canvas.style.minHeight = availH / zoom + "px";   // 行の下の空いた所にも回答を落とせるように
  canvas.style.transform = `scale(${zoom})`;
  wrap.style.width = availW + "px";                // 見た目の大きさ（スクロールの範囲になる）
  wrap.style.height = canvas.offsetHeight * zoom + "px";
  if (scrollToEnd) { scroll.scrollTop = scroll.scrollHeight; scrollToEnd = false; }
}

// ===== ドラッグ中の表示 =====
// 入る位置を示す線（画面上の位置で置く）
const marker = document.getElementById("marker");
function showMarker(left, top, width, height) {
  Object.assign(marker.style, { left: left + "px", top: top + "px", width: width + "px", height: height + "px" });
  marker.hidden = false;
}
function hideMarker() { marker.hidden = true; }

// 回答を落としたときに入る位置（何番目の回答の前か）。左上から右へ、折り返して次の段へ、の順で探す
function insertIndex(itemsEl, x, y) {
  const els = [...itemsEl.querySelectorAll(".item")];
  for (let i = 0; i < els.length; i++) {
    const r = els[i].getBoundingClientRect();
    if (y < r.top) return i;                                   // この回答より上の段
    if (y <= r.bottom && x < r.left + r.width / 2) return i;    // 同じ段で、この回答の左半分より左
  }
  return els.length;                                           // 一番最後
}
// 回答の間に縦の線を出す
function showInsertMarker(itemsEl, index) {
  const els = [...itemsEl.querySelectorAll(".item")];
  if (index < els.length) {
    const r = els[index].getBoundingClientRect();
    showMarker(r.left - 4, r.top, 3, r.height);
  } else if (els.length) {
    const r = els[els.length - 1].getBoundingClientRect();
    showMarker(r.right + 1, r.top, 3, r.height);
  } else {
    const r = itemsEl.getBoundingClientRect();
    showMarker(r.left + 6 * zoom, r.top + 6 * zoom, 3, 34 * zoom);
  }
}
// 合体先の行（オレンジの点線）
// 行を重ねたときの、入れ替え（青の点線）の表示
function setSwap(rowEl) {
  document.querySelectorAll(".swap-target").forEach((o) => { if (o !== rowEl) o.classList.remove("swap-target"); });
  if (rowEl) rowEl.classList.add("swap-target");
}
// 行を重ねていた状態（入れ替え・合体）をやめる
function resetRowHover() {
  if (drag) { drag.swap = null; drag.merge = null; }
  setSwap(null);
  setMerge(null);
}
function setMerge(rowEl) {
  document.querySelectorAll(".merge-target").forEach((o) => { if (o !== rowEl) o.classList.remove("merge-target"); });
  if (rowEl) rowEl.classList.add("merge-target");
}
document.addEventListener("dragend", () => {
  hideMarker(); resetRowHover(); drag = null; document.body.classList.remove("dragging-answer");
  window.host.dragEnd();   // ほかの窓のドラッグの表示も消す
});

// ===== 窓をまたぐドラッグ =====
// ドラッグを始めたら、ドラッグ中のもの（drag）をほかの窓にも知らせる。ほかの窓でも drag が入るので、
// 落とした先の窓で、同じ窓の中と同じように受け取れる（回答一覧の窓 → 分類結果の窓、分類結果の窓 → 回答一覧の窓、など）
document.addEventListener("dragstart", (e) => {
  if (!drag) return;
  e.dataTransfer.setData("application/x-interview-drag", "1");   // 窓の外へドラッグできるように（中身はアプリ本体を通して渡す）
  e.dataTransfer.effectAllowed = "move";
  window.host.dragStart(drag);
});
window.host.onDragState((obj) => {
  drag = obj;
  if (obj && obj.type === "answer") document.body.classList.add("dragging-answer");
  if (!obj) {
    hideMarker(); resetRowHover(); clearDropTarget(); showListTarget(null); showMergeTarget(null);
    document.body.classList.remove("dragging-answer");
    dockHint(false);
  }
});

// ===== 回答のドロップ（行の上）：index 番目の位置に入れる =====
function dropOnRow(to, index) {
  const target = state.boxes[to];
  const has = (id) => target.items.some((it) => it.id === id);

  if (drag.type === "answer") {                      // 回答一覧 → 行：追加
    if (!has(drag.id)) target.items.splice(index, 0, { id: drag.id });
  }
  if (drag.type === "item") {
    const source = state.boxes[drag.from];
    const it = source.items.splice(drag.index, 1)[0];
    if (drag.from === to) {                          // 同じ行の中：並べ替え
      if (drag.index < index) index--;               // 取り出した分、後ろの位置が 1 つ前にずれる
      target.items.splice(index, 0, { id: it.id });
    } else if (!has(it.id)) {                        // 別の行：移動
      target.items.splice(index, 0, { id: it.id });
    }
    // 移動先にすでに同じ回答があるときは、移動先のものを残して 1 つにまとめる（移動元からは消える）
  }
  drag = null;
  save();
}

// ===== 行の並べ替え：from 番目の行を、at 番目の位置へ =====
// ===== 行の入れ替え：from の行と to の行の位置を入れ替える =====
function swapRows(from, to) {
  if (from === to) return;
  [state.boxes[from], state.boxes[to]] = [state.boxes[to], state.boxes[from]];
  save();
}

function moveRow(from, at) {
  if (at === from || at === from + 1) return;        // 同じ位置
  const [row] = state.boxes.splice(from, 1);
  if (from < at) at--;
  state.boxes.splice(at, 0, row);
  save();
}

// ===== 行の合体：from の行を to の行に合わせて、一つのカテゴリーにする =====
//   名前は「重ねた先の名前・重ねた行の名前」。回答は to にまだ無いものだけ、to の後ろに足す
function mergeRows(from, to) {
  const f = state.boxes[from], t = state.boxes[to];
  t.name = `${t.name}・${f.name}`;
  f.items.forEach((it) => { if (!t.items.some((o) => o.id === it.id)) t.items.push({ id: it.id }); });
  state.boxes.splice(from, 1);
  save();
}

// ===== 回答一覧から、どの行の上でもない場所へのドロップ：その回答だけを入れた新しい行を一番下に作る =====
//   名前は「新しいカテゴリー」（同じ名前があれば「新しいカテゴリー2」…）。ダブルクリックで変えられる
function createRowFromAnswer() {
  let name = "新しいカテゴリー", n = 2;
  while (state.boxes.some((b) => b.name === name)) name = "新しいカテゴリー" + n++;
  state.boxes.push({ name: name, items: [{ id: drag.id }] });
  drag = null;
  scrollToEnd = true;
  save();
}

// ===== ダブルクリックで編集（Enter かほかの場所をクリックで確定） =====
function edit(el, onDone) {
  el.contentEditable = "true";
  el.draggable = false;
  el.focus();
  el.onkeydown = (e) => {
    if (e.key === "Enter" && !e.isComposing) { e.preventDefault(); el.blur(); }
  };
  el.onblur = () => {
    const text = el.textContent.trim();
    if (text) onDone(text);
    save();
  };
}
