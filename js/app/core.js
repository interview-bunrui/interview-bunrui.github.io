// アプリ本体：最初に開いたタブ（role=main）でだけ動く（Electron 版のメインプロセスと同じ役目）
//
// どの窓から届いた状態（board）も受け取り、次のことをして、変えた状態をすべての窓に送り返す
//   ・自動保存（このブラウザーの IndexedDB。storage.js）
//   ・APIキーの確認とモデル一覧の取得（key_status が "checking" のとき）。キーの保存・消去（このブラウザーの localStorage）
//   ・AIチャットの返事（最後のメッセージが利用者のものなら、AI に返事を作らせる。返事を待つ間に画面が変わっても、
//     そのメッセージがまだ最後なら返事を足す）
//   ・パネルを別の窓に分ける・合体する（窓ごとに出すパネルを持つ）
//   ・一番上のボタン（Excel の読み込み・出力、作業の保存・読み込み、分類をやり直す・初期状態に戻す）の処理（host.js から呼ぶ）
// 同じブラウザーで、このアプリを 2 つのタブで同時に開かないようにする（Web Locks。後から開いたタブで「このタブで使う」を押すと、
// 前のタブは止まる）。2 つのタブが別々に保存して、作業が食い違わないように
import * as storage from "./storage.js";
import * as excel from "./excel.js";
import { makeReply } from "./ai.js";
import { GeminiError, listModels } from "./gemini.js";
import { setProgress } from "./similarity.js";

const host = window.host;
const DEFAULT_MODEL = "gemini-flash-lite-latest";
const PREVIEW_ROWS = 5;
const PANELS = ["result", "list", "chat"];
const LOCK = "interview-classifier-main";
const KEY_ITEM = "interview-classifier.gemini_api_key";

let board = null, apiKey = "", savedText = null, active = false;
let replying = null, checking = false, pendingImport = null, pendingWork = null, itemBase = null;
const wins = new Map();   // 窓 → その窓に出すパネル（"main" は最初のタブ）

const bumpRev = () => { board.rev = Math.max(Date.now(), board.rev + 1); };
const hint = (key) => (key ? "…" + key.slice(-4) : "");
const lastUser = () => { const c = board.chat; return c.length && c[c.length - 1].role === "user" ? c[c.length - 1] : null; };
const msgKey = () => { const u = lastUser(); return u ? `${board.chat.length}:${u.content}` : null; };
const sortPanels = (list) => PANELS.filter((p) => list.includes(p));

function push() {   // 今の状態をすべての窓に送る（画面は、自分の状態より新しいときだけ使う）
  host._post({ t: "board", state: board });
  host._emit("board", board);
}
function toast(msg) { host._emit("toast", msg); }
function busy(text) { host._post({ t: "busy", text }); host._emit("busy", text); }
setProgress(busy);

// ---------------- APIキー（このブラウザーの localStorage。「このブラウザーに保存する」を外したときは保存しない）
const loadKey = () => { try { return localStorage.getItem(KEY_ITEM) || ""; } catch (e) { return ""; } };
const storeKey = (key) => { try { localStorage.setItem(KEY_ITEM, key); return true; } catch (e) { return false; } };
const forgetKey = () => { try { localStorage.removeItem(KEY_ITEM); } catch (e) { /* そのまま */ } };

// ---------------- 状態が変わるたびに：自動保存し、APIキーの確認・AIチャットの返事が要るなら始める
let saving = Promise.resolve();
function autosave() {
  const snap = board;
  saving = saving.then(async () => {
    try {
      savedText = await storage.writeSaved(snap, savedText);
      await storage.syncSource(snap.answers.length > 0);
    } catch (e) {
      toast(`自動保存できませんでした（詳しい内容：${e.message}）。結果は「作業を保存」か「Excel に出力」で残してください。`);
    }
  });
}
function step() {
  if (!active) return;
  autosave();
  if (board.key_status === "checking" && !checking) checkKey();
  const k = msgKey();
  if (k && replying !== k) reply(k);
}

