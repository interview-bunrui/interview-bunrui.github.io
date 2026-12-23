// Excel ファイルの読み込み（画面の「Excel を読み込む」）と、分類結果の出力（「Excel に出力」）
//
// 読み込める Excel の形（1枚目のシートだけ読む）
//   A列：回答ID（回答ごとの番号。同じ値は使えない）／B列：回答者ID／C列：回答（1つのセルに1件。セルの中の改行では分けない）
//   1行目は見出し（「回答ID」「回答者ID」「回答」など）でもよい。見出しかどうかは、言葉から判断する
//   C列が空の行は読まない（回答の無い行）。何も書かれていない行も読まない
//   形が違うときは、どこが違うかのリスト（problems）を返し、画面で「読み込める形」の写真と一緒に案内する
//
// 出力する Excel
//   1枚目「回答ごと」：1行が1件の回答。回答ID・回答者・元回答・編集後の回答・カテゴリー名
//     行の順と元回答は、読み込んだときの回答（「分類をやり直す」で戻る先。source）のまま。編集後の回答は今の回答
//     分けた回答：元の回答の行のすぐ下に、分けてできた回答（回答ID「元の回答ID_2」…）を1行ずつ書く（元回答は、分けた元の回答と同じ）
//     合体で消えた回答：編集後の回答に「回答ID○○に合体」と書く（○○は合わせた先の回答ID。カテゴリー名は空）
//     カテゴリー名は、どのカテゴリーにも入っていなければ空、複数に入っていれば「、」でつなぐ（Tier表の上からの順）
//   2枚目「カテゴリーごと」：1行が1つのカテゴリー（Tier表の上からの順）。カテゴリー名・回答者ごとの列・回答数・回答者数
// ExcelJS は lib/exceljs.min.js（index.html で読み込む）
const ExcelJS = globalThis.ExcelJS;

// ---------------------------------------------------------------- 読み込み
const HEAD_WORDS = [/通し|ID|ＩＤ|番号|No/i, /回答者|ID|ＩＤ|氏名|名前/i, /回答|内容|意見|コメント|記述/];   // A・B・C列の見出し

// セルの値を、文字か数にする（空は ""）。1.0 のような整数の小数は 1 にする
function clean(v) {
  if (v === null || v === undefined) return "";
  if (typeof v === "object") {
    if (v instanceof Date) return v.toISOString().replace("T", " ").replace(/\.\d+Z$/, "");
    if ("formula" in v || "sharedFormula" in v || "result" in v) return clean(v.result);   // 数式：計算した結果（無ければ空）
    if (Array.isArray(v.richText)) return v.richText.map((t) => t.text).join("").trim();
    if ("text" in v) return clean(v.text);                                       // リンク
    if ("error" in v) return String(v.error);
    return String(v).trim();
  }
  if (typeof v === "number") return v;
  if (typeof v === "boolean") return v ? "True" : "False";
  return String(v).trim();
}

// 1枚目のシートの行のリスト（セルの値のリスト）。後ろの空の行は落とす
async function readFirstSheet(buffer) {
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.load(buffer);
  const ws = wb.worksheets[0];
  const rows = [];
  if (ws) {
    const nCols = ws.columnCount;
    for (let r = 1; r <= ws.rowCount; r++) {
      const row = ws.getRow(r);
      const vals = [];
      for (let c = 1; c <= nCols; c++) vals.push(clean(row.getCell(c).value));
      rows.push(vals);
    }
  }
  while (rows.length && rows[rows.length - 1].every((v) => v === "")) rows.pop();
  return rows;
}

const cell = (r, i) => (i < r.length ? r[i] : "");

// 1行目が見出しか（A〜C列のうち 2 つ以上が、見出しの言葉の文字）
function isHeader(row) {
  return HEAD_WORDS.filter((w, i) => typeof cell(row, i) === "string" && cell(row, i) && w.test(cell(row, i))).length >= 2;
}

