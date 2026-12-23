// 作業の保存（このブラウザーの中の IndexedDB）と、作業のファイル（「作業を保存」「作業を開く」）
//
// 保存するもの（どれもこのブラウザーの中だけ。サーバーには送らない）
//   saved   ：今の作業（回答・分類結果・AIチャットの履歴・回答一覧の並び順・見た目の調整）。操作のたびに上書きする
//   source  ：Excel から読み込んだときのままの回答（「分類をやり直す」で戻る先。Excel に出力するときの元回答）
//   cleared ：「初期状態に戻す」で外した source（Ctrl + Z で戻したときに source に戻す）
//   saved_broken：読めなかった saved（上書きで消さないように残す）
// APIキーまわり（キーの末尾・接続の状態・モデルの一覧・選んだモデル）は保存しない（APIキーは keystore で別に扱う）
//
// 作業のファイル（.json）は、saved と同じ中身に source（読み込んだときの回答）を足したもの。
// 別の PC やブラウザーで「作業を開く」と、分類をやり直す・元回答も含めて続きから始められる
const DB_NAME = "interview-classifier";
const STORE = "kv";
const FORMAT = "interview_gui_tier";   // このアプリで保存したものかどうかの目印
const VERSION = 1;
export const SAVED_KEYS = ["answers", "boxes", "chat", "list_order", "label_w", "item_scale", "item_wr", "item_lines"];
const KEEP_KEYS = ["new_key", "key_hint", "key_note", "key_status", "models", "model"];

export class LoadError extends Error {}

