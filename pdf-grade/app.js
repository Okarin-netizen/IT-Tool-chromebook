import { openPdf, isPasswordCancelled, rasterizePdf, closePdf } from "../shared/js/pdf.js";
import { createPageViewer, clampScale, pixelScale } from "../shared/js/page-viewer.js";
import { showStatus, hideStatus } from "../shared/js/status.js";
import { isPdf, baseName, download, onFileDrop } from "../shared/js/files.js";
import { loadJson, saveJson } from "../shared/js/storage.js";
import { History } from "../shared/js/history.js";
import {
  TEXT_FONT, textWidth, drawStroke, drawStamp, hits, renderInkImage, createInkEditor, trackPointer,
} from "../shared/js/ink.js";
import { createStamps, syncToolbar, bindToolbar } from "../shared/js/markup.js";
import { createMenus } from "../shared/js/menus.js";
import { makeZip } from "../shared/js/zip.js";
import { readZip } from "../shared/js/unzip.js";
import { kvGet, kvSet, kvDelete } from "../shared/js/kv.js";
import { registerOffline } from "../shared/js/offline.js";
import { canDraw, scrollWithFinger, drawSurface, penButtonGroup } from "../shared/js/pen.js";
import { loadPdfLib } from "../shared/js/pdf-lib.js";
import { dateText } from "../shared/js/dates.js";
import "../shared/js/guide.js";
import { OFFLINE } from "../shared/js/vendor.js";

// While 「ペンだけで書く」 is on, only the pen writes, places and types: a finger scrolls (and the
// hand resting on the screen changes nothing). Only 選択 still answers a finger (shared/js/pen.js).
const FINGER_TOOLS = new Set(["select"]);
// Tools kept in the 「その他」 menu, so the toolbar fits in two rows on an 11.6-inch screen.
const MORE_TOOLS = ["marker", "text"];
const SCORE_H = 34; // height of a new score, in page points
const HIT_PX = 4; // how close (screen px) a press must be to a mark to pick it
const QSCORE_H = 22; // … and of a question's score
const OUT_SUFFIX = "_採点済";
const STORE = { max: "pdf-grade-score-max", comments: "pdf-grade-comments-v1" };
// The comment bank until the user changes it.
const DEFAULT_COMMENTS = ["よくできました", "おしい！", "単位をつけよう", "途中の式も書こう", "見直しをしよう"];
const collator = new Intl.Collator("ja", { numeric: true, sensitivity: "base" });

const $ = (id) => document.getElementById(id);
const els = {
  fileInput: $("file-input"),
  folderInput: $("folder-input"),
  filesBtn: $("files-btn"),
  filesClose: $("files-close"),
  tools: document.querySelectorAll(".btn.tool"),
  stampBtn: $("stamp-btn"),
  stampMenu: $("stamp-menu"),
  moreBtn: $("more-btn"),
  moreMenu: $("more-menu"),
  sealList: $("seal-list"),
  markList: $("mark-list"),
  scoreBtn: $("score-btn"),
  scoreMenu: $("score-menu"),
  scoreMax: $("score-max"),
  scoreUse: $("score-use"),
  qNext: $("q-next"),
  qscoreUse: $("qscore-use"),
  commentBtn: $("comment-btn"),
  commentMenu: $("comment-menu"),
  commentList: $("comment-list"),
  commentForm: $("comment-form"),
  commentInput: $("comment-input"),
  swatches: document.querySelectorAll(".toolbar .swatch"),
  width: $("width"),
  textSize: $("text-size"),
  undoBtn: $("undo-btn"),
  redoBtn: $("redo-btn"),
  deleteBtn: $("delete-btn"),
  zoomIn: $("zoom-in"),
  zoomOut: $("zoom-out"),
  zoomLabel: $("zoom-label"),
  prevBtn: $("prev-btn"),
  nextBtn: $("next-btn"),
  focusBtn: $("focus-btn"),
  focusLabel: $("focus-label"),
  anonBtn: $("anon-btn"),
  folderSaveBtn: $("folder-save-btn"),
  saveBtn: $("save-btn"),
  filesCount: $("files-count"),
  fileList: $("file-list"),
  filesEmpty: $("files-empty"),
  viewer: $("viewer"),
  welcome: $("welcome"),
  docs: $("docs"),
  resume: $("resume"),
  resumeText: $("resume-text"),
  resumeBtn: $("resume-btn"),
  discardBtn: $("discard-btn"),
};

const state = {
  // file: { id, name, size, bytes, pdf, views: [], section, row }
  files: [],
  // page view: { id, file, num, viewport (scale 1), el, canvas, ink, selbox, rendered, task }
  pages: new Map(),
  // Strokes and stamps as described in shared/js/ink.js (`page` is a page view id, unique
  // across all files), plus
  // text:   { type, page, text, color, x, y, w, h }
  // score:  { type, page, value, max, color, x, y, w, h }  (one per file; with question
  //         scores, value is their total)
  // qscore: { type, page, q, value, color, x, y, w, h }  (a question's score, q = 1, 2, …)
  items: [],
  selected: null,
  drawing: null, // stroke being drawn
  editing: null, // { item, input, isNew } while a text or a score is being typed
  current: null, // file shown at the top of the viewer
  tool: "pen",
  color: "#d11a1a",
  width: 2,
  textSize: 20,
  stamp: "ring",
  scoreMax: "",
  nextQ: 1, // question number of the next question score
  lastQFile: null, // the file the last question score went on; another file starts at 1
  comments: [],
  comment: "", // the comment the comment tool places
  scale: 1,
  dirty: false,
  // Grading one question across everyone: only this part of this page is shown, in page
  // points ({ num, x, y, w, h }), or null for whole PDFs.
  focus: null,
  anonymous: false, // names on screen are replaced by numbers (saved files keep them)
  toolBeforeArea: "pen", // the tool to go back to once the question's area is chosen
};
let nextId = 1;

/* ---------- stamps, text and scores ---------- */

// Seals are always vermilion; marks use the current color.
const STAMPS = [
  { id: "ring", label: "まる", shape: "ring", w: 34, h: 34 },
  { id: "cross", label: "ばつ", shape: "cross", w: 28, h: 28 },
  { id: "check", label: "チェック", shape: "check", w: 30, h: 30 },
  { id: "triangle", label: "さんかく", shape: "triangle", w: 32, h: 30 },
  { id: "hanamaru", label: "花丸", shape: "hanamaru", w: 60, h: 60 },
  { id: "sumi", label: "済", seal: true, shape: "circle", w: 36, h: 36, text: "済" },
  { id: "kakunin", label: "確認", seal: true, shape: "circle", w: 40, h: 40, text: "確認" },
  { id: "yoku", label: "よくできました", seal: true, shape: "rect", fit: 0.86, w: 104, h: 26, text: "よくできました" },
  { id: "saiteishutsu", label: "再提出", seal: true, shape: "rect", fit: 0.86, w: 66, h: 26, text: "再提出" },
];
const { stampDef, newStamp, renderChoices } = createStamps(STAMPS, state);

