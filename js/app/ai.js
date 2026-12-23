// AIチャットで使う処理
//
// AI への頼み方は 2 段階
//   1. route  : 利用者の最後のメッセージが、次のどれに当たるかだけを判断する
//                 chat（対話）／ name（カテゴリー名を考える）／ split（いくつかに分ける）／ answers（当てはまりそうな回答を考える）／
//                 apply（実際に当てはめる）／ sort（回答一覧を、似た回答が隣り合うように並べ替える。並び順は AI ではなく、
//                 Ruri のベクトルと二分割 k-means でシステムが決める）／ help（このアプリの使い方の質問。操作ガイド.txt だけを元に答える）
//   2. それぞれの処理 : 専用の指示文（プロンプト）で AI に頼む
// AI は返事の文章と「候補」「提案」を出すだけ。反映するかどうかは画面で人が選び、画面側（システム）が反映する
import { GeminiError, generate } from "./gemini.js";
import { similarOrder } from "./similarity.js";

// 操作ガイド（AIチャットで使い方を聞かれたときに、AI に渡す説明書き。このサイトの guide.txt）
let guideText = null;
async function readGuide() {
  if (guideText === null) guideText = await (await fetch(new URL("../../guide.txt", import.meta.url))).text();
  return guideText;
}

// AI に渡す「回答一覧」と「今の分類結果」の説明文を作る
//   今の分類結果も、番号だけでなく「番号. 回答内容」で書く（AI が番号から回答一覧を探し直さなくても、中身が読めるように）
function describeBoard(answers, boxes) {
  const lines = ["回答一覧（番号. 回答内容（回答者ID））："];
  answers.forEach((a) => lines.push(`${a.id}. ${a.text}（回答者${a.respondent}）`));
  lines.push("");
  lines.push("今の分類結果（【カテゴリー名】の下に、入っている回答を「番号. 回答内容」で並べる）：");
  if (!boxes.length) lines.push("（まだカテゴリーはありません）");
  for (const b of boxes) {
    lines.push(`【${b.name}】（${b.items.length}件）`);
    if (b.items.length) b.items.forEach((it) => lines.push(`${it.id}. ${answers[it.id - 1].text}`));
    else lines.push("（空）");
  }
  const used = new Set(boxes.flatMap((b) => b.items.map((it) => it.id)));
  const unused = answers.filter((a) => !used.has(a.id));
  lines.push(`【どのカテゴリーにも入っていない回答】（${unused.length}件）`);
  if (unused.length) unused.forEach((a) => lines.push(`${a.id}. ${a.text}`));
  else lines.push("なし");
  return lines.join("\n");
}

function short(text, n = 18) {
  const c = [...text];
  return c.length <= n ? text : c.slice(0, n).join("") + "…";
}

// いくつかに分けたとき（sp = msg.split）の、列（案と「その他」）ごとの回答の番号
//   choice（{"回答の番号": 列の番号（その他は -1）}）は、画面のラジオボタンで選び直した結果
function splitColumns(sp) {
  const choice = sp.choice || {};
  const names = [...sp.groups.map((g) => g.name), "その他"];
  const cols = names.map(() => []);
  for (const i of sp.scope) {
    const k = parseInt(choice[String(i)] ?? -1, 10);
    cols[k >= 0 && k < sp.groups.length ? k : cols.length - 1].push(i);
  }
  return names.map((n, k) => [n, cols[k]]);
}

// これまでのやり取り（直近10件）を文章にする。候補や提案をどうしたか（結果の1行）、
// 作成の候補とどれを採用したか、カテゴリー名の案ごとの回答、対話で挙げた回答（番号と文）も含める
function talk(history, answers) {
  const lines = [];
  for (const m of history.slice(-10)) {
    let text = m.content || "";
    for (const k of ["create_result", "result"]) if (m[k]) text += `（${m[k]}）`;
    if (m.creates && m.creates.length) {   // カテゴリーの作成の候補と、どれを採用したか
      const parts = m.creates.map((c) => {
        let cand = c.candidates.join(", ");
        if (c.added && c.added.length) cand += " ＋追加 " + c.added.join(", ");       // 利用者が回答一覧からドラッグして足した回答
        if (c.removed && c.removed.length) cand += " －削除 " + c.removed.join(", "); // 利用者が×で候補から消した回答
        if (m.create_status !== "done" && !c.done) return `${c.category}：候補 ${cand}（まだ選んでいない）`;
        if (c.made) return `${c.category}：候補 ${cand} → 採用 ${(c.adopted || []).join(", ") || "なし"}`;
        return `${c.category}：候補 ${cand} → 作成しなかった`;
      });
      text += "（候補の回答の番号：" + parts.join("／") + "）";
    }
    if (m.split) {   // いくつかに分けたとき：分けた元、案ごと（その他も）に選んだ回答、どうしたか
      const sp = m.split;
      const parts = splitColumns(sp).map(([name, ids]) => `${name}：${ids.join(", ") || "なし"}`);
      const st = sp.status !== "done" ? "まだ作成していない"
        : sp.made && sp.source ? "元のカテゴリーを削除して作成した"
          : sp.made ? "作成した" : "作成しなかった";
      text += `（分けた元：${sp.source ? "「" + sp.source + "」" : "やり取りで挙げた回答"} ${sp.scope.length}件`
        + "／分けた回答の番号：" + parts.join("／") + ` → ${st}）`;
    }
    if (m.answers && m.answers.length) {   // 対話で挙げた回答（画面には、システムが回答一覧から文を出している）
      text += `（挙げた回答 ${m.answers.length}件：` + m.answers.filter((i) => i >= 1 && i <= answers.length)
        .map((i) => `${i}. ${answers[i - 1].text}`).join("／") + "）";
    }
    if (m.names && m.names.length && !(m.creates && m.creates.length)) {   // カテゴリー名の案に付けた回答の番号
      text += "（案ごとの回答の番号：" + m.names.map((n) => `${n.name}：${n.answers.join(", ")}`).join("／") + "）";
    }
    lines.push((m.role === "user" ? "利用者：" : "AI：") + text);
  }
  return lines.join("\n");
}