async function checkKey() {
  checking = true;
  const forget = !!board.key_forget;
  const newKey = String(board.new_key || "").trim();
  const keep = board.key_save !== false;
  board.new_key = ""; delete board.key_save; delete board.key_forget;   // 画面から届いたキーは、すぐ消す
  const result = {};
  if (forget) {   // 「消す」：保存したキーを消して、接続を切る
    forgetKey(); apiKey = "";
    Object.assign(result, { key_status: "", models: [], model: "", key_hint: "", key_note: "" });
  } else {
    const key = newKey || apiKey;
    if (!key) Object.assign(result, { key_status: "APIキーを入力してください", models: [], model: "", key_hint: "" });
    else {
      try {
        const models = await listModels(key);
        const ids = models.map((m) => m.id);
        const model = ids.includes(board.model) ? board.model : ids.includes(DEFAULT_MODEL) ? DEFAULT_MODEL : ids[0] || "";
        Object.assign(result, { key_status: "ok", models, model, key_hint: hint(key) });
        if (newKey) {
          apiKey = newKey;
          if (keep && storeKey(newKey)) result.key_note = "保存済み";
          else { forgetKey(); result.key_note = keep ? "未保存：このブラウザーに保存できませんでした" : "保存していません"; }
        }
      } catch (e) {
        Object.assign(result, { key_status: e instanceof GeminiError ? e.message : String(e), models: [], model: "", key_hint: hint(apiKey) });
      }
    }
  }
  checking = false;
  if (String(board.new_key || "").trim() === newKey) board.new_key = "";
  if (board.new_key || board.key_forget) { step(); return; }   // 確かめている間に、別のキーが届いた
  Object.assign(board, result);
  bumpRev(); push(); step();
}

async function reply(key) {
  replying = key;
  const snapshot = JSON.parse(JSON.stringify(board));
  let r;
  try { r = await makeReply(apiKey, snapshot); } finally { busy(""); }
  if (replying === key) replying = null;
  if (msgKey() !== key) { step(); return; }   // そのメッセージが消されていたら、返事を捨てる
  board.chat.push(r.reply);
  if (r.listOrder && r.listOrder.length === board.answers.length) board.list_order = r.listOrder;
  bumpRev(); push(); step();
}

// 分類をやり直す・初期状態に戻す・読み込む・作業を開く：押す前の状態を reset_from で画面に渡し、Ctrl + Z で戻せるようにする
function startOver(next) {
  next.reset_from = Object.fromEntries(storage.SAVED_KEYS.map((k) => [k, board[k] ?? null]));
  next.rev = Math.max(Date.now(), board.rev + 1);
  board = next;
  push();
  delete board.reset_from;
  step();
}

// ---------------- 窓（パネルを分ける・合体する）
function sendPanels(win) {
  const panels = wins.get(win) || [];
  if (win === "main") host._emit("panels", panels);
  else host._post({ t: "panels", to: win, panels });
}
function handle(m) {
  if (!active) return;
  switch (m.t) {
    case "update":
      if (m.state && typeof m.state === "object" && m.state.rev > board.rev) { board = m.state; step(); }
      break;
    case "itemBase": itemBase = m.v; break;
    case "hello": {   // 分けた窓が開いた：出すパネルと今の状態を渡す（知らない窓なら閉じてもらう）
      const send = () => host._post({ t: "init", to: m.from, panels: wins.get(m.from), state: board, itemBase });
      if (wins.has(m.from)) send();
      else setTimeout(() => (wins.has(m.from) ? send() : host._post({ t: "close", to: m.from })), 500);
      break;
    }
    case "split": {   // パネルを新しい窓に分ける
      const src = wins.get(m.from);
      if (!src || !src.includes(m.panel)) break;
      wins.set(m.from, src.filter((p) => p !== m.panel));
      wins.set(m.win, [m.panel]);
      sendPanels(m.from);
      break;
    }
    case "splitFailed": {   // 窓を開けなかった（ポップアップを止められた）：元の窓に戻す
      wins.delete(m.win);
      wins.set(m.from, sortPanels([...(wins.get(m.from) || []), m.panel]));
      sendPanels(m.from);
      toast("ブラウザーが新しい窓を止めました。アドレスバーの右に出る表示から、このサイトのポップアップを許可してから、もう一度押してください。");
      break;
    }
    case "dock": {   // ほかの窓のパネルを、この窓（m.from）に合体する
      const holder = [...wins.keys()].find((w) => (wins.get(w) || []).includes(m.panel));
      if (!holder || holder === m.from || !wins.has(m.from)) break;
      wins.set(holder, wins.get(holder).filter((p) => p !== m.panel));
      wins.set(m.from, sortPanels([...wins.get(m.from), m.panel]));
      sendPanels(m.from);
      if (holder !== "main" && !wins.get(holder).length) { wins.delete(holder); host._post({ t: "close", to: holder }); }
      else sendPanels(holder);
      break;
    }
    case "bye": {   // 分けた窓を閉じた：その窓のパネルを最初のタブに戻す
      const rest = wins.get(m.from);
      wins.delete(m.from);
      if (rest && rest.length) { wins.set("main", sortPanels([...wins.get("main"), ...rest])); sendPanels("main"); }
      break;
    }
  }
}