const textFont = (h) => `${h * 0.85}px ${TEXT_FONT}`;
const scoreFonts = (h) => [`bold ${h * 0.82}px ${TEXT_FONT}`, `bold ${h * 0.46}px ${TEXT_FONT}`];
const scoreSuffix = (max) => (max ? ` / ${max}` : "点");
const qscoreFonts = (h) => [`${h * 0.5}px ${TEXT_FONT}`, `bold ${h * 0.8}px ${TEXT_FONT}`];
const qscoreLabel = (q) => `問${q}`;

// Text and scores grow sideways with what is typed; their height sets the font size.
function fitWidth(item) {
  if (item.type === "text") {
    item.w = textWidth(item.text, textFont(item.h)) + 2;
  } else if (item.type === "score") {
    const [big, small] = scoreFonts(item.h);
    item.w = textWidth(item.value, big) + textWidth(scoreSuffix(item.max), small) + item.h * 0.3;
  } else if (item.type === "qscore") {
    const [label, value] = qscoreFonts(item.h);
    item.w = textWidth(qscoreLabel(item.q), label) + Math.max(textWidth(item.value, value), item.h * 0.5) + item.h * 0.45;
  }
}

function drawText(ctx, item) {
  ctx.save();
  ctx.fillStyle = item.color;
  ctx.textBaseline = "middle";
  ctx.font = textFont(item.h);
  ctx.fillText(item.text, item.x + 1, item.y + item.h / 2);
  ctx.restore();
}

function drawScore(ctx, item) {
  const { x, y, w, h } = item;
  const [big, small] = scoreFonts(h);
  ctx.save();
  ctx.fillStyle = ctx.strokeStyle = item.color;
  ctx.textBaseline = "alphabetic";
  const base = y + h * 0.74;
  ctx.font = big;
  ctx.fillText(item.value, x + h * 0.1, base);
  const vw = ctx.measureText(item.value).width;
  ctx.font = small;
  ctx.fillText(scoreSuffix(item.max), x + h * 0.14 + vw, base);
  // Double underline, like a total written by hand.
  ctx.lineWidth = h * 0.045;
  ctx.lineCap = "round";
  ctx.beginPath();
  for (const ly of [y + h * 0.84, y + h * 0.95]) {
    ctx.moveTo(x + h * 0.04, ly);
    ctx.lineTo(x + w - h * 0.04, ly);
  }
  ctx.stroke();
  ctx.restore();
}

// A question's score: a small "問2" and the points, underlined.
function drawQscore(ctx, item) {
  const { x, y, h } = item;
  const [labelFont, valueFont] = qscoreFonts(h);
  ctx.save();
  ctx.fillStyle = ctx.strokeStyle = item.color;
  ctx.textBaseline = "alphabetic";
  const base = y + h * 0.78;
  ctx.font = labelFont;
  const label = qscoreLabel(item.q);
  ctx.fillText(label, x + h * 0.05, base);
  const vx = x + h * 0.25 + ctx.measureText(label).width;
  ctx.font = valueFont;
  ctx.fillText(item.value, vx, base);
  ctx.lineWidth = h * 0.06;
  ctx.lineCap = "round";
  ctx.beginPath();
  ctx.moveTo(vx - h * 0.05, y + h * 0.93);
  ctx.lineTo(x + item.w - h * 0.05, y + h * 0.93);
  ctx.stroke();
  ctx.restore();
}

/* ---------- drawing items ---------- */

function drawItem(ctx, item) {
  if (item.type === "stroke") drawStroke(ctx, item);
  else if (item.type === "stamp") drawStamp(ctx, item, stampDef(item.kind));
  else if (item.type === "text") drawText(ctx, item);
  else if (item.type === "score") drawScore(ctx, item);
  else if (item.type === "qscore") drawQscore(ctx, item);
}

const history = new History(state);
const editor = createInkEditor({
  state,
  history,
  viewOf: (id) => state.pages.get(id),
  allViews: () => state.pages,
  drawItem,
  updateUi,
  onChange: () => {
    // The totals follow the question scores within the same undo step.
    if (syncTotals()) history.record(true);
    refreshAllRows();
  },
  beforeRestore: () => commitEditor(true),
});
const { renderInk, renderPageInk, select, commit, undo, redo } = editor;

const fileItems = (file) => state.items.filter((i) => state.pages.get(i.page)?.file === file);
const scoreOf = (file) => fileItems(file).find((i) => i.type === "score");
const qscoresOf = (file) => fileItems(file).filter((i) => i.type === "qscore").sort((a, b) => a.q - b.q);

// The sum of question scores, as text ("" when no question has a number).
function sumOf(qscores) {
  const points = qscores.map((i) => Number(i.value)).filter(Number.isFinite);
  return points.length ? String(Math.round(points.reduce((a, b) => a + b, 0) * 100) / 100) : "";
}

// Puts each student's question total into their score. Returns true when anything changed.
function syncTotals() {
  let changed = false;
  for (const file of state.files) {
    const qscores = qscoresOf(file);
    const score = scoreOf(file);
    if (!qscores.length || !score) continue;
    const total = sumOf(qscores);
    if (total === score.value) continue;
    const copy = history.edit(score);
    copy.value = total;
    fitWidth(copy);
    renderPageInk(copy.page);
    changed = true;
  }
  return changed;
}

/* ---------- opening PDFs ---------- */

const isZip = (f) => /zip/.test(f.type) || /\.zip$/i.test(f.name);
// Skips the hidden "._name.pdf" files macOS leaves in zips and folders.
const isJunk = (name) => /(^|\/)(__MACOSX\/|\._)/.test(name);

// Expands zips, drops everything that is not a PDF. Returns [{ name, size, bytes }].
async function collectPdfs(fileList) {
  const out = [];
  let skipped = 0;
  for (const f of fileList) {
    const path = f.webkitRelativePath || f.name;
    if (isJunk(path)) continue;
    if (isPdf(f)) {
      out.push({ name: f.name, size: f.size, bytes: new Uint8Array(await f.arrayBuffer()) });
    } else if (isZip(f)) {
      try {
        const entries = await readZip(await f.arrayBuffer(), (n) => /\.pdf$/i.test(n) && !isJunk(n));
        for (const e of entries) {
          out.push({ name: e.name.split("/").pop(), size: e.bytes.length, bytes: e.bytes });
        }
        if (!entries.length) skipped++;
      } catch (err) {
        console.error(err);
        skipped++;
      }
    } else {
      skipped++;
    }
  }
  return { pdfs: out, skipped };
}

