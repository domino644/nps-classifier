"use strict";

// Static, browser-only labelling tool: CSV in -> labels -> CSV out.
// Structures are rendered with RDKit.js (WebAssembly, loaded from CDN).

const RDKIT_WASM = "https://cdn.jsdelivr.net/npm/@rdkit/rdkit@2026.9.3/dist/RDKit_minimal.wasm";
const LABEL_COL = "Psychoactive";
const NOTE_COL = "Note";
const LABELS = ["yes", "no", "unknown"]; // "" = not labelled
const LABEL_NAMES = { yes: "psychoaktywny", no: "niepsychoaktywny", unknown: "nie wiadomo", "": "nieoznaczony" };
// compact encoding of labels for the localStorage draft
const CODE = { "": ".", yes: "y", no: "n", unknown: "u" };
const DECODE = Object.fromEntries(Object.entries(CODE).map(([k, v]) => [v, k]));
const SEARCH_COLS = ["Name", "CAS", "PubChem CID", "SMILES"];

// The NPS label produced by scripts/label_nps.py. It answers a different
// question than Psychoactive ("is this substance listed as an NPS"), so it is
// shown and edited separately. NPS_SOURCE_COL records whether the value in the
// file is the script's or the reviewer's.
const NPS_COL = "NPS";
const REASON_COL = "Reason";
const NPS_SOURCE_COL = "NPS Source";
const NPS_NAMES = { "1": "NPS", "0": "nie-NPS", "": "brak etykiety" };
const NPS_CODE = { "": ".", "1": "1", "0": "0" };
const NPS_TRUE = new Set(["1", "yes", "true", "nps"]);
const NPS_FALSE = new Set(["0", "no", "false"]);

const $ = (sel) => document.querySelector(sel);

const state = {
  rdkit: null,
  fileName: null,
  header: [],
  rows: [], // array of string arrays
  col: {}, // column name -> index
  labelIdx: -1,
  noteIdx: -1,
  npsIdx: -1,
  reasonIdx: -1,
  npsSrcIdx: -1,
  haystack: [], // lowercase search strings, one per row
  index: 0,
  dirty: false,
};

// ------------------------------------------------------------ CSV

function parseCSV(text) {
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1); // BOM
  const rows = [];
  let row = [];
  let field = "";
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quoted) {
      if (c === '"') {
        if (text[i + 1] === '"') { field += '"'; i++; }
        else quoted = false;
      } else field += c;
    } else if (c === '"') quoted = true;
    else if (c === ",") { row.push(field); field = ""; }
    else if (c === "\n" || c === "\r") {
      if (c === "\r" && text[i + 1] === "\n") i++;
      row.push(field); rows.push(row);
      row = []; field = "";
    } else field += c;
  }
  if (field !== "" || row.length) { row.push(field); rows.push(row); }
  return rows.filter((r) => !(r.length === 1 && r[0] === ""));
}

function toCSV(header, rows) {
  const esc = (v) => (/[",\r\n]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v);
  return [header, ...rows].map((r) => r.map(esc).join(",")).join("\n") + "\n";
}

// ------------------------------------------------------------ helpers

let toastTimer;
function toast(msg, isError = false) {
  const el = $("#toast");
  el.textContent = msg;
  el.classList.toggle("error", isError);
  el.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (el.hidden = true), isError ? 6000 : 2500);
}

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
}

const getLabel = (i) => state.rows[i][state.labelIdx];
const getNps = (i) => state.rows[i][state.npsIdx];
const loaded = () => state.rows.length > 0;

function outputFileName() {
  const stem = (state.fileName || "dataset.csv").replace(/\.csv$/i, "");
  return `${stem.endsWith("_labeled") ? stem : stem + "_labeled"}.csv`;
}

// ------------------------------------------------------------ local draft (autosave)

const draftKey = () => `nps-label-draft:${state.fileName}:${state.rows.length}`;
const encodeLabels = () => state.rows.map((r) => CODE[r[state.labelIdx]] ?? ".").join("");
const encodeNotes = () => {
  const notes = {};
  state.rows.forEach((r, i) => { if (r[state.noteIdx]) notes[i] = r[state.noteIdx]; });
  return notes;
};
const encodeNps = () => state.rows.map((r) => NPS_CODE[r[state.npsIdx]] ?? ".").join("");
const encodeNpsSource = () =>
  state.rows.map((r) => (r[state.npsSrcIdx] === "manual" ? "m" : r[state.npsSrcIdx] ? "a" : ".")).join("");

