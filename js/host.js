// 画面の一番上のボタン（Excel を読み込む・Excel に出力・作業を保存・作業を開く・分類をやり直す・初期状態に戻す）と、
// その確かめる画面・お知らせ。アプリ本体（js/app/core.js。window.app）から届いた状態を、ボード（board.js）に渡す
// 一番上のボタンは最初のタブにだけ出す（分けた窓には出さない）
"use strict";
(() => {
  const $ = (id) => document.getElementById(id);
  const esc = (t) => String(t).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
  const IS_SUB = window.host.role === "sub";
  const NAMES = { result: "分類結果", list: "回答一覧", chat: "AIチャット" };

  // アプリ本体から届いた状態をボードに渡す（ボードは、自分の状態より新しいときだけ使う）
  window.host.onBoard((state) => window.postMessage({ type: "streamlit:render", args: { state } }, location.origin));
  // この窓に出すパネル（分けた窓は、ページの名前にパネルの名前を付ける）
  window.host.onPanels((panels) => {
    applyPanels(panels);
    document.title = IS_SUB ? "インタビュー回答の分類 － " + panels.map((p) => NAMES[p]).join("・") : "インタビュー回答の分類";
    // 分けた窓にパネルが合体して狭くなったときは、入るように窓を広げる（狭める方には変えない）
    if (IS_SUB && panels.length) {
      const left = panels.includes("result") || panels.includes("list");
      const w = (left ? 1000 : 0) + (panels.includes("chat") ? 520 : 0);
      const h = panels.includes("result") ? (panels.includes("list") ? 900 : 700) : panels.includes("chat") ? 850 : 450;
      if (window.outerWidth < w || window.outerHeight < h) {
        try { window.resizeTo(Math.max(window.outerWidth, w), Math.max(window.outerHeight, h)); } catch (e) { /* そのまま */ }
      }
    }
  });
  document.querySelector(".topbar").hidden = IS_SUB;
  if (IS_SUB) applyPanels([]);   // 出すパネルが届くまでは何も出さない

  // お知らせ：右下に数秒出す
  function toast(msg) {
    const el = document.createElement("div");
    el.className = "toast-one";
    el.textContent = msg;
    $("toasts").appendChild(el);
    setTimeout(() => el.remove(), 7000);
  }
  window.host.onToast(toast);
  // 並べ替えの進み具合など（下の真ん中に出す。空なら消す）
  window.host.onBusy((text) => { $("busy").hidden = !text; $("busy").textContent = text || ""; });
  // ほかのタブで使っているとき
  window.host.onBlocked((b) => {
    $("blocker").hidden = !b;
    if (!b) return;
    $("blocker-text").textContent = b.text;
    $("blocker-take").hidden = !b.canTake;
  });
  $("blocker-take").onclick = () => window.app.take();
  // 最初のタブを閉じたのに、この窓が閉じられなかったとき
  window.host.onOrphan(() => {
    $("blocker").hidden = false;
    $("blocker-text").textContent = "元のタブを閉じたため、この窓は使えなくなりました。この窓を閉じて、元のページを開き直してください。";
    $("blocker-take").hidden = true;
  });

  // 確かめる画面などを開く・閉じる（Esc で閉じる）
  let onEsc = null;
  function open(id, escFn) { $(id).hidden = false; onEsc = escFn; }
  function close(id) { $(id).hidden = true; onEsc = null; }
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && onEsc) { e.preventDefault(); e.stopPropagation(); onEsc(); }
  }, true);
  if (IS_SUB) return;   // ここから下は、最初のタブの一番上のボタン

  // ファイルを保存する：Chrome・Edge では「名前を付けて保存」の画面を出す（前回のフォルダーを覚える）。
  // ほかのブラウザーでは、ふつうのダウンロードにする
  async function saveFile(name, data, type, id) {
    if (window.showSaveFilePicker) {
      let handle;
      try {
        handle = await window.showSaveFilePicker({ id, suggestedName: name, startIn: "documents",
          types: [{ description: type.label, accept: { [type.mime]: [type.ext] } }] });
      } catch (e) {
        if (e.name === "AbortError") return null;   // 保存の画面で「キャンセル」
        handle = null;
      }
      if (handle) {
        const w = await handle.createWritable();
        await w.write(await data());
        await w.close();
        return handle.name;
      }
    }
    const blob = new Blob([await data()], { type: type.mime });
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = name;
    document.body.appendChild(a);
    a.click();
    setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 1000);
    return name + "（ダウンロード）";
  }
  const XLSX = { label: "Excel ファイル", mime: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", ext: ".xlsx" };
  const JSONT = { label: "作業のファイル", mime: "application/json", ext: ".json" };

  // ---------------- 分類をやり直す・初期状態に戻す
  const CONFIRM = {
    source: {
      title: "分類をやり直しますか？", ok: "やり直す",
      warn: "読み込んだ回答はそのままで、今の分類結果・AIチャットの履歴・回答一覧の並び順・見た目の調整が消え、保存していた作業も最初の状態になります。",
    },
    clear: {
      title: "初期状態に戻しますか？", ok: "初期状態に戻す",
      warn: "読み込んだ回答も消して、アプリを使い始めたときの状態（回答なし）に戻します。今の分類結果・AIチャットの履歴・回答一覧の並び順・見た目の調整も消えます。",
    },
  };
  let confirmKind = null;
  function confirm(kind) {
    confirmKind = kind;
    $("confirm-title").textContent = CONFIRM[kind].title;
    $("confirm-warn").textContent = CONFIRM[kind].warn;
    $("confirm-ok").textContent = CONFIRM[kind].ok;
    open("dlg-confirm", () => close("dlg-confirm"));
    $("confirm-cancel").focus();
  }
  $("btn-reset").onclick = () => confirm("source");
  $("btn-clear").onclick = () => confirm("clear");
  $("confirm-cancel").onclick = () => close("dlg-confirm");
  $("confirm-ok").onclick = async () => { close("dlg-confirm"); await window.app.reset(confirmKind); };

  // ---------------- Excel を読み込む
  //   ファイルを選ぶ → 形が違えばエラーと読み込める形の写真を出して止める →
  //   形が合っていれば、個人情報の注意と、ファイルの最初の数行を出す →「この内容で読み込む」で読み込む
  function pick() { $("top-msg").textContent = ""; $("file-excel").value = ""; $("file-excel").click(); }
  $("file-excel").onchange = async () => {
    const file = $("file-excel").files[0];
    if (!file) return;
    const r = await window.app.importFile(file);
    if (r.problems) {
      $("import-errors").innerHTML = `<b>「${esc(r.name)}」は読み込めません。</b><ul>`
        + r.problems.map((p) => `<li>${esc(p)}</li>`).join("") + "</ul>";
      open("dlg-import-error", () => close("dlg-import-error"));
      return;
    }
    $("warn-summary").innerHTML = `<b>${esc(r.name)}</b>：回答 <b>${r.count}件</b>・回答者 <b>${r.people}人</b>（最初の${r.preview.length}件）`;
    $("warn-rows").innerHTML = r.preview.map((a) =>
      `<tr><td>${esc(a.serial)}</td><td>${esc(a.respondent)}</td><td class="t">${esc(a.text)}</td></tr>`).join("");
    open("dlg-warn", cancelWarn);
    $("warn-cancel").focus();
  };
  function cancelWarn() { close("dlg-warn"); window.app.importConfirm(false); }
  $("btn-import").onclick = pick;
  $("import-error-close").onclick = () => close("dlg-import-error");
  $("import-error-again").onclick = () => { close("dlg-import-error"); pick(); };
  $("warn-cancel").onclick = cancelWarn;
  $("warn-ok").onclick = async () => { close("dlg-warn"); await window.app.importConfirm(true); };

  // ---------------- Excel に出力
  let exporting = false;
  $("btn-export").onclick = async () => {
    if (exporting) return;
    exporting = true;
    $("top-msg").textContent = "";
    try {
      const { name, bytes } = await window.app.exportExcel();
      const saved = await saveFile(name, async () => bytes, XLSX, "interview-excel");
      if (saved) toast(`保存しました：${saved}`);
    } catch (e) {
      $("top-msg").textContent = `保存できませんでした。同じ名前のファイルを Excel で開いているときは、閉じてからもう一度押してください（詳しい内容：${e.name}）`;
    } finally { exporting = false; }
  };

  // ---------------- 作業を保存・作業を開く
  $("btn-save-work").onclick = async () => {
    $("top-msg").textContent = "";
    try {
      const { name, text } = await window.app.workFile();
      const saved = await saveFile(name, async () => text, JSONT, "interview-work");
      if (saved) toast(`作業を保存しました：${saved}`);
    } catch (e) {
      $("top-msg").textContent = `作業を保存できませんでした（詳しい内容：${e.name}）`;
    }
  };
  $("btn-open-work").onclick = () => { $("top-msg").textContent = ""; $("file-work").value = ""; $("file-work").click(); };
  $("file-work").onchange = async () => {
    const file = $("file-work").files[0];
    if (!file) return;
    const r = await window.app.openWork(file);
    if (r.error) { $("top-msg").textContent = `「${r.name}」を開けませんでした（${r.error}）。`; return; }
    $("open-work-warn").textContent = `「${r.name}」（回答 ${r.count}件・カテゴリー ${r.boxes}個）を開きます。今の分類結果・AIチャットの履歴などは、このファイルの内容に置き換わります。`;
    open("dlg-open-work", cancelOpen);
    $("open-work-cancel").focus();
  };
  function cancelOpen() { close("dlg-open-work"); window.app.openWorkConfirm(false); }
  $("open-work-cancel").onclick = cancelOpen;
  $("open-work-ok").onclick = async () => { close("dlg-open-work"); await window.app.openWorkConfirm(true); };
})();