async function addFiles(fileList) {
  commitEditor();
  const list = [...fileList];
  if (!list.length) return;
  showStatus("ファイルを読み込み中…", { sticky: true });
  const { pdfs, skipped } = await collectPdfs(list);
  await addPdfs(pdfs, skipped);
}

// pdfs: [{ name, size, bytes }]. Returns the number added.
async function addPdfs(pdfs, skipped = 0) {
  const failed = [];
  let dupes = 0;
  let added = 0;
  for (const [i, src] of pdfs.entries()) {
    if (state.files.some((f) => f.name === src.name && f.size === src.size)) {
      dupes++;
      continue;
    }
    showStatus(`PDFを読み込み中…（${i + 1}/${pdfs.length}）`, { sticky: true });
    try {
      state.files.push(await openSubmission(src));
      added++;
    } catch (err) {
      console.error(err);
      failed.push(isPasswordCancelled(err) ? `${src.name}（パスワード付き）` : src.name);
    }
  }
  showFiles(added);
  showStatus(addedMessage(added, dupes, skipped, failed), { error: !added });
  if (added) {
    autosaveOn = true;
    els.resume.hidden = true;
    scheduleAutosave();
  }
  return added;
}

// One student's PDF, opened, with its place in the list and its pages.
async function openSubmission({ name, size, bytes }) {
  const pdf = await openPdf(bytes.slice(), { name }).promise;
  const file = { id: nextId++, name, size, bytes, pdf, views: [] };
  buildFileView(file);
  for (let num = 1; num <= pdf.numPages; num++) {
    const page = await pdf.getPage(num);
    createPageView(file, num, page.getViewport({ scale: 1 }));
    page.cleanup();
  }
  return file;
}

// Puts the PDFs and the rows of the list in name order, after `added` new ones came in.
function showFiles(added) {
  state.files.sort((a, b) => collator.compare(a.name, b.name));
  for (const file of state.files) {
    els.docs.append(file.section);
    els.fileList.append(file.row);
  }
  els.welcome.hidden = state.files.length > 0;
  const wasEmpty = state.files.length === added;
  if (added) setScale(wasEmpty ? viewer.fitWidthScale() : state.scale);
  if (wasEmpty && added) els.viewer.scrollTop = 0;
  showNames();
  applyFocus();
  refreshAllRows();
  updateCurrent();
  updateUi();
}

function addedMessage(added, dupes, skipped, failed) {
  const notes = [];
  if (added) notes.push(`${added}人分のPDFを追加しました（全${state.files.length}人）`);
  if (dupes) notes.push(`同じファイル${dupes}件は飛ばしました`);
  if (skipped) notes.push(`PDFでないファイル${skipped}件は飛ばしました`);
  if (failed.length) notes.push(`開けなかったPDF: ${failed.join("、")}`);
  if (!notes.length) notes.push("PDFが見つかりませんでした");
  return notes.join("。");
}

/* ---------- keeping work in progress ---------- */

// Marking dozens of students takes a while, and closing the tab by mistake used to lose it all.
// The PDFs and everything written on them are kept in this browser (IndexedDB) a moment after
// each change, and the next visit offers to carry on, the way Excalidraw keeps a drawing.
const SESSION_KEY = "pdf-grade:session";
const fileKey = (f) => `pdf-grade:file:${f.size}:${f.name}`;
let autosaveOn = false; // only once PDFs were added or a session was resumed in this tab
let autosaveTimer = 0;
let savedFileKeys = new Set();

function scheduleAutosave() {
  if (!autosaveOn) return;
  clearTimeout(autosaveTimer);
  autosaveTimer = setTimeout(autosave, 800);
}

async function autosave() {
  if (!state.files.length) return discardSession();
  const keys = state.files.map(fileKey);
  for (const [i, file] of state.files.entries()) {
    if (!savedFileKeys.has(keys[i])) await kvSet(keys[i], { name: file.name, size: file.size, bytes: file.bytes });
  }
  for (const key of savedFileKeys) if (!keys.includes(key)) await kvDelete(key);
  savedFileKeys = new Set(keys);
  const items = state.items.flatMap((item) => {
    const view = state.pages.get(item.page);
    return view ? [{ ...item, page: undefined, file: state.files.indexOf(view.file), num: view.num }] : [];
  });
  await kvSet(SESSION_KEY, { savedAt: Date.now(), files: keys, items, dirty: state.dirty });
}

async function discardSession() {
  const session = await kvGet(SESSION_KEY);
  for (const key of new Set([...(session?.files ?? []), ...savedFileKeys])) await kvDelete(key);
  savedFileKeys = new Set();
  await kvDelete(SESSION_KEY);
}

async function offerResume() {
  const session = await kvGet(SESSION_KEY);
  if (!session?.files?.length || state.files.length) return;
  const when = new Date(session.savedAt).toLocaleString("ja-JP", { month: "numeric", day: "numeric", hour: "numeric", minute: "2-digit" });
  const marked = new Set(session.items.map((i) => i.file)).size;
  const unsaved = session.dirty ? "、まだ保存していません" : "";
  els.resumeText.textContent = `${when} の採点の続きがあります（${session.files.length}人分、書き込み済み ${marked}人${unsaved}）。`;
  els.resume.hidden = false;
}

async function resumeSession() {
  const session = await kvGet(SESSION_KEY);
  els.resume.hidden = true;
  if (!session) return;
  showStatus("前回の続きを読み込み中…", { sticky: true });
  const pdfs = (await Promise.all(session.files.map((key) => kvGet(key)))).filter(Boolean);
  await addPdfs(pdfs);
  const byIndex = session.files.map((key) => state.files.find((f) => fileKey(f) === key));
  state.items = session.items.flatMap(({ file, num, ...item }) => {
    const view = byIndex[file]?.views[num - 1];
    return view ? [{ ...item, page: view.id }] : [];
  });
  state.dirty = session.dirty;
  history.reset();
  for (const view of state.pages.values()) if (view.rendered) renderInk(view);
  refreshAllRows();
  updateUi();
  showStatus(`前回の続きから始めます（${state.files.length}人分）`);
}

// The parts of the screen for one student: their PDF in the viewer and their row in the list.
function buildFileView(file) {
  buildDocSection(file);
  buildFileRow(file);
}

function buildDocSection(file) {
  const title = document.createElement("span");
  title.className = "doc-title";
  const score = document.createElement("span");
  score.className = "doc-score";
  const head = document.createElement("div");
  head.className = "doc-head";
  head.append(title, score);
  const pages = document.createElement("div");
  pages.className = "doc-pages";
  const section = document.createElement("section");
  section.className = "doc";
  section.append(head, pages);
  Object.assign(file, { section, head, headTitle: title, headScore: score, pagesEl: pages });
}