let draftTimer;
function scheduleDraftSave() {
  clearTimeout(draftTimer);
  draftTimer = setTimeout(() => {
    try {
      localStorage.setItem(
        draftKey(),
        JSON.stringify({
          labels: encodeLabels(),
          notes: encodeNotes(),
          nps: encodeNps(),
          npsSource: encodeNpsSource(),
          updated: new Date().toISOString(),
        }),
      );
    } catch (e) {
      toast(`Nie udało się zapisać kopii roboczej: ${e.message}`, true);
    }
  }, 300);
}

function maybeRestoreDraft() {
  let draft;
  try { draft = JSON.parse(localStorage.getItem(draftKey())); } catch { return; }
  if (!draft?.labels || draft.labels.length !== state.rows.length) return;
  const notes = draft.notes || {};
  const hasNps = draft.nps?.length === state.rows.length && draft.npsSource?.length === state.rows.length;
  if (
    draft.labels === encodeLabels() &&
    JSON.stringify(notes) === JSON.stringify(encodeNotes()) &&
    (!hasNps || (draft.nps === encodeNps() && draft.npsSource === encodeNpsSource()))
  )
    return;
  const n = [...draft.labels].filter((c) => c !== ".").length;
  const nNotes = Object.keys(notes).length;
  const nManual = hasNps ? [...draft.npsSource].filter((c) => c === "m").length : 0;
  const when = new Date(draft.updated).toLocaleString("pl-PL");
  if (!confirm(`Znaleziono lokalną kopię roboczą dla tego pliku (${n} oznaczonych, ${nNotes} notatek, ${nManual} ręcznych etykiet NPS, ${when}).\n\nPrzywrócić ją?`)) return;
  state.rows.forEach((r, i) => {
    r[state.labelIdx] = DECODE[draft.labels[i]] ?? "";
    r[state.noteIdx] = notes[i] ?? "";
    if (hasNps) {
      r[state.npsIdx] = draft.nps[i] === "." ? "" : draft.nps[i];
      r[state.npsSrcIdx] = draft.npsSource[i] === "m" ? "manual" : draft.npsSource[i] === "a" ? "auto" : "";
    }
  });
  setDirty(true);
  toast(`Przywrócono ${n} etykiet, ${nNotes} notatek i ${nManual} ręcznych etykiet NPS z kopii roboczej`);
}

// ------------------------------------------------------------ loading / saving

async function loadFile(file) {
  if (state.dirty && !confirm("Masz niezapisane zmiany (są w kopii roboczej przeglądarki). Wczytać nowy plik?")) return;
  let table;
  try {
    table = parseCSV(await file.text());
  } catch (e) {
    return toast(`Nie udało się wczytać pliku: ${e.message}`, true);
  }
  if (table.length < 2) return toast("Plik jest pusty.", true);

  const header = table[0].map((h) => h.trim());
  if (!header.includes("SMILES")) return toast("CSV nie zawiera kolumny 'SMILES'.", true);
  const rows = table.slice(1);
  const width = header.length;

  let labelIdx = header.indexOf(LABEL_COL);
  if (labelIdx < 0) {
    header.push(LABEL_COL);
    labelIdx = header.length - 1;
  }
  let noteIdx = header.indexOf(NOTE_COL);
  if (noteIdx < 0) {
    header.push(NOTE_COL);
    noteIdx = header.length - 1;
  }
  let npsIdx = header.indexOf(NPS_COL);
  if (npsIdx < 0) {
    header.push(NPS_COL);
    npsIdx = header.length - 1;
  }
  const reasonIdx = header.indexOf(REASON_COL);
  let npsSrcIdx = header.indexOf(NPS_SOURCE_COL);
  const npsSrcIsNew = npsSrcIdx < 0;
  if (npsSrcIsNew) {
    header.push(NPS_SOURCE_COL);
    npsSrcIdx = header.length - 1;
  }
  for (const r of rows) {
    while (r.length < header.length) r.push("");
    const v = r[labelIdx].trim().toLowerCase();
    r[labelIdx] = LABELS.includes(v) ? v : "";
    const nps = r[npsIdx].trim().toLowerCase();
    r[npsIdx] = NPS_TRUE.has(nps) ? "1" : NPS_FALSE.has(nps) ? "0" : "";
    // labels that came with the file are the script's unless marked otherwise
    const src = r[npsSrcIdx].trim().toLowerCase();
    r[npsSrcIdx] = src === "manual" ? "manual" : r[npsIdx] ? "auto" : "";
  }
  const ragged = rows.filter((r) => r.length > header.length).length;

  Object.assign(state, {
    fileName: file.name,
    header,
    rows,
    labelIdx,
    noteIdx,
    npsIdx,
    reasonIdx,
    npsSrcIdx,
    col: Object.fromEntries(header.map((h, i) => [h, i])),
    index: 0,
  });
  const searchIdx = SEARCH_COLS.map((c) => state.col[c]).filter((i) => i !== undefined);
  state.haystack = rows.map((r) => searchIdx.map((i) => r[i]).join("\u0001").toLowerCase());
  setDirty(false);

  maybeRestoreDraft();

  $("#file-name").textContent = `${file.name} · ${rows.length} związków`;
  $("#empty").hidden = true;
  $("#workspace").hidden = false;
  $("#save-btn").disabled = false;
  $("#total").textContent = rows.length;
  $("#idx-input").max = rows.length;
  updateCounts();
  show(0);
  if (ragged) toast(`Uwaga: ${ragged} wierszy ma więcej pól niż nagłówek (szerokość ${width}).`, true);
}

