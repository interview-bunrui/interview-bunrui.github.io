// Ruri のモデル（約265MB）を読み込む
//   ・GitHub のサイトから上げられるのは 1 ファイル 25MB までなので、モデルは 12 に分けて置いている（manifest.json に、分けたファイルの名前・大きさ・全体の SHA-256）
//   ・初めて読み込んだら、ブラウザーの保存場所（Cache Storage）に残す。2 回目からはネットから読まない
//   ・つなげたものの SHA-256 が manifest.json と違えば使わない（途中で壊れた・書き換えられたものを動かさない）
//   ・モデルを入れ替えたら（SHA-256 が変わったら）、前のモデルの保存は消す
export async function loadModelBytes(base, onProgress = () => {}) {
  const manifest = await (await fetch(new URL("manifest.json", base), { cache: "no-cache" })).json();
  const name = "ruri-model-" + manifest.sha256.slice(0, 16);
  const cache = "caches" in self ? await caches.open(name) : null;
  if (cache) for (const k of await caches.keys()) if (k.startsWith("ruri-model-") && k !== name) await caches.delete(k);
  const all = new Uint8Array(manifest.size);
  let pos = 0;
  for (const part of manifest.parts) {
    const url = new URL(part.name, base).href;
    let res = cache ? await cache.match(url) : null;
    if (!res) {
      res = await fetch(url);
      if (!res.ok) throw new Error(`モデルのファイル（${part.name}）を読み込めませんでした（${res.status}）`);
      if (cache) await cache.put(url, res.clone());
    }
    const buf = new Uint8Array(await res.arrayBuffer());
    if (buf.length !== part.size) {
      if (cache) await caches.delete(name);
      throw new Error(`モデルのファイル（${part.name}）の大きさが違います`);
    }
    all.set(buf, pos);
    pos += buf.length;
    onProgress(Math.round((pos / manifest.size) * 100));
  }
  const hash = [...new Uint8Array(await crypto.subtle.digest("SHA-256", all))].map((b) => b.toString(16).padStart(2, "0")).join("");
  if (hash !== manifest.sha256) {
    if (cache) await caches.delete(name);
    throw new Error("モデルのファイルが壊れているか、書き換えられています");
  }
  return all;
}