function buildFileRow(file) {
  const name = document.createElement("span");
  name.className = "file-name";
  const meta = document.createElement("span");
  meta.className = "file-meta";
  const jump = document.createElement("button");
  jump.type = "button";
  jump.className = "file-jump";
  jump.title = "この人のPDFへ移動";
  jump.append(name, meta);
  jump.addEventListener("click", () => {
    scrollToFile(file);
    if (window.matchMedia("(max-width: 760px)").matches) toggleFiles(false);
  });
  const dl = rowButton("i-save", "この人のPDFだけ保存", () => saveOne(file));
  const del = rowButton("i-close", "一覧から外す", () => removeFile(file));
  del.classList.add("row-del");
  const row = document.createElement("li");
  row.className = "file-row";
  row.append(jump, dl, del);
  file.row = row;
  file.rowName = name;
  file.rowMeta = meta;
}

function rowButton(icon, title, onClick) {
  const btn = document.createElement("button");
  btn.type = "button";
  btn.className = "btn row-btn";
  btn.innerHTML = `<svg class="i" aria-hidden="true"><use href="#${icon}"/></svg>`;
  btn.title = title;
  btn.setAttribute("aria-label", title);
  btn.addEventListener("click", onClick);
  return btn;
}

function createPageView(file, num, viewport) {
  const el = document.createElement("div");
  el.className = "page";
  const canvas = document.createElement("canvas");
  const ink = document.createElement("canvas");
  ink.className = "ink";
  drawSurface(ink);
  const selbox = document.createElement("div");
  selbox.className = "selbox";
  selbox.hidden = true;
  const resize = document.createElement("div");
  resize.className = "resize";
  resize.title = "ドラッグで大きさを変える";
  selbox.append(resize);
  const label = document.createElement("div");
  label.className = "page-num";
  el.append(canvas, ink, selbox, label);
  file.pagesEl.append(el);

  const view = { id: nextId++, file, num, viewport, el, canvas, ink, selbox, label, rendered: false, task: null };
  ink.addEventListener("pointerdown", (e) => onPointerDown(e, view));
  ink.addEventListener("dblclick", (e) => onDoubleClick(e, view)); // ipad-ok: 「文字」「点数」ボタンを選んでからふれても、同じように書きかえられる
  resize.addEventListener("pointerdown", (e) => editor.onResizeDown(e, view));
  file.views.push(view);
  state.pages.set(view.id, view);
  viewer.add(view);
  return view;
}

function removeFile(file) {
  commitEditor();
  const count = fileItems(file).length;
  if (count && !confirm(`「${file.name}」の書き込み（${count}個）は保存されていません。一覧から外しますか？`)) return;
  for (const view of file.views) {
    viewer.remove(view);
    state.pages.delete(view.id);
  }
  closePdf(file.pdf);
  file.section.remove();
  file.row.remove();
  state.files = state.files.filter((f) => f !== file);
  showNames();
  autosaveOn = true;
  state.items = state.items.filter((i) => state.pages.has(i.page));
  // Undo steps could bring back ink for pages that are gone, so start the history over.
  history.reset();
  if (state.selected && !state.pages.has(state.selected.page)) state.selected = null;
  els.welcome.hidden = state.files.length > 0;
  updateCurrent();
  updateUi();
}

/* ---------- file list ---------- */

function scoreLabel(item) {
  return item.max ? `${item.value}/${item.max}` : `${item.value}点`;
}

// The score shown in the list: the student's score, or the total of their question scores.
function totalLabel(items) {
  const score = items.find((i) => i.type === "score");
  if (score) return scoreLabel(score);
  const total = sumOf(items.filter((i) => i.type === "qscore"));
  return total ? `${total}点` : "";
}

function refreshRow(file, items) {
  const parts = [`${file.views.length}ページ`];
  if (items.length) parts.push(`書き込み${items.length}`);
  file.rowMeta.textContent = parts.join("・");
  file.row.classList.toggle("marked", items.length > 0);
  file.row.dataset.score = file.headScore.textContent = totalLabel(items);
}

// Sorts the items into students once, instead of searching all items for every student.
function refreshAllRows() {
  const byFile = new Map(state.files.map((file) => [file, []]));
  for (const item of state.items) byFile.get(state.pages.get(item.page)?.file)?.push(item);
  let done = 0;
  for (const [file, items] of byFile) {
    refreshRow(file, items);
    if (items.length) done++;
  }
  els.filesCount.textContent = state.files.length
    ? `提出物 ${state.files.length}人（書き込み済み ${done}人）`
    : "提出物";
  els.filesEmpty.hidden = state.files.length > 0;
}

function toggleFiles(show = !document.body.classList.contains("show-files")) {
  document.body.classList.toggle("show-files", show);
  els.filesBtn.setAttribute("aria-pressed", String(show));
}

function updateCurrent() {
  // Answers boxed by question are short, so several fit in the top part of the screen: then
  // the one at the very top is the current one.
  const top = els.viewer.scrollTop + (state.focus ? 40 : els.viewer.clientHeight * 0.3);
  let current = state.files[0] ?? null;
  for (const file of state.files) {
    if (file.section.offsetTop <= top) current = file;
    else break;
  }
  if (current !== state.current) {
    state.current = current;
    for (const file of state.files) file.row.classList.toggle("current", file === current);
    current?.row.scrollIntoView({ block: "nearest" });
  }
  const i = state.files.indexOf(current);
  els.prevBtn.disabled = i <= 0;
  els.nextBtn.disabled = i < 0 || i >= state.files.length - 1;
}

function scrollToFile(file) {
  if (!file) return;
  els.viewer.scrollTop = file.section.offsetTop - 8;
  updateCurrent();
}
function stepFile(delta) {
  commitEditor();
  const i = state.files.indexOf(state.current);
  scrollToFile(state.files[i + delta]);
}

/* ---------- rendering ---------- */

// With dozens of students the page images would fill up memory, so pages far off screen are freed.
const viewer = createPageViewer({
  state,
  viewer: els.viewer,
  zoomLabel: els.zoomLabel,
  views: () => state.pages.values(),
  pdfOf: (view) => view.file.pdf,
  onRender: (view) => {
    const k = pixelScale(view, state.scale);
    view.ink.width = Math.floor(view.viewport.width * k);
    view.ink.height = Math.floor(view.viewport.height * k);
    renderInk(view);
  },
  onRelease: (view) => (view.ink.width = view.ink.height = 0),
  onScale: (view) => {
    editor.updateSelbox(view);
    focusView(view);
  },
});

function setScale(scale) {
  commitEditor();
  viewer.setScale(scale);
}

/* ---------- editing ---------- */