// ---------------- 一番上のボタンの処理（host.js から呼ぶ）
async function reset(kind) { startOver(storage.freshBoard(kind === "clear" ? [] : await storage.loadSource(), board)); }

// Excel を読み込む：形を確かめる。形が違えば problems を返す。合っていれば、個人情報の注意に出すものを返す
async function importFile(file) {
  let parsed;
  try { parsed = excel.parse(await excel.readFirstSheet(await file.arrayBuffer())); } catch (e) {
    parsed = { answers: [], problems: [`Excel ファイルとして読めませんでした（詳しい内容：${e.name}）。`] };
  }
  if (parsed.problems.length) return { name: file.name, problems: parsed.problems };
  pendingImport = parsed.answers;
  return {
    name: file.name, count: parsed.answers.length,
    people: new Set(parsed.answers.map((a) => JSON.stringify(a.respondent))).size,
    preview: parsed.answers.slice(0, PREVIEW_ROWS).map((a) => ({ serial: String(a.serial), respondent: String(a.respondent), text: a.text })),
  };
}
async function importConfirm(ok) {
  const answers = pendingImport;
  pendingImport = null;
  if (!ok || !answers) return;
  await storage.writeSource(answers);
  storage.askPersist();
  startOver(storage.freshBoard(answers, board));
}

// Excel に出力するファイルの中身（Uint8Array）と名前
async function exportExcel() { return { name: excel.fileName(), bytes: await excel.toXlsx(board, await storage.loadSource()) }; }

// 作業を保存：今の作業と、読み込んだときの回答を 1 つの JSON にする
async function workFile() {
  return { name: `分類作業_${storage.stamp().file}.json`, text: storage.toJson(board, await storage.loadSource()) };
}
// 作業を開く：ファイルを確かめる（使えなければ理由を返す）。そのあと openWorkConfirm で開く
async function openWork(file) {
  try {
    pendingWork = storage.fromJson(await file.text(), board);
    const b = pendingWork.board;
    return { name: file.name, count: b.answers.length, boxes: b.boxes.length };
  } catch (e) {
    pendingWork = null;
    return { name: file.name, error: e instanceof storage.LoadError ? e.message : "ファイルを読み取れませんでした" };
  }
}
async function openWorkConfirm(ok) {
  const w = pendingWork;
  pendingWork = null;
  if (!ok || !w) return;
  await storage.writeSource(w.source || w.board.answers.map((a) => ({ id: a.id, serial: a.serial, text: a.text, respondent: a.respondent })));
  startOver(w.board);
}

// ---------------- 始める
async function start() {
  active = true;
  const r = await storage.loadSaved({});
  board = r.board;
  savedText = storage.savedText(board);
  apiKey = loadKey();
  if (apiKey) Object.assign(board, { key_status: "checking", key_note: "保存済み" });
  wins.clear();
  wins.set("main", PANELS.slice());
  host._attachCore({ handle });
  host._emit("panels", wins.get("main"));
  bumpRev();
  push();
  if (r.msg) toast(r.msg);
  step();
}
function stop(text, canTake) {   // このタブを止める（ほかのタブで使っているとき）
  if (active) host._post({ t: "mainGone" });   // 使っていたタブなら、分けた窓も閉じる
  active = false;
  host._emit("blocked", { text, canTake });
}
// このタブで使う：前のタブを止めて、このタブで始める
function take() {
  navigator.locks.request(LOCK, { steal: true }, () => { host._emit("blocked", null); start(); return new Promise(() => {}); })
    .catch(() => stop("ほかのタブでこのアプリを開いたため、このタブは止めました。続きは、そのタブで使ってください。", true));
}

window.addEventListener("pagehide", () => { if (active) host._post({ t: "mainGone" }); });
window.app = { reset, importFile, importConfirm, exportExcel, workFile, openWork, openWorkConfirm, take };

if (host.role === "main") {
  if (!navigator.locks) start();
  else {
    navigator.locks.request(LOCK, { ifAvailable: true }, (lock) => {
      if (!lock) { stop("このアプリは、このブラウザーのほかのタブで開いています。そちらのタブを使ってください。", true); return null; }
      start();
      return new Promise(() => {});   // タブを閉じるまで持ち続ける
    }).catch(() => stop("ほかのタブでこのアプリを開いたため、このタブは止めました。続きは、そのタブで使ってください。", true));
  }
}
