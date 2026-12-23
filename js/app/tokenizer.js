// Ruri v3 のトークナイザー（Hugging Face の tokenizer.json の Unigram）を JavaScript で動かす
//   ・前処理：空白を「▁」に置き換える（Metaspace。先頭には付けない・分けない）。正規化はしない
//   ・分け方：語彙のスコアの合計が一番大きくなる分け方（ビタビ）。語彙に無い文字は <unk>（スコアは最小値 − 10）
//   ・<unk> になった文字は、UTF-8 のバイトごとの語彙（<0xE3> など）に置き換える（byte_fallback）
//   ・前後に <s>（1）と </s>（2）を付ける
export class UnigramTokenizer {
  constructor(t) {   // t：tokenizer.json の中身（JSON を読んだもの）
    const m = t.model;
    this.unkId = m.unk_id;
    this.byteFallback = !!m.byte_fallback;
    this.ids = new Map();
    this.scores = [];
    let minScore = Infinity;
    this.maxLen = 1;
    m.vocab.forEach(([piece, score], id) => {
      this.ids.set(piece, id);
      this.scores[id] = score;
      if (score < minScore) minScore = score;
      const n = [...piece].length;
      if (n > this.maxLen) this.maxLen = n;
    });
    this.unkScore = minScore - 10;
    this.bos = this.ids.get("<s>");
    this.eos = this.ids.get("</s>");
  }

  // 文を語彙の番号の並びにする（<s> と </s> は付けない）
  encodePieces(text) {
    const chars = [...text.replace(/ /g, "\u2581")];
    const n = chars.length;
    const best = new Float64Array(n + 1).fill(-Infinity);
    const from = new Int32Array(n + 1).fill(-1);
    const tok = new Int32Array(n + 1).fill(-1);
    best[0] = 0;
    for (let i = 0; i < n; i++) {
      if (best[i] === -Infinity) continue;
      let single = false;
      let piece = "";
      for (let len = 1; len <= this.maxLen && i + len <= n; len++) {
        piece += chars[i + len - 1];
        const id = this.ids.get(piece);
        if (id === undefined) continue;
        if (len === 1) single = true;
        const s = best[i] + this.scores[id];
        if (s > best[i + len]) { best[i + len] = s; from[i + len] = i; tok[i + len] = id; }
      }
      if (!single) {   // 1 文字の語彙が無い文字は <unk>
        const s = best[i] + this.unkScore;
        if (s > best[i + 1]) { best[i + 1] = s; from[i + 1] = i; tok[i + 1] = this.unkId; }
      }
    }
    const out = [];
    let j = n;
    while (j > 0) {
      const i = from[j];
      if (tok[j] === this.unkId && this.byteFallback) {
        const bytes = new TextEncoder().encode(chars.slice(i, j).join(""));
        const byteIds = [...bytes].map((b) => this.ids.get(`<0x${b.toString(16).toUpperCase().padStart(2, "0")}>`));
        if (byteIds.every((x) => x !== undefined)) { out.push(...byteIds.reverse()); j = i; continue; }
      }
      out.push(tok[j]);
      j = i;
    }
    return out.reverse();
  }

  encode(text) {
    return [this.bos, ...this.encodePieces(text), this.eos];
  }
}