function onPointerDown(e, view) {
  if (e.pointerType === "mouse" && e.button !== 0) return;
  closeMenus();
  if (!FINGER_TOOLS.has(state.tool) && !canDraw(e)) {
    scrollWithFinger(e, els.viewer, { zoom: viewer.pinchZoom });
    return;
  }
  commitEditor();
  const point = editor.pagePoint(e, view);
  const [x, y] = point;
  const tolerance = HIT_PX / state.scale;

  if (state.tool === "area") {
    chooseAreaFrom(e, view, point);
  } else if (state.tool === "pen" || state.tool === "marker") {
    editor.drawStrokeFrom(e, view, point);
  } else if (state.tool === "eraser") {
    editor.eraseFrom(e, view, point);
  } else if (state.tool === "select") {
    editor.selectFrom(e, view, point);
  } else if (state.tool === "stamp") {
    // A press on a stamp moves it; a tap on it still adds a new one on top.
    const hit = editor.itemAt(view.id, x, y, tolerance, ["stamp"]);
    const stamp = newStamp(state.stamp, view.id, x, y);
    if (hit) editor.dragOrTap(e, view, hit, point, () => { state.items.push(stamp); commit(); select(stamp); });
    else editor.placeFrom(e, view, stamp, point);
  } else if (state.tool === "text") {
    e.preventDefault();
    const hit = editor.itemAt(view.id, x, y, tolerance, ["text"]);
    if (hit) {
      editor.dragOrTap(e, view, hit, point, () => openEditor(hit));
    } else {
      const h = state.textSize;
      openEditor({ type: "text", page: view.id, text: "", color: state.color, x, y: y - h / 2, w: 0, h }, true);
    }
  } else if (state.tool === "comment") {
    placeComment(view, x, y);
  } else if (state.tool === "qscore") {
    e.preventDefault();
    const hit = editor.itemAt(view.id, x, y, tolerance, ["qscore"]);
    if (hit) editor.dragOrTap(e, view, hit, point, () => openEditor(hit));
    else openEditor(newQscore(view, x, y), true);
  } else if (state.tool === "score") {
    e.preventDefault();
    pressWithScoreTool(e, view, point, tolerance);
  }
}

// The 点数 tool: each student has one score. With question scores (qscore) it shows their
// total, which is counted, not typed.
function pressWithScoreTool(e, view, point, tolerance) {
  const [x, y] = point;
  const existing = scoreOf(view.file);
  const total = qscoresOf(view.file).length ? sumOf(qscoresOf(view.file)) : null;
  if (existing && existing.page === view.id && hits(existing, x, y, tolerance)) {
    // A press moves the score; a tap types it again.
    editor.dragOrTap(e, view, existing, point, () => total === null && openEditor(existing));
  } else if (existing) {
    // Clicking somewhere else moves the score there.
    const score = history.edit(existing);
    score.page = view.id;
    score.x = x;
    score.y = y - score.h / 2;
    commit();
    renderPageInk(existing.page);
    if (total === null) openEditor(score);
    else renderPageInk(score.page);
  } else if (total !== null) {
    const score = { type: "score", page: view.id, value: total, max: state.scoreMax, color: state.color, x, y: y - SCORE_H / 2, w: 0, h: SCORE_H };
    fitWidth(score);
    state.items.push(score);
    commit();
    renderPageInk(view.id);
  } else {
    openEditor({
      type: "score", page: view.id, value: "", max: state.scoreMax, color: state.color,
      x, y: y - SCORE_H / 2, w: 0, h: SCORE_H,
    }, true);
  }
}

function onDoubleClick(e, view) {
  if (state.tool !== "select") return;
  const [x, y] = editor.pagePoint(e, view);
  const item = editor.itemAt(view.id, x, y, HIT_PX / state.scale, ["text", "score", "qscore"]);
  if (item && !(item.type === "score" && qscoresOf(view.file).length)) openEditor(item);
}

// A question score for the next question: the one after the last placed, or 問1 on another
// student's PDF.
function newQscore(view, x, y) {
  if (view.file !== state.lastQFile && !qscoresOf(view.file).length) setNextQ(1);
  return { type: "qscore", page: view.id, q: state.nextQ, value: "", color: state.color, x, y: y - QSCORE_H / 2, w: 0, h: QSCORE_H };
}

function setNextQ(q) {
  state.nextQ = Math.max(1, Math.min(99, Math.round(q) || 1));
  els.qNext.value = state.nextQ;
}

/* ---------- names and grading by question ---------- */

// What a student is called on screen: their file name, or only a number while names are hidden.
function displayName(file, full = false) {
  if (state.anonymous) return `${state.files.indexOf(file) + 1}番`;
  return full ? file.name : baseName(file.name);
}

function showNames() {
  for (const file of state.files) {
    file.headTitle.textContent = displayName(file, true);
    file.rowName.textContent = displayName(file);
    for (const view of file.views) view.label.textContent = `${displayName(file)}　${view.num} / ${file.pdf.numPages}`;
  }
}

function setAnonymous(on) {
  state.anonymous = on;
  els.anonBtn.setAttribute("aria-pressed", String(on));
  els.anonBtn.classList.toggle("selected", on);
  showNames();
}

// Dragging out a box on one page picks the question: that part of that page is then shown
// for every student, one after another.
function chooseAreaFrom(e, view, [x0, y0]) {
  e.preventDefault();
  const box = document.createElement("div");
  box.className = "area-box";
  view.el.append(box);
  let rect = { x: x0, y: y0, w: 0, h: 0 };
  const { width: W, height: H } = view.viewport;
  trackPointer(e, (ev) => editor.pagePoint(ev, view), ([x, y]) => {
    x = Math.max(0, Math.min(W, x));
    y = Math.max(0, Math.min(H, y));
    rect = { x: Math.min(x0, x), y: Math.min(y0, y), w: Math.abs(x - x0), h: Math.abs(y - y0) };
    const s = state.scale;
    Object.assign(box.style, { left: `${rect.x * s}px`, top: `${rect.y * s}px`, width: `${rect.w * s}px`, height: `${rect.h * s}px` });
  }, (cancelled) => {
    box.remove();
    if (cancelled || rect.w < 10 || rect.h < 10) {
      showStatus("問題の部分を、ドラッグで四角く囲んでください");
      return;
    }
    setFocus({ num: view.num, ...rect }, view.file);
  });
}

function setFocus(focus, keep = state.current) {
  state.focus = focus;
  document.body.classList.toggle("focus-mode", !!focus);
  applyFocus();
  if (state.tool === "area") setTool(state.toolBeforeArea, { hint: false });
  updateUi();
  if (keep) scrollToFile(keep);
  if (focus) showStatus(`全員の ${focus.num}ページの同じ場所を続けて表示しています。「次の人」(N) で進めて採点できます`);
}

function applyFocus() {
  for (const view of state.pages.values()) focusView(view);
}

