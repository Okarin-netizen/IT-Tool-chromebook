#!/usr/bin/env node
// Smoke test for every tool: opens it in Chromium, does one typical action, checks what gets
// saved, and reloads it with the network cut to check that it still works offline.
//
//   node tests/smoke.cjs                 all tools
//   node tests/smoke.cjs pdf-text calc   only these tools
//   node tests/smoke.cjs --ocr           also run OCR in pdf-extract (slow)
//   node tests/smoke.cjs --headed        show the browser
//   node tests/smoke.cjs --narrow        use a narrow 600px window (phone-sized layout)
//   node tests/smoke.cjs --styles <dir>  also save every element's computed style (compare with
//                                        tests/compare-styles.cjs before and after a CSS change)
//
// Screenshots go to tests/output/ (not committed). Needs Node 22+ and Playwright.
"use strict";

const fs = require("fs");
const path = require("path");
const playwright = require("playwright");
const { startServer } = require("./lib/server.cjs");
const fixtures = require("./lib/fixtures.cjs");

const OUT_DIR = path.join(__dirname, "output");
const args = process.argv.slice(2);
const flags = new Set(args.filter((a) => a.startsWith("--")));
// --device=<name>: open every page as it looks on one of the machines the school uses.
// The sizes are the part of the screen a page gets (the browser's own bars taken off).
const DEVICES = {
  // 11.6" Chromebook, 1366×768. Most can fold into a tablet, so touch is on.
  chromebook: { viewport: { width: 1366, height: 650 }, deviceScaleFactor: 1, hasTouch: true },
  // Windows laptop, 1920×1080 at the usual 125% zoom, mouse only.
  windows: { viewport: { width: 1536, height: 730 }, deviceScaleFactor: 1.25, hasTouch: false },
  // iPad (10th gen) held sideways in Safari. iPadOS Safari says it is a Mac that has touch.
  // This is still Chromium: it catches size and touch problems, not Safari-only ones.
  ipad: {
    viewport: { width: 1180, height: 740 }, deviceScaleFactor: 2, hasTouch: true,
    userAgent: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Safari/605.1.15",
  },
};
const DEVICE_NAME = args.find((a) => a.startsWith("--device="))?.slice("--device=".length);
const DEVICE = DEVICE_NAME ? DEVICES[DEVICE_NAME] : null;
if (DEVICE_NAME && !DEVICE) {
  console.error(`知らない端末: ${DEVICE_NAME}（${Object.keys(DEVICES).join(" / ")}）`);
  process.exit(2);
}
const VIEWPORT = DEVICE ? DEVICE.viewport : flags.has("--narrow") ? { width: 600, height: 900 } : { width: 1280, height: 800 };
const contextOptions = (touch) => ({
  viewport: VIEWPORT, locale: "ja-JP", hasTouch: !!touch,
  ...(DEVICE && { deviceScaleFactor: DEVICE.deviceScaleFactor, hasTouch: DEVICE.hasTouch || !!touch, userAgent: DEVICE.userAgent }),
});

// On a real machine the page must not be wider than the screen (no sideways scrolling).
async function checkFitsWidth(t, when) {
  if (!DEVICE) return;
  const over = await t.page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
  t.expect(over <= 1, `${DEVICE_NAME}: ${when}に横にはみ出している（${over}px）`);
}
const STYLE_DIR = args.includes("--styles") ? path.resolve(args[args.indexOf("--styles") + 1]) : null;
const only = args.filter((a, i) => !a.startsWith("--") && args[i - 1] !== "--styles");

/* ---------- per-tool checks ---------- */

// Each tool: `run` works online after the page has loaded, `offline` runs after an offline reload.
// `query` is added to the page address (`?debug` freezes recorded undo steps, see shared/js/history.js).
// 画像を圧縮: PNG with fewer colors, the 見くらべ view, one picture's own settings, and keeping an
// original that cannot be made lighter.
async function checkImageCompress(t) {
  const items = () => t.page.evaluate(() => __imageResize.state.items.map((i) => ({
    format: i.result?.format, type: i.result?.blob.type, colors: i.result?.colors, quality: i.result?.quality,
    kept: !!i.result?.kept, size: i.result?.blob.size, original: i.file.size, own: i.own,
  })));
  await t.page.selectOption("#mode", "0.8");
  await t.page.selectOption("#format", "auto");
  // A drawing with antialiased text: おまかせ makes it a PNG of at most 256 colors.
  await t.page.evaluate(async () => {
    const canvas = Object.assign(document.createElement("canvas"), { width: 900, height: 600 });
    const ctx = canvas.getContext("2d");
    ctx.fillStyle = "#fff";
    ctx.fillRect(0, 0, 900, 600);
    ctx.fillStyle = "#1d4ed8";
    ctx.fillRect(0, 0, 900, 60);
    ctx.fillStyle = "#222";
    ctx.font = "24px sans-serif";
    for (let i = 0; i < 12; i++) ctx.fillText(`${i + 1}. 提出物は金曜日までに出しましょう。`, 30, 110 + i * 40);
    const blob = await new Promise((resolve) => canvas.toBlob(resolve, "image/png"));
    await __imageResize.addFiles([new File([blob], "図.png", { type: "image/png" })]);
  });
  await t.until(() => __imageResize.state.items[0]?.result, 30000);
  let [drawing] = await items();
  t.expect(drawing.format === "image/png" && drawing.colors > 0 && drawing.colors <= 256, `図がPNGの色を減らした形にならない: ${JSON.stringify(drawing)}`);
  t.expect(drawing.size < drawing.original, `図が軽くならない: ${drawing.size} / ${drawing.original}`);
  const colorType = await t.page.evaluate(async () => new Uint8Array(await __imageResize.state.items[0].result.blob.arrayBuffer())[25]);
  t.expect(colorType === 3, `PNGがパレット形式（色の種類3）でない: ${colorType}`);
  // The page's white stays exactly white.
  const white = await t.page.evaluate(async () => {
    const bitmap = await createImageBitmap(__imageResize.state.items[0].result.blob);
    const ctx = new OffscreenCanvas(bitmap.width, bitmap.height).getContext("2d");
    ctx.drawImage(bitmap, 0, 0);
    return [...ctx.getImageData(bitmap.width - 5, bitmap.height - 5, 1, 1).data].join(",");
  });
  t.expect(white === "255,255,255,255", `白い地の色が変わった: ${white}`);

  // The 見くらべ view: the compressed picture is shown, the line moves with the keys, zoom works.
  t.expect(await t.page.isVisible("#workspace") && await t.page.evaluate(() => !!document.getElementById("after-image").src), "見くらべの画面が出ない");
  await t.page.focus("#divider");
  await t.page.keyboard.press("ArrowLeft");
  t.expect(await t.page.getAttribute("#divider", "aria-valuenow") === "45", "矢印キーで見くらべの線が動かない");
  await t.page.click("#zoom-in");
  t.expect(await t.page.textContent("#zoom-label") === "100%", "拡大できない");
  await t.shot("compare");

  // This picture only: JPG at quality 50, then back to the toolbar's settings.
  await t.page.click("#item-bar [data-format='image/jpeg']");
  await t.until(() => __imageResize.state.items[0].result?.format === "image/jpeg", 30000);
  await t.page.$eval("#quality", (el) => {
    el.value = "50";
    el.dispatchEvent(new Event("change"));
  });
  await t.until(() => __imageResize.state.items[0].result?.quality === 0.5, 30000);
  t.expect(await t.page.isVisible("#reset-own"), "「全体の設定にもどす」が出ない");
  await t.page.click("#reset-own");
  await t.until(() => __imageResize.state.items[0].result?.format === "image/png" && !__imageResize.state.items[0].own, 30000);

  // A small, already compressed JPG is not made heavier: the original is kept.
  await t.page.click("#clear-btn");
  await t.page.selectOption("#max-side", "0");
  await t.page.selectOption("#mode", "0.92");
  await t.page.evaluate(async () => {
    const canvas = Object.assign(document.createElement("canvas"), { width: 300, height: 200 });
    const ctx = canvas.getContext("2d");
    for (let i = 0; i < 300; i += 10) {
      ctx.fillStyle = `hsl(${i}, 70%, 50%)`;
      ctx.fillRect(i, 0, 10, 200);
    }
    const blob = await new Promise((resolve) => canvas.toBlob(resolve, "image/jpeg", 0.3));
    await __imageResize.addFiles([new File([blob], "軽い写真.jpg", { type: "image/jpeg" })]);
  });
  await t.until(() => __imageResize.state.items[0]?.result, 30000);
  const [light] = await items();
  t.expect(light.kept && light.type === "image/jpeg" && light.size <= light.original, `軽いJPGが元のままにならない: ${JSON.stringify(light)}`);
  t.expect((await t.page.textContent(".item .badge")) === "元のまま", "「元のまま」と出ない");
  await t.page.selectOption("#max-side", "1600");
  await t.page.selectOption("#mode", "0.8");
}