function saveCSV() {
  if (!loaded()) return;
  const blob = new Blob([toCSV(state.header, state.rows)], { type: "text/csv;charset=utf-8" });
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = outputFileName();
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  setDirty(false);
  toast(`Pobrano ${a.download}`);
}

function setDirty(d) {
  state.dirty = d;
  $("#dirty").hidden = !d;
}

// ------------------------------------------------------------ rendering

function updateCounts() {
  const c = { yes: 0, no: 0, unknown: 0, unlabeled: 0 };
  for (const r of state.rows) c[r[state.labelIdx] || "unlabeled"]++;
  for (const k in c) $(`#c-${k}`).textContent = c[k];
  const segs = $("#progress-bar").children;
  ["yes", "no", "unknown"].forEach((k, i) => (segs[i].style.width = `${(100 * c[k]) / state.rows.length}%`));

  let nps = 0;
  let nonNps = 0;
  let manual = 0;
  for (const r of state.rows) {
    if (r[state.npsIdx] === "1") nps++;
    else if (r[state.npsIdx] === "0") nonNps++;
    if (r[state.npsSrcIdx] === "manual") manual++;
  }
  $("#c-nps").textContent = nps;
  $("#c-nonnps").textContent = nonNps;
  $("#c-nps-manual").textContent = manual;
}

function renderStructure(smiles) {
  const box = $("#svg-box");
  const warn = $("#svg-warning");
  warn.hidden = true;
  if (!state.rdkit) return (box.innerHTML = `<p class="muted">ładowanie RDKit…</p>`);
  if (!smiles) return (box.innerHTML = `<p class="muted">brak SMILES</p>`);

  let mol = null;
  try {
    mol = state.rdkit.get_mol(smiles);
    if (!mol) {
      mol = state.rdkit.get_mol(smiles, JSON.stringify({ sanitize: false }));
      if (mol) {
        warn.textContent = "SMILES nie przeszedł sanityzacji RDKit – rysunek może być niepoprawny.";
        warn.hidden = false;
      }
    }
    if (!mol) return (box.innerHTML = `<p class="warning">Nie udało się sparsować SMILES.</p>`);
    box.innerHTML = mol.get_svg_with_highlights(
      JSON.stringify({ width: 520, height: 420, addStereoAnnotation: true, clearBackground: false }),
    );
  } catch (e) {
    box.innerHTML = `<p class="warning">Błąd rysowania: ${escapeHtml(e.message || e)}</p>`;
  } finally {
    mol?.delete();
  }
}