// Shows only the chosen part of the chosen page, centred; the rest of the page is clipped
// away and takes no room.
function focusView(view) {
  const f = state.focus;
  const style = view.el.style;
  if (!f) {
    style.display = style.clipPath = style.marginTop = style.marginBottom = style.left = "";
    return;
  }
  if (view.num !== f.num) {
    style.display = "none";
    return;
  }
  const s = state.scale;
  const { width: W, height: H } = view.viewport;
  // A page smaller than the chosen box shows what it has.
  const x = Math.min(f.x, W), y = Math.min(f.y, H);
  const right = Math.max(0, W - x - f.w), bottom = Math.max(0, H - y - f.h);
  style.display = "";
  style.clipPath = `inset(${y * s}px ${right * s}px ${bottom * s}px ${x * s}px)`;
  style.marginTop = `${-y * s}px`;
  style.marginBottom = `${-bottom * s}px`;
  style.left = `${(W / 2 - (x + (W - x - right)) / 2) * s}px`;
}

function toggleFocus() {
  commitEditor();
  if (state.focus) {
    setFocus(null);
    showStatus("PDF全体の表示に戻しました");
  } else if (state.tool === "area") {
    setTool(state.toolBeforeArea);
  } else {
    state.toolBeforeArea = state.tool;
    setTool("area");
  }
}

/* ---------- the comment bank ---------- */

function placeComment(view, x, y) {
  if (!state.comment) return;
  const h = state.textSize;
  const item = { type: "text", page: view.id, text: state.comment, color: state.color, x, y: y - h / 2, w: 0, h };
  fitWidth(item);
  state.items.push(item);
  commit();
  renderPageInk(view.id);
}

function renderComments() {
  els.commentList.replaceChildren(...state.comments.map((text, i) => {
    const pick = document.createElement("button");
    pick.type = "button";
    pick.className = "comment-choice";
    pick.classList.toggle("selected", state.tool === "comment" && state.comment === text);
    pick.textContent = text;
    pick.addEventListener("click", () => {
      state.comment = text;
      closeMenus();
      setTool("comment");
    });
    const del = rowButton("i-close", `「${text}」を一覧から消す`, () => {
      state.comments.splice(i, 1);
      saveJson(STORE.comments, state.comments);
      renderComments();
    });
    const li = document.createElement("li");
    li.append(pick, del);
    return li;
  }));
}

function addComment(text) {
  text = text.trim();
  if (!text) return;
  state.comments = [...state.comments.filter((c) => c !== text), text];
  saveJson(STORE.comments, state.comments);
  renderComments();
}

/* ---------- typing text and scores ---------- */

function openEditor(item, isNew = false) {
  commitEditor();
  select(null);
  const view = state.pages.get(item.page);
  if (!view) return;
  const input = document.createElement("input");
  input.type = "text";
  input.className = `inline-edit ${item.type}`;
  input.autocomplete = "off";
  if (item.type === "score" || item.type === "qscore") {
    input.inputMode = "numeric";
    input.maxLength = 6;
    input.placeholder = item.type === "qscore" ? qscoreLabel(item.q) : "点数";
    input.value = item.value;
  } else {
    input.placeholder = "文字を入力";
    input.value = item.text;
  }
  const s = state.scale;
  const fontPx = item.h * (item.type === "text" ? 0.85 : 0.82) * s;
  Object.assign(input.style, {
    left: `${item.x * s}px`,
    top: `${item.y * s}px`,
    height: `${item.h * s}px`,
    fontSize: `${fontPx}px`,
    color: item.color,
    minWidth: `${item.type === "text" ? 8 * fontPx : 3 * fontPx}px`,
  });
  input.addEventListener("keydown", (e) => {
    if (e.isComposing) return;
    if (e.key === "Enter") {
      e.preventDefault();
      commitEditor();
    } else if (e.key === "Escape") {
      e.preventDefault();
      commitEditor(true);
    }
  });
  input.addEventListener("blur", () => commitEditor());
  input.addEventListener("pointerdown", (e) => e.stopPropagation());
  state.editing = { item, input, isNew };
  view.el.append(input);
  renderInk(view);
  input.focus();
  input.select();
}

function commitEditor(cancel = false) {
  const editing = state.editing;
  if (!editing) return;
  state.editing = null;
  let { item } = editing;
  const { input, isNew } = editing;
  input.remove();
  const value = input.value.trim();
  const field = item.type === "text" ? "text" : "value";
  if (!cancel) {
    if (!value) {
      if (!isNew) {
        state.items = state.items.filter((i) => i !== item);
        commit();
      }
    } else if (isNew || value !== item[field]) {
      if (!isNew) item = history.edit(item);
      item[field] = value;
      if (item.type === "score" && isNew) item.max = state.scoreMax;
      fitWidth(item);
      if (isNew) state.items.push(item);
      if (item.type === "qscore" && isNew) {
        state.lastQFile = state.pages.get(item.page).file;
        setNextQ(item.q + 1);
      }
      commit();
    }
  }
  renderPageInk(item.page);
  if (!cancel && value && state.items.includes(item)) select(item);
}

/* ---------- toolbar state ---------- */

function hintForTool() {
  switch (state.tool) {
    case "pen": return "ページの上をなぞって書いてください";
    case "marker": return "線を引きたいところをなぞってください";
    case "eraser": return "消したい線や記号をなぞってください";
    case "stamp": return `押したい場所をクリックしてください（${stampDef(state.stamp).label}）。押した記号はドラッグで動かせます`;
    case "text": return "文字を書きたい場所をクリックして入力し、Enter。書いた文字はドラッグで動かせます";
    case "score": return "点数を入れたい場所をクリックして数字を入力し、Enter（1人に1つ。設問の点があるときは合計が入ります）。置いた点数はドラッグで動かせます";
    case "qscore": return `設問の横をクリックして点を入力し、Enter（次は問${state.nextQ}）。置いた点はドラッグで動かせます`;
    case "comment": return `置きたい場所をクリックしてください（${state.comment}）`;
    case "area": return "採点したい問題の部分を、ドラッグで四角く囲んでください（全員の同じ場所が続けて出ます）";
    default: return "書いたものをドラッグして動かせます。文字・点数はダブルクリックで書き直し";
  }
}

function setTool(tool, { hint = true } = {}) {
  commitEditor();
  state.tool = tool;
  document.body.dataset.tool = tool;
  if (tool !== "select") select(null);
  if (tool === "marker" && state.color !== "#facc15") setColor("#facc15");
  else if (tool !== "marker" && tool !== "select" && tool !== "eraser" && state.color === "#facc15") setColor("#d11a1a");
  renderComments();
  updateUi();
  if (hint && state.files.length) showStatus(hintForTool());
}