const HEAD = "あなたはインタビュー回答の分析を手伝うアシスタントです。分類結果は直接変えられず、"
  + "候補や提案は利用者が確認してから反映されます。\n"
  + "回答一覧の見方：\n"
  + "・1行が1件の回答で、「番号. 回答内容（回答者ID）」の形。回答は番号で区別する。\n"
  + "・「何件」は回答の数、「何人」は回答者の数（同じ人の回答が複数あっても1人）。\n"
  + "このシステムでできること（これ以外はできない）：\n"
  + "・対話：回答一覧と今の分類結果をもとに、質問・抽出・比較・要約・分析・相談に文章で答え、関係する回答を挙げる。\n"
  + "・カテゴリー名を考える：カテゴリー名の案と、案ごとに当てはまる回答を出す。\n"
  + "・当てはまりそうな回答を考える：名前が決まったカテゴリーについて、当てはまる回答の候補を出す（作るかは利用者が選ぶ）。\n"
  + "・いくつかに分ける：カテゴリーや挙げた回答を、観点を決めていくつかに分けた案と、案ごとの回答の候補を出す。"
  + "対象の回答はすべて読んで振り分け、どの案にも入らない回答は「その他」に入れる（利用者が表で選び直し、元のカテゴリーを削除して作る）。\n"
  + "・今あるカテゴリーへの変更の提案：回答の追加・移動・外す、カテゴリーの統合・名前の変更・削除（反映するかは利用者が選ぶ）。\n"
  + "・回答一覧の並べ替え：似た内容の回答が隣り合うように並べる。\n"
  + "頼まれたことがこの中でできないときは、次の順で答える。\n"
  + "1. まず、その頼みはできないことを、はっきり謝って伝える。\n"
  + "2. 代わりにできること（この中のことや、その組み合わせで近いことができる場合）があれば、"
  + "「代わりに、こういうことはできます」と伝え、その頼み方を案内する。無ければ 1 だけでよい。\n"
  + "できるふりをしたり、「〜してみます」「〜します」のようなこれからする書き方で返事を終えたりしない。\n";
const STYLE = "日本語で、Markdown 記号は使わずに書く。文の頭に「・」などの記号は付けない（いくつか挙げるときは、1つずつ改行する）。";

// 次のモデルに切り替えるエラー：混雑（503）・サーバーの一時的なエラー（500・504）・回数の上限（429）・使えないモデル（404）・
// 時間切れや通信が途中で切れたとき（"timeout"）
// キーの誤り（400・401・403）やネットにつながらないときは、どのモデルでも同じなので、切り替えずにそのエラーを出す
const SWITCH_CODES = [404, 429, 500, 503, 504, "timeout"];
const TOTAL_TIMEOUT = 60;   // 1 回のメッセージで AI を呼ぶ処理全体（振り分け・各処理・モデルの切り替えを全部含む）の持ち時間（秒）

function totalTimeoutError() {
  return new GeminiError(`AI からの応答に時間がかかったため、処理を中断しました（${TOTAL_TIMEOUT}秒）。`
    + "少し時間をおいてから、もう一度同じメッセージを送ってください。"
    + "何度も続くときは、インターネットにつながっているか確かめるか、画面右下の「モデルを選択」で別のモデルを選んでみてください。", "total_timeout");
}

// 試すモデルの順番：選んだモデル → Flash-Lite → Flash → そのほか（Pro などは無料枠で使えないことが多いので後ろ）
function modelOrder(selected, available) {
  const rank = (m) => (m.includes("flash-lite") ? 0 : m.includes("flash") ? 1 : 2);
  const rest = available.filter((m) => m !== selected).map((m, i) => [m, i])
    .sort((a, b) => rank(a[0]) - rank(b[0]) || a[1] - b[1]).map((x) => x[0]);   // 同じ順位の中では、一覧の順のまま
  const models = [selected, ...rest];
  models.deadline = Date.now() + TOTAL_TIMEOUT * 1000;   // このメッセージの締め切り
  return models;
}
const left = (models) => (models.deadline ? (models.deadline - Date.now()) / 1000 : Infinity);