// 行のリストから回答を作る。戻り値：{answers: 回答のリスト, problems: 形が違うところのリスト}
//   回答：[{id: 1, 2, 3, …, serial: 回答ID, text: 回答, respondent: 回答者ID}...]（行の順）
//   形が違うところが 1 つでもあれば、回答は読み込まない（画面で案内を出す）
function parse(rows) {
  if (!rows.length) return { answers: [], problems: ["1枚目のシートに何も書かれていません。"] };
  const header = isHeader(rows[0]);
  const start = header ? 2 : 1;   // Excel の行番号（案内に使う）
  const body = header ? rows.slice(1) : rows;
  const problems = [];
  const extra = [...new Set(body.flatMap((r) => r.map((v, i) => (i >= 3 && v !== "" ? i : -1)).filter((i) => i >= 0)))].sort((a, b) => a - b);
  if (extra.length) {
    const cols = extra.slice(0, 5).map((i) => (i < 26 ? String.fromCharCode(65 + i) : `${i + 1}列目`)).join("・");
    problems.push(`D列から右にも値が入っています（${cols}列）。A列：回答ID、B列：回答者ID、C列：回答 の3列だけにしてください。`);
  }
  const answers = [], noSerial = [], noResp = [], dup = [];
  const seen = new Map();
  body.forEach((r, k) => {
    const n = start + k;
    const serial = cell(r, 0), who = cell(r, 1), text = cell(r, 2);
    if (serial === "" && who === "" && text === "") return;   // 何も書かれていない行
    if (text === "") return;                                   // 回答の無い行
    if (serial === "") noSerial.push(n);
    if (who === "") noResp.push(n);
    if (serial !== "") {
      const key = typeof serial + ":" + serial;
      if (seen.has(key)) dup.push(`${serial}（${seen.get(key)}行目と${n}行目）`);
      else seen.set(key, n);
    }
    answers.push({ id: answers.length + 1, serial, text: String(text), respondent: who });
  });
  const rowsText = (ns) => ns.slice(0, 5).join("・") + (ns.length > 5 ? "…" : "");
  if (noSerial.length) problems.push(`A列（回答ID）が空の行があります（${rowsText(noSerial)}行目）。`);
  if (noResp.length) problems.push(`B列（回答者ID）が空の行があります（${rowsText(noResp)}行目）。`);
  if (dup.length) {
    problems.push(`同じ回答IDが2回以上使われています（${dup.slice(0, 3).join("、")}${dup.length > 3 ? "…" : ""}）。回答IDは回答ごとに違う値にしてください。`);
  }
  if (!answers.length) problems.push("C列（回答）に回答が入っていません。");
  else if (answers.every((a) => /^[\d.,\-\s]+$/.test(a.text))) problems.push("C列（回答）が数字だけです。C列に回答の文を入れてください。");
  return { answers: problems.length ? [] : answers, problems };
}

// ---------------------------------------------------------------- 出力
function fileName(d = new Date()) {
  const p = (n) => String(n).padStart(2, "0");
  return `分類結果_${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}_${p(d.getHours())}${p(d.getMinutes())}.xlsx`;
}

// 回答者が番号のときは「回答者1」、名前や ID の文字のとき（Excel から読み込んだときなど）はそのまま
const respondentName = (r) => (typeof r === "number" ? `回答者${r}` : String(r));

const sid = (a) => String(a.serial ?? a.id);   // 回答の回答ID（比べるときは文字にそろえる）
const SPLIT_ID = /^(.+)[_-](\d+)$/;           // 分けてできた回答の回答ID「元の回答ID_2」（前の版は「元の回答ID-2」）
const splitNo = (serial) => { const m = SPLIT_ID.exec(String(serial)); return m ? parseInt(m[2], 10) : 0; };

// 分けた元の回答の回答ID（分けてできた回答でなければ null）
//   split_from が無い回答（split_from を記録する前に分けた回答）は、回答ID の形「元の回答ID_2」「元の回答ID-2」から決める
function parentOf(a, known) {
  if (a.split_from !== undefined && a.split_from !== null) return String(a.split_from);
  const m = SPLIT_ID.exec(String(a.serial ?? a.id));
  return m && known.has(m[1]) ? m[1] : null;
}

// 1枚目の行：[回答ID, 回答者ID, 元回答, 編集後の回答, 今の回答の番号（合体で消えた回答は null）] のリスト
function answerRows(answers, source) {
  const alive = new Map(answers.map((a) => [sid(a), a]));
  const originals = new Set(source.map(sid));
  const mergedInto = new Map(), dead = [];
  for (const a of answers) {
    for (const m of a.merged || []) {   // 合体で消えた回答 → 合わせた先の回答ID
      mergedInto.set(String(m.serial), a.serial ?? a.id);
      dead.push(m);
    }
  }
  const known = new Set([...originals, ...alive.keys(), ...mergedInto.keys()]);
  const children = new Map();   // 分けた元の回答ID → 分けてできた回答（今ある回答と、合体で消えた回答）
  for (const c of [...answers, ...dead]) {
    if (originals.has(String(c.serial ?? c.id))) continue;   // 読み込んだときからある回答は、分けてできた回答ではない
    const p = parentOf(c, known);
    if (p !== null) { if (!children.has(p)) children.set(p, []); children.get(p).push(c); }
  }
  const rows = [], done = new Set();
  const add = (serial, respondent, original) => {
    const key = String(serial);
    if (done.has(key)) return;
    done.add(key);
    const a = alive.get(key);
    if (a) rows.push([serial, respondent, original, a.text, a.id]);
    else if (mergedInto.has(key)) rows.push([serial, respondent, original, `回答ID${mergedInto.get(key)}に合体`, null]);
    else {   // 合体先を記録する前に、合体で消えた回答：消えた回答の文を含む回答を、合体先とみなす
      const to = original ? answers.find((b) => b.text.includes(original.trim())) : null;
      rows.push([serial, respondent, original, to ? `回答ID${to.serial ?? to.id}に合体` : "（合体で消えた回答。合体先は記録されていません）", null]);
    }
    for (const c of [...(children.get(key) || [])].sort((x, y) => splitNo(x.serial) - splitNo(y.serial))) {
      add(c.serial ?? c.id, c.respondent, original);   // 分けてできた回答の元回答は、分けた元の回答と同じ
    }
  };
  for (const s of source) add(s.serial ?? s.id, s.respondent, s.text);
  for (const a of answers) add(a.serial ?? a.id, a.respondent, null);   // 読み込んだときの回答に無いもの（念のため、最後に書く）
  return rows;
}

