// 回答一覧の並べ替え：似た内容の回答が隣り合うように、並び順を決める（二分割 k-means）
//
// 1. 回答をベクトル（数値の並び）にする
//    ・Ruri v3 130m（日本語の文章埋め込みモデル。名古屋大学が公開、Apache-2.0）を、このブラウザーの中で動かして意味のベクトルにする
//      Gemini などのサービスには送らない。モデルはこのサイトに置いていて（model/ruri-v3-130m。GitHub のサイトから上げられる1ファイル25MBの上限に合わせて12に分けている）、
//      初めて並べ替えるときに読み込み、ブラウザーに残す（2回目からは読み込まない。model.js）
//    ・Ruri が使えないとき（モデルのファイルが無いなど）は、文字の重なり（2 文字ずつの組み合わせ）でベクトルを作る
//    ・同じ文字列は 1 回だけベクトルにする（同じ文字列は必ず同じベクトルになり、並びでも隣どうしになる）
// 2. 二分割 k-means で、2 つに分けては分けた先をまた 2 つに分ける、をくり返す
//    分ける前の確認：件数が MIN_SIZE 件以下、または違うベクトルが 2 つ未満なら、それ以上分けない
//    分けたあとの確認：片方が空になったら、分けられなかったものとして止める
// 3. 分けてできた木を左から順にたどって並べる。それ以上分けないグループの中は、似ている順に並べる
import { UnigramTokenizer } from "./tokenizer.js";
import { loadModelBytes } from "./model.js";

const PREFIX = "トピック: ";   // Ruri v3 の決まり：話題で分けたいときは、文の頭に「トピック: 」を付ける
const MIN_SIZE = 5;            // この件数以下のグループは、それ以上分けない
const N_TRIES = 5;             // 2 つに分けるとき、最初の中心を変えて試す回数（一番よい分け方を使う）
const MAX_ITER = 50;           // k-means のくり返しの上限
const SEED = 0;                // 乱数を固定して、毎回同じ結果にする
const BATCH = 16;              // 一度にベクトルにする回答の数

let ort = null, session = null, tokenizer = null;
let progress = () => {};       // 読み込み・計算の進み具合を画面に知らせる（setProgress で決める）
export function setProgress(fn) { progress = fn || (() => {}); }

// Ruri を読み込む（onnxruntime-web の WebAssembly で、このブラウザーの中で動かす）
async function loadRuri() {
  if (session) return;
  ort = await import("../../lib/ort/ort.wasm.min.mjs");
  ort.env.wasm.wasmPaths = new URL("../../lib/ort/", import.meta.url).href;
  ort.env.wasm.numThreads = self.crossOriginIsolated ? Math.min(4, navigator.hardwareConcurrency || 1) : 1;
  ort.env.wasm.proxy = true;   // 計算は別のスレッド（Worker）で行う（計算中も画面が固まらないように）
  const base = new URL("../../model/ruri-v3-130m/", import.meta.url);
  tokenizer = new UnigramTokenizer(await (await fetch(new URL("tokenizer.json", base))).json());
  const bytes = await loadModelBytes(base, (p) => progress(`並べ替えに使うモデルを読み込んでいます（${p}%）`));
  progress("並べ替えに使うモデルを準備しています");
  session = await ort.InferenceSession.create(bytes, { executionProviders: ["wasm"] });
}

// Ruri で文章をベクトルにする（このブラウザーの中で計算する。平均プーリング）
export async function ruriVectors(texts) {
  await loadRuri();
  const out = [];
  for (let b = 0; b < texts.length; b += BATCH) {
    progress(`似ている回答を調べています（${Math.round((b / texts.length) * 100)}%）`);
    const batch = texts.slice(b, b + BATCH).map((t) => tokenizer.encode(PREFIX + t));
    const len = Math.max(...batch.map((x) => x.length));
    const ids = new BigInt64Array(batch.length * len);
    const mask = new BigInt64Array(batch.length * len);
    batch.forEach((x, r) => x.forEach((id, c) => { ids[r * len + c] = BigInt(id); mask[r * len + c] = 1n; }));
    const res = await session.run({
      input_ids: new ort.Tensor("int64", ids, [batch.length, len]),
      attention_mask: new ort.Tensor("int64", mask, [batch.length, len]),
    });
    const h = res.last_hidden_state;
    const dim = h.dims[2];
    batch.forEach((x, r) => {
      const v = new Float64Array(dim);
      for (let c = 0; c < x.length; c++) {
        const base = (r * len + c) * dim;
        for (let d = 0; d < dim; d++) v[d] += h.data[base + d];
      }
      for (let d = 0; d < dim; d++) v[d] /= x.length;
      out.push(v);
    });
  }
  progress("");
  return out;
}

// 文字の重なりでベクトルを作る（2 文字ずつの組み合わせ。よく出る組み合わせほど軽く数える）
export function charVectors(texts) {
  const grams = texts.map((t) => {
    const c = new Map(); const ch = [...t];
    for (let i = 0; i + 1 < ch.length; i++) { const g = ch[i] + ch[i + 1]; c.set(g, (c.get(g) || 0) + 1); }
    return c;
  });
  const vocab = new Map(); const df = new Map();
  grams.forEach((c) => c.forEach((_, g) => { if (!vocab.has(g)) vocab.set(g, vocab.size); df.set(g, (df.get(g) || 0) + 1); }));
  return grams.map((c) => {
    const v = new Float64Array(Math.max(vocab.size, 1));
    c.forEach((n, g) => { v[vocab.get(g)] = n * Math.log(texts.length / df.get(g) + 1); });
    return v;
  });
}