// AI に JSON で答えてもらい、オブジェクトにして返す。
//   ・返事が JSON として読めなかったときは、同じモデルで 1 回だけ送り直す
//   ・混雑などで使えないとき（SWITCH_CODES）や、2 回とも読めなかったときは、次のモデルに自動で切り替える
//   ・全部のモデルでだめなときだけ、エラーにする
//   ・メッセージ全体の持ち時間（TOTAL_TIMEOUT 秒）を超えたら、切り替えの途中でも時間切れにする
//   うまくいったモデルは models の先頭に移す（同じメッセージの続きの呼び出しでは、そのモデルから試す）
async function ask(apiKey, models, prompt) {
  let tried = 0;
  for (const model of [...models]) {
    tried++;
    for (let k = 0; k < 2; k++) {
      if (left(models) < 1) throw totalTimeoutError();
      let text;
      try {
        text = await generate(apiKey, model, prompt, true, Math.min(90, left(models)));
      } catch (e) {
        if (e.code === "timeout" && left(models) < 1) throw totalTimeoutError();
        if (!SWITCH_CODES.includes(e.code)) throw e;   // キーの誤りなど：切り替えても同じなので、そのエラーを出す
        break;   // 次のモデルへ
      }
      let raw = null;
      try { raw = JSON.parse(text); } catch (e) { raw = null; }
      if (raw && typeof raw === "object" && !Array.isArray(raw)) {
        models.splice(models.indexOf(model), 1);
        models.unshift(model);
        return raw;
      }
    }
  }
  throw new GeminiError(`どのモデルも混み合っているか、うまく返事ができませんでした（${tried}個のモデルを試しました）。`
    + "少し時間をおいてから、もう一度同じメッセージを送ってください。");
}

// AI の返事の文章を取り出す。指示文の言葉（JSON の項目名など）をそのまま返してきたときは、使わずに def にする
function textOf(raw, def = "") {
  const text = String(raw ?? "").trim();
  if (["creates", "groups", "changes", "JSON", "reply", "answers", "scope", "source"].some((w) => text.includes(w))) return def;
  return text;
}

// AI が出した回答の番号のうち、正しいものだけを重ならないように取り出す
function numbers(raw, answers) {
  const result = [];
  for (const x of Array.isArray(raw) ? raw : []) {
    const n = typeof x === "number" ? Math.trunc(x) : /^\s*-?\d+\s*$/.test(String(x)) ? parseInt(x, 10) : NaN;
    if (Number.isInteger(n) && n >= 1 && n <= answers.length && !result.includes(n)) result.push(n);
  }
  return result;
}
const sortNum = (a) => [...a].sort((x, y) => x - y);

// ---------------------------------------------------------------- 1. 振り分け
async function route(apiKey, models, boxes, history, answers) {
  const names = boxes.map((b) => `「${b.name}」`).join("、") || "（まだありません）";
  const prompt = "インタビュー回答の分類を手伝うチャットです。利用者の最後のメッセージが次のどれに当たるかを1つ選び、"
    + '{"kind": "chat" か "help" か "name" か "split" か "answers" か "apply" か "sort"} の JSON だけを返してください。迷ったら chat。\n'
    + "chat：対話。質問・抽出・比較・要約・分析・相談など、下のもの以外すべて"
    + "（例：「その中で前向きな意見を抽出して」「一番多い意見は？」）。カテゴリー名のような言葉だけのメッセージも、作成をはっきり頼んでいなければ chat\n"
    + "name：カテゴリー名を考えてほしい（例：「カテゴリー名を考えて」「どんな分け方がある？」「○○の中を分けるなら？」）\n"
    + "split：今あるカテゴリーや、前の返事で挙げた回答を、実際にいくつかに分けてほしい"
    + "（例：「○○を△△と□□に分けて」「その中で△△なのと□□なので分けて」「○○を△△ごとに分けて」「今作ったのを細かく分けて」「その回答を分類して」）。"
    + "「分けて」「分類して」「グループにして」のように分けることを頼んでいれば、「その中で」が付いていても、"
    + "分けた先の名前が書かれていても split（chat や answers にしない）。案を聞くだけ（「分けるなら？」）なら name\n"
    + "answers：カテゴリーの作成をはっきり頼んでいる／カテゴリー名に当てはまりそうな回答を考えてほしい"
    + "（例：「○○で作って」「○○というカテゴリーを作って」「それらを作って」「それをカテゴリーにして」「○○に当てはまる回答を探して」）\n"
    + "apply：今あるカテゴリーに実際に当てはめる。回答を入れる・動かす・外す、カテゴリーの統合・名前の変更・削除"
    + "（例：「その回答を○○に入れて」「未分類の回答を今あるカテゴリーに振り分けて」「AとBをまとめて」）\n"
    + "sort：回答一覧の並べ替え（例：「回答を並べ替えて」「似た回答が並ぶようにして」「回答一覧を整理して」）\n"
    + "help：このアプリの使い方・操作のしかたを聞いている"
    + "（例：「カテゴリーの位置を入れ替えるには？」「回答を外す方法は？」「Ctrl + Z で何が戻る？」「どうやって Excel に出力するの？」「何ができるの？」）。"
    + "「○○して」と実際の作業を頼んでいるときは help にしない（それぞれの種類にする）\n\n"
    + `今あるカテゴリー：${names}\n\n`
    + `これまでのやり取り（最後が利用者の最新のメッセージ）：\n${talk(history, answers)}`;
  const kind = (await ask(apiKey, models, prompt)).kind;
  return ["chat", "help", "name", "split", "answers", "apply", "sort"].includes(kind) ? kind : "chat";
}