// ---------------- IndexedDB（名前と値の組を入れる箱を 1 つだけ使う）
let dbp = null;
function db() {
  if (!dbp) {
    dbp = new Promise((resolve, reject) => {
      const req = indexedDB.open(DB_NAME, 1);
      req.onupgradeneeded = () => req.result.createObjectStore(STORE);
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
  }
  return dbp;
}
function tx(mode, fn) {
  return db().then((d) => new Promise((resolve, reject) => {
    const t = d.transaction(STORE, mode);
    const r = fn(t.objectStore(STORE));
    t.oncomplete = () => resolve(r && "result" in r ? r.result : undefined);
    t.onerror = () => reject(t.error);
    t.onabort = () => reject(t.error);
  }));
}
const get = (k) => tx("readonly", (s) => s.get(k));
const set = (k, v) => tx("readwrite", (s) => s.put(v, k));
const del = (k) => tx("readwrite", (s) => s.delete(k));

// ブラウザーが、空きが少ないときなどに勝手に消さないように頼む（ブラウザーによっては聞かれずに決まる）
export async function askPersist() {
  try { if (navigator.storage && navigator.storage.persist && !(await navigator.storage.persisted())) await navigator.storage.persist(); } catch (e) { /* そのまま */ }
}

const pad = (n) => String(n).padStart(2, "0");
export function stamp(d = new Date()) {
  return {
    date: `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`,
    file: `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}_${pad(d.getHours())}${pad(d.getMinutes())}`,
  };
}

function pick(board) {
  const o = {};
  SAVED_KEYS.forEach((k) => { o[k] = board[k] ?? null; });
  return o;
}
export const savedText = (board) => JSON.stringify(pick(board));
export function toJson(board, source = null) {
  const o = { format: FORMAT, version: VERSION, saved_at: stamp().date, ...pick(board) };
  if (source) o.source = source;
  return JSON.stringify(o, null, 1);
}

// ---------------- 読み込んだときの回答（「分類をやり直す」で戻る先）
const okAnswers = (answers) => Array.isArray(answers) && answers.length
  && answers.every((a, n) => a && typeof a === "object" && a.id === n + 1 && typeof a.text === "string");
export async function writeSource(answers) {
  await set("source", answers);
  await del("cleared");   // 新しく読み込んだら、前に外した回答は要らない
}
export async function loadSource() {
  try { const a = await get("source"); return okAnswers(a) ? a : []; } catch (e) { return []; }
}
// 読み込んだ回答を、今の状態に合わせる（「初期状態に戻す」と、それを Ctrl + Z で戻したとき）
export async function syncSource(hasAnswers) {
  const src = await get("source"), cleared = await get("cleared");
  if (!hasAnswers && src) { await set("cleared", src); await del("source"); }
  else if (hasAnswers && !src && cleared) { await set("source", cleared); await del("cleared"); }
}

// ---------------- 今の作業
// 前に書いた中身（last）と同じなら書かない。書いた中身を返す
export async function writeSaved(board, last) {
  const data = savedText(board);
  if (last === data) return last;
  await set("saved", toJson(board));
  return data;
}

// 最初の状態（分類結果・チャット・並び順・見た目の調整なし）。APIキーまわりは今の値を引き継ぐ
export function freshBoard(answers, current) {
  const board = { rev: 0, answers, boxes: [], chat: [], list_order: null, label_w: null, item_scale: null, item_wr: null, item_lines: null };
  KEEP_KEYS.forEach((k) => { board[k] = current[k] ?? (k === "models" ? [] : ""); });
  board.new_key = "";
  return board;
}

// 保存した JSON（今の作業・作業のファイル）から、続きを始める状態を作る。使えないものなら LoadError
//   戻り値：{board, source（作業のファイルに入っていた、読み込んだときの回答。無ければ null）}
export function fromJson(text, current) {
  let data;
  try { data = JSON.parse(String(text).replace(/^\uFEFF/, "")); } catch (e) { throw new LoadError("JSON ファイルとして読めませんでした"); }
  if (!data || typeof data !== "object" || data.format !== FORMAT) throw new LoadError("このアプリで保存したファイルではないようです");
  const answers = data.answers;
  if (!Array.isArray(answers)) throw new LoadError("回答が入っていません");   // 回答が 0 件のときも続きから始める
  answers.forEach((a, n) => {
    if (!a || typeof a !== "object" || a.id !== n + 1 || typeof a.text !== "string") {
      throw new LoadError("回答の形が正しくありません（回答の番号が 1, 2, 3, … の順に並んでいません）");
    }
    if (a.serial === undefined) a.serial = a.id;   // 回答IDが無い保存データは、回答の番号を回答IDにする
  });
  const okId = (id) => Number.isInteger(id) && id >= 1 && id <= answers.length;
  const boxes = data.boxes || [];
  if (!Array.isArray(boxes) || boxes.some((b) => !b || typeof b.name !== "string" || !Array.isArray(b.items)
    || b.items.some((it) => !it || !okId(it.id)))) throw new LoadError("分類結果の形が正しくありません");
  let order = data.list_order;
  if (order != null && (!Array.isArray(order) || order.length !== answers.length
    || [...order].sort((a, b) => a - b).some((v, i) => v !== i + 1))) order = null;   // 並び順が合わないときは番号順に戻す
  let chat = Array.isArray(data.chat) ? data.chat : [];
  chat = chat.filter((m) => m && typeof m === "object" && (m.role === "user" || m.role === "assistant"));
  while (chat.length && chat[chat.length - 1].role === "user") chat.pop();   // 返事を待っていたメッセージで終わっていたら外す
  const board = freshBoard(answers, current);
  Object.assign(board, { boxes, chat, list_order: order });
  for (const k of ["label_w", "item_scale", "item_wr", "item_lines"]) board[k] = typeof data[k] === "number" ? data[k] : null;
  return { board, source: okAnswers(data.source) ? data.source : null };
}

// 開いたときの状態。今の作業があればその続き、無ければ最初の状態
//   読めないものは saved_broken に移して残し、最初の状態で始める（上書きで消さないように）
export async function loadSaved(current) {
  let text = null;
  try { text = await get("saved"); } catch (e) {
    return { board: freshBoard([], current), msg: "このブラウザーの保存場所を使えないため、作業を保存できません（プライベートモードなど）。結果は「作業を保存」か「Excel に出力」で残してください。" };
  }
  if (!text) return { board: freshBoard(await loadSource(), current), msg: "" };
  try {
    return { board: fromJson(text, current).board, msg: "" };
  } catch (e) {
    await set("saved_broken", text);
    await del("saved");
    const reason = e instanceof LoadError ? e.message : "読み取れませんでした";
    return { board: freshBoard(await loadSource(), current), msg: `保存していた作業を読み込めなかったため、最初の状態で始めます（${reason}）。` };
  }
}