// 乱数（シードを固定して、毎回同じ結果にする）
function rng(seed) {
  let s = (seed + 0x6d2b79f5) >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const dist2 = (a, b) => { let s = 0; for (let i = 0; i < a.length; i++) { const d = a[i] - b[i]; s += d * d; } return s; };
const dot = (a, b) => { let s = 0; for (let i = 0; i < a.length; i++) s += a[i] * b[i]; return s; };

// k-means で 2 つに分ける（w：同じ文字列の件数を重みにする）。N_TRIES 回試して、まとまりが一番よいものを返す
function twoMeans(x, w, rand) {
  let best = null, bestCost = Infinity;
  const n = x.length, dim = x[0].length;
  for (let t = 0; t < N_TRIES; t++) {
    // 最初の中心：1 つ目はランダム、2 つ目は 1 つ目から遠いものほど選ばれやすくする（k-means++）
    const c0 = x[Math.floor(rand() * n)];
    const d = x.map((v, i) => dist2(v, c0) * w[i]);
    const total = d.reduce((a, b) => a + b, 0);
    if (total === 0) continue;
    let r = rand() * total, k1 = 0;
    while (k1 < n - 1 && r >= d[k1]) { r -= d[k1]; k1++; }
    const centers = [Float64Array.from(c0), Float64Array.from(x[k1])];
    let labels = null, dist = null;
    for (let it = 0; it < MAX_ITER; it++) {
      dist = x.map((v) => [dist2(v, centers[0]), dist2(v, centers[1])]);
      const next = dist.map(([a, b]) => (b < a ? 1 : 0));   // 距離が同じときは、先の中心（0）に入る
      if (labels && next.every((l, i) => l === labels[i])) break;
      labels = next;
      for (let k = 0; k < 2; k++) {
        const c = new Float64Array(dim); let sw = 0;
        labels.forEach((l, i) => { if (l === k) { sw += w[i]; for (let j = 0; j < dim; j++) c[j] += x[i][j] * w[i]; } });
        if (sw > 0) { for (let j = 0; j < dim; j++) c[j] /= sw; centers[k] = c; }
      }
    }
    const cost = labels.reduce((s, l, i) => s + dist[i][l] * w[i], 0);   // 中心からの距離の合計（小さいほどまとまりがよい）
    if (cost < bestCost) { best = labels; bestCost = cost; }
  }
  return best || new Array(n).fill(0);
}

// 一番似ている回答へ順にたどる並びを、始める回答を全部試して作り、似ている度合いの合計が一番大きいものを返す
function bestChain(sim) {
  const n = sim.length;
  let best = [...Array(n).keys()], bestScore = -Infinity;
  for (let start = 0; start < n; start++) {
    const used = new Array(n).fill(false);
    const order = [start]; let score = 0, cur = start; used[start] = true;
    for (let s = 1; s < n; s++) {
      let nxt = -1, v = -Infinity;
      for (let j = 0; j < n; j++) if (!used[j] && sim[cur][j] > v) { v = sim[cur][j]; nxt = j; }
      score += v; used[nxt] = true; order.push(nxt); cur = nxt;
    }
    if (score > bestScore) { best = order; bestScore = score; }
  }
  return best;
}

// それ以上分けないグループの中を、似ている順（一番似ている回答へ順にたどる）に並べる
function leafOrder(idx, vectors) {
  if (idx.length <= 2) return idx;
  const sub = idx.map((i) => vectors[i]);
  const sim = sub.map((a) => sub.map((b) => dot(a, b)));
  return bestChain(sim).map((i) => idx[i]);
}

// idx（違う文字列の位置）のグループを 2 つに分けては、分けた先をまた分ける。並び順を返す
function bisect(idx, vectors, sizes, rand) {
  const total = idx.reduce((s, i) => s + sizes[i], 0);
  const distinct = new Set(idx.map((i) => Array.from(vectors[i], (v) => v.toFixed(8)).join(","))).size;
  if (total <= MIN_SIZE || distinct < 2) return leafOrder(idx, vectors);
  const labels = twoMeans(idx.map((i) => vectors[i]), idx.map((i) => sizes[i]), rand);
  const left = idx.filter((_, k) => labels[k] === 0), right = idx.filter((_, k) => labels[k] === 1);
  if (!left.length || !right.length) return leafOrder(idx, vectors);
  return [...bisect(left, vectors, sizes, rand), ...bisect(right, vectors, sizes, rand)];
}

// 似た回答が隣り合う並び順（texts の位置の並び）、使った方法（"ruri" / "chars"）、Ruri が使えなかった理由を返す
export async function similarOrder(texts) {
  if (texts.length < 3) return { order: [...texts.keys()], method: "chars", reason: "回答が少ないため" };
  const unique = [...new Set(texts)];
  const groups = new Map(unique.map((t) => [t, []]));
  texts.forEach((t, i) => groups.get(t).push(i));
  let vectors, method = "ruri", reason = "";
  try {
    vectors = await ruriVectors(unique);
  } catch (e) {
    vectors = charVectors(unique); method = "chars";
    reason = `Ruri を使えませんでした（${e.name}：${String(e.message).slice(0, 200)}）`;
  }
  vectors = vectors.map((v) => { const n = Math.sqrt(dot(v, v)) || 1; return v.map((x) => x / n); });
  const sizes = unique.map((t) => groups.get(t).length);
  const orderUnique = bisect([...unique.keys()], vectors, sizes, rng(SEED));
  return { order: orderUnique.flatMap((u) => groups.get(unique[u])), method, reason };
}