// ---------------------------------------------------------------- 2. それぞれの処理
// 対話：質問・抽出・比較・要約などに、文章で答える
//   回答を挙げるときは、AI には回答の番号だけを返させ、回答の文と件数はシステムが回答一覧から出す
async function chatPart(apiKey, models, answers, board, tk) {
  const prompt = HEAD + "利用者の最後のメッセージに、対話として答えてください。"
    + '{"reply": "返事", "answers": [番号...]} の JSON だけを返してください。\n'
    + `・${STYLE}\n`
    + "・回答を挙げるときは、回答の文を reply に書かず、answers に回答の番号を見せたい順に入れる"
    + "（回答の文と件数は、システムが reply の下に表示する）。回答を挙げないときは answers を空にする。\n"
    + "・reply には、挙げた回答の件数や回答者IDを書かない。\n"
    + "・数を答えるときは、件数（回答の数）か人数（回答者の数）かをはっきり書く。\n"
    + "・「その中で」「さっきの」などが何を指すかは、これまでのやり取りと今の分類結果から判断する。\n"
    + "・この返事では、カテゴリーの作成や分類結果の変更はしない。「作成しました」「候補を出しました」「反映しました」とは書かない。\n"
    + "・答えがカテゴリーにできそうなときは、最後に「カテゴリーにするときは『○○というカテゴリーを作って』と送ってください」と添えてよい。\n\n"
    + `${board}\n\nこれまでのやり取り（最後が利用者の最新のメッセージ）：\n${tk}`;
  const raw = await ask(apiKey, models, prompt);
  return { reply: String(raw.reply || "").trim(), answers: numbers(raw.answers, answers) };
}

// 使い方の質問：操作ガイドだけを元に、操作のしかたを文章で答える（ガイドに無いことは、分からないと答える）
async function helpPart(apiKey, models, tk) {
  const guide = await readGuide();
  const prompt = "あなたは、インタビュー回答を分類するアプリの使い方を案内するアシスタントです。"
    + "下の操作ガイドだけを元に、利用者の最後のメッセージ（使い方の質問）に答えてください。"
    + '{"reply": "返事"} の JSON だけを返してください。\n'
    + `・${STYLE}\n`
    + "・どこを、どう操作すればよいかを、操作する順に書く（どのボタン・どのボックスを、押す・ドラッグする・どこで離す、など）。\n"
    + "・操作ガイドに書いていないことは、推測で書かない。ガイドに無い操作を聞かれたら、その操作はこのアプリの説明に無いと答え、"
    + "近いことができる操作がガイドにあれば、それを案内する。\n"
    + "・AIチャットで頼めることなら、送る文の例も添えてよい。\n"
    + "・「その」「さっきの」などが何を指すかは、これまでのやり取りから判断する。\n\n"
    + `操作ガイド：\n${guide}\n\n`
    + `これまでのやり取り（最後が利用者の最新のメッセージ）：\n${tk}`;
  const raw = await ask(apiKey, models, prompt);
  return { reply: textOf(raw.reply, "使い方の説明をうまく作れませんでした。もう一度、聞きたい操作を書いて送ってください。") };
}