const TOOLS = {
  "pdf-text": {
    async run(t) {
      await t.setFiles("#file-input", [t.pdf("テスト資料.pdf", 3)]);
      await t.until(() => __pdfText.state.pages.length === 3 && __pdfText.state.pages[0].rendered);
      await t.shot("open");
      await t.page.click(".page[data-num='1'] .layer", { position: { x: 120, y: 120 } });
      await t.page.keyboard.type("テスト");
      await t.until(() => __pdfText.state.items.some((i) => i.text === "テスト"));
      // Undo takes back the typed text, then a second one typed elsewhere; redo brings both back.
      const texts = () => t.page.evaluate(() => __pdfText.state.items.map((i) => i.text).join(",") + "/" + document.querySelectorAll(".titem").length);
      await t.page.click(".page[data-num='1'] .layer", { position: { x: 120, y: 260 } });
      await t.page.keyboard.type("二つ目");
      await t.page.click("#undo-btn");
      t.expect(await texts() === "テスト/1", `元に戻すで2つ目の文字が消えない: ${await texts()}`);
      await t.page.keyboard.press("Control+z");
      t.expect(await texts() === "/0", `元に戻すで1つ目の文字が消えない: ${await texts()}`);
      await t.page.keyboard.press("Control+y");
      await t.page.click("#redo-btn");
      t.expect(await texts() === "テスト,二つ目/2", `やり直しで文字が戻らない: ${await texts()}`);
      t.expect(await t.page.isDisabled("#redo-btn"), "これ以上やり直せないのに「やり直す」が押せる");
      // Moving a box by its handle is one step too.
      const firstX = () => t.page.evaluate(() => Math.round(__pdfText.state.items[0].x));
      const x0 = await firstX();
      await t.page.locator(".titem").first().hover();
      await t.drag(t.page.locator(".titem .handle").first(), [[10, 10], [40, 20], [70, 30]]);
      t.expect(await firstX() > x0 + 20, "文字をドラッグで動かせない");
      await t.page.click("#undo-btn");
      t.expect(await firstX() === x0, `元に戻すで文字の位置が戻らない: ${x0} → ${await firstX()}`);
      // 白で消す: drag a white box over the title of page 2; it hides the text in the saved PDF.
      await t.page.click("#white-btn");
      const k = await t.page.evaluate(() => {
        document.querySelector(".page[data-num='2']").scrollIntoView({ block: "start" });
        return __pdfText.state.scale;
      });
      await t.drag(t.page.locator(".page[data-num='2'] .layer"), [[50 * k, 52 * k], [150 * k, 70 * k], [330 * k, 96 * k]]);
      const whites = () => t.page.evaluate(() => __pdfText.state.items.filter((i) => i.type === "white").length);
      t.expect(await whites() === 1, "ドラッグで白い四角ができない");
      await t.shot("white");
      await t.page.click("#undo-btn");
      t.expect(await whites() === 0, "元に戻すで白い四角が消えない");
      await t.page.click("#redo-btn");
      t.expect(await whites() === 1, "やり直しで白い四角が戻らない");
      await t.page.click("#white-btn");
      t.expect(await t.page.getAttribute("#white-btn", "aria-pressed") === "false", "「白で消す」が切れない");
      const dark = await t.page.evaluate(async () => {
        const { openPdf, renderPage } = await import("../shared/js/pdf.js");
        const pdf = await openPdf((await __pdfText.buildPdf()).bytes).promise;
        const count = async (n) => {
          const px = (await renderPage(await pdf.getPage(n), 1)).getContext("2d").getImageData(55, 55, 270, 36).data;
          let c = 0;
          for (let i = 0; i < px.length; i += 4) if (px[i] < 128) c++;
          return c;
        };
        return [await count(1), await count(2)];
      });
      t.expect(dark[0] > 50 && dark[1] === 0, `白い四角で文字が隠れていない: ${dark}`);
      await t.page.click("#save-btn");
      const [file] = await t.downloads(1);
      t.expectName(file, "テスト資料_記入済み.pdf");
      await t.expectPdfPages(file, 3);
      // A PDF with fill-in fields shows them as input boxes; what is typed is saved in them.
      await t.setFiles("#file-input", [{ name: "申込書.pdf", mimeType: "application/pdf", buffer: fixtures.formPdf() }]);
      await t.page.locator(".form-layer input[type=text]").waitFor();
      await t.shot("form");
      await t.page.fill(".form-layer input[type=text]", "山田 花子");
      await t.page.check(".form-layer input[type=checkbox]");
      await t.page.click("#save-btn");
      const [filled] = await t.downloads(1);
      t.expectName(filled, "申込書_記入済み.pdf");
      const form = (await fixtures.PDFLib.PDFDocument.load(filled.bytes)).getForm();
      t.expect(form.getTextField("name").getText() === "山田 花子", `入力欄の文字が保存されない: ${form.getTextField("name").getText()}`);
      t.expect(form.getCheckBox("agree").isChecked(), "チェックボックスが保存されない");
    },
    async offline(t) {
      await t.setFiles("#file-input", [t.pdf("テスト資料.pdf", 3)]);
      await t.until(() => __pdfText.state.pages[0]?.rendered);
    },
  },

  "pdf-pages": {
    async run(t) {
      await t.setFiles("#file-input", [t.pdf("資料.pdf", 3)]);
      await t.until(() => __pdfPages.state.pages.length === 3 && __pdfPages.state.pages.every((p) => p.rendered));
      await t.shot("open");
      await t.page.evaluate(() => {
        const { state, rotatePages, removePages } = __pdfPages;
        rotatePages([state.pages[1]], 90);
        removePages([state.pages[0]]);
      });
      await t.until(() => __pdfPages.state.pages.length === 2);
      await t.page.click("#save-btn");
      const [file] = await t.downloads(1);
      t.expectName(file, "資料_編集済み.pdf");
      const doc = await t.expectPdfPages(file, 2);
      t.expect(doc.getPage(0).getRotation().angle === 90, "1ページ目が90°回転していない");

      // Page tools: number ranges, blank page, duplicate, reverse, front/back interleave, 2-in-1.
      const range = await t.page.evaluate(() => JSON.stringify(__pdfPages.parseRange("１－３、5, 9-", 10)));
      t.expect(range === "[0,1,2,4,8,9]", `番号で選ぶの読み取りが違う: ${range}`);
      await t.page.evaluate(async () => {
        const { state, toggleSelect, insertBlank, duplicatePages, reversePages } = __pdfPages;
        toggleSelect(state.pages[0]);
        await insertBlank(); // after page 1 → 3 pages
        duplicatePages(); // page 1 again → 4 pages
        state.pages.forEach((p) => (p.selected = false));
        reversePages();
      });
      const order = await t.page.evaluate(() => __pdfPages.state.pages.map((p) => (p.file.blank ? "白" : p.index + 1)).join(","));
      t.expect(order === "3,白,2,2", `白紙・複製・逆順のあとの並びが違う: ${order}`);
      if (await t.page.isHidden("#more-menu")) await t.page.click("#more-btn"); // 1枚に is in 「ページの操作」
      await t.page.selectOption("#nup", "2");
      await t.page.click("#save-btn");
      const [sheets] = await t.downloads(1);
      t.expectName(sheets, "資料_編集済み_2in1.pdf");
      const sheetDoc = await t.expectPdfPages(sheets, 2);
      const { width, height } = sheetDoc.getPage(0).getSize();
      t.expect(width > height, "2in1の紙が横向きになっていない");
      if (await t.page.isHidden("#more-menu")) await t.page.click("#more-btn"); // 1枚に is in 「ページの操作」
      await t.page.selectOption("#nup", "1");

      // A long press with a finger picks a page up; dropping it in front of the first page moves it there.
      const shown = () => t.page.evaluate(() => __pdfPages.state.pages.map((p) => (p.file.blank ? "白" : p.index + 1) + (p.rotation ? `@${p.rotation}` : "")).join(","));
      await t.until(() => __pdfPages.state.pages.every((p) => p.rendered));
      const before = await shown();
      await t.touchDrag(t.page.locator("#grid .card").nth(2), t.page.locator("#grid .card").nth(0));
      const dragged = await shown();
      t.expect(dragged === "2@90,3,白,2@90", `指で並べかえた順が違う: ${dragged}`);
      // Undo and redo the move, then a turn.
      await t.page.keyboard.press("Control+z");
      t.expect(await shown() === before, `元に戻すで並びが戻らない: ${await shown()}`);
      await t.page.click("#redo-btn");
      t.expect(await shown() === dragged, `やり直しで並びが戻らない: ${await shown()}`);
      await t.page.evaluate(() => __pdfPages.rotatePages([__pdfPages.state.pages[1]], 90));
      t.expect(await shown() === "2@90,3@90,白,2@90", `回転が違う: ${await shown()}`);
      await t.page.click("#undo-btn");
      t.expect(await shown() === dragged, `元に戻すで回転が戻らない: ${await shown()}`);
      await t.page.evaluate(() => __pdfPages.removePages(__pdfPages.state.pages.slice()));
      await t.setFiles("#file-input", [t.pdf("表.pdf", 3), t.pdf("裏.pdf", 2)]);
      await t.until(() => __pdfPages.state.pages.length === 5);
      await t.page.evaluate(() => {
        const [front, back] = __pdfPages.state.pages.map((p) => p.file).filter((f, i, a) => a.indexOf(f) === i);
        __pdfPages.interleave(front, back, true);
      });
      const mixed = await t.page.evaluate(() => __pdfPages.state.pages.map((p) => `${p.file.name[0]}${p.index + 1}`).join(","));
      t.expect(mixed === "表1,裏2,表2,裏1,表3", `表裏の交互の並びが違う: ${mixed}`);
      await t.page.evaluate(() => __pdfPages.removePages(__pdfPages.state.pages.slice()));

      // A PDF locked with a password asks for it; a wrong one asks again.
      await t.setFiles("#file-input", [t.locked("鍵つき.pdf")]);
      await t.enterPassword("0000");
      await t.page.locator(".password-dialog .error").waitFor();
      await t.enterPassword("1234");
      await t.until(() => __pdfPages.state.pages.length === 2 && __pdfPages.state.pages.every((p) => p.rendered));
      await t.page.click("#save-btn");
      await t.expectPdfPages((await t.downloads(1))[0], 2);
    },
    async offline(t) {
      await t.setFiles("#file-input", [t.pdf("資料.pdf", 3)]);
      await t.until(() => __pdfPages.state.pages.length === 3 && __pdfPages.state.pages[0].rendered);
    },
  },

  "pdf-sign": {
    query: "?debug",
    touch: true, // a touch screen, so the 「ペンだけ」 button shows
    async run(t) {
      await t.setFiles("#file-input", [t.pdf("申込書.pdf", 3)]);
      await t.until(() => __pdfSign.state.pages.length === 3 && __pdfSign.state.pages[0].rendered);
      await t.shot("open");
      const ink = t.page.locator(".page").first().locator(".ink");
      await t.drag(ink, [[60, 60], [140, 90], [200, 160]]);
      await t.page.evaluate(() => {
        __pdfSign.state.stamp = "sumi";
        __pdfSign.setTool("stamp");
      });
      await ink.click({ position: { x: 260, y: 220 } });
      await t.until(() => __pdfSign.state.items.length === 2);
      await t.page.evaluate(() => __pdfSign.undo());
      t.expect(await t.page.evaluate(() => __pdfSign.state.items.length) === 1, "元に戻すでハンコが消えない");
      await t.page.evaluate(() => __pdfSign.redo());
      t.expect(await t.page.evaluate(() => __pdfSign.state.items.length) === 2, "やり直しでハンコが戻らない");
      await editAndUndo(t, "__pdfSign", ink, [140, 90], "#1d4ed8");
      await penAndFinger(t, "__pdfSign");
      await t.page.click("#save-btn");
      const [file] = await t.downloads(1);
      t.expectName(file, "申込書_書き込み済み.pdf");
      await t.expectPdfPages(file, 3);
      // 墨消し: the page with a black box becomes a picture, so its words are really gone.
      await t.page.evaluate(() => __pdfSign.setTool("redact"));
      await t.drag(ink, [[30, 30], [330, 70]]);
      await t.until(() => __pdfSign.state.items.some((i) => i.type === "redact"));
      await t.page.click("#save-btn");
      const [redacted] = await t.downloads(1);
      const doc = await t.expectPdfPages(redacted, 3);
      const words = (i) => {
        const { PDFRawStream, decodePDFRawStream } = fixtures.PDFLib;
        const contents = doc.getPage(i).node.normalizedEntries().Contents;
        const streams = contents.asArray ? contents.asArray() : [contents];
        return streams.map((ref) => {
          const stream = doc.context.lookup(ref);
          const bytes = stream instanceof PDFRawStream ? decodePDFRawStream(stream).decode() : stream.getContents();
          return Buffer.from(bytes).toString("latin1");
        }).join("").includes("536D6F6B65"); // "Smoke" as pdf-lib writes it
      };
      t.expect(!words(0), "墨消ししたページに元の文字が残っている");
      t.expect(words(1), "墨消ししていないページまで画像になった");
    },
    async offline(t) {
      await t.setFiles("#file-input", [t.pdf("申込書.pdf", 3)]);
      await t.until(() => __pdfSign.state.pages[0]?.rendered);
    },
  },

  "pdf-grade": {
    query: "?debug",
    touch: true,
    async run(t) {
      await t.setFiles("#file-input", [t.pdf("生徒A.pdf", 2), t.pdf("生徒B.pdf", 1)]);
      await t.until(() => __pdfGrade.state.files.length === 2);
      await t.page.locator(".page .ink").first().waitFor();
      await t.shot("open");
      const ink = t.page.locator(".page .ink").first();
      await t.drag(ink, [[60, 60], [120, 120], [180, 70]]);
      await t.page.evaluate(() => __pdfGrade.setTool("score"));
      await ink.click({ position: { x: 300, y: 80 } });
      const editor = t.page.locator("input.inline-edit");
      await editor.fill("80");
      await editor.press("Enter");
      await t.until(() => __pdfGrade.state.items.some((i) => i.type === "score" && i.value === "80"));
      await dragPlacedScore(t, ink);
      await editAndUndo(t, "__pdfGrade", ink, [120, 120], "#1d4ed8");
      await penAndFinger(t, "__pdfGrade");
      await dragScoreWithPen(t, ink);
      await questionScores(t, ink);
      await commentBank(t, ink);
      await gradeByQuestion(t, ink);
      await t.page.click("#save-btn");
      const [file] = await t.downloads(1);
      t.expectName(file, /^採点済_\d{8}\.zip$/);
      const names = fixtures.zipNames(file.bytes);
      t.expect(names.includes("生徒A_採点済.pdf") && names.includes("生徒B_採点済.pdf"), `ZIPの中身が違う: ${names.join(", ")}`);
      t.expect(names.some((n) => n.endsWith(".csv")), `ZIPに点数一覧がない: ${names.join(", ")}`);
      await t.page.click("#more-btn"); // 名前を隠す is in the 「その他」 menu
      await t.page.click("#anon-btn");
      t.expect(await t.page.textContent(".doc-title") === "生徒A.pdf", "名前を隠すのをやめても名前に戻らない");

      // Work in progress survives closing the tab: reload and carry on.
      const before = await t.page.evaluate(async () => {
        await __pdfGrade.autosave();
        return __pdfGrade.state.items.length;
      });
      await t.page.reload();
      await t.page.locator("#resume:not([hidden])").waitFor();
      await t.page.click("#resume-btn");
      await t.until(() => __pdfGrade.state.files.length === 2 && __pdfGrade.state.items.length > 0);
      const after = await t.page.evaluate(() => __pdfGrade.state.items.length);
      t.expect(after === before, `続きから始めたときの書き込みの数が違う: ${after}（期待: ${before}）`);

      // Two PDFs locked with the same password ask for it only once.
      await t.setFiles("#file-input", [t.locked("生徒C.pdf"), t.locked("生徒D.pdf")]);
      await t.enterPassword("1234");
      await t.until(() => __pdfGrade.state.files.length === 4);
      t.expect(!(await t.page.locator(".password-dialog").evaluate((d) => d.open)), "同じパスワードを2回聞かれた");
    },
    async offline(t) {
      await t.setFiles("#file-input", [t.pdf("生徒A.pdf", 2)]);
      await t.until(() => __pdfGrade.state.files.length === 1);
      await t.page.locator(".page .ink").first().waitFor();
    },
  },

  "pdf-compress": {
    async run(t) {
      await t.setFiles("#file-input", [t.pdf("写真入り.pdf", 2, { image: true })]);
      await t.until(() => !!__pdfCompress.state.file);
      await t.shot("open");
      await t.page.click("#compress-btn");
      await t.until(() => __pdfCompress.state.result && !__pdfCompress.state.busy, 60000);
      await t.page.click("#save-btn");
      const [file] = await t.downloads(1);
      t.expectName(file, "写真入り_圧縮.pdf");
      await t.expectPdfPages(file, 2);
      t.expect(file.bytes.length < t.pdf("写真入り.pdf", 2, { image: true }).buffer.length, "小さくなっていない");
      // 白黒にする: the photo turns gray with either method; in the page picture, so does the blue frame.
      const colorIn = (box) => t.page.evaluate(async ([x0, y0, x1, y1]) => {
        const { renderPage } = await import("../shared/js/pdf.js");
        const canvas = await renderPage(await __pdfCompress.state.result.pdf.getPage(1), 1);
        const px = canvas.getContext("2d").getImageData(x0, y0, x1 - x0, y1 - y0).data;
        let most = 0;
        for (let i = 0; i < px.length; i += 4) most = Math.max(most, Math.abs(px[i] - px[i + 1]), Math.abs(px[i + 1] - px[i + 2]));
        return most;
      }, box);
      const PHOTO = [80, 380, 515, 700];
      const FRAME = [58, 140, 262, 244];
      t.expect(await colorIn(PHOTO) > 40, "元の写真に色がない（テストの前提が違う）");
      await t.page.check("#gray");
      t.expect(await t.page.isHidden("#result"), "白黒を切りかえても前の結果が残る");
      await t.page.click("#compress-btn");
      await t.until(() => __pdfCompress.state.result && !__pdfCompress.state.busy, 60000);
      t.expect(await colorIn(PHOTO) <= 4, `「画像だけ軽くする」で写真が白黒にならない: ${await colorIn(PHOTO)}`);
      t.expect(await colorIn(FRAME) > 40, "「画像だけ軽くする」で線の色まで変わった");
      await t.page.check("input[name=method][value=raster]");
      await t.page.click("#compress-btn");
      await t.until(() => __pdfCompress.state.result && !__pdfCompress.state.busy, 60000);
      t.expect(await colorIn(PHOTO) <= 4 && await colorIn(FRAME) <= 4, "「ページ全体を画像にする」でページが白黒にならない");
      await t.shot("gray");
      await t.page.uncheck("#gray");

      // A protected PDF can only be shrunk by turning its pages into pictures.
      await t.setFiles("#file-input", [t.locked("鍵つき.pdf")]);
      await t.enterPassword("1234");
      await t.until(() => __pdfCompress.state.file?.encrypted);
      await t.page.click("#compress-btn");
      await t.until(() => __pdfCompress.state.result && !__pdfCompress.state.busy, 60000);
      t.expect(await t.page.isChecked("input[name=method][value=raster]"), "保護されたPDFで「ページ全体を画像にする」が選ばれていない");
    },
    async offline(t) {
      await t.setFiles("#file-input", [t.pdf("写真入り.pdf", 2, { image: true })]);
      await t.until(() => !!__pdfCompress.state.file);
    },
  },

  "pdf-image": {
    async run(t) {
      await t.setFiles("#file-input", [t.pdf("スライド.pdf", 3)]);
      await t.until(() => __pdfImage.state.pages?.length === 3);
      await t.shot("open");
      await t.page.click("#save-btn");
      const [file] = await t.downloads(1);
      t.expectName(file, "スライド_画像.zip");
      t.expect(fixtures.zipNames(file.bytes).length === 3, "ZIPに画像が3枚ない");

      // Giving up on the password says so, and keeps the PDF that was open.
      await t.setFiles("#file-input", [t.locked("鍵つき.pdf")]);
      await t.page.locator(".password-dialog[open] button[value=cancel]").click();
      await t.page.locator("#status", { hasText: "パスワードが入力されなかったので開けませんでした" }).waitFor();
      t.expect(await t.page.evaluate(() => __pdfImage.state.pages.length) === 3, "開いていたPDFが閉じられた");
    },
    async offline(t) {
      await t.setFiles("#file-input", [t.pdf("スライド.pdf", 3)]);
      await t.until(() => __pdfImage.state.pages?.length === 3);
    },
  },

  "pdf-stamp": {
    async run(t) {
      await t.setFiles("#file-input", [t.pdf("プリント.pdf", 3)]);
      await t.page.locator(".page canvas").first().waitFor();
      await t.until(() => !document.querySelector("#save-btn").disabled);
      await t.shot("open");
      await t.page.click("#save-btn");
      const [file] = await t.downloads(1);
      t.expectName(file, "プリント_番号入り.pdf");
      await t.expectPdfPages(file, 3);
      // Several PDFs: numbers run on across them, plus a footer and an image watermark.
      await t.setFiles("#file-input", [t.pdf("1組.pdf", 2), t.pdf("2組.pdf", 3)]);
      await t.until(() => document.querySelectorAll(".page").length === 5);
      await t.page.check("#hf-on");
      await t.page.fill("#hf-bl", "{file}　{date}");
      await t.page.selectOption("#wm-type", "image");
      await t.setFiles("#wm-image-input", [t.png("校章.png", 200, 200)]);
      await t.until(() => document.querySelector("#wm-image-name").textContent === "校章.png");
      await t.page.locator(".page canvas").first().scrollIntoViewIfNeeded();
      await t.shot("several");
      await t.page.click("#save-btn");
      const [zip] = await t.downloads(1);
      t.expectName(zip, "番号・ヘッダー・透かし入り_2件.zip");
      const names = fixtures.zipNames(zip.bytes);
      t.expect(names.join(",") === "1組_番号・ヘッダー・透かし入り.pdf,2組_番号・ヘッダー・透かし入り.pdf", `ZIPの中身が違う: ${names.join(", ")}`);
      // Numbers on a range of pages only, counted among themselves, on the outside edge
      // (right on odd pages, left on even ones).
      const placed = await t.page.evaluate(() => {
        const { layoutPage, readSettings } = __pdfStamp;
        const s = readSettings();
        s.hf.on = false;
        s.wm.on = false;
        s.num = { ...s.num, on: true, format: "{n}/{total}", pos: "bottom-outside", range: "2-4", start: 1, margin: 20 };
        return [0, 1, 2, 3, 4].map((index) => layoutPage({ index, count: 5, file: "a.pdf" }, 100, 100, s, () => 10)
          .map((d) => `${d.text}@${d.x}`).join());
      });
      t.expect(JSON.stringify(placed) === '["","1/3@20","2/3@70","3/3@20",""]', `範囲・外側の番号が違う: ${JSON.stringify(placed)}`);
      await t.page.fill("#num-range", "表紙");
      t.expect(await t.page.isDisabled("#save-btn"), "読めない範囲でも保存できてしまう");
      await t.page.fill("#num-range", "２〜");
      await t.until(() => !document.querySelector("#save-btn").disabled);
      await t.page.click(".pos[data-pos='bottom-outside']");
      t.expect(await t.page.isVisible("#num-outside-help"), "外側の説明が出ない");
      await t.shot("range-outside");
      // Settings saved before page ranges: "1ページ目には入れない" reads as the range "2-".
      await t.page.evaluate(() => localStorage.setItem("pdf-stamp-settings", JSON.stringify({ numPos: "top-right", numSkipFirst: true })));
      await t.page.reload();
      t.expect(await t.page.inputValue("#num-range") === "2-", "保存済みの「1ページ目には入れない」が範囲にならない");
    },
    async offline(t) {
      await t.setFiles("#file-input", [t.pdf("プリント.pdf", 3)]);
      await t.until(() => !document.querySelector("#save-btn").disabled);
    },
  },

  "pdf-booklet": {
    async run(t) {
      // The order of the pages: 8 pages on 2 sheets, outer sheet 8|1 and 2|7.
      const plans = await t.page.evaluate(() => {
        const { planBooklet } = __pdfBooklet;
        return {
          left: planBooklet(8).sides,
          right: planBooklet(8, { binding: "right" }).sides,
          backCover: planBooklet(5, { backCover: true }).sides,
        };
      });
      t.expect(JSON.stringify(plans.left) === "[[7,0],[1,6],[5,2],[3,4]]", `左とじの順番が違う: ${JSON.stringify(plans.left)}`);
      t.expect(JSON.stringify(plans.right) === "[[0,7],[6,1],[2,5],[4,3]]", `右とじの順番が違う: ${JSON.stringify(plans.right)}`);
      t.expect(JSON.stringify(plans.backCover) === "[[4,0],[1,null],[null,2],[3,null]]", `裏表紙の前に白紙が入らない: ${JSON.stringify(plans.backCover)}`);

      await t.setFiles("#file-input", [t.pdf("学級通信.pdf", 3)]);
      await t.until(() => __pdfBooklet.state.sides.length === 2 && __pdfBooklet.state.sides.every((s) => s.canvas.width > 0));
      await t.shot("open");
      // Each half says which page of the booklet it is.
      const labels = await t.page.$$eval("#sheets .side .label", (els) => els.map((el) => el.textContent));
      t.expect(labels.join(" / ") === "1枚目の表　裏表紙（白紙）｜表紙 / 1枚目の裏　2｜3", `紙の説明が違う: ${labels.join(" / ")}`);
      t.expect(await t.page.textContent("#thumbs .thumb .num") === "表紙", "ページの順番の先頭が表紙になっていない");
      await t.page.click("#save-btn");
      const [file] = await t.downloads(1);
      t.expectName(file, "学級通信_冊子.pdf");
      const doc = await t.expectPdfPages(file, 2);
      const { width, height } = doc.getPage(0).getSize();
      t.expect(Math.round(width) === 842 && Math.round(height) === 595, `A4横になっていない: ${width}×${height}`);
      // Where each page's text ends up: front of the sheet is blank | 1, the back 2 | 3.
      const placed = await t.page.evaluate(async () => {
        const { openPdf } = await import("../shared/js/pdf.js");
        const { bytes } = await __pdfBooklet.buildPdf({ binding: "left", paper: "same", backCover: false });
        const pdf = await openPdf(bytes).promise;
        const sides = [];
        for (let n = 1; n <= pdf.numPages; n++) {
          const page = await pdf.getPage(n);
          const half = page.getViewport({ scale: 1 }).width / 2;
          const { items } = await page.getTextContent();
          sides.push(items.filter((i) => i.str.startsWith("Smoke")).map((i) => `${i.transform[4] < half ? "左" : "右"}${i.str.at(-1)}`).sort().join(","));
        }
        return sides;
      });
      t.expect(placed.join(" / ") === "右1 / 右3,左2", `ページの入る場所が違う: ${placed.join(" / ")}`);

      // Dragging page 3 in front of page 1 makes it the cover.
      await t.until(() => __pdfBooklet.state.thumbs.every((th) => th.canvas.width > 0));
      const thumbs = t.page.locator("#thumbs .thumb");
      await t.page.locator("#order").scrollIntoViewIfNeeded();
      const firstBox = await thumbs.nth(0).boundingBox();
      const lastBox = await thumbs.nth(2).boundingBox();
      await t.page.mouse.move(lastBox.x + lastBox.width / 2, lastBox.y + 30);
      await t.page.mouse.down();
      await t.page.mouse.move(lastBox.x - 20, lastBox.y + 30, { steps: 5 });
      await t.page.mouse.move(firstBox.x + 5, firstBox.y + 30, { steps: 10 });
      await t.shot("drag");
      await t.page.mouse.up();
      await t.until(() => __pdfBooklet.state.order.join() === "2,0,1");
      await t.until(() => __pdfBooklet.state.sides.every((s) => s.canvas.width > 0));
      await t.shot("reordered");
      t.expect(await t.page.textContent("#sheets .side .label") === "1枚目の表　裏表紙（白紙）｜表紙（元の3）", `並べかえが紙に反映されない: ${await t.page.textContent("#sheets .side .label")}`);
      const reordered = await t.page.evaluate(async () => {
        const { openPdf } = await import("../shared/js/pdf.js");
        const { bytes } = await __pdfBooklet.buildPdf({ binding: "left", paper: "same", backCover: false });
        const pdf = await openPdf(bytes).promise;
        const sides = [];
        for (let n = 1; n <= pdf.numPages; n++) {
          const page = await pdf.getPage(n);
          const half = page.getViewport({ scale: 1 }).width / 2;
          const { items } = await page.getTextContent();
          sides.push(items.filter((i) => i.str.startsWith("Smoke")).map((i) => `${i.transform[4] < half ? "左" : "右"}${i.str.at(-1)}`).sort().join(","));
        }
        return sides;
      });
      t.expect(reordered.join(" / ") === "右3 / 右2,左1", `並べかえたページの入る場所が違う: ${reordered.join(" / ")}`);
      await t.page.click("#order-reset");
      await t.until(() => __pdfBooklet.state.order.join() === "0,1,2");

      // The line on the spine: across the fold of the outer sheet's front only.
      await t.page.check("#spine-on");
      await t.page.selectOption("#spine-color", "#d92d20");
      await t.page.selectOption("#spine-pos", { value: "2" });
      await t.until(() => __pdfBooklet.state.sides[0].bands.length === 1 && __pdfBooklet.state.sides[0].canvas.width > 0);
      await t.shot("spine");
      const colors = await t.page.evaluate(async () => {
        const { openPdf } = await import("../shared/js/pdf.js");
        const { bytes } = await __pdfBooklet.buildPdf({ binding: "left", paper: "same", backCover: false, spine: { on: true, pos: "2", color: "#d92d20", width: 23 } });
        const pdf = await openPdf(bytes).promise;
        const out = [];
        for (const n of [1, 2]) {
          const page = await pdf.getPage(n);
          const viewport = page.getViewport({ scale: 1 });
          const canvas = Object.assign(document.createElement("canvas"), { width: viewport.width, height: viewport.height });
          await page.render({ canvasContext: canvas.getContext("2d"), viewport }).promise;
          const ctx = canvas.getContext("2d");
          // The middle of the fold, and a point on the fold near the top (outside the band).
          out.push([...ctx.getImageData(viewport.width / 2, viewport.height / 2, 1, 1).data.slice(0, 3)].join(","));
          out.push([...ctx.getImageData(viewport.width / 2, 30, 1, 1).data.slice(0, 3)].join(","));
        }
        return out;
      });
      t.expect(colors[0] === "217,45,32", `背のラインが入っていない: ${colors[0]}`);
      t.expect(colors[1] === "255,255,255" && colors[2] === "255,255,255", `背のラインが関係ない所に入っている: ${colors.join(" / ")}`);
      // Two lines: subject 3 (数学) in the upper 9 places, grade 2 in the lower 3.
      await t.page.selectOption("#spine-mode", "pair");
      await t.page.selectOption("#spine-subject", { value: "2" });
      await t.page.selectOption("#spine-grade", { value: "1" });
      await t.until(() => __pdfBooklet.state.sides[0].bands.length === 2 && __pdfBooklet.state.sides[0].canvas.width > 0);
      await t.shot("spine-pair");
      const pair = await t.page.evaluate(async () => {
        const { openPdf } = await import("../shared/js/pdf.js");
        const spine = { on: true, mode: "pair", subject: 2, grade: 1, color: "#000000", width: 23 };
        const { bytes } = await __pdfBooklet.buildPdf({ binding: "left", paper: "same", backCover: false, spine });
        const page = await (await openPdf(bytes).promise).getPage(1);
        const viewport = page.getViewport({ scale: 1 });
        const canvas = Object.assign(document.createElement("canvas"), { width: viewport.width, height: viewport.height });
        await page.render({ canvasContext: canvas.getContext("2d"), viewport }).promise;
        const ctx = canvas.getContext("2d");
        const at = (b) => [...ctx.getImageData(b.x + b.w / 2, viewport.height - b.y - b.h / 2, 1, 1).data.slice(0, 3)].join(",");
        const layout = { stacked: false, width: viewport.width, height: viewport.height };
        const bands = __pdfBooklet.spineBands(layout, spine);
        const others = [...__pdfBooklet.spineBands(layout, { ...spine, subject: 0, grade: 2 })];
        return { bands: bands.map(at), others: others.map(at), apart: bands[0].y > bands[1].y + bands[1].h };
      });
      t.expect(pair.bands.join(" / ") === "0,0,0 / 0,0,0", `教科と学年のラインが入っていない: ${pair.bands.join(" / ")}`);
      t.expect(pair.others.join(" / ") === "255,255,255 / 255,255,255", `ほかの教科・学年の場所にラインがある: ${pair.others.join(" / ")}`);
      t.expect(pair.apart, "教科のラインが学年のラインより上にない");
      await t.page.selectOption("#spine-mode", "single");
      await t.page.uncheck("#spine-on");

      // A4 pages at their own size on A3 paper, bound on the right.
      await t.page.click("input[name=binding][value=right] + span");
      await t.page.selectOption("#paper", "double");
      await t.until(() => document.querySelector("#paper-help").textContent.includes("A3 横"));
      await t.page.click("#save-btn");
      const [big] = await t.downloads(1);
      const size = (await t.expectPdfPages(big, 2)).getPage(0).getSize();
      t.expect(Math.round(size.width) === 1190 && Math.round(size.height) === 842, `A3横になっていない: ${size.width}×${size.height}`);
      await t.page.click("input[name=binding][value=left] + span");
      await t.page.selectOption("#paper", "same");

      // Printers. Settings saved before the choice existed print both sides on the short edge.
      await t.page.evaluate(() => localStorage.setItem("pdf-booklet-settings-v1", JSON.stringify({ binding: "left", paper: "same", backCover: false })));
      await t.page.reload();
      t.expect(await t.page.inputValue("#printer") === "short", "前の設定で、両面・短辺とじになっていない");
      await t.setFiles("#file-input", [t.pdf("学級通信.pdf", 6)]);
      await t.until(() => __pdfBooklet.state.sides.length === 4);
      const turns = (settings, options) => t.page.evaluate(async ([settings, options]) => {
        const { bytes } = await __pdfBooklet.buildPdf({ binding: "left", paper: "same", backCover: false, ...settings }, options);
        const { PDFDocument } = window.PDFLib; // loaded by buildPdf
        return (await PDFDocument.load(bytes)).getPages().map((page) => page.getRotation().angle).join(",");
      }, [settings, options]);
      t.expect(await turns({ printer: "short" }) === "0,0,0,0", "短辺とじで回転している");
      // Long edge: the backs are turned upside down.
      t.expect(await turns({ printer: "long" }) === "0,180,0,180", `長辺とじで裏が180°回っていない: ${await turns({ printer: "long" })}`);
      // The test print is the first sheet only: its front and back.
      t.expect(await turns({ printer: "long" }, { firstSheet: true }) === "0,180", "試し刷りが1枚目の表と裏になっていない");
      t.expect(await turns({ printer: "single", backTurn: true }, { part: "back" }) === "180,180", "片面の裏をさかさまにできない");

      // One-sided: the fronts and the backs are saved as two PDFs, to print one after the other.
      await t.page.selectOption("#printer", "single");
      t.expect(await t.page.isVisible("#back-btn") && await t.page.isVisible("#flip-figure"), "片面のときの裏面のボタンと図が出ない");
      t.expect((await t.page.textContent("#print-btn")).includes("表面"), "片面のとき、印刷ボタンが表面になっていない");
      await t.shot("single");
      await t.page.click("#save-btn");
      const [front, back] = await t.downloads(2);
      t.expectName(front, "学級通信_冊子_表.pdf");
      t.expectName(back, "学級通信_冊子_裏.pdf");
      await t.expectPdfPages(front, 2);
      const backDoc = await t.expectPdfPages(back, 2);
      t.expect(backDoc.getPage(0).getRotation().angle === 0, "片面の裏が、選んでいないのに回っている");
      t.expect(JSON.parse(await t.page.evaluate(() => localStorage.getItem("pdf-booklet-settings-v1"))).printer === "single", "プリンターの選択が保存されない");
      await t.page.selectOption("#printer", "short");
    },
    async offline(t) {
      await t.setFiles("#file-input", [t.pdf("学級通信.pdf", 3)]);
      await t.until(() => __pdfBooklet.state.sides.length === 2 && !document.querySelector("#save-btn").disabled);
    },
  },

  "pdf-extract": {
    async run(t) {
      await t.setFiles("#file-input", [t.pdf("本文.pdf", 2)]);
      await t.until(() => __pdfExtract.state.pages?.length === 2 && __pdfExtract.allText().includes("Smoke test page 2"));
      await t.shot("open");
      await t.page.click("#save-txt");
      const [file] = await t.downloads(1);
      t.expectName(file, "本文.txt");
      t.expect(file.bytes.toString("utf8").includes("Smoke test page 1"), "取り出した文字が保存されていない");
      t.expect(await t.page.isDisabled("#save-pdf"), "文字のあるPDFなのに「検索できるPDFを保存」が押せる");
      // Photos become a PDF with one page each, as long as A4 on the long side.
      const sizes = await t.page.evaluate(async () => {
        const photo = (w, h) => new Promise((resolve) => {
          const c = document.createElement("canvas");
          [c.width, c.height] = [w, h];
          c.toBlob((b) => resolve(new File([b], "写真.png", { type: "image/png" })));
        });
        const bytes = await __pdfExtract.photosToPdf([await photo(1600, 1200), await photo(600, 900)]);
        const doc = await PDFLib.PDFDocument.load(bytes);
        return doc.getPages().map((p) => [p.getWidth(), p.getHeight()].map(Math.round).join("x"));
      });
      t.expect(sizes.join(",") === "842x632,561x842", `写真のページの大きさが違う: ${sizes}`);
      if (flags.has("--ocr")) {
        t.expect(await ocrFirstPage(t), "OCRで文字が読めない");
        await searchablePdf(t);
      }
    },
    async offline(t) {
      await t.setFiles("#file-input", [t.pdf("本文.pdf", 2)]);
      await t.until(() => __pdfExtract.allText().includes("Smoke test page 2"));
      if (flags.has("--ocr")) {
        t.expect(await ocrFirstPage(t), "オフラインでOCRできない");
      }
    },
  },

  "image-pdf": {
    async run(t) {
      await t.setFiles("#file-input", [t.png("写真1.png", 640, 480), t.png("写真2.png", 480, 640)]);
      await t.until(() => __imagePdf.state.images.length === 2);
      await t.shot("open");
      await t.page.fill("#file-name", "アルバム");
      await t.page.click("#save-btn");
      const [file] = await t.downloads(1);
      t.expectName(file, "アルバム.pdf");
      await t.expectPdfPages(file, 2);
      // Dragging the second card in front of the first swaps them.
      await t.drag(t.page.locator(".card").nth(1), [[60, 60], [20, 60], [-120, 60]]);
      const names = await t.page.evaluate(() => __imagePdf.state.images.map((img) => img.name).join(","));
      t.expect(names === "写真2.png,写真1.png", `ドラッグで並べかえられない: ${names}`);
      // iPhone photos (HEIC) are turned into JPEG before they are added.
      await t.setFiles("#file-input", [t.heic("iPhone.heic")]);
      await t.until(() => __imagePdf.state.images.length === 3, 30000);

      // A photo of a print taken at an angle: the corners are found and stretched back to a rectangle.
      const paper = [[150, 90], [610, 140], [580, 560], [110, 500]];
      await t.page.evaluate(async (paper) => {
        const c = Object.assign(document.createElement("canvas"), { width: 720, height: 640 });
        const ctx = c.getContext("2d");
        ctx.fillStyle = "#3b3530";
        ctx.fillRect(0, 0, 720, 640);
        ctx.fillStyle = "#f4f1ea";
        ctx.beginPath();
        paper.forEach(([x, y]) => ctx.lineTo(x, y));
        ctx.fill();
        ctx.fillStyle = "#222";
        ctx.font = "28px sans-serif";
        for (let i = 0; i < 6; i++) ctx.fillText("プリントの文字 " + i, 190, 190 + i * 55);
        const blob = await new Promise((r) => c.toBlob(r, "image/jpeg", 0.9));
        await __imagePdf.addFiles([new File([blob], "プリント.jpg", { type: "image/jpeg" })]);
      }, paper);
      await t.until(() => __imagePdf.state.images.length === 4);
      await t.page.locator(".card").nth(3).locator("button[title^='まっすぐ']").click();
      await t.page.locator("#straighten[open] .corner").first().waitFor();
      await t.shot("straighten");
      const found = await t.page.evaluate(() => __imagePdf.straight.corners);
      const off = Math.max(...found.map(([x, y], i) => Math.hypot(x - paper[i][0], y - paper[i][1])));
      t.expect(off < 20, `角の位置がずれている（${Math.round(off)}px）: ${JSON.stringify(found)}`);
      // Drag the top-left corner a little, then apply.
      await t.drag(t.page.locator("#straighten .corner").first(), [[14, 14], [6, 6]]);
      const moved = await t.page.evaluate(() => __imagePdf.straight.corners[0]);
      t.expect(moved[0] < found[0][0] - 2, "角をドラッグで動かせない");
      await t.page.click("#straighten-ok");
      await t.until(() => __imagePdf.state.images[3].corners);
      const size = await t.page.evaluate(() => [__imagePdf.state.images[3].width, __imagePdf.state.images[3].height]);
      t.expect(size[0] / size[1] > 1 && size[0] / size[1] < 1.25, `まっすぐにした大きさがおかしい: ${size}`);
      await t.page.selectOption("#color-mode", "scan");
      await t.shot("scan");
      await t.page.click("#save-btn");
      const [scanned] = await t.downloads(1);
      await t.expectPdfPages(scanned, 4);
    },
    async offline(t) {
      await t.setFiles("#file-input", [t.png("写真1.png", 640, 480)]);
      await t.until(() => __imagePdf.state.images.length === 1);
    },
  },

  "image-resize": {
    async run(t) {
      await t.setFiles("#file-input", [t.png("写真1.png", 1600, 1200), t.png("写真2.png", 1200, 1600)]);
      await t.until(() => __imageResize.state.items.length === 2 && __imageResize.state.items.every((i) => i.result));
      await t.shot("open");
      const small = await t.page.evaluate(() => __imageResize.state.items.map((i) => Math.max(i.result.width, i.result.height)));
      t.expect(small.every((n) => n === 1600), `長い辺1600にならない: ${small}`);
      // "60 KB以下" lowers the quality, then the size, until it fits.
      await t.page.selectOption("#mode", "target");
      await t.page.fill("#target-kb", "60");
      await t.page.dispatchEvent("#target-kb", "change");
      await t.until(() => __imageResize.state.items.every((i) => i.result), 60000);
      const sizes = await t.page.evaluate(() => __imageResize.state.items.map((i) => i.result.blob.size));
      t.expect(sizes.every((n) => n <= 60 * 1024), `60KB以下にならない: ${sizes}`);
      await t.page.click("#save-btn");
      const [file] = await t.downloads(1);
      t.expectName(file, "画像_小.zip");
      const names = fixtures.zipNames(file.bytes);
      t.expect(names.join(",") === "写真1_小.jpg,写真2_小.jpg", `ZIPの中身が違う: ${names.join(", ")}`);
      await t.setFiles("#file-input", [t.heic("iPhone.heic")]);
      await t.until(() => __imageResize.state.items.length === 3 && __imageResize.state.items[2].result, 30000);

      // "次のツールで開く" hands the result to the next tool without saving: the ZIP's images
      // become pages in 画像→PDF, and that PDF opens in PDF結合・分割・回転.
      await t.page.click(".next-btn");
      await t.page.click(".next-item[data-tool='image-pdf']");
      await t.page.waitForURL(/\/image-pdf\/$/);
      await t.until(() => window.__imagePdf?.state.images.length === 3, 30000);
      t.expect(await t.page.evaluate(() => __imagePdf.state.images.map((i) => i.name).join(",")) === "写真1_小.jpg,写真2_小.jpg,iPhone_小.jpg", "渡した画像の名前が違う");
      await t.page.click(".next-btn");
      await t.page.click(".next-item[data-tool='pdf-pages']");
      await t.page.waitForURL(/\/pdf-pages\/$/);
      await t.until(() => window.__pdfPages?.state.pages.length === 3, 30000);
      await t.page.goto(new URL("../image-resize/", t.page.url()).href);
      await checkImageCompress(t);
    },
    async offline(t) {
      await t.setFiles("#file-input", [t.png("写真1.png", 640, 480)]);
      await t.until(() => __imageResize.state.items[0]?.result);
    },
  },

  "image-annotate": {
    touch: true,
    async run(t) {
      await t.setFiles("#file-input", [t.png("画面.png", 800, 500)]);
      await t.page.locator("#stage").waitFor();
      await t.shot("open");
      await t.page.click("[data-tool='arrow']");
      await t.drag(t.page.locator("#canvas"), [[100, 100], [200, 150], [300, 200]]);
      // Move the arrow, then undo the move and the drawing, and redo both.
      const items = () => t.page.evaluate(() => JSON.stringify(__imageAnnotate.state.items));
      const drawn = await items();
      await t.page.click("[data-tool='select']");
      await t.drag(t.page.locator("#canvas"), [[200, 150], [240, 190], [260, 210]]);
      const moved = await items();
      t.expect(moved !== drawn, "矢印をドラッグで動かせない");
      await t.page.keyboard.press("Control+z");
      t.expect(await items() === drawn, "元に戻すで矢印の位置が戻らない");
      await t.page.click("#undo-btn");
      t.expect(await items() === "[]", "元に戻すで矢印が消えない");
      t.expect(await t.page.isDisabled("#undo-btn"), "これ以上戻せないのに「元に戻す」が押せる");
      await t.page.click("#redo-btn");
      await t.page.keyboard.press("Control+y");
      t.expect(await items() === moved, "やり直しで矢印が戻らない");
      // Number stamps count up with each click.
      await t.page.click("#more-btn"); // in the 「その他」 menu
      await t.page.click("[data-tool='number']");
      for (const [x, y] of [[60, 60], [120, 60], [180, 60]]) await t.page.mouse.click(...(await t.page.locator("#canvas").boundingBox().then((b) => [b.x + x, b.y + y])));
      const numbers = await t.page.evaluate(() => __imageAnnotate.state.items.filter((i) => i.type === "number").map((i) => i.n).join());
      t.expect(numbers === "1,2,3", `番号が進まない: ${numbers}`);
      // A callout: press on the spot, drag to where the box goes, type, click away.
      await t.page.click("#more-btn");
      await t.page.click("[data-tool='callout']");
      await t.drag(t.page.locator("#canvas"), [[300, 120], [360, 160], [420, 200]]);
      await t.page.keyboard.type("ここを押す");
      await t.page.mouse.click(...(await t.page.locator("#canvas").boundingBox().then((b) => [b.x + 40, b.y + 300])));
      const callout = await t.page.evaluate(() => JSON.stringify(__imageAnnotate.state.items.filter((i) => i.type === "callout").map((i) => [i.text, Math.round(i.tx), Math.round(i.ty)])));
      t.expect(callout.includes("ここを押す"), `吹き出しが書けない: ${callout}`);
      await t.shot("callout");
      await t.page.click("#undo-btn");
      // Turning right swaps width and height and carries the drawings along; crop keeps a part.
      const size = () => t.page.evaluate(() => `${__imageAnnotate.state.W}x${__imageAnnotate.state.H}`);
      const first = () => t.page.evaluate(() => {
        const n = __imageAnnotate.state.items.find((i) => i.type === "number");
        return `${Math.round(n.x)},${Math.round(n.y)}`;
      });
      const before = await first();
      await t.page.click("#more-btn"); // in the 「その他」 menu
      await t.page.click("#rotate-right");
      t.expect(await size() === "500x800", `右に回しても縦横が入れかわらない: ${await size()}`);
      const [bx, by] = before.split(",").map(Number);
      t.expect(await first() === `${500 - by},${bx}`, `回したとき番号がついてこない: ${before} → ${await first()}`);
      await t.page.click("[data-tool='crop']");
      await t.page.selectOption("#crop-ratio", "1:1");
      await t.drag(t.page.locator("#canvas"), [[20, 20], [100, 60], [200, 120]]);
      await t.shot("crop");
      await t.page.click("#crop-apply");
      const cropped = await size();
      const [cw, ch] = cropped.split("x").map(Number);
      t.expect(cw === ch && cw > 50, `正方形に切り抜けない: ${cropped}`);
      await t.page.click("#undo-btn");
      t.expect(await size() === "500x800", "元に戻すで切り抜きが戻らない");
      await t.page.click("#undo-btn");
      t.expect(await size() === "800x500", "元に戻すで回転が戻らない");
      t.expect(await first() === before, "元に戻すで番号の位置が戻らない");
      await t.page.click("#redo-btn");
      await t.page.click("#redo-btn");
      t.expect(await size() === cropped, "やり直しで切り抜きが戻らない");
      await t.page.click("#save-btn");
      const [file] = await t.downloads(1);
      t.expectName(file, "画面_書き込み.png");
      t.expect(file.bytes.subarray(1, 4).toString() === "PNG", "PNG画像になっていない");
      t.page.once("dialog", (d) => d.accept());
      await t.setFiles("#file-input", [t.heic("iPhone.heic")]);
      await t.until(() => document.querySelector("#canvas").width === 400, 30000);
      await penAndFingerOnImage(t);
    },
    async offline(t) {
      await t.setFiles("#file-input", [t.png("画面.png", 800, 500)]);
      await t.page.locator("#stage").waitFor();
    },
  },

  lottery: {
    async run(t) {
      await t.page.fill("#items", ["青木", "井上", "上田", "江藤", "大野"].join("\n"));
      await t.until(() => document.querySelector("#count").textContent === "5こ");
      // ルーレット: with 当たったものは外す, five spins draw everyone once and empty the wheel.
      await t.page.check("#remove-picked");
      for (let i = 0; i < 5; i++) {
        if (i === 1) await t.page.emulateMedia({ reducedMotion: "reduce" }); // only the first spin is slow
        await t.page.click("#spin-btn");
        await t.page.waitForFunction((n) => __lottery.store.picked.length === n && !__lottery.state.spinning, i + 1, { timeout: 10000 });
      }
      const picked = await t.page.evaluate(() => __lottery.store.picked.slice().sort().join());
      t.expect(picked === "上田,井上,大野,江藤,青木", `全部が1回ずつ当たっていない: ${picked}`);
      t.expect(await t.page.isDisabled("#spin-btn"), "全部当たったあとも回せる");
      t.expect(await t.page.textContent("#wheel-result") === await t.page.evaluate(() => __lottery.store.picked.at(-1)), "当たりの表示が違う");
      await t.page.click("#wheel-reset");
      await t.shot("wheel");
      // あみだくじ: every line ends at a different place; the bottom is hidden until traced.
      await t.page.click(".tab[data-mode='amida']");
      await t.page.click("#goals-box summary");
      await t.page.fill("#goals", "当たり");
      t.expect((await t.page.textContent("#amida-bottom")).replaceAll("？", "") === "", "たどる前に下が見えている");
      await t.page.click("#amida-all");
      await t.page.waitForFunction(() => __lottery.state.amida.traced.size === 5 && !__lottery.state.amida.tracing, null, { timeout: 10000 });
      const goals = await t.page.$$eval(".amida-goal .goal-word", (els) => els.map((e) => e.textContent).sort().join());
      t.expect(goals === "はずれ,はずれ,はずれ,はずれ,当たり", `あみだくじの行き先が重なっている: ${goals}`);
      await t.shot("amida");
      // めくるくじ: the cards hold the list, shuffled.
      await t.page.click(".tab[data-mode='cards']");
      await t.page.click(".card >> nth=0");
      t.expect(await t.page.textContent("#cards-left") === "のこり 4 / 5枚", `のこりの枚数が違う: ${await t.page.textContent("#cards-left")}`);
      await t.page.click("#cards-open-all");
      const deck = await t.page.$$eval(".card-front", (els) => els.map((e) => e.textContent).sort().join());
      t.expect(deck === "上田,井上,大野,江藤,青木", `カードの中身が違う: ${deck}`);
      // 順番決め
      await t.page.click(".tab[data-mode='order']");
      await t.page.click("#order-btn");
      t.expect(await t.page.$$eval("#order-list li", (els) => els.length) === 5, "順番が5つ並ばない");
      await t.shot("order");
      await t.page.reload();
      t.expect((await t.page.inputValue("#items")).split("\n").length === 5, "中身が保存されていない");
      t.expect(await t.page.evaluate(() => __lottery.store.mode) === "order", "選んだくじが保存されていない");
      await classLists(t);
    },
    async offline(t) {
      await t.page.locator("#items").waitFor();
      await t.until(() => window.__lottery?.classroom);
    },
  },

  "class-screen": {
    async run(t) {
      // The meter turns red over the line and counts once the room stays loud.
      const meter = await t.page.evaluate(() => {
        const { meterFrame, state } = __classScreen;
        meterFrame(-5, 1000);
        meterFrame(-5, 1700);
        const loud = { count: state.overCount, word: document.querySelector("#meter-word").textContent };
        for (let i = 0; i < 120; i++) meterFrame(-100, 2000 + i * 16);
        return { loud, mood: document.querySelector("#meter").dataset.mood, level: state.level };
      });
      t.expect(meter.loud.count === 1, `線をこえた回数が数えられない: ${meter.loud.count}`);
      t.expect(meter.level === 0, `静かになってもメーターが下がらない: ${meter.level}`);
      await t.page.click(".tab[data-mode='signal']");
      await t.page.click(".light[data-light='0']");
      await t.page.keyboard.press("3");
      t.expect(await t.page.getAttribute(".light.green", "aria-checked") === "true", "キーの3で緑にならない");
      await t.page.click(".signal-words summary");
      await t.page.fill(".signal-input[data-light='2']", "相談タイム");
      t.expect(await t.page.textContent(".light.green .light-label") === "相談タイム", "信号の言葉を変えられない");
      await t.shot("signal");
      await t.page.click(".tab[data-mode='dice']");
      await t.page.emulateMedia({ reducedMotion: "reduce" });
      await t.page.selectOption("#dice-count", "3");
      await t.page.click("#roll-btn");
      const dice = await t.page.evaluate(() => ({ values: __classScreen.state.dice, faces: document.querySelectorAll(".die").length, total: document.querySelector("#dice-total").textContent }));
      const sum = dice.values.reduce((a, b) => a + b, 0);
      t.expect(dice.faces === 3 && dice.values.every((v) => v >= 1 && v <= 6) && dice.total === `合計 ${sum}`, `サイコロが違う: ${JSON.stringify(dice)}`);
      await t.page.click(".tab[data-mode='score']");
      await t.page.selectOption("#score-step", "5");
      await t.page.click(".team:first-child .btn.primary");
      await t.page.click(".team:first-child .btn.primary");
      await t.page.click("#team-add");
      t.expect(await t.page.textContent(".team:first-child .team-points") === "10", "得点が増えない");
      await t.shot("score");
      await t.page.reload();
      const kept = await t.page.evaluate(() => ({ mode: __classScreen.settings.mode, teams: __classScreen.settings.teams.length, light: __classScreen.settings.light }));
      t.expect(kept.mode === "score" && kept.teams === 3 && kept.light === 2, `設定が残らない: ${JSON.stringify(kept)}`);
    },
    async offline(t) {
      await t.page.locator("#roll-btn").waitFor({ state: "attached" });
    },
  },

  "qr-maker": {
    async run(t) {
      await t.page.fill("#text", "https://example.com/アンケート");
      await t.page.fill("#caption", "アンケート");
      await t.until(() => !document.querySelector("#save-btn").disabled);
      const n = await t.page.evaluate(() => __qrMaker.current.getModuleCount());
      t.expect(n >= 25, `QRコードの大きさがおかしい: ${n}`);
      await t.shot("qr");
      await t.page.click("#save-btn");
      const [file] = await t.downloads(1);
      t.expectName(file, "アンケート.png");
      t.expect(file.bytes.subarray(1, 4).toString() === "PNG", "PNG画像になっていない");
      // Too long for any QR code: says so instead of failing silently.
      await t.page.fill("#text", "あ".repeat(3000));
      await t.until(() => document.querySelector("#info").classList.contains("error"));
      // まとめて作る: one per line, a pasted spreadsheet row puts its first column under the code.
      await t.page.click(".tab[data-pane='batch']");
      t.expect(await t.page.isHidden("#make-actions"), "まとめて作るで1つ用の保存ボタンが出たまま");
      const lines = ["https://example.com/1", "2組\thttps://example.com/2", "あ".repeat(3000)];
      for (let i = 3; i <= 14; i++) lines.push(`https://example.com/${i}`);
      await t.page.fill("#batch-text", lines.join("\n"));
      await t.until(() => !document.querySelector("#batch-pdf").disabled);
      t.expect(await t.page.textContent("#batch-info") === "14こ作りました（1こは長すぎて入りません）。", `まとめて作った数が違う: ${await t.page.textContent("#batch-info")}`);
      t.expect(await t.page.evaluate(() => __qrMaker.batch[1].caption) === "2組", "2列を貼ったとき1列目が下の文字にならない");
      await t.shot("batch");
      await t.page.click("#batch-pdf");
      const [pdf] = await t.downloads(1);
      t.expectName(pdf, "QRコード_14こ.pdf");
      await t.expectPdfPages(pdf, 2);
      await t.page.click("#batch-zip");
      const [zip] = await t.downloads(1);
      t.expectName(zip, "QRコード_14こ.zip");
      const zipped = fixtures.zipNames(zip.bytes);
      t.expect(zipped.length === 14 && zipped[1] === "002_2組.png", `ZIPの中身が違う: ${zipped.slice(0, 3)}`);
      // 読み取る: without BarcodeDetector it only says so; with one, an image is read.
      await t.page.click(".tab[data-pane='read']");
      if (!(await t.page.evaluate(() => "BarcodeDetector" in window))) {
        t.expect(await t.page.isVisible("#read-unsupported"), "読み取れない端末で知らせが出ない");
        t.expect(await t.page.isHidden("#camera-btn"), "読み取れない端末でカメラのボタンが出る");
      }
      await t.page.addInitScript(() => {
        window.BarcodeDetector = class {
          async detect() { return [{ rawValue: "https://example.com/読み取り" }]; }
        };
      });
      await t.page.reload();
      await t.page.click(".tab[data-pane='read']");
      await t.setFiles("#read-file", [t.png("QR.png", 200, 200)]);
      await t.until(() => !document.querySelector("#read-result").hidden);
      t.expect(await t.page.textContent("#read-text") === "https://example.com/読み取り", "読み取った中身が出ない");
      t.expect(await t.page.getAttribute("#read-open", "href") === "https://example.com/読み取り", "URLを開くボタンがない");
      await t.shot("read");
    },
    async offline(t) {
      await t.page.fill("#text", "offline");
      await t.until(() => !document.querySelector("#save-btn").disabled);
    },
  },

  typing: {
    async run(t) {
      await t.page.selectOption("#duration", "30");
      await t.page.keyboard.press(" ");
      await t.until(() => __typing.game.playing);
      // Type each word with the guide's spelling, plus one wrong key.
      await t.page.keyboard.press("q");
      for (let i = 0; i < 3; i++) {
        const rest = await t.page.evaluate(() => __typing.game.matcher.rest);
        await t.page.keyboard.type(rest);
      }
      await t.shot("play");
      const { wordsDone, misses } = await t.page.evaluate(() => __typing.game);
      t.expect(wordsDone === 3, `ことばが打ち終わらない: ${wordsDone}`);
      t.expect(misses === 1, `ミスの数が違う: ${misses}`);
      await t.page.evaluate(() => __typing.finish());
      await t.page.locator("#result:not([hidden])").waitFor();
      t.expect(await t.page.textContent("#r-words") === "3", "結果のことばの数が違う");
      // The keyboard shows the keys of this round; the numbers add up over rounds.
      t.expect(await t.page.locator("#r-keyboard .kb-key").count() === 43, "結果にキーボードの図が出ない");
      const kept = await t.page.evaluate(() => JSON.parse(localStorage.getItem("typing-keys-v1")).ja);
      const missed = Object.values(kept).reduce((n, s) => n + s.miss, 0);
      const right = Object.values(kept).reduce((n, s) => n + s.n, 0);
      t.expect(missed === 1 && right > 5, `キーごとの記録が残らない: ${JSON.stringify(kept)}`);
      await t.shot("result");
      // 苦手なキーの練習: with G missed often, words typed with G come up more.
      await t.page.evaluate(() => localStorage.setItem("typing-keys-v1", JSON.stringify({ ja: {
        g: { n: 10, miss: 6, ms: 3000, timed: 10 }, a: { n: 60, miss: 1, ms: 12000, timed: 60 }, k: { n: 30, miss: 0, ms: 6000, timed: 30 },
      } })));
      await t.page.click(".tab[data-lang='ja']");
      await t.page.selectOption("#source", "weak");
      await t.until(() => !document.querySelector("#key-history").hidden);
      t.expect((await t.page.textContent("#h-weak")).startsWith("苦手なキー: G"), `苦手なキーが出ない: ${await t.page.textContent("#h-weak")}`);
      const counts = await t.page.evaluate(() => {
        const list = __typing.wordList();
        const gakkyu = list.filter((w) => w.shown === "学級委員").length;
        const sansuu = list.filter((w) => w.shown === "算数").length;
        return `${gakkyu},${sansuu}`;
      });
      t.expect(counts === "3,1", `G を使うことばが多く出ない（学級委員,算数）: ${counts}`);
      await t.page.click("#key-history summary");
      await t.shot("weak-keys");
      await t.page.selectOption("#source", "builtin");
      // English: capitals and punctuation as shown.
      await t.page.click(".tab[data-lang='en']");
      await t.page.click("#start-btn");
      const text = await t.page.evaluate(() => __typing.game.item.reading);
      await t.page.keyboard.type(text);
      t.expect(await t.page.evaluate(() => __typing.game.wordsDone) === 1, "英語のことばを打ち終わらない");
      await t.page.keyboard.press("Escape");
    },
    async offline(t) {
      await t.page.locator("#start-btn").waitFor();
    },
  },

  calc: {
    async run(t) {
      await t.page.fill("#expr", "1+2*3");
      await t.page.press("#expr", "Enter");
      await t.until(() => document.querySelector("#result").textContent.includes("7"));
      await t.shot("result");
      // The keys for statistics and combinations, and other ways to show the answer.
      const answer = async (src) => {
        await t.page.fill("#expr", src);
        await t.page.press("#expr", "Enter");
        return t.page.textContent("#result");
      };
      await t.page.click("#more-keys summary");
      await t.page.fill("#expr", "");
      for (const key of ["平均", "7", "0", ",", "8", "5", ",", "9", "0"]) await t.page.click(`#more-keys .key:text-is("${key}"), #keys .key:text-is("${key}")`);
      await t.page.click(".key.eq");
      t.expect(await t.page.textContent("#result") === "81.6666666667", `ボタンで入れた平均が違う: ${await t.page.textContent("#result")}`);
      t.expect(await answer("nCr(5,2)") === "10", "nCr が計算できない");
      await t.page.click(".view[data-view='frac']");
      t.expect(await answer("1/3+1/6") === "1/2", `分数で表示されない: ${await t.page.textContent("#result")}`);
      await t.page.click(".view[data-view='factor']");
      t.expect(await answer("360") === "2³ × 3² × 5", "素因数分解が表示されない");
      t.expect(await answer("2.5") === "2.5" && await t.page.textContent("#result-note") === "2以上の整数のときだけ表せます", "素因数分解できないときの説明が出ない");
      await t.page.click(".view[data-view='hex']");
      t.expect(await t.page.textContent("#result") === "2.5", "表し方を変えたとき答えが変わる");
      t.expect(await answer("0b1010+0x1F") === "0x29", `16進数で表示されない: ${await t.page.textContent("#result")}`);
      await t.shot("views");
      await t.page.reload();
      t.expect(await t.page.getAttribute(".view[data-view='hex']", "aria-checked") === "true", "表し方が保存されない");
      t.expect(await t.page.evaluate(() => JSON.parse(localStorage.getItem("calc-tool-v1")).history[0].text) === "0x29", "履歴に表示どおりの答えが残らない");
      // The graph marks where y = x² − 2x − 3 meets the x axis (−1 and 3), its vertex, and the
      // crossings with y = 2sin x; touching a point shows its coordinates.
      await t.page.click("#tab-graph");
      await t.until(() => __calc.points().length > 0);
      const marks = await t.page.evaluate(() => __calc.points().filter((p) => p.of[0] === 0 && p.of.length === 1)
        .map((p) => `${p.kind}(${p.x},${p.y})`).join(" "));
      t.expect(marks === "zero(-1,0) zero(3,0) min(1,-4)", `y₁ の点が違う: ${marks}`);
      const at = await t.page.evaluate(() => [__calc.toPx(3), __calc.toPy(0)]);
      const box = await t.page.locator("#plot").boundingBox();
      await t.page.mouse.move(box.x + at[0], box.y + at[1]);
      await t.until(() => !document.querySelector("#readout").hidden);
      t.expect(await t.page.textContent("#readout") === "y₁ と x軸の交点: (3, 0)", `点の座標が出ない: ${await t.page.textContent("#readout")}`);
      t.expect(await t.page.evaluate(() => __calc.points().some((p) => p.kind === "cross")), "2つのグラフの交点がない");
      await t.shot("graph-points");
      await t.page.uncheck("#points-on");
      await t.until(() => __calc.points().length === 0);
    },
  },

  timer: {
    async run(t) {
      await t.page.click(".tab[data-mode='stopwatch']");
      await t.page.click("#start-btn");
      await t.until(() => document.querySelector("#display").textContent !== "00:00.0");
      await t.page.click("#start-btn");
      const a = await t.page.textContent("#display");
      await t.page.waitForTimeout(400);
      t.expect(a === await t.page.textContent("#display"), "一時停止しても止まらない");
      // A timer that ends at a clock time, with the exam board.
      await t.page.click(".tab[data-mode='timer']");
      const times = await t.page.evaluate(() => {
        const hm = (d) => `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
        const now = new Date();
        const later = new Date(now.getTime() + 3 * 60000);
        return { until: hm(later), now: `${now.getHours()}:${String(now.getMinutes()).padStart(2, "0")}`, wraps: later.getDate() !== now.getDate() };
      });
      if (!times.wraps) {
        await t.page.fill("#until-time", times.until);
        await t.page.click("#until-set");
        t.expect(await t.page.textContent("#phase") === `${times.until.replace(/^0/, "")} までのタイマー`, `時刻までのタイマーにならない: ${await t.page.textContent("#phase")}`);
        await t.page.check("#exam-on");
        t.expect(await t.page.isVisible("#exam-board"), "試験モードの時刻が出ない");
        const endText = times.until.replace(/^0/, "");
        t.expect(await t.page.textContent("#exam-end") === endText, `終了の時刻が違う: ${await t.page.textContent("#exam-end")}`);
        await t.page.click("#start-btn");
        await t.until(() => document.querySelector("#exam-start").textContent !== "--:--");
        t.expect(await t.page.textContent("#exam-start") === times.now || await t.page.textContent("#exam-start") === await t.page.textContent("#exam-now"),
          `開始の時刻が違う: ${await t.page.textContent("#exam-start")}`);
        t.expect(await t.page.textContent("#exam-end") === endText, "スタートしたら終了の時刻が変わった");
        const left = await t.page.evaluate(() => __timer.state.timer.endAt - Date.now());
        t.expect(left > 60000 && left <= 180000, `終わりまでの時間が違う: ${left}`);
        await t.shot("exam");
        // Near the end the color changes: orange within 5 minutes of a long timer, red in the last minute.
        const classes = await t.page.evaluate(() => {
          const { state, tick } = __timer;
          const at = (ms) => {
            state.timer.total = 40 * 60000;
            state.timer.endAt = Date.now() + ms;
            tick();
            return ["warn", "urgent"].filter((c) => document.body.classList.contains(c)).join() || "none";
          };
          return [at(10 * 60000), at(4 * 60000), at(30000)].join("/");
        });
        t.expect(classes === "none/warn/urgent", `残りが少ないときの色が違う: ${classes}`);
        await t.page.click("#start-btn");
        await t.page.click("#reset-btn");
        await t.page.uncheck("#exam-on");
      }
    },
  },

  todo: {
    async run(t) {
      await t.page.fill("#task-title", "読書感想文");
      await t.page.fill("#task-subject", "国語");
      await t.page.click("#task-form button[type='submit']");
      await t.page.reload();
      await t.until(() => document.querySelector("#task-list").textContent.includes("読書感想文"));
      await t.shot("task");
      await t.page.click("#export-btn");
      const [file] = await t.downloads(1);
      t.expectName(file, /^時間割と課題_\d{4}-\d{2}-\d{2}\.json$/);
      t.expect(JSON.parse(file.bytes.toString("utf8")).tasks[0].title === "読書感想文", "バックアップに課題が入っていない");
      // "直す": Enter keeps the change, Esc throws it away, and what is saved keeps its shape.
      await t.page.click(".task-edit");
      await t.page.fill(".edit-title", "読書感想文（原稿用紙2枚）");
      await t.page.fill(".edit-subject", "国語・図書");
      await t.page.fill(".edit-due", "2030-05-20");
      await t.page.press(".edit-title", "Enter");
      await t.until(() => !document.querySelector(".task.editing"));
      const saved = await t.page.evaluate(() => JSON.parse(localStorage.getItem("todo-tool-v1")).tasks[0]);
      t.expect(saved.title === "読書感想文（原稿用紙2枚）" && saved.subject === "国語・図書" && saved.due === "2030-05-20",
        `直した内容が保存されない: ${JSON.stringify(saved)}`);
      t.expect(Object.keys(saved).sort().join() === "created,done,due,id,subject,title", `保存の形が変わった: ${Object.keys(saved)}`);
      t.expect(await t.page.evaluate(() => document.activeElement.classList.contains("task-edit")), "直したあと「直す」ボタンに戻らない");
      await t.page.dblclick(".task-title");
      await t.page.fill(".edit-title", "消える変更");
      await t.page.keyboard.press("Escape");
      await t.until(() => !document.querySelector(".task.editing"));
      t.expect(await t.page.textContent(".task-title") === "読書感想文（原稿用紙2枚）", "Esc で変更が取り消されない");
      await t.page.click(".task-edit");
      await t.page.fill(".edit-title", "");
      await t.page.press(".edit-title", "Enter");
      t.expect(await t.page.isVisible(".task.editing"), "題名を空にして決定できてしまう");
      await t.shot("edit");
      await t.page.click(".task-edit-form .btn:not(.primary)");
      await t.until(() => !document.querySelector(".task.editing"));

      // The delete button is an icon: a click on the picture inside it still counts.
      t.page.once("dialog", (dialog) => dialog.accept());
      await t.page.click(".task-del svg");
      await t.until(() => !document.querySelector("#task-list .task"));
    },
  },

  "char-count": {
    async run(t) {
      await t.page.fill("#text", "　ぼくは、きのう本を読んだ。\nHello world!\n");
      await t.until(() => document.querySelector("#count-main").textContent === "24");
      t.expect(await t.page.textContent("#count-spaces") === "26字", `空白をふくめた字数が違う: ${await t.page.textContent("#count-spaces")}`);
      t.expect(await t.page.textContent("#count-words") === "2語", "英単語の数が違う");
      await t.page.fill("#target-min", "400");
      t.expect(await t.page.textContent("#target-text") === "あと376字で400字です", `目標までの字数が違う: ${await t.page.textContent("#target-text")}`);
      await t.shot("count");
      // 原稿用紙: a "。" that would start a line goes into the last cell of the line before.
      const lines = await t.page.evaluate(() => __charCount.layoutPaper("あ".repeat(20) + "。い", { indent: false }));
      t.expect(lines.length === 2 && lines[0][19] === "あ。" && lines[1][0] === "い", `行の頭の「。」がぶら下がらない: ${JSON.stringify(lines)}`);
      await t.page.fill("#text", "あ".repeat(450));
      await t.page.click(".tab[data-pane='paper']");
      await t.until(() => document.querySelectorAll(".sheet").length === 2);
      t.expect(await t.page.textContent("#paper-info") === "2枚目の3行目まで", `原稿用紙の枚数が違う: ${await t.page.textContent("#paper-info")}`);
      await t.shot("paper");
      await t.page.reload();
      t.expect((await t.page.inputValue("#text")).length === 450, "書いた文章がブラウザに残らない");
    },
  },

  "date-calc": {
    async run(t) {
      await t.page.fill("#after-start", "2026-11-04");
      await t.page.fill("#after-amount", "30");
      await t.until(() => document.querySelector("#after-result").textContent === "2026年12月4日（金）");
      // 5 school days after Friday 2026-11-20 skip the weekend and 勤労感謝の日 (Mon 11-23).
      await t.page.fill("#after-start", "2026-11-20");
      await t.page.fill("#after-amount", "5");
      await t.page.selectOption("#after-unit", "school");
      await t.until(() => document.querySelector("#after-result").textContent === "2026年11月30日（月）");
      t.expect((await t.page.textContent("#after-wareki")).startsWith("令和8年"), "和暦が出ない");
      const holidays = await t.page.evaluate(() => ["2026-09-22", "2025-11-24", "2026-03-20"].map((d) => __dateCalc.holidayName(__dateCalc.parseDate(d))));
      t.expect(holidays.join() === "国民の休日,振替休日,春分の日", `祝日が違う: ${holidays}`);
      await t.page.click(".tab[data-pane='between']");
      await t.page.fill("#between-start", "2026-04-01");
      await t.page.fill("#between-end", "2026-07-20");
      await t.until(() => document.querySelector("#between-result").textContent === "110日");
      await t.shot("between");
      await t.page.click(".tab[data-pane='countdown']");
      await t.page.fill("#event-name", "期末テスト");
      await t.page.fill("#event-date", "2099-07-01");
      await t.page.click("#event-form button[type='submit']");
      await t.page.reload();
      await t.page.click(".tab[data-pane='countdown']");
      await t.until(() => document.querySelector("#event-list").textContent.includes("期末テスト"));
      await t.shot("countdown");
      await t.page.click(".tab[data-pane='calendar']");
      await t.until(() => document.querySelectorAll("#calendar-body td").length >= 28);
      await t.shot("calendar");
    },
  },

  "unit-convert": {
    async run(t) {
      const text = (sel) => t.page.textContent(sel);
      t.expect(await t.page.locator(".tab[data-cat]").count() === 8, "種類のタブが8つない");
      await t.page.click(".tab[data-cat='length']");
      await t.page.selectOption("#from", "km");
      await t.page.selectOption("#to", "m");
      await t.page.fill("#value", "1.5");
      await t.until(() => document.querySelector("#result").textContent.trim() === "1,500");
      t.expect((await text("#formula")).includes("1.5 km = 1,500 m"), `式が違う: ${await text("#formula")}`);
      t.expect((await text("#all li[data-unit='cm']")).includes("150,000"), "一覧に cm がない");
      await t.page.click("#swap");
      await t.until(() => document.querySelector("#from").value === "m" && document.querySelector("#to").value === "km");
      await t.page.fill("#value", "abc");
      await t.until(() => document.querySelector("#result").textContent.includes("数を入れてください"));
      await t.page.click(".tab[data-cat='temperature']");
      await t.page.selectOption("#from", "c");
      await t.page.selectOption("#to", "k");
      await t.page.fill("#value", "-300");
      await t.until(() => document.querySelector("#result").textContent.includes("絶対零度"));
      t.expect(!(await t.page.isVisible("#data-base")), "温度なのにデータ量の切りかえが出ている");
      await t.page.click(".tab[data-cat='data']");
      await t.page.selectOption("#from", "KB");
      await t.page.selectOption("#to", "B");
      await t.page.fill("#value", "1");
      await t.until(() => document.querySelector("#result").textContent.trim() === "1,024");
      await t.page.selectOption("#data-base", "1000");
      await t.until(() => document.querySelector("#result").textContent.trim() === "1,000");
      await t.shot("data");
      // Remembers the last category and units.
      await t.page.reload();
      await t.until(() => document.querySelector(".tab[data-cat='data']")?.getAttribute("aria-selected") === "true");
      t.expect(await t.page.inputValue("#from") === "KB", "開き直すと単位が戻らない");
      t.expect(await t.page.evaluate(() => __unitConvert.formatNumber(1234.5)) === "1,234.5", "テスト用のフックがない");
    },
  },

  "paper-maker": {
    async run(t) {
      await t.page.click(".kind[data-kind='coord']");
      await t.page.check("#name-line");
      await t.page.fill("#title", "一次関数のグラフ");
      await t.shot("coord");
      await t.page.click("#save-btn");
      const [file] = await t.downloads(1);
      t.expectName(file, "一次関数のグラフ_A4.pdf");
      await t.expectPdfPages(file, 1);
      await t.page.fill("#title", "");
      for (const kind of ["grid", "dots", "lines", "english", "kanji", "music"]) {
        await t.page.click(`.kind[data-kind='${kind}']`);
        const count = await t.page.evaluate(() => __paperMaker.buildSheet(__paperMaker.settings).shapes.length);
        t.expect(count > 20, `${kind} の線が少ない: ${count}`);
      }
      await t.page.click(".kind[data-kind='grid']");
      await t.page.selectOption("#size", "1");
      await t.page.uncheck("#name-line");
      await t.page.click("#save-btn");
      const [grid] = await t.downloads(1);
      t.expectName(grid, "方眼_1mm_A4.pdf");
      await t.shot("grid");
    },
  },

  // 校庭の配置図: tents on 全体の配置, a row of cones and an arrow on an event's figure, saved
  // as PNG, PDF and a つづき file that opens again.
  "field-layout": {
    async run(t) {
      const board = t.page.locator("#board");
      const box = await board.boundingBox();
      const at = (x, y) => [(x / 110) * box.width, (y / 70) * box.height];
      const click = async (x, y) => t.page.mouse.click(box.x + at(x, y)[0], box.y + at(x, y)[1]);
      await t.page.click("[data-tool='tent']");
      await click(40, 8);
      await t.page.fill("#label-input", "本部");
      await t.page.locator("#label-input").dispatchEvent("change");
      await t.page.click("#add-figure-btn");
      await t.page.fill("#figure-name", "障害物走");
      await t.page.locator("#figure-name").dispatchEvent("change");
      await t.page.click("[data-tool='cone']");
      await click(40, 30);
      await t.page.fill("input[aria-label='数']", "4");
      await t.page.locator("input[aria-label='数']").dispatchEvent("change");
      await t.page.click("button:has-text('並べる')");
      await t.until(() => __fieldLayout.state.doc.figures[1].items.filter((item) => item.type === "cone").length === 4);
      const xs = await t.page.evaluate(() => __fieldLayout.state.doc.figures[1].items.map((item) => item.x).join());
      t.expect(xs === "40,43,46,49", `コーンの並びが違う: ${xs}`);
      await t.page.click("[data-tool='arrow']");
      await t.drag(board, [at(40, 40), at(70, 40)]);
      const arrow = await t.page.evaluate(() => __fieldLayout.state.doc.figures[1].items.at(-1));
      t.expect(arrow.type === "line" && arrow.x2 === 70, `矢印が引けない: ${JSON.stringify(arrow)}`);
      t.expect(await t.page.locator("#board [data-base]").count() === 1, "全体の配置のテントが重ならない");
      await t.page.keyboard.press("Escape");
      await t.shot("figure");
      await t.page.click("#save-btn");
      await t.page.click("#save-png-btn");
      const [png] = await t.downloads(1);
      t.expectName(png, "障害物走.png");
      t.expect(png.bytes.readUInt32BE(16) === 2400, "画像の幅が違う");
      await t.page.click("#save-btn");
      await t.page.click("#save-all-btn");
      const [pdf] = await t.downloads(1);
      t.expectName(pdf, "校庭の配置図.pdf");
      await t.expectPdfPages(pdf, 2);
      await t.page.click("#more-btn");
      await t.page.click("#save-data-btn");
      const [data] = await t.downloads(1);
      t.expectName(data, /^校庭の配置図_\d{4}-\d{2}-\d{2}\.json$/);
      await t.page.click("#more-btn");
      await t.page.click("#new-doc-btn");
      await t.until(() => __fieldLayout.state.doc.figures.length === 1);
      await t.setFiles("#open-input", { name: "つづき.json", mimeType: "application/json", buffer: data.bytes });
      await t.until(() => __fieldLayout.state.doc.figures.length === 2);
      await t.page.click("#undo-btn");
      await t.until(() => __fieldLayout.state.doc.figures.length === 1);
      await t.page.click("#redo-btn");
      await t.page.reload();
      await t.until(() => __fieldLayout.state.doc.figures[1]?.name === "障害物走");
      await t.page.click("#bw-btn");
      await t.until(() => __fieldLayout.state.doc.bw && document.querySelector("#board g[filter]"));
      await t.shot("bw");
      // 体育館: other parts, a row of chairs counted, the stage and courts drawn.
      await t.page.click("#bw-btn");
      await t.page.click("button[role=radio]:has-text('体育館')");
      await t.until(() => __fieldLayout.state.doc.place === "gym" && document.querySelector("[data-tool='chairs']") && !document.querySelector("[data-tool='tent']"));
      await t.page.click("[data-tool='chairs']");
      const gym = await board.boundingBox();
      await t.page.mouse.click(gym.x + gym.width / 2, gym.y + gym.height * 0.6);
      await t.page.fill("input[aria-label='横に並ぶいすの数']", "12");
      await t.page.locator("input[aria-label='横に並ぶいすの数']").dispatchEvent("change");
      await t.until(() => document.getElementById("chair-total")?.textContent.includes("全部で 60きゃく"));
      t.expect(await t.page.locator("#board text:has-text('ステージ')").count() === 1, "体育館にステージが出ない");
      await t.page.keyboard.press("Escape");
      await t.page.click("[aria-label='ステージの形'] button:has-text('前が丸い')");
      await t.page.click("[aria-label='階段'] button:has-text('まん中')");
      await t.until(() => __fieldLayout.state.doc.stageShape === "round" && __fieldLayout.state.doc.stairs === "center");
      t.expect(!(await t.page.isChecked("text=北の印 >> input")), "体育館なのに北の印が出ている");
      await t.page.click("[aria-label='床の色'] button:has-text('緑シート')");
      await t.until(() => __fieldLayout.state.doc.ground === "sheetGreen" && document.querySelector("select[aria-label='床の線']").disabled);
      await t.shot("gym");
      await t.page.click("#save-btn");
      await t.page.click("#save-all-btn");
      const [gymPdf] = await t.downloads(1);
      t.expectName(gymPdf, "体育館の配置図.pdf");
    },
  },

  // 写真の情報を見る・消す: shows the place a phone photo was taken and saves it without.
  "photo-info": {
    async run(t) {
      await t.setFiles("#file-input", [t.photo("スマホの写真.jpg"), t.png("図.png", 300, 200)]);
      await t.until(() => __photoInfo.state.items.length === 2);
      await t.shot("open");
      const text = await t.page.textContent("#list");
      t.expect(text.includes("位置情報あり") && text.includes("iPhone 15") && text.includes("2026年11月4日"), "撮った場所・機種・日時が出ない");
      t.expect((await t.page.textContent("#summary")).includes("1枚に位置情報"), "位置情報のある枚数が出ない");
      await t.page.click("#save-btn");
      const [zip] = await t.downloads(1);
      t.expectName(zip, "写真_情報なし.zip");
      const names = fixtures.zipNames(zip.bytes).join(",");
      t.expect(names === "スマホの写真_情報なし.jpg,図_情報なし.png", `ZIPの中身が違う: ${names}`);
      await t.page.click(".item:nth-child(2) button");
      await t.page.click("#save-btn");
      const [jpeg] = await t.downloads(1);
      t.expectName(jpeg, "スマホの写真_情報なし.jpg");
      const bytes = Buffer.from(jpeg.bytes);
      t.expect(!bytes.includes("iPhone") && !bytes.includes("2026:11:04"), "保存した写真に情報が残っている");
      t.expect(bytes[0] === 0xff && bytes[1] === 0xd8 && bytes.at(-2) === 0xff && bytes.at(-1) === 0xd9, "保存した写真がJPEGの形になっていない");
    },
  },

  // ファイル名を連番に: names in order, a 名簿, the same name twice, and a hand-made order.
  "file-rename": {
    async run(t) {
      await t.setFiles("#file-input", [t.png("img10.png", 40, 30), t.png("img2.png", 40, 30), t.photo("スマホの写真.jpg")]);
      await t.until(() => __fileRename.state.items.length === 3);
      await t.page.fill("#prefix", "遠足");
      await t.shot("open");
      const names = () => t.page.evaluate(() => __fileRename.state.names.map((n) => n.name).join(","));
      t.expect(await names() === "遠足_1.png,遠足_2.png,遠足_3.jpg", `名前順の連番が違う: ${await names()}`);
      await t.page.selectOption("#digits", "3");
      await t.page.fill("#start", "9");
      await t.page.selectOption("#middle", "list");
      await t.page.fill("#list-text", "青木\n井上\n上田");
      t.expect(await names() === "遠足_009_青木.png,遠足_010_井上.png,遠足_011_上田.jpg", `名簿の名前が違う: ${await names()}`);
      // Without numbers, the same name gets " (2)".
      await t.page.selectOption("#middle", "none");
      await t.page.uncheck("#numbered");
      t.expect(await names() === "遠足.png,遠足 (2).png,遠足.jpg", `同じ名前の区別が違う: ${await names()}`);
      t.expect(await t.page.isVisible("#dup-note"), "同じ名前の知らせが出ない");
      await t.page.check("#numbered");
      await t.page.click("#reverse-btn");
      t.expect(await t.page.evaluate(() => __fileRename.settings.order) === "manual", "逆の順で「手で並べる」にならない");
      await t.page.click("#save-btn");
      const [zip] = await t.downloads(1);
      t.expectName(zip, "遠足.zip");
      const inside = fixtures.zipNames(zip.bytes).join(",");
      t.expect(inside === "遠足_009.jpg,遠足_010.png,遠足_011.png", `ZIPの中身が違う: ${inside}`);
      // Dragging a row puts it in a new place.
      const first = t.page.locator(".item").nth(0);
      const last = t.page.locator(".item").nth(2);
      await first.dragTo(last, { targetPosition: { x: 200, y: 40 } });
      const moved = await t.page.evaluate(() => __fileRename.state.items.map((i) => i.file.name).join(","));
      t.expect(moved === "img10.png,img2.png,スマホの写真.jpg", `ドラッグで並べかえられない: ${moved}`);
    },
    async offline(t) {
      await t.setFiles("#file-input", [t.png("a.png", 20, 20)]);
      await t.until(() => __fileRename.state.items.length === 1);
    },
  },

  // 写真を直す: a photo of a print becomes straight, white and sharp.
  "photo-fix": {
    async run(t) {
      await t.setFiles("#file-input", [t.photo("プリント.jpg", false)]);
      await t.until(() => __photoFix.state.bitmap);
      await t.page.click("#auto-btn");
      await t.page.fill("#brightness", "20");
      await t.page.dispatchEvent("#brightness", "input");
      await t.shot("photo");
      await t.page.click(".tab[data-mode='board']");
      await t.page.click("#corners-btn");
      await t.until(() => __photoFix.state.cornerEdit);
      await t.page.click("#corners-ok");
      await t.until(() => __photoFix.state.settings.corners);
      await t.page.waitForTimeout(100);
      await t.shot("board");
      // The paper fills the picture now, and is white.
      const corner = await t.page.evaluate(() => [...document.getElementById("preview").getContext("2d").getImageData(20, 20, 1, 1).data].slice(0, 3));
      t.expect(corner.every((v) => v > 230), `紙が白くならない: ${corner}`);
      await t.page.click("#save-btn");
      const [file] = await t.downloads(1);
      t.expectName(file, "プリント_補正.jpg");
      t.expect(file.bytes.length > 5000, "保存した写真が空");
    },
  },

  // 写真を並べて1枚に
  "photo-collage": {
    async run(t) {
      await t.setFiles("#file-input", [t.png("前.png", 800, 600), t.png("後.png", 800, 600), t.photo("まとめ.jpg", false)]);
      await t.until(() => __photoCollage.state.photos.length === 3);
      await t.page.fill("#title", "実験の前と後");
      await t.page.check("#labels");
      await t.page.click("#photos li:nth-child(2) [aria-label='前へ']");
      const order = await t.page.evaluate(() => __photoCollage.state.photos.map((p) => p.label).join(","));
      t.expect(order === "後,前,まとめ", `順番が変わらない: ${order}`);
      await t.shot("open");
      await t.page.click("#save-btn");
      const [file] = await t.downloads(1);
      t.expectName(file, "実験の前と後.jpg");
      const size = await t.page.evaluate(() => {
        const p = __photoCollage.plan();
        return `${p.width}x${p.height}`;
      });
      t.expect(size === "1920x1080", `できあがりの大きさが違う: ${size}`);
    },
  },

  // スクショをつなげる: 4 screenshots of one long page, scrolled by different amounts, with the
  // browser's bar on top and the shelf at the bottom of each. The overlaps and the bars that
  // repeat are found, so the joined picture is exactly as long as the page plus the two bars.
  "screenshot-stitch": {
    async run(t) {
      await t.page.evaluate(async () => {
        const width = 1366, bar = 80, shelf = 48, view = 640, total = 2200;
        const page = Object.assign(document.createElement("canvas"), { width, height: total });
        const ctx = page.getContext("2d");
        ctx.fillStyle = "#fff";
        ctx.fillRect(0, 0, width, total);
        ctx.fillStyle = "#222";
        ctx.font = "22px sans-serif";
        for (let i = 0; i < 60; i++) ctx.fillText(`${i + 1}行目: スクロールして撮ったスクショ ${"あいう".repeat(i % 4)}`, 40 + (i % 3) * 10, 40 + i * 36);
        const files = [];
        for (const [n, top] of [0, 500, 1000, 1400].entries()) {
          const shot = Object.assign(document.createElement("canvas"), { width, height: bar + view + shelf });
          const c = shot.getContext("2d");
          c.fillStyle = "#dee2e6";
          c.fillRect(0, 0, width, bar);
          c.fillStyle = "#333";
          c.font = "16px sans-serif";
          c.fillText("タブ1   タブ2   https://example.com/", 20, 45);
          c.drawImage(page, 0, top, width, view, 0, bar, width, view);
          c.fillStyle = "#adb5bd";
          c.fillRect(width - 12, bar + (top / total) * view, 10, 120); // the scrollbar moves
          c.fillStyle = "#343a40";
          c.fillRect(0, bar + view, width, shelf);
          const blob = await new Promise((resolve) => shot.toBlob(resolve, "image/png"));
          files.push(new File([blob], `スクリーンショット 2026-11-19 10.30.${10 + n}.png`, { type: "image/png" }));
        }
        await __screenshotStitch.addFiles(files.reverse()); // put back in order by their names
      });
      const result = await t.page.evaluate(() => ({
        length: __screenshotStitch.layout().length,
        seams: [...__screenshotStitch.state.seams.values()].map((seam) => seam.auto).join(","),
        first: __screenshotStitch.state.shots[0].name,
      }));
      t.expect(result.first.endsWith("10.30.10.png"), `撮った順に並ばない: ${result.first}`);
      t.expect(result.seams === "140,140,240", `重なりが違う: ${result.seams}`);
      t.expect(result.length === 2168, `つなげた長さが違う: ${result.length}`);
      await t.shot("open");
      await t.page.click(".seam .btn");
      await t.page.click("[data-nudge='-1']");
      const moved = await t.page.evaluate(() => __screenshotStitch.layout().length);
      t.expect(moved === result.length - 1, `つなぎ目を手で動かせない: ${moved}`);
      await t.page.click("#seam-auto");
      await t.page.click("#save-btn");
      const [png] = await t.downloads(1);
      t.expectName(png, "スクリーンショット 2026-11-19 10.30.10_つなげた.png");
      t.expect(png.bytes.readUInt32BE(20) === 2168, `保存した画像の高さが違う: ${png.bytes.readUInt32BE(20)}`);
      await t.page.selectOption("#format", "pdf-a4");
      await t.page.click("#save-btn");
      const [pdf] = await t.downloads(1, 60000);
      t.expectName(pdf, "スクリーンショット 2026-11-19 10.30.10_つなげた.pdf");
      await t.expectPdfPages(pdf, 2);
    },
  },

  // 大きく分けて印刷: a picture across 3 A4 sheets, and as many rows as its shape needs.
  "poster-print": {
    async run(t) {
      await t.setFiles("#file-input", [t.png("地図.png", 1600, 1200)]);
      await t.until(() => __posterPrint.state.bitmap);
      await t.page.fill("#across", "3");
      await t.page.dispatchEvent("#across", "input");
      await t.shot("open");
      const layout = await t.page.evaluate(() => {
        const p = __posterPrint.plan();
        return { sheets: p.across * p.down, text: document.getElementById("summary").textContent };
      });
      t.expect(layout.text.includes(`${layout.sheets}枚`), `枚数の表示が違う: ${layout.text}`);
      await t.page.click("#save-btn");
      const [file] = await t.downloads(1, 60000);
      t.expectName(file, `地図_A4${layout.sheets}枚.pdf`);
      await t.expectPdfPages(file, layout.sheets);
    },
  },

  // 人の背景を消す: the person stays, the background turns see-through.
  "bg-remove": {
    touch: true,
    async run(t) {
      await t.until(() => document.getElementById("ai-status").textContent === "", 60000);
      await t.setFiles("#file-input", [t.person("人.jpg")]);
      await t.until(() => __bgRemove.state.source, 60000);
      await t.shot("open");
      const alpha = await t.page.evaluate(() => {
        const ctx = __bgRemove.compose().getContext("2d");
        return [ctx.getImageData(128, 60, 1, 1).data[3], ctx.getImageData(5, 5, 1, 1).data[3]];
      });
      t.expect(alpha[0] > 200 && alpha[1] < 40, `人が残らないか、背景が消えない: ${alpha}`);
      await t.page.click("[data-brush='erase']");
      // 「ペンだけで書く」: once a pen has painted, a finger no longer paints.
      const preview = t.page.locator("#preview");
      await t.penDrag(preview, [[100, 100], [140, 140]]);
      t.expect(await t.page.isEnabled("#clear-edits"), "消すペンで直せない（ペン）");
      t.expect(await t.page.getAttribute(".pen-only-btn", "aria-pressed") === "true", "ペンで「ペンだけ」がオンにならない");
      await t.page.click("#clear-edits");
      await inputSettled(t, 700);
      await t.fingerDrag(preview, [[100, 100], [120, 130], [140, 160]]);
      await inputSettled(t, 0);
      t.expect(await t.page.isDisabled("#clear-edits"), "「ペンだけ」なのに指でぬれた");
      await t.page.click(".pen-only-btn");
      await t.drag(preview, [[100, 100], [140, 140]]);
      t.expect(await t.page.isEnabled("#clear-edits"), "消すペンで直せない");
      await t.page.click("#save-btn");
      const [file] = await t.downloads(1);
      t.expectName(file, "人_背景なし.png");
      await t.page.click("[data-background='color']");
      await t.page.click("#save-btn");
      const [jpeg] = await t.downloads(1);
      t.expectName(jpeg, "人_背景.jpg");
    },
    async offline(t) {
      await t.until(() => document.getElementById("ai-status").textContent === "", 60000);
    },
  },

  // 写真をつなげてGIF
  "gif-maker": {
    async run(t) {
      await t.setFiles("#file-input", [t.png("3.png", 320, 240), t.png("1.png", 400, 300), t.png("2.png", 640, 480)]);
      await t.until(() => __gifMaker.state.frames.length === 3);
      await t.page.check("#bounce");
      await t.shot("open");
      await t.page.click("#save-btn");
      const [file] = await t.downloads(1, 60000);
      t.expectName(file, "GIFアニメ.gif");
      const bytes = Buffer.from(file.bytes);
      t.expect(bytes.subarray(0, 6).toString("latin1") === "GIF89a" && bytes.at(-1) === 0x3b, "GIFの形になっていない");
      const frames = bytes.toString("latin1").split("\x21\xf9\x04").length - 1;
      t.expect(frames === 4, `行ったり来たりのコマ数が違う: ${frames}`);
      // The GIF opens in the browser, at the size chosen.
      const size = await t.page.evaluate(async (data) => {
        const bitmap = await createImageBitmap(new Blob([new Uint8Array(data)], { type: "image/gif" }));
        return `${bitmap.width}x${bitmap.height}`;
      }, [...bytes]);
      // Files are put in name order, so 1.png (400x300) comes first and sets the size.
      t.expect(size === "400x300", `GIFの大きさが違う: ${size}`);
    },
  },

  // 動画から写真: steps a 10-frame clip one frame at a time, takes a photo, takes 5 more in one go
  // and saves them as a ZIP.
  "video-frame": {
    async run(t) {
      await t.setFiles("#file-input", [t.video("運動会.webm")]);
      await t.until(() => !document.getElementById("work").hidden && document.getElementById("status").hidden, 30000);
      const fps = await t.page.evaluate(() => __videoFrame.state.fps);
      t.expect(Math.abs(fps - 10) < 0.5, `1秒のコマ数が違う: ${fps}`);
      await t.page.click("#next-frame");
      await t.page.keyboard.press("ArrowRight");
      await t.until(() => document.getElementById("time").textContent.startsWith("0:00.20"));
      await t.page.click("#shot-btn");
      await t.until(() => __videoFrame.state.shots.length === 1);
      const first = await t.page.evaluate(() => __videoFrame.state.shots[0].frame);
      t.expect(first === 2, `1コマずつ進めた場面が違う: ${first}`);
      // ブレの少ないコマ looks at the frames nearby and picks one of them.
      await t.page.check("#sharp");
      await t.page.click("#shot-btn");
      await t.until(() => __videoFrame.state.shots.length === 2, 30000);
      const sharp = await t.page.evaluate(() => __videoFrame.state.shots[1].frame);
      t.expect(sharp >= 0 && sharp <= 7, `ブレの少ないコマが近くのコマでない: ${sharp}`);
      await t.page.uncheck("#sharp");
      await t.page.click("[data-mode='count']");
      await t.page.fill("#count", "5");
      await t.page.dispatchEvent("#count", "change");
      t.expect((await t.page.textContent("#batch-info")).startsWith("5枚"), "まとめて切り出す枚数の表示が違う");
      await t.page.click("#batch-btn");
      await t.until(() => __videoFrame.state.shots.length === 7 && !__videoFrame.state.busy, 30000);
      await t.shot("open");
      await t.page.click("#save-btn");
      const [zip] = await t.downloads(1, 30000);
      t.expectName(zip, "運動会_写真.zip");
      const names = fixtures.zipNames(zip.bytes);
      t.expect(names.length === 7 && names.includes("運動会_0分00秒20.jpg") && names.includes("運動会_0分00秒00.jpg"), `ZIPの中身が違う: ${names.join(", ")}`);
      // One photo alone, as PNG.
      await t.page.click("[data-format='png']");
      await t.page.locator(".shot .btn.icon[title='この写真だけ保存']").first().click();
      const [png] = await t.downloads(1, 30000);
      t.expectName(png, "運動会_0分00秒20.png");
      t.expect(Buffer.from(png.bytes).subarray(1, 4).toString("latin1") === "PNG", "PNGになっていない");
    },
    async offline(t) {
      await t.setFiles("#file-input", [t.video("運動会.webm")]);
      await t.until(() => !document.getElementById("work").hidden && document.getElementById("status").hidden, 30000);
      await t.page.click("#shot-btn");
      await t.until(() => __videoFrame.state.shots.length === 1);
    },
  },

  // The starting point for new tools (not on the top page). Checked so it keeps working
  // かおトリ: the face models need a real photo to find a face, so the test draws a face box by
  // hand (as a user does for a missed face), saves it, and groups it with the face-recognition model.
  kaotori: {
    async run(t) {
      await t.until(() => __kaotori.ai.ready, 60000);
      // ぼかし: Safari (iPad) ignores ctx.filter, so blur.js blurs by hand there. The hand-made
      // blur has to blur, and look like Chrome's filter.
      const blur = await t.page.evaluate(() => {
        const W = 120;
        const src = document.createElement("canvas");
        src.width = src.height = W;
        const g = src.getContext("2d");
        for (let i = 0; i < W; i += 6) {
          g.fillStyle = i % 12 ? "#000" : "#fff";
          g.fillRect(i, 0, 6, W);
        }
        const run = (byHand) => {
          SiteBlur.forceFallback = byHand;
          const c = document.createElement("canvas");
          c.width = c.height = W;
          const x = c.getContext("2d", { willReadFrequently: true });
          x.drawImage(src, 0, 0);
          SiteBlur.drawBlurred(x, c, 8);
          return x.getImageData(30, 60, 60, 1).data;
        };
        const filter = run(false);
        const byHand = run(true);
        SiteBlur.forceFallback = false;
        let diff = 0;
        let spread = 0;
        for (let i = 0; i < byHand.length; i += 4) {
          diff = Math.max(diff, Math.abs(filter[i] - byHand[i]));
          spread = Math.max(spread, Math.abs(byHand[i] - 128));
        }
        return { diff, spread };
      });
      t.expect(blur.spread < 30 && blur.diff < 12, `iPad向けのぼかしが効いていない: ${JSON.stringify(blur)}`);
      await t.setFiles("#fileInput", [t.png("集合写真.png", 640, 480)]);
      await t.until(() => __kaotori.state.photos.length === 1 && document.getElementById("busy").hidden, 60000);
      await t.page.locator("#photoView").waitFor();
      await t.shot("open");
      await t.drag(t.page.locator("#photoCanvas"), [[150, 100], [200, 150], [260, 210]]);
      await t.until(() => __kaotori.state.photos[0].faces.length === 1);
      await t.page.click("#saveZipBtn");
      const [zip] = await t.downloads(1, 60000);
      t.expect(/^かおトリ_\d{8}_\d{4}\.zip$/.test(zip.name), `ZIPの名前が違う: ${zip.name}`);
      const names = fixtures.zipNames(zip.bytes);
      t.expect(names.length === 1 && /\.jpg$/.test(names[0]), `ZIPの中身が違う: ${names.join(", ")}`);
      // iPhone photos go through the site's shared HEIC converter.
      await t.setFiles("#fileInput", [t.heic("iPhone.heic")]);
      await t.until(() => __kaotori.state.photos.length === 2 && document.getElementById("busy").hidden, 60000);
      t.expect(await t.page.evaluate(() => __kaotori.state.photos[1].converted && !__kaotori.state.photos[1].error), "HEICを読み込めない");
      // 人ごとに分ける loads face-api.js and its model only when it is used.
      await t.page.click(".tab[data-tab='people']");
      await t.page.click("#peopleRun");
      await t.until(() => window.KAO_PEOPLE._groups().length === 1, 60000);
      // Faces move to another person with a mouse, and with a finger after a long press.
      // (A person left with no faces is dropped from the list.)
      const people = () => t.page.evaluate(() => KAO_PEOPLE._groups().map((g) => `${g.id}:${g.faces.length}`).join(","));
      const before = await people();
      // On a short screen (iPad) the face can sit under the drop areas fixed at the bottom,
      // so scroll it into the open first, as a person would.
      await t.page.locator(".pface").evaluate((el) => el.scrollIntoView({ block: "center" }));
      const from = await t.page.locator(".pface").boundingBox();
      const to = await t.page.locator(".pdock .newzone:not(.exclude)").boundingBox();
      await t.page.mouse.move(from.x + 30, from.y + 30);
      await t.page.mouse.down();
      await t.page.mouse.move(to.x + 40, to.y + 20, { steps: 8 });
      await t.page.mouse.up();
      const moved = await people();
      t.expect(/^\d+:1$/.test(moved) && moved !== before, `マウスで顔を新しい人へ動かせない: ${before} → ${moved}`);
      await t.touchDrag(t.page.locator(".pface"), t.page.locator(".pdock .exclude"));
      t.expect(!(await people()).includes(":1"), `指で顔を「使わない」へ動かせない: ${await people()}`);
      t.expect(await t.page.evaluate(() => !__kaotori.state.photos[0].faces[0].include), "「使わない」にした顔が使われたまま");
    },
    async offline(t) {
      await t.until(() => __kaotori.ai.ready, 60000);
      await t.setFiles("#fileInput", [t.png("写真.png", 320, 240)]);
      await t.until(() => __kaotori.state.photos.length === 1 && document.getElementById("busy").hidden, 60000);
    },
  },

  // かおかくし: finds faces in a short clip (there are none in it) and writes the video again.
  kaokakushi: {
    async run(t) {
      await t.until(() => __kaokakushi.ai.ready, 60000);
      await t.setFiles("#fileInput", [t.video("運動会.webm")]);
      await t.until(() => __kaokakushi.state.info && !document.getElementById("scanBtn").disabled, 30000);
      await t.shot("open");
      await t.page.click("#scanBtn");
      await t.until(() => __kaokakushi.state.analyzed, 60000);
      await t.page.click("#exportBtn");
      const [file] = await t.downloads(1, 120000);
      t.expect(/^運動会_かおかくし_\d{8}_\d{4}\.(mp4|webm)$/.test(file.name), `動画の名前が違う: ${file.name}`);
      t.expect(file.bytes.length > 1000, "書き出した動画が空");
    },
    async offline(t) {
      await t.until(() => __kaokakushi.ai.ready, 60000);
      await t.setFiles("#fileInput", [t.video("運動会.webm")]);
      await t.until(() => __kaokakushi.state.info && !document.getElementById("scanBtn").disabled, 30000);
    },
  },

  // as the shared files change.
  _template: {
    portal: false,
    async run(t) {
      await t.setFiles("#file-input", [t.png("画面.png", 100, 80)]);
      await t.until(() => !document.querySelector("#save-btn").disabled);
      await t.page.click("#save-btn");
      const [file] = await t.downloads(1);
      t.expectName(file, "結果.txt");
    },
  },
};

// 席替え with conditions: the conditions hold every time, seats can be swapped and taken out of
// use, and the chart turns around for the teacher's desk. 班分け keeps the pair apart too.
// くじ引き・班分け with class lists: 班分け, 席替え (seatChange), a second list kept apart from the
// first, and the class lists of the former 名前ルーレット・班分け brought over through its old URL.
async function classLists(t) {
  const people = ["青木", "井上", "上田", "江藤", "大野", "加藤", "木村"];
  await t.page.fill("#items", people.join("\n"));
  await t.page.click(".tab[data-mode='groups']");
  await t.until(() => document.querySelector("#count").textContent === "7人");
  t.expect(await t.page.isHidden("#quick") && await t.page.isVisible("#conditions"), "班分けで、かんたんに入れるが隠れず条件が出ない");
  await t.page.fill("#group-n", "3");
  await t.page.click("#group-btn");
  const sizes = await t.page.$$eval(".group-card ul", (uls) => uls.map((u) => u.children.length).join());
  t.expect(sizes === "3,2,2", `班の人数が違う: ${sizes}`);
  await t.shot("groups");
  await seatChange(t);
  // A second list has its own names; the first one keeps its names and seats.
  t.page.once("dialog", (d) => d.accept("2組"));
  await t.page.click("#list-add");
  await t.until(() => __lottery.shelf.lists.length === 2 && document.querySelector("#items").value === "");
  await t.page.fill("#items", "佐藤\n鈴木");
  await t.page.selectOption("#list-select", "0");
  t.expect((await t.page.inputValue("#items")).split("\n").length === 7, "前のリストに戻ると名前が消えている");
  await t.page.reload();
  const kept = await t.page.evaluate(() => ({ titles: __lottery.shelf.lists.map((l) => l.title).join(), seated: __lottery.shelf.lists[0].seats.plan.filter(Boolean).length, second: __lottery.shelf.lists[1].items }));
  t.expect(kept.titles === "リスト1,2組" && kept.seated === 7 && kept.second === "佐藤\n鈴木", `リストや席が保存されていない: ${JSON.stringify(kept)}`);
  // 名前ルーレット・班分け's saved class lists (even from before 席替え existed) come over the first
  // time, and its old URL opens 班分け with the first class list.
  await t.page.evaluate(() => {
    localStorage.removeItem("lottery-lists-v1");
    localStorage.setItem("lottery-v1", JSON.stringify({ items: "", mode: "wheel" }));
    localStorage.setItem("class-picker-v1", JSON.stringify({ lists: [{ title: "1組", names: "青木\n井上", picked: ["青木"] }, { title: "2組", names: "佐藤", picked: [] }], current: 0, noRepeat: true }));
  });
  await t.page.goto(new URL("../class-picker/", t.page.url()).href);
  await t.until(() => location.pathname.endsWith("/lottery/") && window.__lottery);
  const moved = await t.page.evaluate(() => ({ titles: __lottery.shelf.lists.map((l) => l.title).join(), current: __lottery.shelf.current, mode: __lottery.store.mode, items: __lottery.items().join(), picked: __lottery.store.picked.join(), seats: __lottery.shelf.lists[0].seats }));
  t.expect(moved.titles === "1組,2組" && moved.current === 0 && moved.mode === "groups" && moved.items === "青木,井上" && moved.picked === "青木", `前の名簿を引きつげない: ${JSON.stringify(moved)}`);
  t.expect(moved.seats.cols === 6 && moved.seats.rows === 6 && !moved.seats.plan.length, "前の名簿の教室が初めの形にならない");
  t.expect(await t.page.evaluate(() => !!localStorage.getItem("lottery-lists-v1")), "引きついだリストが保存されていない");
}

async function seatChange(t) {
  await t.page.click("#conditions summary");
  await t.page.fill("#front-names", "青木\n大野");
  await t.page.fill("#apart-pairs", "井上 上田\n加藤、木村");
  await t.page.click(".tab[data-mode='seats']");
  await t.page.fill("#seat-cols", "4");
  await t.page.dispatchEvent("#seat-cols", "change");
  await t.page.fill("#seat-rows", "2");
  await t.page.dispatchEvent("#seat-rows", "change");
  await t.page.fill("#seat-front", "1");
  await t.page.dispatchEvent("#seat-front", "change");
  await t.page.click("#seat-unused");
  await t.page.click(".seat[data-seat='7']");
  await t.page.click("#seat-unused");
  await t.page.click("#seat-btn");
  const plan = await t.page.evaluate(() => __lottery.shelf.lists[__lottery.shelf.current].seats.plan);
  t.expect(plan.filter(Boolean).length === 7 && !plan[7], `7人が使える席に座っていない: ${plan}`);
  const checks = await t.page.evaluate(async () => {
    const { arrangeSeats, splitGroups, seatProblems } = await import("./seats.js");
    const names = __lottery.items;
    const options = { cols: 4, rows: 2, frontRows: 1, unused: [7], front: ["青木", "大野"], apart: [["井上", "上田"], ["加藤", "木村"]] };
    let seatFails = 0;
    let groupFails = 0;
    for (let k = 0; k < 200; k++) {
      const { plan, ok } = arrangeSeats(names(), options);
      const p = seatProblems(plan, options);
      if (!ok || p.apart.length || p.front.length || plan.filter(Boolean).length !== 7) seatFails++;
      if (splitGroups(names(), "count", 3, options.apart).broken.length) groupFails++;
    }
    // Five people for four front seats cannot all sit in front: the best plan is returned and says so.
    const tight = arrangeSeats(names(), { ...options, front: ["青木", "大野", "江藤", "加藤", "木村"] }, 50);
    const full = arrangeSeats([...names(), "追加1", "追加2"], options);
    return { seatFails, groupFails, tight: tight.ok === false && tight.problems.front.length === 1, full };
  });
  t.expect(checks.seatFails === 0, `条件を満たさない席替えがあった: ${checks.seatFails}/200回`);
  t.expect(checks.groupFails === 0, `離したい2人が同じ班になった: ${checks.groupFails}/200回`);
  t.expect(checks.tight, "満たせない条件のとき、いちばん近い並びと守れなかった条件が返らない");
  t.expect(checks.full === null, "席より人が多いのに席替えできてしまう");
  // Swapping two seats.
  const [a, b] = [plan[0], plan[5]];
  await t.page.click(".seat[data-seat='0']");
  await t.page.click(".seat[data-seat='5']");
  const swapped = await t.page.evaluate(() => __lottery.shelf.lists[__lottery.shelf.current].seats.plan);
  t.expect(swapped[0] === b && swapped[5] === a, "席を入れかえられない");
  await t.page.selectOption("#seat-view", "teacher");
  const first = await t.page.$eval("#seat-grid .seat", (el) => el.dataset.seat);
  t.expect(first === "7", `教卓から見た向きで、いちばん後ろの右が最初にならない: ${first}`);
  t.expect(!(await t.page.isDisabled("#seat-print")), "席を決めたのに印刷できない");
  await t.shot("seats");
  await t.page.selectOption("#seat-view", "students");
}

// Question scores count up 問1, 問2, …, their sum goes into the score, and the CSV gets a
// column for each question. Another student starts again at 問1.
async function questionScores(t, ink) {
  const editor = t.page.locator("input.inline-edit");
  await t.page.evaluate(() => __pdfGrade.setTool("qscore"));
  for (const [y, points] of [[200, "3"], [260, "4.5"]]) {
    await ink.click({ position: { x: 100, y } });
    await editor.fill(points);
    await editor.press("Enter");
  }
  const score = () => __pdfGrade.state.items.find((i) => i.type === "score")?.value;
  await t.until(() => __pdfGrade.state.items.find((i) => i.type === "score")?.value === "7.5");
  const qs = await t.page.evaluate(() => __pdfGrade.state.items.filter((i) => i.type === "qscore").map((i) => i.q).join(","));
  t.expect(qs === "1,2", `設問の番号が進まない: ${qs}`);
  await t.page.evaluate(() => __pdfGrade.undo());
  t.expect(await t.page.evaluate(score) === "3", "元に戻したとき、合計が設問の点に合わない");
  await t.page.evaluate(() => __pdfGrade.redo());
  t.expect(await t.page.evaluate(score) === "7.5", "やり直したとき、合計が設問の点に合わない");
  const other = t.page.locator(".page .ink").nth(2); // 生徒B's page
  await other.scrollIntoViewIfNeeded();
  await other.click({ position: { x: 100, y: 200 } });
  await editor.fill("2");
  await editor.press("Enter");
  const csv = await t.page.evaluate(() => {
    const q = __pdfGrade.state.items.filter((i) => i.type === "qscore").map((i) => i.q);
    return { q, text: new TextDecoder().decode(__pdfGrade.scoreCsv(["生徒A", "生徒B"])).replace(/^\uFEFF/, "") };
  });
  t.expect(csv.q.join(",") === "1,2,1", `次の人の設問が問1から始まらない: ${csv.q}`);
  const want = "ファイル名,問1,問2,合計,満点,書き込み数\r\n生徒A,3,4.5,7.5,";
  t.expect(csv.text.startsWith(want), `点数一覧の列が違う: ${csv.text}`);
  t.expect(csv.text.includes("\r\n生徒B,2,,2,"), `次の人の点数一覧が違う: ${csv.text}`);
}

// Hiding names shows numbers instead; boxing a question on one page then shows only that box
// of that page for everyone, where marking still works, until 全体に戻す.
async function gradeByQuestion(t, ink) {
  await t.page.click("#more-btn"); // 名前を隠す is in the 「その他」 menu
  await t.page.click("#anon-btn");
  const shown = await t.page.evaluate(() => ({
    titles: [...document.querySelectorAll(".doc-title")].map((e) => e.textContent).join(","),
    rows: [...document.querySelectorAll(".file-name")].map((e) => e.textContent).join(","),
    labels: [...document.querySelectorAll(".page-num")].map((e) => e.textContent).join(","),
  }));
  t.expect(shown.titles === "1番,2番" && shown.rows === "1番,2番", `名前が番号にならない: ${JSON.stringify(shown)}`);
  t.expect(!shown.labels.includes("生徒"), `ページの下に名前が残っている: ${shown.labels}`);

  await t.page.evaluate(() => __pdfGrade.setTool("stamp"));
  await ink.scrollIntoViewIfNeeded();
  // On a short screen (Chromebook, iPad) the click before this can leave the top of the page
  // under the toolbar; start from the top so the drag lands on the page.
  await t.page.$eval("#viewer", (el) => (el.scrollTop = 0));
  await t.page.click("#focus-btn");
  await t.drag(ink, [[40, 40], [200, 90], [320, 130]]);
  const focus = await t.page.evaluate(() => {
    const { state } = __pdfGrade;
    const pages = [...state.pages.values()];
    return {
      focus: state.focus,
      tool: state.tool,
      hidden: pages.filter((v) => v.el.style.display === "none").length,
      clipped: pages.filter((v) => v.el.style.clipPath.startsWith("inset(")).length,
    };
  });
  t.expect(focus.focus?.num === 1 && focus.focus.w > 100 && focus.focus.h > 30, `囲んだ場所が決まらない: ${JSON.stringify(focus.focus)}`);
  t.expect(focus.tool === "stamp", `囲んだあと前の道具に戻らない: ${focus.tool}`);
  t.expect(focus.hidden === 1 && focus.clipped === 2, `全員の1ページ目の同じ場所だけにならない: ${JSON.stringify(focus)}`);
  await t.shot("by-question");

  // Marking 2番's answer in the box, after moving on with 次の人.
  await t.page.click("#next-btn");
  const other = t.page.locator(".page .ink").nth(2);
  const before = await t.page.evaluate(() => __pdfGrade.state.items.length);
  const box = await other.boundingBox();
  const f = focus.focus;
  const scale = await t.page.evaluate(() => __pdfGrade.state.scale);
  await t.page.mouse.click(box.x + (f.x + f.w / 2) * scale, box.y + (f.y + f.h / 2) * scale);
  const placed = await t.page.evaluate(() => {
    const { state } = __pdfGrade;
    const item = state.items.at(-1);
    return { count: state.items.length, file: state.pages.get(item.page).file.name, type: item.type };
  });
  t.expect(placed.count === before + 1 && placed.file === "生徒B.pdf" && placed.type === "stamp", `囲んだ場所に記号を押せない: ${JSON.stringify(placed)}`);

  await t.page.click("#focus-btn");
  const back = await t.page.evaluate(() => [...__pdfGrade.state.pages.values()].every((v) => !v.el.style.display && !v.el.style.clipPath));
  t.expect(back && !(await t.page.evaluate(() => __pdfGrade.state.focus)), "全体に戻すでPDF全体の表示に戻らない");
}

// A comment added to the bank is kept, and picking it places it with one click.
async function commentBank(t, ink) {
  await t.page.click("#comment-btn");
  await t.page.fill("#comment-input", "式を書こう");
  await t.page.press("#comment-input", "Enter");
  await t.page.click(".comment-choice:text('式を書こう')");
  await ink.click({ position: { x: 200, y: 320 } });
  await t.until(() => __pdfGrade.state.items.some((i) => i.type === "text" && i.text === "式を書こう"));
  const saved = await t.page.evaluate(() => JSON.parse(localStorage.getItem("pdf-grade-comments-v1")));
  t.expect(saved.at(-1) === "式を書こう" && saved.includes("よくできました"), `コメント集が保存されない: ${saved}`);
  await t.shot("marked");
}

// Empties page 1's text and reads it back from the page image.
function ocrFirstPage(t) {
  return t.page.evaluate(async () => {
    const view = __pdfExtract.state.pages[0];
    view.textarea.value = "";
    await __pdfExtract.ocrPages([view]);
    return /Smoke|test/i.test(view.textarea.value);
  });
}

// Opens a photo of a printed page, which is read right away, saves it as a searchable PDF and
// opens that again: now the page has text of its own.
async function searchablePdf(t) {
  await t.page.evaluate(async () => {
    const c = document.createElement("canvas");
    [c.width, c.height] = [1600, 1200];
    const ctx = c.getContext("2d");
    ctx.fillStyle = "#fff";
    ctx.fillRect(0, 0, c.width, c.height);
    ctx.fillStyle = "#000";
    ctx.font = "64px sans-serif";
    ctx.fillText("Smoke test photo", 120, 240);
    const blob = await new Promise((resolve) => c.toBlob(resolve));
    __pdfExtract.openFiles([new File([blob], "プリント.png", { type: "image/png" })]);
  });
  await t.until(() => /Smoke|photo/i.test(__pdfExtract.allText()) && !__pdfExtract.state.busy, 120000);
  await t.page.click("#save-pdf");
  const [file] = await t.downloads(1);
  t.expectName(file, "プリント_OCR.pdf");
  await t.setFiles("#file-input", [{ name: file.name, mimeType: "application/pdf", buffer: file.bytes }]);
  await t.until(() => __pdfExtract.state.name === "プリント_OCR.pdf" && !__pdfExtract.state.busy);
  t.expect(await t.page.evaluate(() => __pdfExtract.state.pages[0].hadText && /Smoke|photo/i.test(__pdfExtract.allText())), "検索できるPDFに文字が入っていない");
}

/* ---------- test harness ---------- */

// Tesseract prints its own notes through console.error while OCR runs; they are not problems.
// Tesseract's notes, and a password the test chose not to give (the tools log every failed open).
const HARMLESS_CONSOLE = [/^Warning: Parameter not found/, /^Estimating resolution as/, /^PasswordException: password not given/,
  // MediaPipe (かおトリ・かおかくし) writes its start-up notes to stderr, which shows as console.error.
  /^INFO: Created TensorFlow Lite XNNPACK delegate/];

class ToolTest {
  constructor(name, page, server) {
    this.name = name;
    this.page = page;
    this.server = server;
    this.problems = [];
    page.on("pageerror", (err) => this.problems.push(`ページの例外: ${err.message}`));
    page.on("console", (msg) => {
      if (msg.type() !== "error" || HARMLESS_CONSOLE.some((re) => re.test(msg.text()))) return;
      this.problems.push(`コンソールのエラー: ${msg.text()}`);
    });
    page.on("requestfailed", (req) => this.problems.push(`読み込み失敗: ${req.url()} (${req.failure()?.errorText})`));
    page.on("response", (res) => {
      if (res.status() >= 400) this.problems.push(`読み込み失敗: ${res.url()} (${res.status()})`);
    });
  }

  expect(ok, message) {
    if (!ok) throw new Error(message);
  }

  expectName(file, expected) {
    const ok = expected instanceof RegExp ? expected.test(file.name) : file.name === expected;
    this.expect(ok, `保存したファイル名が違う: ${file.name}（期待: ${expected}）`);
  }

  async expectPdfPages(file, count) {
    const doc = await fixtures.PDFLib.PDFDocument.load(file.bytes);
    this.expect(doc.getPageCount() === count, `PDFのページ数が${doc.getPageCount()}（期待: ${count}）`);
    return doc;
  }

  pdf(name, pages, opts) {
    return { name, mimeType: "application/pdf", buffer: fixtures.pdf(pages, opts) };
  }

  // A 2-page PDF that needs the password "1234" to open.
  locked(name) {
    return { name, mimeType: "application/pdf", buffer: fs.readFileSync(path.join(__dirname, "fixtures", "locked-1234.pdf")) };
  }

  // A 400x300 iPhone-style photo (HEIC).
  heic(name) {
    return { name, mimeType: "image/heic", buffer: fs.readFileSync(path.join(__dirname, "fixtures", "photo.heic")) };
  }

  // A 1-second 160x120 VP9 video with sound (no faces in it).
  video(name) {
    return { name, mimeType: "video/webm", buffer: fs.readFileSync(path.join(__dirname, "fixtures", "clip.webm")) };
  }

  async enterPassword(password) {
    const dialog = this.page.locator(".password-dialog[open]");
    await dialog.waitFor();
    await dialog.locator("input[name=password]").fill(password);
    await dialog.locator("button[value=ok]").click();
  }

  png(name, width, height) {
    return { name, mimeType: "image/png", buffer: fixtures.png(width, height) };
  }

  // A 480x360 photo of a print on a desk, taken at a slant, with a phone's Exif (GPS included).
  photo(name, exif = true) {
    const jpeg = fs.readFileSync(path.join(__dirname, "fixtures", "print.jpg"));
    return { name, mimeType: "image/jpeg", buffer: exif ? fixtures.withExif(jpeg) : jpeg };
  }

  // A 256x256 photo of a person (NASA's portrait of Eileen Collins, public domain).
  person(name) {
    return { name, mimeType: "image/jpeg", buffer: fs.readFileSync(path.join(__dirname, "fixtures", "person.jpg")) };
  }

  setFiles(selector, files) {
    return this.page.setInputFiles(selector, files);
  }

  until(fn, timeout = 20000) {
    return this.page.waitForFunction(fn, null, { timeout });
  }

  async drag(locator, points) {
    const box = await locator.boundingBox();
    const [first, ...rest] = points;
    await this.page.mouse.move(box.x + first[0], box.y + first[1]);
    await this.page.mouse.down();
    for (const [x, y] of rest) await this.page.mouse.move(box.x + x, box.y + y, { steps: 5 });
    await this.page.mouse.up();
  }

  // A long press with a finger on `from`, then a slide to the left edge of `to`. Touch pointer
  // events are sent by hand, since the browser here has no touch screen.
  async touchDrag(from, to) {
    const a = await from.boundingBox();
    const b = await to.boundingBox();
    await from.dispatchEvent("pointerdown", { pointerType: "touch", pointerId: 7, isPrimary: true, button: 0, clientX: a.x + a.width / 2, clientY: a.y + a.height / 2 });
    await this.page.waitForTimeout(500);
    await this.page.evaluate(([x, y]) => {
      const opts = { pointerType: "touch", pointerId: 7, isPrimary: true, bubbles: true, clientX: x, clientY: y };
      window.dispatchEvent(new PointerEvent("pointermove", opts));
      window.dispatchEvent(new PointerEvent("pointerup", opts));
    }, [b.x + 5, b.y + b.height / 2]);
  }

  // Real pen and finger input through the browser's debugging protocol, so pointerType,
  // pointer capture and coalesced events behave as with an Apple Pencil, a Chromebook stylus
  // or a finger. Positions are inside `locator`; `pen` takes "down" / "move" / "up".
  async pen(locator, type, [x, y]) {
    const box = await locator.boundingBox();
    const MOUSE_TYPES = { down: "mousePressed", move: "mouseMoved", up: "mouseReleased" };
    this.cdp ??= await this.page.context().newCDPSession(this.page);
    await this.cdp.send("Input.dispatchMouseEvent", {
      type: MOUSE_TYPES[type], x: box.x + x, y: box.y + y, button: "left",
      buttons: type === "up" ? 0 : 1, clickCount: 1, pointerType: "pen",
    });
  }

  // `fingers`: [[x, y], …] inside `locator`, one entry per finger; an empty list lifts them all.
  async touch(locator, type, fingers) {
    const box = await locator.boundingBox();
    this.cdp ??= await this.page.context().newCDPSession(this.page);
    const touchPoints = fingers.map(([x, y], id) => ({ id, x: box.x + x, y: box.y + y }));
    await this.cdp.send("Input.dispatchTouchEvent", { type, touchPoints });
  }

  async penDrag(locator, points) {
    const [first, ...rest] = points;
    await this.pen(locator, "down", first);
    for (const point of rest) await this.pen(locator, "move", point);
    await this.pen(locator, "up", points[points.length - 1]);
  }

  // One finger along `points`.
  async fingerDrag(locator, points) {
    const [first, ...rest] = points;
    await this.touch(locator, "touchStart", [first]);
    for (const point of rest) await this.touch(locator, "touchMove", [point]);
    await this.touch(locator, "touchEnd", []);
  }

  // Files the page handed to <a download>, captured by the init script below.
  async downloads(count, timeout = 30000) {
    await this.page.waitForFunction((n) => window.__smokeDownloads.length >= n, count, { timeout });
    const list = await this.page.evaluate(async () => {
      const items = await Promise.all(window.__smokeDownloads.splice(0));
      return Promise.all(items.map(async ({ name, blob }) => {
        const url = await new Promise((resolve) => {
          const reader = new FileReader();
          reader.onload = () => resolve(reader.result);
          reader.readAsDataURL(blob);
        });
        return { name, base64: url.slice(url.indexOf(",") + 1) };
      }));
    });
    return list.map(({ name, base64 }) => ({ name, bytes: Buffer.from(base64, "base64") }));
  }

  async shot(label) {
    await this.page.screenshot({
      path: path.join(OUT_DIR, `${this.name}-${label}.png`),
      animations: "disabled",
      caret: "hide",
      style: "#status { visibility: hidden !important; }",
    });
    if (STYLE_DIR) {
      fs.writeFileSync(path.join(STYLE_DIR, `${this.name}-${label}.json`), JSON.stringify(await this.page.evaluate(dumpStyles)));
    }
  }
}

// Computed style of every element (and its ::before/::after), keyed by its place in the page.
// Used with --styles to check that a CSS cleanup changes nothing on screen.
function dumpStyles() {
  const where = (el) => {
    const parts = [];
    for (; el && el.parentElement; el = el.parentElement) {
      parts.unshift(`${el.tagName.toLowerCase()}${el.id ? `#${el.id}` : ""}:${[...el.parentElement.children].indexOf(el)}`);
    }
    return parts.join(">");
  };
  const read = (cs) => Object.fromEntries([...cs].map((p) => [p, cs.getPropertyValue(p)]));
  const out = {};
  for (const el of document.querySelectorAll("body, body *")) {
    out[where(el)] = read(getComputedStyle(el));
    for (const pseudo of ["::before", "::after"]) {
      const cs = getComputedStyle(el, pseudo);
      if (cs.content !== "none" && cs.content !== "normal") out[where(el) + pseudo] = read(cs);
    }
  }
  return out;
}

function captureDownloads() {
  window.__smokeDownloads = [];
  const click = HTMLAnchorElement.prototype.click;
  HTMLAnchorElement.prototype.click = function () {
    if (this.download && this.href.startsWith("blob:")) {
      const name = this.download;
      window.__smokeDownloads.push(fetch(this.href).then((r) => r.blob()).then((blob) => ({ name, blob })));
    }
    return click.call(this);
  };
}

// Same-site files the page has loaded that are not in the offline cache. The service worker
// stores the precache list in the background, so this waits a little for it to finish.
async function uncachedFiles(page) {
  for (let i = 0; ; i++) {
    const missing = await page.evaluate(async () => {
      const cache = await caches.open("itc-v1");
      const urls = [location.href, ...performance.getEntriesByType("resource").map((e) => e.name)];
      const out = [];
      for (const url of new Set(urls)) {
        if (url.startsWith(location.origin) && !(await cache.match(url, { ignoreSearch: true }))) out.push(new URL(url).pathname);
      }
      return out;
    });
    if (!missing.length || i >= 20) return missing;
    await page.waitForTimeout(250);
  }
}

// Moves the first item (a stroke through `on`), recolors it, then undoes and redoes both
// steps, checking the item after each one.
// 「ペンだけで書く」 (shared/js/pen.js): fingers draw until a pen is used, then scroll; a hand
// resting while the pen writes draws nothing; the 「ペンだけ」 button turns it off for good.
async function penAndFinger(t, hook) {
  const ink = t.page.locator(".page .ink").first();
  const strokes = () => t.page.evaluate((h) => window[h].state.items.filter((i) => i.type === "stroke").length, hook);
  const scrollTop = () => t.page.$eval("#viewer", (el) => el.scrollTop);
  const pressed = () => t.page.getAttribute(".pen-only-btn", "aria-pressed");
  const pause = (ms) => inputSettled(t, ms);
  const handGone = () => pause(700); // past the time a finger counts as the hand
  await t.page.evaluate((h) => window[h].setTool("pen", { hint: false }), hook);
  const start = await strokes();
  t.expect(await t.page.isVisible(".pen-only-btn"), "タッチ画面なのに「ペンだけ」ボタンが出ない");

  await t.fingerDrag(ink, [[40, 200], [80, 230], [120, 260]]);
  t.expect(await strokes() === start + 1, "ペンを使う前なのに、指で書けない");
  t.expect(await pressed() === "false", "ペンを使う前から「ペンだけ」がオンになっている");

  // The hand lands first and starts a line; the pen then touches down and writes.
  await t.touch(ink, "touchStart", [[300, 300]]);
  await t.touch(ink, "touchMove", [[310, 320]]);
  await t.penDrag(ink, [[60, 300], [100, 330], [140, 300], [180, 330]]);
  await t.touch(ink, "touchEnd", []);
  t.expect(await strokes() === start + 2, `手のひらの線が残った、またはペンの線が書けない: ${(await strokes()) - start}本`);
  t.expect(await pressed() === "true", "ペンで書いても「ペンだけ」がオンにならない");

  // While the pen writes, a finger touching elsewhere neither draws nor cuts the pen's line.
  await t.pen(ink, "down", [60, 400]);
  await t.pen(ink, "move", [100, 420]);
  await t.touch(ink, "touchStart", [[300, 420]]);
  await t.touch(ink, "touchMove", [[320, 460]]);
  await t.touch(ink, "touchEnd", []);
  await t.pen(ink, "move", [140, 400]);
  await t.pen(ink, "move", [180, 430]);
  await t.pen(ink, "up", [180, 430]);
  const last = await t.page.evaluate((h) => window[h].state.items.at(-1).points.length, hook);
  t.expect(await strokes() === start + 3 && last >= 4, `ペンで書いている間の指で線が増えた・切れた: ${(await strokes()) - start}本, 点${last}`);

  // A finger now scrolls instead of drawing; two fingers too. Fingers go in the middle of the
  // page area, which stays on a page however far it scrolls (and clear of the message at the bottom).
  await handGone();
  const viewer = t.page.locator("#viewer");
  const { width: vw, height: vh } = await viewer.boundingBox();
  const cx = vw / 2;
  const cy = vh / 2;
  t.expect(await t.page.evaluate(([x, y]) => document.elementFromPoint(x, y).classList.contains("ink"),
    [(await viewer.boundingBox()).x + cx, (await viewer.boundingBox()).y + cy]), "指を置く場所にページがない（テストの作り）");
  const top = await scrollTop();
  await t.fingerDrag(viewer, [[cx, cy + 120], [cx, cy + 40], [cx, cy - 40], [cx, cy - 120]]);
  await t.page.waitForFunction((min) => document.getElementById("viewer").scrollTop > min, top + 150, { timeout: 5000 })
    .catch(async () => t.expect(false, `指でスクロールできない: ${top} → ${await scrollTop()}`));
  t.expect(await strokes() === start + 3, "「ペンだけ」がオンなのに指で線が書けた");
  await pause(1500); // the page glides on a little after the finger lifts
  const top2 = await scrollTop();
  await t.touch(viewer, "touchStart", [[cx - 50, cy - 60], [cx + 50, cy - 60]]);
  await t.touch(viewer, "touchMove", [[cx - 50, cy], [cx + 50, cy]]);
  await t.touch(viewer, "touchMove", [[cx - 50, cy + 60], [cx + 50, cy + 60]]);
  await t.touch(viewer, "touchEnd", []);
  await pause(0);
  const top3 = await scrollTop();
  t.expect(top3 < top2 - 60 && await strokes() === start + 3, `2本指でスクロールできない: ${top2} → ${top3}`);
  // Spreading two fingers zooms in where they are, and the pages are drawn again at that size.
  const scale = () => t.page.evaluate((h) => window[h].state.scale, hook);
  const before = await scale();
  await t.touch(viewer, "touchStart", [[cx - 40, cy], [cx + 40, cy]]);
  await t.touch(viewer, "touchMove", [[cx - 80, cy], [cx + 80, cy]]);
  await t.touch(viewer, "touchMove", [[cx - 100, cy], [cx + 100, cy]]);
  await t.touch(viewer, "touchEnd", []);
  await pause(0);
  const zoomed = await scale();
  t.expect(zoomed > before * 2 && await strokes() === start + 3, `2本指で広げても拡大しない: ${before} → ${zoomed}`);
  t.expect(await t.page.$eval(".page", (el) => el.style.transform === ""), "拡大のあと、ページが引きのばしたまま");
  await t.page.evaluate(([h, s]) => window[h].setScale(s), [hook, before]);
  await pause(1500);
  await t.page.$eval("#viewer", (el) => (el.scrollTop = 0));

  // A hand resting on the page places nothing: no stamp, and (一括採点) the score stays put.
  const count = () => t.page.evaluate((h) => window[h].state.items.length, hook);
  await t.page.evaluate((h) => window[h].setTool("stamp", { hint: false }), hook);
  const items = await count();
  await handGone();
  await t.touch(viewer, "touchStart", [[cx, cy]]);
  await t.touch(viewer, "touchEnd", []);
  await pause(0);
  t.expect(await count() === items, "「ペンだけ」なのに、指（手のひら）でハンコが押された");
  await t.page.evaluate((h) => window[h].setTool("pen", { hint: false }), hook);

  // A mouse still draws.
  await t.drag(ink, [[60, 120], [120, 150]]);
  t.expect(await strokes() === start + 4, "「ペンだけ」がオンだとマウスで書けない");

  // Turned off by hand: fingers draw again, and the pen no longer switches it on.
  await t.page.click(".pen-only-btn");
  t.expect(await pressed() === "false", "「ペンだけ」ボタンでオフにならない");
  await t.fingerDrag(ink, [[40, 160], [80, 190]]);
  t.expect(await strokes() === start + 5, "「ペンだけ」をオフにしても指で書けない");
  await t.penDrag(ink, [[60, 200], [100, 220]]);
  t.expect(await pressed() === "false", "自分でオフにしたのに、ペンでまたオンになった");
  t.expect(await t.page.evaluate(() => localStorage.getItem("portal-pen-only")) === "off", "「ペンだけ」の設定が端末に残らない");
}

// 画像に書き込み with 「ペンだけで書く」: a tall picture so the page can scroll.
async function penAndFingerOnImage(t) {
  t.page.once("dialog", (d) => d.accept().catch(() => {})); // another handler may have taken it
  await t.setFiles("#file-input", [t.png("縦長.png", 600, 2400)]);
  await t.until(() => document.querySelector("#canvas").height === 2400);
  await t.page.click("[data-tool='pen']");
  const canvas = t.page.locator("#canvas");
  const pens = () => t.page.evaluate(() => __imageAnnotate.state.items.filter((i) => i.type === "pen").length);
  const scrollTop = () => t.page.$eval("#viewer", (el) => el.scrollTop);
  const start = await pens();
  await t.penDrag(canvas, [[60, 60], [100, 90], [140, 60]]);
  t.expect(await pens() === start + 1, "画像に書き込み: ペンで書けない");
  t.expect(await t.page.getAttribute(".pen-only-btn", "aria-pressed") === "true", "画像に書き込み: ペンで「ペンだけ」がオンにならない");
  // The pen keeps its line while a finger lands and lifts next to it.
  await t.pen(canvas, "down", [60, 140]);
  await t.pen(canvas, "move", [90, 160]);
  await t.touch(canvas, "touchStart", [[300, 200]]);
  await t.touch(canvas, "touchEnd", []);
  await t.pen(canvas, "move", [120, 140]);
  await t.pen(canvas, "move", [150, 160]);
  await t.pen(canvas, "up", [150, 160]);
  const last = await t.page.evaluate(() => __imageAnnotate.state.items.at(-1).points.length);
  t.expect(await pens() === start + 2 && last >= 4, `画像に書き込み: 指がふれるとペンの線が切れる（点${last}）`);
  await inputSettled(t, 700);
  const top = await scrollTop();
  await t.fingerDrag(canvas, [[200, 400], [200, 320], [200, 240], [200, 160]]);
  await inputSettled(t, 0);
  t.expect(await scrollTop() > top + 100 && await pens() === start + 2, "画像に書き込み: 「ペンだけ」のとき指でスクロールできない");
  // Two fingers spreading make the picture bigger on screen.
  const width = () => canvas.evaluate((el) => el.getBoundingClientRect().width);
  const before = await width();
  const viewer = t.page.locator("#viewer"); // the picture has scrolled: fingers go on the screen
  const { width: vw, height: vh } = await viewer.boundingBox();
  await t.touch(viewer, "touchStart", [[vw / 2 - 40, vh / 2], [vw / 2 + 40, vh / 2]]);
  await t.touch(viewer, "touchMove", [[vw / 2 - 80, vh / 2], [vw / 2 + 80, vh / 2]]);
  await t.touch(viewer, "touchEnd", []);
  await inputSettled(t, 0);
  t.expect(await width() > before * 1.6, `画像に書き込み: 2本指で広げても大きくならない: ${before} → ${await width()}`);
  await t.page.click(".pen-only-btn"); // back to off, for the offline check
}

// Waits in the page until the input sent so far has been handled (two frames), then `ms` more.
// 一括採点: with the 点数 tool, a placed score follows a drag (mouse or finger) and a tap types it
// again; a press on a stamp with the 記号 tool moves it, and a tap adds another.
async function dragPlacedScore(t, ink) {
  const score = () => t.page.evaluate(() => {
    const { state } = __pdfGrade;
    const item = state.items.find((i) => i.type === "score");
    return { cx: (item.x + item.w / 2) * state.scale, cy: (item.y + item.h / 2) * state.scale, value: item.value, count: state.items.length };
  });
  const editing = () => t.page.isVisible("input.inline-edit");
  await t.page.evaluate(() => __pdfGrade.setTool("score", { hint: false }));
  const a = await score();
  await t.drag(ink, [[a.cx, a.cy], [a.cx + 40, a.cy + 30], [a.cx + 80, a.cy + 60]]);
  const b = await score();
  t.expect(Math.abs(b.cx - a.cx - 80) < 2 && Math.abs(b.cy - a.cy - 60) < 2 && b.value === "80" && b.count === a.count,
    `点数の枠をマウスでドラッグしても動かない: (${a.cx}, ${a.cy}) → (${b.cx}, ${b.cy})`);
  t.expect(!(await editing()), "点数の枠を動かしただけなのに、入力が始まった");
  await ink.click({ position: { x: b.cx, y: b.cy } });
  t.expect(await editing() && await t.page.inputValue("input.inline-edit") === "80", "点数の枠をクリックしても入れ直せない");
  await t.page.press("input.inline-edit", "Escape");
  await t.fingerDrag(ink, [[b.cx, b.cy], [b.cx - 30, b.cy - 20], [b.cx - 60, b.cy - 40]]);
  const c = await score();
  t.expect(Math.abs(c.cx - b.cx + 60) < 2 && Math.abs(c.cy - b.cy + 40) < 2, `点数の枠を指でドラッグしても動かない: (${b.cx}, ${b.cy}) → (${c.cx}, ${c.cy})`);
  await t.fingerDrag(ink, [[c.cx, c.cy], [c.cx + 2, c.cy + 1]]); // a shaking finger is still a tap
  t.expect(await editing(), "点数の枠を指でタップしても入れ直せない");
  await t.page.press("input.inline-edit", "Escape");
  const moved = await score();
  t.expect(moved.cx === c.cx && moved.cy === c.cy, "点数の枠をタップしただけで動いた");

  const stamps = () => t.page.evaluate(() => __pdfGrade.state.items.filter((i) => i.type === "stamp").map((i) => `${Math.round(i.x)},${Math.round(i.y)}`));
  await t.page.evaluate(() => __pdfGrade.setTool("stamp", { hint: false }));
  const start = (await stamps()).length;
  await ink.click({ position: { x: 420, y: 320 } });
  const [placed] = (await stamps()).slice(start);
  await t.drag(ink, [[420, 320], [460, 340], [500, 360]]);
  const after = (await stamps()).slice(start);
  t.expect(after.length === 1 && after[0] !== placed, `押した記号をドラッグしても動かない: ${placed} → ${after}`);
  await ink.click({ position: { x: 500, y: 360 } });
  t.expect((await stamps()).length === start + 2, "記号の上をクリックしても、もう1つ押せない");
  await t.page.evaluate(() => { __pdfGrade.undo(); __pdfGrade.undo(); __pdfGrade.undo(); });
  t.expect((await stamps()).length === start, "記号を動かしたのが元に戻せない");
}

// 一括採点 with 「ペンだけ」 on: the pen moves a score, a finger on it scrolls and leaves it.
async function dragScoreWithPen(t, ink) {
  const score = () => t.page.evaluate(() => {
    const { state } = __pdfGrade;
    const item = state.items.find((i) => i.type === "score" && state.pages.get(i.page)?.file === state.files[0]);
    return { cx: (item.x + item.w / 2) * state.scale, cy: (item.y + item.h / 2) * state.scale };
  });
  await t.page.click(".pen-only-btn");
  t.expect(await t.page.getAttribute(".pen-only-btn", "aria-pressed") === "true", "「ペンだけ」ボタンでオンにならない");
  await t.page.evaluate(() => __pdfGrade.setTool("score", { hint: false }));
  await t.page.$eval("#viewer", (el) => (el.scrollTop = 0));
  await inputSettled(t, 700);
  const a = await score();
  await t.fingerDrag(ink, [[a.cx, a.cy], [a.cx, a.cy - 20], [a.cx, a.cy - 40]]);
  await inputSettled(t, 1500);
  const b = await score();
  t.expect(b.cx === a.cx && b.cy === a.cy, "「ペンだけ」なのに、指で点数の枠が動いた");
  await t.page.$eval("#viewer", (el) => (el.scrollTop = 0));
  await inputSettled(t, 0);
  await t.penDrag(ink, [[a.cx, a.cy], [a.cx + 30, a.cy + 20], [a.cx + 60, a.cy + 40]]);
  const c = await score();
  t.expect(Math.abs(c.cx - a.cx - 60) < 2 && Math.abs(c.cy - a.cy - 40) < 2, `ペンで点数の枠をドラッグしても動かない: (${a.cx}, ${a.cy}) → (${c.cx}, ${c.cy})`);
  t.expect(!(await t.page.isVisible("input.inline-edit")), "ペンで点数の枠を動かしただけなのに、入力が始まった");
  await t.page.click(".pen-only-btn");
  await t.page.evaluate(() => __pdfGrade.setTool("pen", { hint: false }));
}

function inputSettled(t, ms) {
  return t.page.evaluate(async (wait) => {
    for (let i = 0; i < 2; i++) await new Promise((resolve) => requestAnimationFrame(resolve));
    await new Promise((resolve) => setTimeout(resolve, wait));
  }, ms);
}

async function editAndUndo(t, hook, ink, on, color) {
  const first = () => t.page.evaluate((h) => {
    const item = window[h].state.items[0];
    return { at: item.points[0].join(","), color: item.color, count: window[h].state.items.length };
  }, hook);
  await t.page.evaluate((h) => window[h].setTool("select", { hint: false }), hook);
  const start = await first();
  await t.drag(ink, [on, [on[0] + 30, on[1] + 20]]);
  const moved = await first();
  t.expect(moved.at !== start.at, "選んだ線をドラッグで動かせない");
  await t.page.click(`.toolbar .swatch[data-color="${color}"]`);
  const recolored = await first();
  t.expect(recolored.color === color && recolored.at === moved.at, "選んだ線の色が変わらない");
  const step = async (fn, want, message) => {
    await t.page.evaluate(([h, f]) => window[h][f](), [hook, fn]);
    const now = await first();
    t.expect(now.at === want.at && now.color === want.color && now.count === start.count, message);
  };
  await step("undo", moved, "元に戻すで色が戻らない");
  await step("undo", start, "元に戻すで位置が戻らない");
  await step("redo", moved, "やり直しで位置が戻らない");
  await step("redo", recolored, "やり直しで色が戻らない");
}

async function testTool(browser, server, name) {
  const tool = TOOLS[name];
  const context = await browser.newContext(contextOptions(tool.touch));
  await context.addInitScript(captureDownloads);
  const page = await context.newPage();
  const t = new ToolTest(name, page, server);
  try {
    // A cache that belongs to another site on the same domain (okarin-netizen.github.io).
    await page.goto(`${server.url}tests/README.md`);
    await page.evaluate(() => caches.open("other-repo-v1"));
    await page.goto(`${server.url}${name}/${tool.query ?? ""}`);
    await page.evaluate(() => navigator.serviceWorker.ready);
    // The first visit is not yet controlled by the service worker, so everything it loaded
    // has to be kept by the precache list for the tool to open offline after one visit.
    const missing = await uncachedFiles(page);
    t.expect(!missing.length, `オフライン用に保存されないファイルがある: ${missing.join(", ")}`);
    // Second load is controlled by the service worker, like a returning user.
    await page.reload();
    t.expect(await page.evaluate(() => !!navigator.serviceWorker.controller), "サービスワーカーが有効になっていない");
    t.expect(await page.evaluate(() => caches.has("other-repo-v1")), "ほかのサイトのキャッシュを消してしまった");
    await t.shot("start");
    await checkFitsWidth(t, "開いたとき");
    await tool.run(t);
    await checkFitsWidth(t, "操作したあと");

    server.setOffline(true);
    await page.reload();
    await tool.offline?.(t);
    server.setOffline(false);
  } catch (err) {
    t.problems.push(process.env.SMOKE_DEBUG ? err.message.split("\n").slice(0, 12).join(" / ") : err.message.split("\n")[0]);
  } finally {
    server.setOffline(false);
    await context.close();
  }
  return t.problems;
}

async function testPortal(browser, server) {
  const context = await browser.newContext(contextOptions(false));
  const page = await context.newPage();
  const t = new ToolTest("portal", page, server);
  try {
    await page.goto(server.url);
    const links = await page.$$eval(".apps a", (as) => as.map((a) => a.getAttribute("href")));
    for (const name of Object.keys(TOOLS).filter((n) => TOOLS[n].portal !== false)) {
      t.expect(links.some((href) => href.replace(/\/$/, "") === name), `トップページに ${name} へのリンクがない`);
    }
    // shared/js/tools.js (the names "次のツールで開く" shows) agrees with the portal.
    const tiles = await page.$$eval("section:not(.quick) .apps a", (as) =>
      as.map((a) => [a.getAttribute("href").replace(/\/$/, ""), a.querySelector(".name").textContent]));
    const listed = await page.evaluate(async () => (await import("./shared/js/tools.js")).TOOLS.map((tool) => [tool.id, tool.name]));
    const key = (pairs) => pairs.map((pair) => pair.join(":")).sort().join();
    t.expect(key(tiles) === key(listed), `shared/js/tools.js とトップページのツールが合わない: ${key(listed)} / ${key(tiles)}`);
    await t.shot("start");

    // 説明書 (manual/): one manual for every tool on the portal, each with its screen picture,
    // and every tool's 「使い方」 leads there.
    const manual = await page.evaluate(async () => (await import("./manual/data.js")).MANUAL.map((tool) => [tool.id, tool.name]));
    t.expect(key(manual) === key(listed), `manual/data.js とトップページのツールが合わない: ${key(manual)} / ${key(listed)}`);
    for (const [id] of manual) t.expect(fs.existsSync(path.join(__dirname, "..", "manual", "shots", `${id}.webp`)), `説明書の画面の写真がない: manual/shots/${id}.webp`);
    await page.goto(`${server.url}manual/#field-layout`);
    await page.waitForFunction(() => document.getElementById("m-name").textContent.startsWith("校庭・体育館の配置図"));
    t.expect(await page.$eval("#m-shot", (img) => img.complete && img.naturalWidth > 0), "説明書の画面の写真が出ない");
    t.expect(await page.isHidden("#list"), "説明書を開いても一覧が出たまま");
    await page.goto(`${server.url}calc/`);
    t.expect(/manual\/#calc$/.test(await page.getAttribute(".guide-btn", "href")), "道具に説明書へのリンク（使い方）がない");
    await page.goto(server.url);

    // A star puts a tool in "お気に入り"; tools opened lately show in "最近使ったもの".
    await page.hover("section:not(.quick) a[href='pdf-text/']");
    await page.click("section:not(.quick) a[href='pdf-text/'] ~ .star");
    t.expect(await page.$$eval("#quick-fav li .name", (els) => els.map((e) => e.textContent).join()) === "PDFに文字を打つ", "お気に入りに入らない");
    await page.goto(`${server.url}calc/`);
    await page.goto(`${server.url}timer/`);
    await page.goto(server.url);
    const recent = await page.$$eval("#quick-recent li .name", (els) => els.map((e) => e.textContent).join());
    t.expect(recent === "タイマー・ポモドーロ,関数電卓・グラフ", `最近使ったものが違う: ${recent}`);
    t.expect(await page.$$eval("#quick-fav li", (els) => els.length) === 1, "お気に入りが残らない");
    await t.shot("quick");
    // 使う人で見る: 先生用 = only tools tagged 先生用, 生徒用 = all the others.
    const shownTiles = () => page.$$eval("section.group:not([hidden]) li:not([hidden])", (lis) => lis.map((li) => li.dataset.for ?? "-"));
    await page.click("a[data-view='teacher']");
    await page.waitForFunction(() => document.body.dataset.view === "teacher");
    const teacher = await shownTiles();
    t.expect(teacher.length > 0 && teacher.every((f) => f === "先生用"), `先生用に先生用でないツールが出ている: ${teacher}`);
    await page.click("a[data-view='student']");
    await page.waitForFunction(() => document.body.dataset.view === "student");
    const student = await shownTiles();
    t.expect(student.length > 0 && !student.includes("先生用") && student.length + teacher.length === tiles.length, `生徒用のツールが違う: ${student}`);
    await page.fill("#q", "採点");
    t.expect((await page.$$eval("section.group li:not([hidden]) .name", (els) => els.map((e) => e.textContent))).includes("PDF一括採点"), "生徒用を見ているときに先生用のツールがさがせない");
    await page.fill("#q", "");
    t.expect((await shownTiles()).join() === student.join(), "さがすのをやめると生徒用の一覧に戻らない");
    await page.click("a[data-view='all']");
    await page.waitForFunction(() => document.body.dataset.view === "all");
    t.expect((await shownTiles()).length === tiles.length, "すべてに戻ってもツールが全部出ない");
    await page.fill("#q", "PDF文字");
    t.expect(await page.isHidden("#quick-fav"), "さがしている間もお気に入りが出ている");
    // ひらがなでもさがせる; nothing found offers the よくあるやりたいこと shortcuts.
    for (const [word, tool] of [["はんこ", "PDFに手書き・ハンコ"], ["さいてん", "PDF一括採点"], ["たいまー", "タイマー・ポモドーロ"]]) {
      await page.fill("#q", word);
      const found = await page.$$eval("section.group li:not([hidden]) .name", (els) => els.map((e) => e.textContent));
      t.expect(found.includes(tool), `「${word}」で${tool}が見つからない: ${found}`);
    }
    await page.fill("#q", "あいうえおかきくけこ");
    t.expect(await page.isVisible("#empty") && await page.isVisible("#tasks"), "見つからないときに「よくあるやりたいこと」が出ない");
    await page.fill("#q", "");

    // このサイトについて「全部消す」: this site's keys and IndexedDB go, other sites' keys stay.
    await page.goto(`${server.url}about.html`);
    await page.evaluate(async () => {
      localStorage.setItem("other-site-key", "keep");
      localStorage.setItem("pdf-sign-name", JSON.stringify("岡田"));
      await (await import("./shared/js/kv.js")).kvSet("pdf-grade:session", { files: [] });
    });
    await page.reload();
    await page.waitForFunction(() => /件残っています/.test(document.getElementById("erase-state").textContent));
    page.once("dialog", (dialog) => dialog.accept());
    await page.click("#erase-btn");
    await page.waitForFunction(() => /消しました/.test(document.getElementById("erase-state").textContent));
    const left = await page.evaluate(async () => ({
      keys: Object.keys(localStorage).sort().join(),
      kv: await (await import("./shared/js/kv.js")).kvCount(),
    }));
    t.expect(left.keys === "other-site-key" && left.kv === 0, `「全部消す」のあとに残っている: ${left.keys} / ${left.kv}`);
    await page.goto(server.url);

    // The top page (and the tool icons on it) also opens without a network.
    await page.evaluate(() => navigator.serviceWorker.ready);
    await page.reload();
    server.setOffline(true);
    await page.reload();
    t.expect(await page.$$eval(".apps img", (imgs) => imgs.length > 0 && imgs.every((img) => img.naturalWidth > 0)), "オフラインでアイコンが表示されない");
  } catch (err) {
    t.problems.push(err.message.split("\n")[0]);
  } finally {
    server.setOffline(false);
    await context.close();
  }
  return t.problems;
}

async function main() {
  const unknown = only.filter((n) => n !== "portal" && !TOOLS[n]);
  if (unknown.length) {
    console.error(`知らないツール: ${unknown.join(", ")}`);
    process.exit(2);
  }
  fs.mkdirSync(OUT_DIR, { recursive: true });
  if (STYLE_DIR) fs.mkdirSync(STYLE_DIR, { recursive: true });
  await fixtures.prepare();
  const server = await startServer(path.resolve(__dirname, ".."));
  // --browser=webkit runs Safari's engine (iPad). It needs `npx playwright install webkit`
  // and works on Windows and Mac; the cloud container has only Chromium.
  const engine = args.find((a) => a.startsWith("--browser="))?.slice("--browser=".length) ?? "chromium";
  const browser = await playwright[engine].launch({ headless: !flags.has("--headed") });
  const names = only.length ? only : ["portal", ...Object.keys(TOOLS)];
  let failed = 0;
  for (const name of names) {
    const started = Date.now();
    const problems = name === "portal" ? await testPortal(browser, server) : await testTool(browser, server, name);
    const secs = ((Date.now() - started) / 1000).toFixed(1);
    if (problems.length) {
      failed++;
      console.log(`NG  ${name} (${secs}s)`);
      for (const p of problems) console.log(`    - ${p}`);
    } else {
      console.log(`OK  ${name} (${secs}s)`);
    }
  }
  await browser.close();
  await server.close();
  console.log(failed ? `\n${failed}件が失敗しました` : "\nすべて通りました");
  process.exit(failed ? 1 : 0);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
