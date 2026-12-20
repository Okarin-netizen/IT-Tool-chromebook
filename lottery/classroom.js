// 班分け and 席替え: the two screens that came from the former 名前ルーレット・班分け
// (class-picker/). They split the current list into groups or seat it in a classroom, keeping
// "前の席にしたい人" and "離したい組み合わせ" (the conditions under the list).
// The arithmetic is in seats.js; this file draws the screens and handles clicks.
import { showStatus } from "../shared/js/status.js";
import { copyText } from "../shared/js/clipboard.js";
import { dateText } from "../shared/js/dates.js";
import { arrangeSeats, splitGroups, seatProblems, parseNames, parsePairs, unknownNames } from "./seats.js";

export const MAX_SEATS = 12; // seats across, and rows, at most

const $ = (id) => document.getElementById(id);
const clamp = (n, min, max, fallback) => (Number.isFinite(n) ? Math.min(max, Math.max(min, Math.round(n))) : fallback);
const pairText = (pairs) => pairs.map((p) => p.join("と")).join("、");

// The classroom saved with a list: { cols, rows, frontRows, unused: [seat], plan: [name or ""] }.
export function loadSeats(seats = {}) {
  const cols = clamp(seats.cols, 1, MAX_SEATS, 6);
  const rows = clamp(seats.rows, 1, MAX_SEATS, 6);
  const size = cols * rows;
  const unused = Array.isArray(seats.unused) ? seats.unused.filter((i) => Number.isInteger(i) && i >= 0 && i < size) : [];
  const plan = Array.isArray(seats.plan) && seats.plan.length === size ? seats.plan.map((n) => String(n ?? "")) : [];
  return { cols, rows, frontRows: clamp(seats.frontRows, 1, MAX_SEATS, 2), unused, plan };
}