function formatCell(key, value) {
  if (!value) return `<span class="muted">—</span>`;
  const v = escapeHtml(value);
  if (key === "PubChem CID" && /^\d+$/.test(value))
    return `<a href="https://pubchem.ncbi.nlm.nih.gov/compound/${v}" target="_blank" rel="noopener">${v}</a>`;
  if (key === "CAS" && /^\d+-\d\d-\d$/.test(value))
    return `<a href="https://commonchemistry.cas.org/detail?cas_rn=${v}" target="_blank" rel="noopener">${v}</a>`;
  return v;
}

function show(index) {
  if (!loaded()) return;
  index = Math.max(0, Math.min(state.rows.length - 1, index));
  state.index = index;
  const row = state.rows[index];
  const nameIdx = state.col.Name;

  $("#idx-input").value = index + 1;
  $("#c-name").textContent = (nameIdx !== undefined && row[nameIdx]) || "(bez nazwy)";
  const hidden = new Set([state.labelIdx, state.noteIdx, nameIdx, state.npsIdx, state.reasonIdx, state.npsSrcIdx]);
  $("#info-table").innerHTML = state.header
    .map((h, i) =>
      hidden.has(i)
        ? ""
        : `<tr><th>${escapeHtml(h)}</th><td class="${h === "SMILES" ? "mono" : ""}">${formatCell(h, row[i] ?? "")}</td></tr>`,
    )
    .join("");
  $("#note-input").value = row[state.noteIdx] ?? "";
  renderLabel(getLabel(index));
  renderNps(row);
  renderStructure(row[state.col.SMILES]);
}

function renderNps(row) {
  const value = row[state.npsIdx] ?? "";
  const source = row[state.npsSrcIdx] ?? "";
  const badge = $("#nps-badge");
  badge.className = `nps-badge v${value === "" ? "none" : value}`;
  badge.textContent = NPS_NAMES[value];

  const origin = $("#nps-origin");
  if (!value) origin.textContent = "";
  else if (source === "manual") origin.textContent = "etykieta ręczna";
  else origin.textContent = "etykieta automatyczna (scripts/label_nps.py)";
  origin.className = source === "manual" ? "nps-origin manual" : "nps-origin";

  const reason = $("#nps-reason");
  const text = state.reasonIdx >= 0 ? row[state.reasonIdx] : "";
  reason.textContent = text || "";
  reason.hidden = !text;

  document.querySelectorAll("[data-nps]").forEach((b) => b.classList.toggle("active", b.dataset.nps === value));
}

function renderLabel(label) {
  const el = $("#current-label");
  el.className = `current-label ${label}`;
  el.textContent = LABEL_NAMES[label];
  document.querySelectorAll(".lbl").forEach((b) => b.classList.toggle("active", b.dataset.label === label));
}

// ------------------------------------------------------------ navigation & labelling

function findUnlabeled(from, dir) {
  const n = state.rows.length;
  for (let k = 1; k <= n; k++) {
    const i = (((from + dir * k) % n) + n) % n;
    if (!getLabel(i)) return i;
  }
  return null;
}

function goUnlabeled(dir) {
  const i = findUnlabeled(state.index, dir);
  if (i === null) return toast("Wszystkie związki są oznaczone 🎉");
  show(i);
}

function step(dir) {
  if ($("#skip-labeled").checked) goUnlabeled(dir);
  else show(state.index + dir);
}

function setLabel(label) {
  if (!loaded()) return;
  const row = state.rows[state.index];
  if (row[state.labelIdx] !== label) {
    row[state.labelIdx] = label;
    setDirty(true);
    updateCounts();
    scheduleDraftSave();
  }
  renderLabel(label);
  if (label && $("#auto-advance").checked) {
    if ($("#skip-labeled").checked) goUnlabeled(1);
    else if (state.index < state.rows.length - 1) show(state.index + 1);
  }
}

function setNps(value) {
  if (!loaded()) return;
  const row = state.rows[state.index];
  if (row[state.npsIdx] !== value) {
    row[state.npsIdx] = value;
    row[state.npsSrcIdx] = value ? "manual" : "";
    setDirty(true);
    updateCounts();
    scheduleDraftSave();
  }
  renderNps(row);
}

// ------------------------------------------------------------ search