// カテゴリー名を考える：名前の案と、案ごとに当てはまる回答を出す（作るのは利用者が頼んだとき）
//   画面には「カテゴリー名（○人）」と「回答を見る」ボタンを出す。人数は AI ではなく、ここで回答者の数を数える
async function namePart(apiKey, models, answers, board, tk) {
  const prompt = HEAD + "利用者に頼まれて、カテゴリー名の案を考えます。"
    + '{"names": [{"name": "カテゴリー名", "answers": [番号...]}]} の JSON だけを返してください。\n'
    + "・回答一覧の中身をもとに、案を最大10個。名前は短く、見て中身が分かるものにする。\n"
    + "・多くの回答者に共通する話題を優先して案にする。\n"
    + "・answers には、そのカテゴリーに当てはまる回答の番号をすべて入れる（件数の上限なし。1つの回答を複数の案に入れてもよい）。\n"
    + "・利用者が範囲を言っているとき（例：「○○の中を分けるなら」）は、その範囲の回答だけで考える。\n"
    + "・今あるカテゴリーと同じ名前は出さない。\n\n"
    + `${board}\n\nこれまでのやり取り（最後が利用者の最新のメッセージ）：\n${tk}`;
  const raw = (await ask(apiKey, models, prompt)).names;
  let names = [];
  const seen = new Set();
  for (const n of Array.isArray(raw) ? raw : []) {
    const name = n && typeof n === "object" ? String(n.name || "").trim() : "";
    if (!name || seen.has(name)) continue;
    seen.add(name);
    const ids = sortNum(numbers(n.answers, answers));
    const people = new Set(ids.map((i) => JSON.stringify(answers[i - 1].respondent))).size;   // 同じ人の回答が複数あっても 1 人
    names.push({ name, answers: ids, people });
  }
  names = names.slice(0, 10);
  if (!names.length) return { reply: "カテゴリー名の案を考えられませんでした。言い方を変えてもう一度送ってください。" };
  // 履歴（AI に渡すやり取り）にも残るよう、文章にも名前と人数を書いておく
  const reply = "カテゴリー名の案です。\n" + names.map((n) => `・${n.name}（${n.people}人）`).join("\n")
    + "\n作るときは、作りたい名前を送るか、「それらを作って」と送ってください。";
  return { reply, names };
}

// いくつかに分ける：カテゴリー（または前の返事で挙げた回答）を、観点を決めて分けた案と、案ごとの回答の候補を出す
//   分ける対象の回答はシステムが決める（カテゴリーなら、その中身すべて）。どの案にも入らなかった回答は、システムが「その他」に入れる
async function splitPart(apiKey, models, answers, boxes, board, tk) {
  const prompt = HEAD + "利用者が、回答をいくつかに分けたいと頼んでいます。"
    + '{"reply": "分けられないときだけ理由を書く", "source": "分ける元のカテゴリー名", "scope": [番号...], '
    + '"groups": [{"name": "分けた案の名前", "answers": [番号...]}]} の JSON だけを返してください。\n'
    + "分ける対象：\n"
    + "・今の分類結果のカテゴリーを分けるときは、source にそのカテゴリー名を正確に書き、scope は空にする。\n"
    + "・前の返事で挙げた回答など、カテゴリーではないものを分けるときは、source を空にし、scope に対象の回答の番号をすべて入れる。\n"
    + "分け方：\n"
    + "・利用者が観点や案の名前を言っているときは、それに従う。言っていないときは、対象の回答の中身から観点を決める（案は最大10個）。\n"
    + "・対象の回答を1件ずつすべて読み、それぞれ、いちばん当てはまる案1つの answers に入れる。\n"
    + "・どの案にもはっきり当てはまらない回答は、無理に入れない（システムが「その他」に入れる）。「その他」という案は作らない。\n"
    + "・対象の外の回答は入れない。同じ文・似た内容の回答は、回答者が違っても同じ案に入れる。\n"
    + "・案の名前は短く、分けた元と見分けられるものにする（例：「○○（△△）」）。今あるカテゴリーと同じ名前にはしない。"
    + "当てはまる回答が無い案も、利用者が観点や名前を言ったものは出す。\n\n"
    + `${board}\n\nこれまでのやり取り（最後が利用者の最新のメッセージ）：\n${tk}`;
  const raw = await ask(apiKey, models, prompt);
  const contents = new Map(boxes.map((b) => [b.name, b.items.map((it) => it.id)]));
  let source = String(raw.source || "").trim();
  let scope;
  if (contents.has(source)) {
    scope = contents.get(source);   // カテゴリーを分けるとき：対象はそのカテゴリーの回答すべて（AI が書いた scope は使わない）
  } else {
    source = "";
    scope = numbers(raw.scope, answers);
  }
  if (!scope.length) {
    return { reply: textOf(raw.reply) || "分ける対象が分かりませんでした。分けたいカテゴリー名を書いて、もう一度送ってください。" };
  }
  const inside = new Set(scope);
  let groups = [];
  const seen = new Set();
  for (const g of Array.isArray(raw.groups) ? raw.groups : []) {
    const name = g && typeof g === "object" ? String(g.name || "").trim() : "";
    if (!name || seen.has(name)) continue;
    seen.add(name);
    if (name === "その他") continue;   // 「その他」の列はシステムが付ける
    const ids = numbers(g.answers, answers).filter((i) => inside.has(i));   // 対象の外の回答は捨てる
    groups.push({ name, numbers: ids.sort((a, b) => scope.indexOf(a) - scope.indexOf(b)) });
  }
  groups = groups.slice(0, 10);
  if (!groups.length) return { reply: textOf(raw.reply) || "うまく分けられませんでした。分け方を書いて、もう一度送ってください。" };
  return { split: { source, scope, groups } };
}