function setColor(color) {
  state.color = color;
  const recolors = (item) => !(item.type === "stamp" && stampDef(item.kind).seal);
  editor.changeSelected(recolors, (item) => (item.color = color));
  renderStampChoices();
  updateUi();
}

function updateUi() {
  const open = state.files.length > 0;
  syncToolbar(els, state, history, open);
  els.scoreBtn.classList.toggle("selected", state.tool === "score" || state.tool === "qscore");
  // The marker and the text tool live in 「その他」: show which one is on there.
  els.moreBtn.classList.toggle("selected", MORE_TOOLS.includes(state.tool));
  const focusing = !!state.focus || state.tool === "area";
  els.focusBtn.classList.toggle("selected", focusing);
  els.focusBtn.setAttribute("aria-pressed", String(focusing));
  els.focusBtn.disabled = !open;
  els.focusLabel.textContent = state.focus ? "全体に戻す" : "設問ごと";
  els.saveBtn.disabled = !open || saving;
  els.folderSaveBtn.disabled = !open || saving;
  scheduleAutosave();
}

/* ---------- menus ---------- */

const { close: closeMenus, toggle: toggleMenu } = createMenus(els.stampMenu, els.scoreMenu, els.commentMenu, els.moreMenu);

function renderStampChoices() {
  renderChoices([[els.markList, false], [els.sealList, true]], {
    wide: (def) => def.shape === "rect", // よくできました, 再提出
    wideBox: 110,
    onPick: (def) => {
      state.stamp = def.id;
      closeMenus();
      renderStampChoices();
      setTool("stamp");
    },
  });
}

/* ---------- saving ---------- */

// Returns { bytes, rebuilt } for one student's marked-up PDF.
async function buildPdf(file, progress) {
  const items = fileItems(file);
  if (!items.length) return { bytes: file.bytes, rebuilt: false }; // nothing written: hand back the original
  const { PDFDocument, degrees, BlendMode } = await loadPdfLib();
  const original = await PDFDocument.load(file.bytes, { ignoreEncryption: true });
  const rebuilt = original.isEncrypted;
  const doc = rebuilt ? await rasterizePdf(file.pdf, { onPage: progress }) : original;
  for (const view of file.views) {
    const pageItems = items.filter((i) => i.page === view.id);
    if (!pageItems.length) continue;
    const ink = await renderInkImage(pageItems, view.viewport, drawItem);
    if (!ink) continue;
    const { box } = ink;
    const page = doc.getPage(view.num - 1);
    const image = await doc.embedPng(ink.png);
    // The image's bottom-left corner on screen is its origin in the PDF.
    // Rebuilt pages are already upright, so only the y axis flips.
    const [x, y] = rebuilt
      ? [box.x, view.viewport.height - (box.y + box.h)]
      : view.viewport.convertToPdfPoint(box.x, box.y + box.h);
    page.drawImage(image, {
      x, y, width: box.w, height: box.h,
      rotate: degrees(rebuilt ? 0 : view.viewport.rotation),
      blendMode: BlendMode.Multiply,
    });
  }
  return { bytes: await doc.save(), rebuilt };
}

const outputName = (file) => `${baseName(file.name)}${OUT_SUFFIX}.pdf`;

// Two students can upload files with the same name; keep both in the zip.
function uniqueNames(files) {
  const used = new Set();
  return files.map((file) => {
    let name = outputName(file);
    for (let n = 2; used.has(name.toLowerCase()); n++) name = `${baseName(file.name)}${OUT_SUFFIX}(${n}).pdf`;
    used.add(name.toLowerCase());
    return name;
  });
}