let searchTimer;
function onSearchInput() {
  clearTimeout(searchTimer);
  const q = $("#search-input").value.trim().toLowerCase();
  const ul = $("#search-results");
  if (!q || !loaded()) return (ul.hidden = true);
  searchTimer = setTimeout(() => {
    const hits = [];
    let total = 0;
    state.haystack.forEach((h, i) => {
      if (h.includes(q)) { total++; if (hits.length < 50) hits.push(i); }
    });
    const nameIdx = state.col.Name;
    ul.innerHTML =
      `<li class="meta">${total} wyników${total > hits.length ? ` (pokazano ${hits.length})` : ""}</li>` +
      hits
        .map((i) => {
          const lbl = getLabel(i);
          return `<li data-index="${i}"><span>${escapeHtml(state.rows[i][nameIdx] || "(bez nazwy)")}</span>
            <span class="idx">${lbl ? LABEL_NAMES[lbl] + " · " : ""}#${i + 1}</span></li>`;
        })
        .join("");
    ul.hidden = false;
  }, 150);
}

// ------------------------------------------------------------ wiring

function isTyping(e) {
  const t = e.target;
  return t instanceof HTMLInputElement || t instanceof HTMLTextAreaElement || t.isContentEditable;
}

function init() {
  $("#file-input").addEventListener("change", (e) => {
    const file = e.target.files[0];
    e.target.value = "";
    if (file) loadFile(file);
  });

  // drag & drop anywhere on the page
  document.addEventListener("dragover", (e) => { e.preventDefault(); document.body.classList.add("dragover"); });
  document.addEventListener("dragleave", (e) => { if (!e.relatedTarget) document.body.classList.remove("dragover"); });
  document.addEventListener("drop", (e) => {
    e.preventDefault();
    document.body.classList.remove("dragover");
    const file = e.dataTransfer.files[0];
    if (file) loadFile(file);
  });

  $("#save-btn").addEventListener("click", saveCSV);
  $("#prev-btn").addEventListener("click", () => step(-1));
  $("#next-btn").addEventListener("click", () => step(1));
  $("#next-unlabeled-btn").addEventListener("click", () => goUnlabeled(1));
  $("#idx-input").addEventListener("change", (e) => show(Number(e.target.value) - 1));
  document.querySelectorAll("[data-label]").forEach((b) => b.addEventListener("click", () => setLabel(b.dataset.label)));
  document.querySelectorAll("[data-nps]").forEach((b) => b.addEventListener("click", () => setNps(b.dataset.nps)));

  $("#note-input").addEventListener("input", (e) => {
    if (!loaded()) return;
    state.rows[state.index][state.noteIdx] = e.target.value;
    setDirty(true);
    scheduleDraftSave();
  });

  $("#search-input").addEventListener("input", onSearchInput);
  $("#search-results").addEventListener("click", (e) => {
    const li = e.target.closest("li[data-index]");
    if (!li) return;
    show(Number(li.dataset.index));
    $("#search-results").hidden = true;
  });
  document.addEventListener("click", (e) => {
    if (!e.target.closest(".search")) $("#search-results").hidden = true;
  });

  document.addEventListener("keydown", (e) => {
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "s") {
      e.preventDefault();
      return saveCSV();
    }
    if (isTyping(e) || e.ctrlKey || e.metaKey || e.altKey || !loaded()) return;
    const keyLabels = { 1: "yes", 2: "no", 3: "unknown", 0: "" };
    const keyNps = { q: "1", w: "0", e: "" };
    if (e.key in keyLabels) setLabel(keyLabels[e.key]);
    else if (e.key.toLowerCase() in keyNps) setNps(keyNps[e.key.toLowerCase()]);
    else if (e.key === "ArrowLeft") step(-1);
    else if (e.key === "ArrowRight") step(1);
    else if (e.key.toLowerCase() === "n") goUnlabeled(1);
    else return;
    e.preventDefault();
  });

  window.addEventListener("beforeunload", (e) => {
    if (state.dirty) e.preventDefault();
  });

  window
    .initRDKitModule({ locateFile: () => RDKIT_WASM })
    .then((rdkit) => {
      state.rdkit = rdkit;
      $("#rdkit-status").textContent = `RDKit ${rdkit.version()}`;
      if (loaded()) show(state.index);
    })
    .catch((e) => {
      $("#rdkit-status").textContent = "RDKit niedostępny";
      toast(`Nie udało się załadować RDKit.js: ${e.message || e}`, true);
    });
}

init();