// 当てはまりそうな回答を考える：作るカテゴリーごとに、回答の候補を出す（作るのは画面で人が選んでから）
async function answersPart(apiKey, models, answers, board, tk, history) {
  const prompt = HEAD + "利用者がカテゴリーを作ろうとしています。作るカテゴリー名と、それぞれに当てはまりそうな回答の番号を決め、"
    + '{"reply": "名前が分からないときだけ書く", "creates": [{"name": "カテゴリー名", "answers": [番号...]}]} の JSON だけを返してください。\n'
    + "カテゴリー名：\n"
    + "・利用者が書いた名前か、やり取りに出てきた名前をそのまま使う（言い換え・分割・追加はしない）。\n"
    + "・「それらを作って」など前のやり取りの案を指しているときは、その案をすべて（最大10個）。\n"
    + "・どの名前か分からないときは creates を空にし、reply で作りたい名前を聞く。\n"
    + "回答：\n"
    + "・各カテゴリーに当てはまる回答の番号を、件数の上限なくすべて入れる（1つの回答を複数のカテゴリーに入れてもよい）。\n"
    + "・同じ文・似た内容の回答は、回答者が違ってもすべて入れる（番号はそれぞれ別）。\n"
    + "・前の返事で挙げた回答を指して頼まれたとき（例：「それをカテゴリーにして」）は、その回答を入れる。\n\n"
    + `${board}\n\nこれまでのやり取り（最後が利用者の最新のメッセージ）：\n${tk}`;
  const raw = await ask(apiKey, models, prompt);
  // カテゴリー名は、最後のメッセージか、これまでのやり取りに出てきた名前だけを認める（AI が勝手に考えた名前では作らない）
  const said = history.slice(-10).map((m) => m.content || "").join(" ");
  const proposed = new Map();   // これまでのカテゴリー名の案：{名前: [回答の番号...]}（新しい案を優先）
  for (const m of history.slice(-10)) for (const n of m.names || []) proposed.set(n.name, n.answers);
  const creates = [], names = new Set(), rejected = [];
  for (const c of Array.isArray(raw.creates) ? raw.creates : []) {
    const name = c && typeof c === "object" ? String(c.name || "").trim() : "";
    if (!name || names.has(name)) continue;
    names.add(name);
    if (!said.includes(name)) { rejected.push(name); continue; }
    // 「カテゴリー名を考える」で出した案の名前なら、その案に付けた回答をそのまま候補にする（「回答を見る」で見た回答と、候補がずれないように）
    const nums = proposed.has(name) ? proposed.get(name) : sortNum(numbers(c.answers, answers));
    creates.push({ name, numbers: nums });
  }
  return {
    reply: !creates.length ? textOf(raw.reply, "作りたいカテゴリー名を教えてください。") : "",
    creates: creates.slice(0, 10), rejected,
  };
}

// AI の提案を確かめて、画面で反映できる形にする（おかしいものは捨てる）
function validate(raw, answers, boxes) {
  const contents = new Map(boxes.map((b) => [b.name, new Set(b.items.map((it) => it.id))]));
  const answer = (x) => {
    const n = typeof x === "number" ? Math.trunc(x) : /^\s*-?\d+\s*$/.test(String(x)) ? parseInt(x, 10) : NaN;
    return Number.isInteger(n) && n >= 1 && n <= answers.length ? n : null;
  };
  const has = (name) => typeof name === "string" && contents.has(name);
  const result = [];
  for (const p of raw.slice(0, 10)) {
    if (!p || typeof p !== "object" || Array.isArray(p)) continue;
    const t = p.type, reason = String(p.reason ?? "").trim();
    let op = null;
    if (t === "move") {
      const a = answer(p.answer), f = p.from, to = p.to;
      if (a && has(f) && has(to) && f !== to && contents.get(f).has(a)) {
        op = { type: t, answer: a, from: f, to, desc: `「${short(answers[a - 1].text)}」を「${f}」から「${to}」へ移動` };
      }
    } else if (t === "add") {
      const a = answer(p.answer), to = p.to;
      if (a && has(to) && !contents.get(to).has(a)) op = { type: t, answer: a, to, desc: `「${short(answers[a - 1].text)}」を「${to}」に追加` };
    } else if (t === "remove") {
      const a = answer(p.answer), f = p.from;
      if (a && has(f) && contents.get(f).has(a)) op = { type: t, answer: a, from: f, desc: `「${short(answers[a - 1].text)}」を「${f}」から外す` };
    } else if (t === "merge") {
      const f = p.from, to = p.to;
      const nw = String(p.new_name || `${to}・${f}`).trim();
      if (has(f) && has(to) && f !== to) op = { type: t, from: f, to, new_name: nw, desc: `「${f}」を「${to}」に統合（統合後の名前：${nw}）` };
    } else if (t === "rename") {
      const b = p.box, nw = String(p.new_name || "").trim();
      if (has(b) && nw && nw !== b) op = { type: t, box: b, new_name: nw, desc: `「${b}」の名前を「${nw}」に変更` };
    } else if (t === "delete") {
      const b = p.box;
      if (has(b)) op = { type: t, box: b, desc: `「${b}」を削除` };
    }
    if (op) { op.reason = reason; op.id = result.length; result.push(op); }
  }
  return result;
}