function csvCell(value) {
  const s = String(value ?? "");
  return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

// One row per student. With question scores, a column for each question and the total.
function scoreCsv(names) {
  const questions = Math.max(0, ...state.items.filter((i) => i.type === "qscore").map((i) => i.q));
  const qHeads = Array.from({ length: questions }, (_, i) => qscoreLabel(i + 1));
  const rows = [["ファイル名", ...qHeads, questions ? "合計" : "点数", "満点", "書き込み数"]];
  state.files.forEach((file, i) => {
    const score = scoreOf(file);
    const qscores = qscoresOf(file);
    // Two scores for one question (placed twice by mistake) are added up.
    const points = qHeads.map((_, q) => sumOf(qscores.filter((item) => item.q === q + 1)));
    const total = score?.value ?? sumOf(qscores);
    rows.push([names[i], ...points, total, score?.max ?? "", fileItems(file).length]);
  });
  // BOM so Excel opens the Japanese text correctly.
  return new TextEncoder().encode(`﻿${rows.map((r) => r.map(csvCell).join(",")).join("\r\n")}\r\n`);
}

// Builds every student's PDF in turn and hands each to `write(name, bytes)`.
async function buildAll(write) {
  await document.fonts.ready;
  const names = uniqueNames(state.files);
  let rebuiltCount = 0;
  for (const [i, file] of state.files.entries()) {
    const label = `保存用のPDFを作成中… (${i + 1}/${state.files.length}人)`;
    showStatus(label, { sticky: true });
    const onPage = (num) => showStatus(`${label} 保護されたPDFを画像にしています ${num}/${file.views.length}`, { sticky: true });
    const { bytes, rebuilt } = await buildPdf(file, onPage);
    if (rebuilt) rebuiltCount++;
    await write(names[i], bytes);
  }
  const hasScores = state.items.some((i) => i.type === "score" || i.type === "qscore");
  if (hasScores) await write(`点数一覧_${dateText(new Date(), "")}.csv`, scoreCsv(names));
  return { rebuiltCount, hasScores };
}

let saving = false;
async function guarded(run) {
  if (!state.files.length || saving) return;
  commitEditor();
  select(null);
  saving = true;
  updateUi();
  try {
    await run();
  } catch (err) {
    if (err?.name === "AbortError") {
      hideStatus();
    } else {
      console.error(err);
      showStatus("保存できませんでした。壊れたPDFや、対応していない形式のPDFが含まれている可能性があります", { error: true });
    }
  } finally {
    saving = false;
    updateUi();
  }
}

function doneMessage({ rebuiltCount, hasScores }, where, after = "") {
  let msg = `${state.files.length}人分のPDF${hasScores ? "と点数一覧" : ""}を${where}しました。`;
  if (rebuiltCount) msg += `保護されたPDF${rebuiltCount}件は、元のページを画像にして保存しています。`;
  return msg + after;
}

const saveZip = () => guarded(async () => {
  const entries = [];
  const result = await buildAll((name, bytes) => entries.push({ name, bytes }));
  showStatus("ZIPにまとめています…", { sticky: true });
  download(makeZip(entries), `採点済_${dateText(new Date(), "")}.zip`);
  state.dirty = false;
  showStatus(doneMessage(result, "ZIPで保存", "ダウンロードフォルダを確認してください"));
});

const saveToFolder = () => guarded(async () => {
  const dir = await window.showDirectoryPicker({ mode: "readwrite", id: "pdf-grade-out" });
  const result = await buildAll(async (name, bytes) => {
    const handle = await dir.getFileHandle(name, { create: true });
    const writable = await handle.createWritable();
    await writable.write(bytes);
    await writable.close();
  });
  state.dirty = false;
  showStatus(doneMessage(result, `フォルダ「${dir.name}」に保存`));
});

const saveOne = (file) => guarded(async () => {
  await document.fonts.ready;
  showStatus("PDFを作成中…", { sticky: true });
  const { bytes } = await buildPdf(file);
  download(new Blob([bytes], { type: "application/pdf" }), outputName(file));
  showStatus(`「${outputName(file)}」を保存しました`);
});

/* ---------- toolbar & global events ---------- */

for (const input of [els.fileInput, els.folderInput]) {
  input.addEventListener("change", async () => {
    const files = [...input.files];
    input.value = "";
    await addFiles(files);
  });
}
els.filesBtn.addEventListener("click", () => toggleFiles());
els.filesClose.addEventListener("click", () => toggleFiles(false));

for (const btn of els.tools) {
  const tool = btn.dataset.tool;
  if (tool === "stamp" || tool === "score" || tool === "comment") continue;
  btn.addEventListener("click", () => {
    closeMenus();
    setTool(tool);
  });
}
els.stampBtn.addEventListener("click", () => toggleMenu(els.stampMenu));
els.moreBtn.addEventListener("click", () => toggleMenu(els.moreMenu));
// A pick in 「その他」 closes it, so it does not cover the page being marked.
els.moreMenu.addEventListener("click", (e) => {
  if (e.target.closest("button, label.btn")) closeMenus();
});
els.scoreBtn.addEventListener("click", () => toggleMenu(els.scoreMenu));
els.scoreUse.addEventListener("click", () => {
  closeMenus();
  setTool("score");
});
els.qscoreUse.addEventListener("click", () => {
  closeMenus();
  setTool("qscore");
});
els.qNext.addEventListener("change", () => {
  setNextQ(Number(els.qNext.value));
  state.lastQFile = state.current; // the number chosen here is used on the PDF being marked
});
els.commentBtn.addEventListener("click", () => toggleMenu(els.commentMenu));
els.commentForm.addEventListener("submit", (e) => {
  e.preventDefault();
  addComment(els.commentInput.value);
  els.commentInput.value = "";
});

els.scoreMax.addEventListener("input", () => {
  state.scoreMax = els.scoreMax.value.trim();
  saveJson(STORE.max, state.scoreMax);
});
els.scoreMax.addEventListener("keydown", (e) => {
  if (e.key === "Enter") {
    closeMenus();
    setTool("score");
  }
});

bindToolbar(els, state, editor, setColor);

els.textSize.addEventListener("change", () => {
  state.textSize = Number(els.textSize.value);
  editor.changeSelected((item) => item.type === "text", (item) => {
    item.h = state.textSize;
    fitWidth(item);
  });
});

document.querySelector(".toolbar .group.tools").after(penButtonGroup());
els.zoomIn.addEventListener("click", () => state.files.length && setScale(clampScale(state.scale * 1.2)));
els.zoomOut.addEventListener("click", () => state.files.length && setScale(clampScale(state.scale / 1.2)));
els.prevBtn.addEventListener("click", () => stepFile(-1));
els.nextBtn.addEventListener("click", () => stepFile(1));
els.focusBtn.addEventListener("click", toggleFocus);
els.anonBtn.addEventListener("click", () => setAnonymous(!state.anonymous));
els.saveBtn.addEventListener("click", saveZip);
els.resumeBtn.addEventListener("click", resumeSession);
els.discardBtn.addEventListener("click", () => {
  if (!confirm("前回の採点の続きを消しますか？（元に戻せません）")) return;
  els.resume.hidden = true;
  discardSession();
});
els.folderSaveBtn.addEventListener("click", saveToFolder);
els.folderSaveBtn.hidden = typeof window.showDirectoryPicker !== "function";

let scrollQueued = false;
els.viewer.addEventListener("scroll", () => {
  if (scrollQueued) return;
  scrollQueued = true;
  requestAnimationFrame(() => {
    scrollQueued = false;
    updateCurrent();
  });
});

const SHORTCUTS = { v: "select", p: "pen", m: "marker", e: "eraser", h: "stamp", t: "text", s: "score", q: "qscore", c: "comment" };
document.addEventListener("keydown", (e) => {
  const typing = e.target.closest("input, textarea, select");
  const key = e.key.toLowerCase();
  if (e.ctrlKey || e.metaKey) {
    if (key === "s") {
      e.preventDefault();
      saveZip();
    } else if (typing) {
      return;
    } else if (key === "z" && !e.shiftKey) {
      e.preventDefault();
      undo();
    } else if (key === "y" || (key === "z" && e.shiftKey)) {
      e.preventDefault();
      redo();
    }
    return;
  }
  if (typing || e.altKey) return;
  if (e.key === "Delete" || e.key === "Backspace") {
    if (state.selected) {
      e.preventDefault();
      editor.deleteSelected();
    }
  } else if (e.key === "Escape") {
    closeMenus();
    select(null);
    if (state.tool === "area") setTool(state.toolBeforeArea);
  } else if (key === "n") {
    stepFile(e.shiftKey ? -1 : 1);
  } else if (SHORTCUTS[key]) {
    setTool(SHORTCUTS[key]);
  }
});

window.addEventListener("beforeunload", (e) => {
  if (state.dirty && state.items.length) e.preventDefault();
});

// Drag & drop PDFs (or a zip of them) anywhere on the page.
onFileDrop(addFiles);

// Keeps this tool working without a network once it has been opened.
registerOffline([
  "./",
  "index.html",
  "style.css",
  "app.js",
  "icon.svg",
  "manifest.webmanifest",
  ...OFFLINE.pdfLib,
  ...OFFLINE.pdfjs,
]);

if (window.matchMedia("(max-width: 760px)").matches) toggleFiles(false);
state.scoreMax = loadJson(STORE.max, "");
els.scoreMax.value = state.scoreMax;
state.comments = loadJson(STORE.comments, DEFAULT_COMMENTS);
state.comment = state.comments[0] ?? "";
renderStampChoices();
refreshAllRows();
setTool("pen", { hint: false });
// Seal previews use the system's Japanese font, which may finish loading after first paint.
document.fonts.ready.then(renderStampChoices);
offerResume();

// Hook for automated tests.
window.__pdfGrade = { state, addFiles, buildPdf, saveZip, setScale, setTool, undo, redo, commit, renderInk, stepFile, autosave, resumeSession, scoreCsv, setFocus, setAnonymous };