// list(): the current list { title, front, apart, seats }; names(): its lines;
// settings: { seatView }; save(): stores everything.
export function setUpClassroom({ list, names, settings, save }) {
  const state = { groups: [], unusedMode: false, seatPick: null };
  const conditions = () => ({ front: parseNames(list().front), apart: parsePairs(list().apart) });

  /* ---------- conditions ---------- */

  // Names in the conditions that are not on the list: probably typos.
  function renderConditions() {
    const { front, apart } = conditions();
    const unknown = unknownNames([...front, ...apart.flat()], names());
    $("condition-warn").hidden = !unknown.length;
    $("condition-warn").textContent = `リストにない名前: ${unknown.join("、")}`;
    if (front.length || apart.length) $("conditions").open = true;
  }

  for (const [id, field] of [["front-names", "front"], ["apart-pairs", "apart"]]) {
    $(id).addEventListener("input", () => {
      list()[field] = $(id).value;
      save();
      renderConditions();
      renderSeats();
    });
  }

  /* ---------- 班分け ---------- */

  function clearGroups() {
    state.groups = [];
    $("group-list").replaceChildren();
    $("group-copy").disabled = true;
  }

  function renderGroups() {
    $("group-list").replaceChildren(...state.groups.map((g, i) => {
      const li = document.createElement("li");
      li.className = "group-card";
      const h = document.createElement("h3");
      h.textContent = `${i + 1}班`;
      const count = document.createElement("span");
      count.textContent = `${g.length}人`;
      h.append(count);
      const ul = document.createElement("ul");
      ul.append(...g.map((n) => Object.assign(document.createElement("li"), { textContent: n })));
      li.append(h, ul);
      return li;
    }));
    $("group-copy").disabled = !state.groups.length;
  }

  function makeGroups() {
    const n = Math.floor(Number($("group-n").value));
    if (!(n >= 1)) {
      showStatus("1以上の数を入れてください", { error: true });
      return;
    }
    if (!names().length) return;
    const { groups, broken } = splitGroups(names(), $("group-mode").value, n, conditions().apart);
    state.groups = groups;
    renderGroups();
    if (broken.length) showStatus(`同じ班になった組み合わせがあります: ${pairText(broken)}（班の数を増やすと分けやすくなります）`, { error: true, ms: 8000 });
  }

  $("group-btn").addEventListener("click", makeGroups);
  $("group-copy").addEventListener("click", async () => {
    const text = state.groups.map((g, i) => `${i + 1}班: ${g.join("、")}`).join("\n");
    if (await copyText(text)) showStatus("コピーしました。ドキュメントやClassroomに Ctrl+V で貼り付けられます");
    else showStatus("コピーできませんでした", { error: true });
  });

  /* ---------- 席替え ---------- */

  const seatOptions = () => ({ ...list().seats, ...conditions() });

  // Seat numbers in the order they are shown: from the students' side the teacher's desk is at
  // the top and the front row under it; from the desk everything is turned around.
  function seatOrder({ cols, rows }) {
    const order = Array.from({ length: cols * rows }, (_, i) => i);
    return settings.seatView === "teacher" ? order.reverse() : order;
  }

  function renderSeats() {
    const seats = list().seats;
    const { cols, rows, unused, plan } = seats;
    $("seat-cols").value = cols;
    $("seat-rows").value = rows;
    $("seat-front").value = seats.frontRows;
    $("seat-view").value = settings.seatView;
    $("seats").classList.toggle("teacher-view", settings.seatView === "teacher");
    $("seat-unused").setAttribute("aria-pressed", String(state.unusedMode));
    $("seat-print").disabled = !plan.length;
    const problems = plan.length ? seatProblems(plan, seatOptions()) : { apart: [], front: [] };
    const flagged = new Set([...problems.apart.flat(), ...problems.front]);
    $("seat-grid").style.gridTemplateColumns = `repeat(${cols}, minmax(0, 1fr))`;
    $("seat-grid").replaceChildren(...seatOrder(seats).map((i) => {
      const seat = document.createElement("button");
      seat.type = "button";
      seat.className = "seat";
      seat.dataset.seat = i;
      const off = unused.includes(i);
      const name = plan[i] ?? "";
      seat.classList.toggle("unused", off);
      seat.classList.toggle("front-row", Math.floor(i / cols) < seats.frontRows);
      seat.classList.toggle("picked", state.seatPick === i);
      seat.classList.toggle("problem", flagged.has(name));
      seat.textContent = off ? "" : name;
      seat.setAttribute("aria-label", off ? "使わない席" : name || "空いている席");
      return seat;
    }));
    $("seat-title").textContent = `${list().title}　座席表（${settings.seatView === "teacher" ? "教卓から見た向き" : "生徒から見た向き"}）　${dateText(new Date(), "/")}`;
    $("seat-note").textContent = seatNote(problems);
    $("seat-note").classList.toggle("warn", problems.apart.length + problems.front.length > 0);
  }

  function seatNote(problems) {
    const { plan } = list().seats;
    if (state.unusedMode) return "使わない席をクリックしてください（もう一度クリックで戻ります）。終わったら「使わない席を選ぶ」をもう一度押します。";
    const notes = [];
    if (problems.apart.length) notes.push(`隣どうしの組み合わせ: ${pairText(problems.apart)}`);
    if (problems.front.length) notes.push(`前の席でない人: ${problems.front.join("、")}`);
    const seated = new Set(plan.filter(Boolean));
    const without = plan.length ? names().filter((n) => !seated.has(n)) : [];
    if (without.length) notes.push(`席のない人: ${without.join("、")}（「席を決める」で入ります）`);
    return notes.length ? `${notes.join("。")}。` : "席を2つ続けてクリックすると入れかえられます。";
  }

  function decideSeats() {
    const people = names();
    if (!people.length) return;
    const seats = list().seats;
    const result = arrangeSeats(people, seatOptions());
    if (!result) {
      const free = seats.cols * seats.rows - seats.unused.length;
      showStatus(`席が足りません（${people.length}人に対して${free}席）。席の数を増やしてください`, { error: true });
      return;
    }
    seats.plan = result.plan;
    state.seatPick = null;
    save();
    renderSeats();
    if (result.ok) showStatus("席を決めました");
    else showStatus("条件をすべて満たす並びが見つからなかったので、いちばん近い並びにしました（下の赤い名前）", { error: true, ms: 8000 });
  }

  // Keeps every seat's row and column when the room gets more or fewer seats.
  function resizeSeats(cols, rows) {
    const seats = list().seats;
    const move = (i) => {
      const r = Math.floor(i / seats.cols);
      const c = i % seats.cols;
      return r < rows && c < cols ? r * cols + c : -1;
    };
    seats.unused = seats.unused.map(move).filter((i) => i >= 0);
    if (seats.plan.length) {
      const plan = Array(cols * rows).fill("");
      seats.plan.forEach((name, i) => move(i) >= 0 && (plan[move(i)] = name));
      seats.plan = plan;
    }
    Object.assign(seats, { cols, rows });
  }

  function onSeatClick(i) {
    const seats = list().seats;
    if (state.unusedMode) {
      toggleUnused(seats, i);
    } else if (seats.unused.includes(i) || !seats.plan.length) {
      return;
    } else if (state.seatPick === null || state.seatPick === i) {
      state.seatPick = state.seatPick === i ? null : i;
    } else {
      const j = state.seatPick;
      [seats.plan[i], seats.plan[j]] = [seats.plan[j], seats.plan[i]];
      state.seatPick = null;
    }
    save();
    renderSeats();
    $("seat-grid").querySelector(`[data-seat="${i}"]`)?.focus();
  }

  // A seat someone sits in can be taken out of use only if there is an empty seat to move them to.
  function toggleUnused(seats, i) {
    const k = seats.unused.indexOf(i);
    if (k >= 0) {
      seats.unused.splice(k, 1);
      if (seats.plan.length) seats.plan[i] = "";
      return;
    }
    if (seats.plan[i]) {
      const empty = seats.plan.findIndex((name, j) => !name && j !== i && !seats.unused.includes(j));
      if (empty < 0) {
        showStatus("空いている席がないので、使わない席にできません", { error: true });
        return;
      }
      seats.plan[empty] = seats.plan[i];
      seats.plan[i] = "";
    }
    seats.unused.push(i);
  }

  $("seat-grid").addEventListener("click", (e) => {
    const seat = e.target.closest(".seat");
    if (seat) onSeatClick(Number(seat.dataset.seat));
  });
  $("seat-btn").addEventListener("click", decideSeats);
  $("seat-unused").addEventListener("click", () => {
    state.unusedMode = !state.unusedMode;
    state.seatPick = null;
    renderSeats();
  });
  for (const id of ["seat-cols", "seat-rows"]) {
    $(id).addEventListener("change", () => {
      const seats = list().seats;
      resizeSeats(clamp(Number($("seat-cols").value), 1, MAX_SEATS, seats.cols), clamp(Number($("seat-rows").value), 1, MAX_SEATS, seats.rows));
      save();
      renderSeats();
    });
  }
  $("seat-front").addEventListener("change", () => {
    const seats = list().seats;
    seats.frontRows = clamp(Number($("seat-front").value), 1, MAX_SEATS, seats.frontRows);
    save();
    renderSeats();
  });
  $("seat-view").addEventListener("change", () => {
    settings.seatView = $("seat-view").value;
    save();
    renderSeats();
  });
  $("seat-print").addEventListener("click", () => window.print());

  // After the list changed: forget seats of people taken off it, then draw again.
  function onNamesChanged() {
    const now = names();
    const { plan } = list().seats;
    plan.forEach((name, i) => name && !now.includes(name) && (plan[i] = ""));
    $("group-btn").disabled = !now.length;
    $("seat-btn").disabled = !now.length;
    renderConditions();
    renderSeats();
  }

  // After switching to another list.
  function onListChanged() {
    $("front-names").value = list().front;
    $("apart-pairs").value = list().apart;
    state.seatPick = null;
    clearGroups();
    onNamesChanged();
  }

  return { state, onNamesChanged, onListChanged, makeGroups, decideSeats };
}