// 実際に当てはめる：今あるカテゴリーへの変更の提案を出す（反映するのは画面で人が選んでから）
async function applyPart(apiKey, models, answers, boxes, board, tk) {
  const prompt = HEAD + "利用者が、今あるカテゴリーへの変更を頼んでいます。変更の提案を、"
    + '{"reply": "提案できないときだけ理由を書く", "changes": [{"type": ..., "reason": "短い理由"}]} の JSON だけで返してください。\n'
    + "・最大10件。カテゴリー名は今の分類結果の名前を正確に使い、回答は番号で指す。\n"
    + "・type ごとの項目：move（answer, from, to）／add（answer, to）／remove（answer, from）／"
    + "merge（from=なくなる方, to=残る方, new_name）／rename（box, new_name）／delete（box）\n"
    + "・振り分けるときは、同じ内容・似た内容の回答を同じカテゴリーにそろえる。\n"
    + "・「未分類の回答を振り分けて」のように範囲が広いときは、当てはまりがはっきりしているものから10件まで。\n"
    + "・頼まれた変更ができないとき（そのカテゴリーが無いなど）は changes を空にし、reply で理由を書く。\n\n"
    + `${board}\n\nこれまでのやり取り（最後が利用者の最新のメッセージ）：\n${tk}`;
  const raw = await ask(apiKey, models, prompt);
  const changes = validate(Array.isArray(raw.changes) ? raw.changes : [], answers, boxes);
  return {
    reply: !changes.length ? textOf(raw.reply, "提案できる変更がありませんでした。言い方を変えてもう一度送ってください。") : "",
    changes,
  };
}

// AIチャットの返事を作る。まず何をしたいかを判断し、その処理の指示文で AI に頼む。
//   available：使えるモデルの一覧。選んだモデルが混雑などで使えないときは、この中の次のモデルに自動で切り替える
async function chatReply(apiKey, model, answers, boxes, history, available) {
  const models = modelOrder(model, available || []);
  const kind = await route(apiKey, models, boxes, history, answers);
  const board = describeBoard(answers, boxes), tk = talk(history, answers);
  const result = { reply: "", answers: [], order: null, names: [], creates: [], rejected: [], changes: [], note: "", split: null };
  if (kind === "sort") {
    const r = await similarOrder(answers.map((a) => a.text));
    result.order = r.order.map((i) => answers[i].id);
    result.reply = "回答一覧を、似た内容の回答が隣り合うように並べ替えました。"
      + (r.method === "ruri" ? "" : `（Ruri を使えなかったため、文字の重なりのベクトルを使って並べました。理由：${r.reason}）`)
      + "\n元の順番に戻すときは、回答一覧の「番号順に戻す」を押してください。";
  } else if (kind === "help") Object.assign(result, await helpPart(apiKey, models, tk));
  else if (kind === "name") Object.assign(result, await namePart(apiKey, models, answers, board, tk));
  else if (kind === "split") Object.assign(result, await splitPart(apiKey, models, answers, boxes, board, tk));
  else if (kind === "answers") Object.assign(result, await answersPart(apiKey, models, answers, board, tk, history));
  else if (kind === "apply") Object.assign(result, await applyPart(apiKey, models, answers, boxes, board, tk));
  else Object.assign(result, await chatPart(apiKey, models, answers, board, tk));
  if (models[0] !== model) result.note = `（選んでいたモデル ${model} が混み合っていたため、${models[0]} で答えました）`;
  return result;
}

// ---------------------------------------------------------------- 画面に出す返事
// 会話・作成・移動などを 1 つの入力欄で受け付ける。何をしたいのかは AI がメッセージから判断する
//   質問・要約 → 返事の文章で答える／作成 → カテゴリー名と回答の「候補」を出す／移動など → 変更の「提案」を出す
// AI が担当するのは文章・候補・提案を出すところまで。分類結果を変えるのは画面側（システム）
const NEED_KEY = "AIチャットを使うには、右下の「Gemini APIキー」に接続してください。";
const NO_ANSWERS = "回答がありません。一番上の「Excel を読み込む」で回答を読み込んでください。";

