// Gemini API を呼び出す部分
//   ・listModels : APIキーで使えるモデルの一覧を取得する（文章を作れるモデルだけに絞る）
//   ・generate   : 選んだモデルに文章（または JSON）を作ってもらう
// エラーのときは GeminiError を出す（メッセージはそのまま画面に表示できる日本語）

const BASE_URL = "https://generativelanguage.googleapis.com/v1beta";
const TIMEOUT = 90;   // 返事を待つ秒数（回答一覧が長いと、返事を作るのに時間がかかることがある）

// 一覧から外すモデル（文章を作るモデルでも、音声・画像・埋め込みなど今回の用途に合わないもの）
const EXCLUDE_WORDS = ["embedding", "tts", "image", "audio", "live", "computer-use", "robotics", "veo", "imagen", "lyria"];

export class GeminiError extends Error {
  constructor(message, code = null, detail = "") {
    super(message);
    this.name = "GeminiError";
    this.code = code;       // 元のエラーの番号（または "timeout"）
    this.detail = detail;   // Google からのメッセージ（原因を調べるとき用）
  }
}

function timeoutError() {
  return new GeminiError("AI からの応答に時間がかかったため、処理を中断しました。少し時間をおいてから、もう一度同じメッセージを送ってください。"
    + "何度も続くときは、インターネットにつながっているか確かめるか、画面右下の「モデルを選択」で別のモデルを選んでみてください。", "timeout");
}

// エラーの番号を、利用者向けのやさしい日本語に直す（何が起きたか＋次にどうすればよいか。番号は最後に小さく）
function errorMessage(code, detail) {
  if (code === 400 && (detail || "").includes("API key")) {
    return "APIキーが正しくないようです。画面右下の「変更」を押して、APIキーを入れ直してください。";
  }
  if (code === 401 || code === 403) {
    return "このAPIキーでは AI を使えないようです。Google AI Studio でキーが使える状態か確かめてから、画面右下の「変更」を押して入れ直してください。";
  }
  if (code === 404) {
    return "選んでいるモデルは、今は使えないようです。画面右下の「モデルを選択」で別のモデルを選んでから、もう一度同じメッセージを送ってください。";
  }
  if (code === 429) {
    // 回数の上限のほか、無料枠では使えないモデル（上限が 0 回）を選んだときもこのエラーになる
    const m = /retry in ([\d.]+)\s*s/.exec(detail || "");
    const wait = m ? `${Math.ceil(parseFloat(m[1]))}秒` : "1分";
    return `AI を使える回数の上限に達しました。${wait}ほど待ってから、もう一度同じメッセージを送ってください。`
      + "急ぐときや、待ってもうまくいかないときは、画面右下の「モデルを選択」で別のモデルを選んでから送ってみてください（使える回数はモデルごとに決まっています）。";
  }
  if ([500, 503, 504].includes(code)) {
    return "AI が混み合っていて、返事ができませんでした。少し時間をおいてから、もう一度同じメッセージを送ってください。"
      + `何度やってもうまくいかないときは、画面右下の「モデルを選択」で別のモデルを選んでから送ってみてください。（エラー番号：${code}）`;
  }
  return `AI とのやり取りがうまくいきませんでした。もう一度同じメッセージを送ってください。（エラー番号：${code}）`;
}

// Gemini API に送って、返ってきた JSON を返す。APIキーは URL ではなくヘッダーで送る（URL に残らないように）
async function request(method, urlPath, apiKey, body = null, timeout = TIMEOUT) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), Math.max(1, timeout) * 1000);
  let res;
  try {
    res = await fetch(BASE_URL + urlPath, {
      method,
      headers: { "x-goog-api-key": apiKey, "Content-Type": "application/json" },
      body: body ? JSON.stringify(body) : undefined,
      signal: ctrl.signal,
    });
  } catch (e) {
    clearTimeout(timer);
    if (e.name === "AbortError") throw timeoutError();
    throw new GeminiError("インターネットにつながっていないようです。接続を確かめてから、もう一度同じメッセージを送ってください。");
  }
  let text;
  try {
    text = await res.text();
  } catch (e) {   // 返事を待つ途中で時間切れ・通信が途中で切れた（混雑のときに起きやすい）
    clearTimeout(timer);
    throw timeoutError();
  }
  clearTimeout(timer);
  if (!res.ok) {
    let detail = "";
    try { detail = (JSON.parse(text).error || {}).message || ""; } catch (e) { /* そのまま */ }
    throw new GeminiError(errorMessage(res.status, detail), res.status, detail);
  }
  try {
    return JSON.parse(text);
  } catch (e) {
    throw timeoutError();   // 返事が壊れていた
  }
}

// 使えるモデルの一覧 [{id: "gemini-...", name: 表示名}, ...] を返す
export async function listModels(apiKey) {
  const models = [];
  let token = "";
  for (;;) {
    const res = await request("GET", "/models?pageSize=1000" + (token ? `&pageToken=${encodeURIComponent(token)}` : ""), apiKey);
    for (const m of res.models || []) {
      const id = (m.name || "").replace(/^models\//, "");
      if (!(m.supportedGenerationMethods || []).includes("generateContent")) continue;   // 文章を作れないモデルは外す
      if (EXCLUDE_WORDS.some((w) => id.includes(w))) continue;
      models.push({ id, name: m.displayName || id });
    }
    token = res.nextPageToken || "";
    if (!token) return models;
  }
}

// モデルに prompt を送って、返ってきた文章を返す（jsonMode なら JSON だけで答えてもらう）
export async function generate(apiKey, model, prompt, jsonMode = false, timeout = TIMEOUT) {
  const body = { contents: [{ parts: [{ text: prompt }] }] };
  if (jsonMode) body.generationConfig = { responseMimeType: "application/json" };
  const res = await request("POST", `/models/${encodeURIComponent(model)}:generateContent`, apiKey, body, timeout);
  try {
    return res.candidates[0].content.parts.map((p) => p.text || "").join("");
  } catch (e) {
    throw new GeminiError("AI の返事をうまく受け取れませんでした。もう一度同じメッセージを送ってください。"
      + "何度も続くときは、画面右下の「モデルを選択」で別のモデルを選んでみてください。");
  }
}