const HEAD_FONT = { bold: true, color: { argb: "FFFFFFFF" } };
const HEAD_FILL = { type: "pattern", pattern: "solid", fgColor: { argb: "FF2F4F8F" } };
const LINE = { style: "thin", color: { argb: "FFC5CFE0" } };
const BORDER = { left: LINE, right: LINE, top: LINE, bottom: LINE };
const TOP = { vertical: "top", wrapText: true };
const CENTER = { horizontal: "center", vertical: "middle" };

function head(ws, titles) {
  ws.addRow(titles);
  ws.getRow(1).eachCell((c) => {
    c.font = HEAD_FONT; c.fill = HEAD_FILL; c.border = BORDER;
    c.alignment = { horizontal: "center", vertical: "middle", wrapText: true };
  });
}

// 「=」で始まる文字（回答・回答者ID・カテゴリー名など）は、文字の書式（@）にしておく（Excel でセルを編集しても数式にならない）
function keepAsText(ws) {
  ws.eachRow((row) => row.eachCell((c) => { if (typeof c.value === "string" && c.value.startsWith("=")) c.numFmt = "@"; }));
}

// 回答者の並び：番号の回答者を先に小さい順、文字の回答者はそのあとに文字の順
function sortPeople(list) {
  return [...list].sort((a, b) => {
    const na = typeof a === "number", nb = typeof b === "number";
    if (na !== nb) return na ? -1 : 1;
    if (na) return a - b;
    return String(a) < String(b) ? -1 : String(a) > String(b) ? 1 : 0;
  });
}

async function toXlsx(board, source) {
  const { answers, boxes } = board;
  const wb = new ExcelJS.Workbook();

  // 1枚目：回答ごと
  let ws = wb.addWorksheet("回答ごと", { views: [{ state: "frozen", xSplit: 0, ySplit: 1 }] });
  head(ws, ["回答ID", "回答者", "元回答", "編集後の回答", "カテゴリー名"]);
  for (const [serial, respondent, original, text, aid] of answerRows(answers, source)) {
    const cats = aid === null ? [] : boxes.filter((b) => b.items.some((it) => it.id === aid)).map((b) => b.name);
    ws.addRow([serial, respondentName(respondent), original ?? null, text, cats.join("、") || null]);
  }
  for (let r = 2; r <= ws.rowCount; r++) {
    for (let c = 1; c <= 5; c++) { const cl = ws.getRow(r).getCell(c); cl.alignment = TOP; cl.border = BORDER; }
  }
  [10, 12, 50, 50, 30].forEach((w, i) => { ws.getColumn(i + 1).width = w; });
  ws.autoFilter = { from: { row: 1, column: 1 }, to: { row: Math.max(ws.rowCount, 1), column: 5 } };   // 見出しで絞り込み・並べ替え

  // 2枚目：カテゴリーごと
  const uniq = [];
  for (const a of answers) if (!uniq.some((u) => u === a.respondent)) uniq.push(a.respondent);
  const people = sortPeople(uniq);
  ws = wb.addWorksheet("カテゴリーごと", { views: [{ state: "frozen", xSplit: 1, ySplit: 1 }] });
  head(ws, ["カテゴリー名", ...people.map(respondentName), "回答数", "回答者数"]);
  const byId = new Map(answers.map((a) => [a.id, a]));
  for (const b of boxes) {
    // 回答者ごとの、そのカテゴリーに入っている回答の数（0 件は空白）。右に回答数の合計と回答者数
    const count = new Map();
    for (const it of b.items) {
      if (byId.has(it.id)) { const r = byId.get(it.id).respondent; count.set(r, (count.get(r) || 0) + 1); }
    }
    const total = [...count.values()].reduce((s, n) => s + n, 0);
    ws.addRow([b.name, ...people.map((r) => count.get(r) ?? null), total, count.size]);
  }
  const nCols = people.length + 3;
  for (let r = 2; r <= ws.rowCount; r++) {
    for (let c = 1; c <= nCols; c++) { const cl = ws.getRow(r).getCell(c); cl.border = BORDER; cl.alignment = c === 1 ? TOP : CENTER; }
  }
  ws.getColumn(1).width = 30;
  for (let c = 2; c <= nCols; c++) ws.getColumn(c).width = 10;

  wb.worksheets.forEach(keepAsText);   // 回答などが数式として動かないように
  return new Uint8Array(await wb.xlsx.writeBuffer());
}

export { readFirstSheet, parse, toXlsx, fileName, answerRows };