// 返り値：{reply: チャットに足す返事, listOrder: 回答一覧の並び順（並べ替えたときだけ）}
async function makeReply(apiKey, board) {
  if (!board.answers.length) return { reply: { role: "assistant", content: NO_ANSWERS } };
  if (!(board.key_status === "ok" && board.model && apiKey)) return { reply: { role: "assistant", content: NEED_KEY } };
  let r;
  try {
    r = await chatReply(apiKey, board.model, board.answers, board.boxes, board.chat, (board.models || []).map((m) => m.id));
  } catch (e) {
    if (e instanceof GeminiError) return { reply: { role: "assistant", content: e.message } };
    // 想定していないエラーでも画面を止めず、チャットに出す（もう一度送れるように）
    return { reply: { role: "assistant", content: "思わぬエラーが起きました。もう一度同じメッセージを送ってください。"
      + "何度も続くときは、ページを再読み込みしてください。" + `（詳しい内容：${e.name}：${String(e.message).slice(0, 200)}）` } };
  }
  const reply = { role: "assistant" };
  let listOrder = null;
  const lines = r.reply ? [r.reply] : [];
  // 作るカテゴリーの候補。同じ名前の箱が既にあるもの・当てはまる回答が無いものは候補にせず、そのことを書く
  const exists = new Set(board.boxes.map((b) => b.name));
  const creates = [], dup = [], empty = [];
  for (const c of r.creates) {
    if (exists.has(c.name)) dup.push(c.name);
    else if (!c.numbers.length) empty.push(c.name);
    else creates.push({ category: c.name, candidates: c.numbers });
  }
  const single = r.creates.length === 1;
  if (dup.length) lines.push(single ? "既にそのカテゴリー名はあります" : "既にあるカテゴリー名：" + dup.map((n) => `「${n}」`).join(""));
  if (empty.length) lines.push(single ? "そのカテゴリー名に該当する回答はありません" : "該当する回答が無いカテゴリー：" + empty.map((n) => `「${n}」`).join(""));
  if (r.rejected.length) {
    lines.push("やり取りに出てこない名前のため、候補にしなかったカテゴリー：" + r.rejected.map((n) => `「${n}」`).join("")
      + "（作るときは、作りたいカテゴリー名をそのまま送ってください）");
  }
  if (r.split) {
    // いくつかに分けたとき：回答ごとに、案と「その他」の列からラジオボタンで1つ選ぶ表を出す（画面の addSplitTable）
    const sp = r.split;
    const groups = sp.groups.filter((g) => !exists.has(g.name));
    const dupG = sp.groups.filter((g) => exists.has(g.name)).map((g) => g.name);
    if (dupG.length) lines.push("既にあるカテゴリー名のため、案にしなかったもの：" + dupG.map((n) => `「${n}」`).join(""));
    if (groups.length) {
      const choice = {};
      for (const i of sp.scope) choice[String(i)] = groups.findIndex((g) => g.numbers.includes(i));
      reply.split = { source: sp.source, scope: sp.scope, groups: groups.map((g) => ({ name: g.name })), choice, status: "open" };
      const others = Object.values(choice).filter((k) => k === -1).length;
      const src = sp.source ? `「${sp.source}」の回答${sp.scope.length}件` : `挙げた回答${sp.scope.length}件`;
      const cols = groups.map((g) => `「${g.name}」`).join("") + "「その他」";
      lines.push(`${src}を、${cols}に分けました。`);
      if (others) lines.push(`どの案にも当てはまらなかった回答${others}件は、「その他」に入れています。`);
      lines.push("表で入れる先を選び直してから、下のボタンで作成してください。");
    } else {
      lines.push("うまく分けられませんでした。分け方を書いて、もう一度送ってください。");
    }
  } else if (creates.length === 1) {
    const c = creates[0];
    lines.push(`「${c.category}」に当てはまりそうな回答が${c.candidates.length}件あります。入れる回答を選んでください。`);
  } else if (creates.length) {
    lines.push(`${creates.length}つのカテゴリーの候補があります。作るカテゴリーと入れる回答を選んでください。`);
  }
  if (creates.length) Object.assign(reply, { creates, create_status: "open" });
  if (r.changes.length) {
    lines.push(`変更の提案が${r.changes.length}件あります。反映するものを選んでください。`);
    Object.assign(reply, { proposals: r.changes, status: "open" });
  }
  if (r.order) listOrder = r.order;   // 回答一覧の並べ替え：並び順だけを変える（分類結果は変えない）
  if (r.answers && r.answers.length) reply.answers = r.answers;   // 対話で挙げた回答（回答の文と件数は画面が出す）
  if (r.note) lines.push(r.note);   // 選んだモデルが使えず、別のモデルで答えたときのお知らせ
  if (r.names && r.names.length) {
    // カテゴリー名の案：画面では、候補カードと同じ形（カテゴリーごとのチェック・「回答を見る」・「選んだカテゴリーを作成」）で出す
    reply.names = r.names;
    const cands = r.names.filter((n) => n.answers.length).map((n) => ({ category: n.name, candidates: n.answers, people: n.people }));
    if (cands.length) Object.assign(reply, { creates: cands, create_status: "open" });
  }
  reply.content = lines.join("\n") || (r.answers && r.answers.length ? "" : "うまく返事ができませんでした。言い方を変えてもう一度送ってください。");
  return { reply, listOrder };
}

export { makeReply, chatReply, splitColumns, describeBoard, talk };
