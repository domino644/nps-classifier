"use strict";

// Browser-only conflict review tool: dataset_conflicts.csv in -> verdicts -> CSV out.
// Structures are rendered with RDKit.js, exactly as in the labelling app.
// The data layer lives in data.js so it can be tested outside the browser.

const RDKIT_WASM = "https://cdn.jsdelivr.net/npm/@rdkit/rdkit@2026.9.3/dist/RDKit_minimal.wasm";

const $ = (sel) => document.querySelector(sel);

const state = {
  rdkit: null,
  fileName: null,
  header: [],
  rows: [],
  col: {},
  conflicts: [],
  order: [], // indexes into state.conflicts, in display order
  position: 0, // index into state.order
  decisionIndex: 0,
  dirty: false,
};

const svgCache = new Map();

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

const loaded = () => state.conflicts.length > 0;
const current = () => state.conflicts[state.order[state.position]];

function setDirty(d) {
  state.dirty = d;
  $("#dirty").hidden = !d;
}

// ------------------------------------------------------------ local draft

const draftKey = () => `nps-conflicts-draft:${state.fileName}:${state.rows.length}`;

function encodeDraft() {
  const out = {};
  for (const conflict of state.conflicts) {
    for (const decision of conflict.decisions) {
      if (decision.verdict || decision.note) {
        out[`${conflict.id}\u0001${decision.key}`] = [decision.verdict, decision.note];
      }
    }
  }
  return out;
}

let draftTimer;
function scheduleDraftSave() {
  clearTimeout(draftTimer);
  draftTimer = setTimeout(() => {
    try {
      localStorage.setItem(draftKey(), JSON.stringify({ decisions: encodeDraft(), updated: new Date().toISOString() }));
    } catch (e) {
      toast(`Nie udało się zapisać kopii roboczej: ${e.message}`, true);
    }
  }, 300);
}

function maybeRestoreDraft() {
  let draft;
  try { draft = JSON.parse(localStorage.getItem(draftKey())); } catch { return; }
  if (!draft?.decisions) return;
  const saved = draft.decisions;
  if (JSON.stringify(saved) === JSON.stringify(encodeDraft())) return;
  const n = Object.values(saved).filter(([v]) => v).length;
  const when = new Date(draft.updated).toLocaleString("pl-PL");
  if (!confirm(`Znaleziono lokalną kopię roboczą dla tego pliku (${n} werdyktów, ${when}).\n\nPrzywrócić ją?`)) return;
  for (const conflict of state.conflicts) {
    for (const decision of conflict.decisions) {
      const entry = saved[`${conflict.id}\u0001${decision.key}`];
      if (!entry) continue;
      [decision.verdict, decision.note] = entry;
    }
  }
  setDirty(true);
  toast(`Przywrócono ${n} werdyktów z kopii roboczej`);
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
  const rows = table.slice(1);
  for (const name of [VERDICT_COL, NOTES_COL]) {
    if (!header.includes(name)) header.push(name);
  }
  for (const r of rows) while (r.length < header.length) r.push("");

  let conflicts;
  try {
    conflicts = buildConflicts(header, rows);
  } catch (e) {
    return toast(`To nie wygląda na tabelę konfliktów: ${e.message}`, true);
  }
  if (!conflicts.length) return toast("Nie znalazłem żadnych konfliktów w tym pliku.", true);

  Object.assign(state, {
    fileName: file.name,
    header,
    rows,
    conflicts,
    col: Object.fromEntries(header.map((h, i) => [h, i])),
    position: 0,
    decisionIndex: 0,
  });
  svgCache.clear();
  setDirty(false);
  maybeRestoreDraft();

  const decisions = conflicts.reduce((n, c) => n + c.decisions.length, 0);
  $("#file-name").textContent = `${file.name} · ${conflicts.length} konfliktów · ${decisions} decyzji`;
  $("#empty").hidden = true;
  $("#workspace").hidden = false;
  $("#save-btn").disabled = false;
  reorder();
  render();
}

function saveCSV() {
  if (!loaded()) return;
  applyToRows(state.conflicts, state.rows, state.col);
  const blob = new Blob([toCSV(state.header, state.rows)], { type: "text/csv;charset=utf-8" });
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = state.fileName || "dataset_conflicts.csv";
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  setDirty(false);
  toast(`Pobrano ${a.download}`);
}

// ------------------------------------------------------------ ordering

function reorder() {
  const keep = current();
  let indexes = state.conflicts.map((_, i) => i);
  if ($("#only-open").checked) {
    indexes = indexes.filter((i) => !conflictDone(state.conflicts[i]));
  }
  if ($("#contested-first").checked) {
    indexes.sort((a, b) => Number(state.conflicts[b].contested) - Number(state.conflicts[a].contested));
  }
  state.order = indexes.length ? indexes : state.conflicts.map((_, i) => i);
  const at = keep ? state.order.indexOf(state.conflicts.indexOf(keep)) : -1;
  state.position = at >= 0 ? at : 0;
  $("#total").textContent = state.order.length;
  $("#idx-input").max = state.order.length;
}

// ------------------------------------------------------------ rendering

function renderStructure(smiles) {
  if (!state.rdkit) return `<p class="muted">ładowanie RDKit…</p>`;
  if (!smiles) return `<p class="muted">brak SMILES</p>`;
  if (svgCache.has(smiles)) return svgCache.get(smiles);
  let mol = null;
  let html;
  try {
    mol = state.rdkit.get_mol(smiles) || state.rdkit.get_mol(smiles, JSON.stringify({ sanitize: false }));
    html = mol
      ? mol.get_svg_with_highlights(JSON.stringify({ width: 340, height: 260, addStereoAnnotation: true, clearBackground: false }))
      : `<p class="warning">Nie udało się sparsować SMILES.</p>`;
  } catch (e) {
    html = `<p class="warning">Błąd rysowania: ${escapeHtml(e.message || e)}</p>`;
  } finally {
    mol?.delete();
  }
  svgCache.set(smiles, html);
  return html;
}

function casLink(cas) {
  if (!cas) return `<span class="muted">—</span>`;
  const v = escapeHtml(cas);
  return /^\d+-\d\d-\d$/.test(cas)
    ? `<a href="https://commonchemistry.cas.org/detail?cas_rn=${v}" target="_blank" rel="noopener">${v}</a>`
    : v;
}

function cidLink(cid) {
  if (!cid) return "";
  const v = escapeHtml(cid);
  return ` <a class="cid" href="https://pubchem.ncbi.nlm.nih.gov/compound/${v}" target="_blank" rel="noopener">CID ${v}</a>`;
}

function updateCounts() {
  const s = stats(state.conflicts);
  $("#c-decided").textContent = s.decided;
  $("#c-auto").textContent = s.auto;
  $("#c-open").textContent = s.open;
  $("#c-done").textContent = s.doneConflicts;
  $("#c-conflicts").textContent = s.conflicts;
  const all = s.decided + s.auto + s.open || 1;
  const segs = $("#progress-bar").children;
  segs[0].style.width = `${(100 * s.decided) / all}%`;
  segs[1].style.width = `${(100 * s.auto) / all}%`;
}

function renderStructures(conflict) {
  $("#structures").innerHTML = conflict.structures
    .map((structure) => {
      const sources = [...structure.sources].sort().join(", ");
      return `<div class="card structure" data-letter="${escapeHtml(structure.letter)}">
        <div class="structure-head">
          <span class="letter">${escapeHtml(structure.letter)}</span>
          <span class="formula">${escapeHtml(structure.formula || "")}</span>
          ${structure.usedInDataset ? `<span class="pill used">w zbiorze</span>` : ""}
        </div>
        <div class="svg-box">${renderStructure(structure.smiles)}</div>
        <div class="structure-meta">
          <div><span class="muted">źródła:</span> ${escapeHtml(sources)}</div>
          <div class="mono smiles">${escapeHtml(structure.smiles)}</div>
        </div>
      </div>`;
    })
    .join("");
}

function verdictButtons(conflict, decision) {
  const letters = conflict.structures
    .map((s, i) => {
      const active = decision.verdict === s.letter ? " active" : "";
      const hint = i < 9 ? `<kbd>${i + 1}</kbd>` : "";
      return `<button class="btn vd letter${active}" data-verdict="${escapeHtml(s.letter)}">${escapeHtml(s.letter)} ${hint}</button>`;
    })
    .join("");
  const special = Object.entries(SPECIAL_VERDICTS)
    .map(([value, label]) => {
      const active = decision.verdict === value ? " active" : "";
      const keys = { ok: "<kbd>O</kbd>", "?": "<kbd>U</kbd>", new: "" };
      return `<button class="btn vd special${active}" data-verdict="${escapeHtml(value)}">${escapeHtml(label)} ${keys[value] || ""}</button>`;
    })
    .join("");
  return `${letters}<span class="sep"></span>${special}
    <button class="btn vd clear" data-verdict="">wyczyść <kbd>X</kbd></button>`;
}

function renderDecisions(conflict) {
  $("#decisions").innerHTML = conflict.decisions
    .map((decision, index) => {
      const claims = decision.claims
        .map(
          (claim) => `<tr>
            <td class="letter-cell"><span class="letter small">${escapeHtml(claim.letter)}</span></td>
            <td>${escapeHtml(claim.name)}</td>
            <td>${escapeHtml(claim.source)}</td>
            <td>${casLink(claim.cas)}</td>
            <td class="num">${claim.sourcesAgreeing || ""}</td>
            <td>${claim.pubchemName ? `<span class="match">${escapeHtml(claim.pubchemName)}</span>${cidLink(claim.pubchemNameCid)}` : `<span class="muted">—</span>`}</td>
            <td>${claim.pubchemCas ? `<span class="match">${escapeHtml(claim.pubchemCas)}</span>${cidLink(claim.pubchemCasCid)}` : `<span class="muted">—</span>`}</td>
          </tr>`,
        )
        .join("");
      const auto =
        decision.fromAuto && decision.autoVerdict
          ? `<div class="auto-note ${decision.verdict === decision.autoVerdict ? "" : "overridden"}">
               <b>podpowiedź automatyczna: ${escapeHtml(decision.autoVerdict)}</b>
               ${decision.verdict === decision.autoVerdict ? "" : " (odrzucona)"}
               <span class="muted">${escapeHtml(decision.autoNote)}</span>
             </div>`
          : "";
      const status = decision.verdict
        ? `<span class="pill ${decision.fromAuto && decision.verdict === decision.autoVerdict ? "auto" : "human"}">${escapeHtml(SPECIAL_VERDICTS[decision.verdict] || decision.verdict)}</span>`
        : `<span class="pill none">otwarte</span>`;
      const spellings =
        decision.spellings.length > 1
          ? `<div class="spellings muted">zapisy: ${decision.spellings.map(escapeHtml).join(" · ")}</div>`
          : "";
      return `<div class="card decision${index === state.decisionIndex ? " focused" : ""}" data-index="${index}">
        <div class="decision-head">
          <h3>${escapeHtml(decision.displayName)}</h3>
          ${status}
          ${decision.disputed ? `<span class="pill contested">sporna</span>` : ""}
        </div>
        ${spellings}
        ${auto}
        <table class="claims">
          <thead><tr><th></th><th>nazwa w źródle</th><th>źródło</th><th>CAS</th><th>zgodnych</th><th>PubChem (nazwa)</th><th>PubChem (CAS)</th></tr></thead>
          <tbody>${claims}</tbody>
        </table>
        <div class="verdicts">${verdictButtons(conflict, decision)}</div>
        <label class="note">
          <span>Uwaga <span class="muted">(kolumna <code>notes</code>)</span></span>
          <input type="text" class="note-input" value="${escapeHtml(decision.note)}" placeholder="opcjonalna uwaga do tej nazwy…">
        </label>
      </div>`;
    })
    .join("");
}

function render() {
  if (!loaded()) return;
  const conflict = current();
  if (!conflict) return;
  state.decisionIndex = Math.min(state.decisionIndex, conflict.decisions.length - 1);

  $("#idx-input").value = state.position + 1;
  $("#conflict-title").textContent = `Konflikt ${conflict.id}`;
  $("#conflict-badges").innerHTML =
    `<span class="pill ${conflictDone(conflict) ? "done" : "none"}">${conflictDone(conflict) ? "zamknięty" : "otwarty"}</span>` +
    (conflict.contested ? `<span class="pill contested">PubChem przeczy większości</span>` : "") +
    `<span class="pill plain">${conflict.structures.length} struktury · ${conflict.decisions.length} nazw</span>`;

  renderStructures(conflict);
  renderDecisions(conflict);
  updateCounts();
}

// ------------------------------------------------------------ actions

function setVerdict(decisionIndex, verdict) {
  const conflict = current();
  const decision = conflict.decisions[decisionIndex];
  if (!decision) return;
  if (decision.verdict !== verdict) {
    decision.verdict = verdict;
    setDirty(true);
    scheduleDraftSave();
  }
  if (verdict) {
    const next = conflict.decisions.findIndex((d, i) => i > decisionIndex && !d.verdict);
    state.decisionIndex = next >= 0 ? next : decisionIndex;
  }
  render();
}

function stepConflict(dir) {
  if (!state.order.length) return;
  state.position = (state.position + dir + state.order.length) % state.order.length;
  state.decisionIndex = 0;
  render();
}

function goOpen(dir = 1) {
  const n = state.order.length;
  for (let k = 1; k <= n; k++) {
    const position = (((state.position + dir * k) % n) + n) % n;
    if (!conflictDone(state.conflicts[state.order[position]])) {
      state.position = position;
      state.decisionIndex = 0;
      return render();
    }
  }
  toast("Wszystkie konflikty są rozstrzygnięte");
}

function moveFocus(dir) {
  const conflict = current();
  state.decisionIndex = Math.max(0, Math.min(conflict.decisions.length - 1, state.decisionIndex + dir));
  render();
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
    for (let i = 0; i < state.conflicts.length && hits.length < 50; i++) {
      const conflict = state.conflicts[i];
      if (String(conflict.id) === q) { hits.push({ i, label: `Konflikt ${conflict.id}` }); continue; }
      for (const decision of conflict.decisions) {
        if (decision.claims.some((c) => c.name.toLowerCase().includes(q) || (c.cas || "").includes(q))) {
          hits.push({ i, label: decision.displayName });
          break;
        }
      }
    }
    ul.innerHTML = hits.length
      ? hits
          .map(
            (hit) => `<li data-conflict="${hit.i}"><span>${escapeHtml(hit.label)}</span>
              <span class="idx">#${escapeHtml(state.conflicts[hit.i].id)}</span></li>`,
          )
          .join("")
      : `<li class="meta">brak wyników</li>`;
    ul.hidden = false;
  }, 150);
}

function jumpToConflict(conflictIndex) {
  const at = state.order.indexOf(conflictIndex);
  if (at < 0) {
    $("#only-open").checked = false;
    reorder();
  }
  state.position = Math.max(0, state.order.indexOf(conflictIndex));
  state.decisionIndex = 0;
  render();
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

  document.addEventListener("dragover", (e) => { e.preventDefault(); document.body.classList.add("dragover"); });
  document.addEventListener("dragleave", (e) => { if (!e.relatedTarget) document.body.classList.remove("dragover"); });
  document.addEventListener("drop", (e) => {
    e.preventDefault();
    document.body.classList.remove("dragover");
    const file = e.dataTransfer.files[0];
    if (file) loadFile(file);
  });

  $("#save-btn").addEventListener("click", saveCSV);
  $("#prev-btn").addEventListener("click", () => stepConflict(-1));
  $("#next-btn").addEventListener("click", () => stepConflict(1));
  $("#next-open-btn").addEventListener("click", () => goOpen(1));
  $("#idx-input").addEventListener("change", (e) => {
    state.position = Math.max(0, Math.min(state.order.length - 1, Number(e.target.value) - 1));
    state.decisionIndex = 0;
    render();
  });
  $("#only-open").addEventListener("change", () => { reorder(); render(); });
  $("#contested-first").addEventListener("change", () => { reorder(); render(); });

  $("#decisions").addEventListener("click", (e) => {
    const card = e.target.closest(".decision");
    if (!card) return;
    const index = Number(card.dataset.index);
    const button = e.target.closest(".vd");
    if (button) return setVerdict(index, button.dataset.verdict);
    if (index !== state.decisionIndex) {
      state.decisionIndex = index;
      render();
    }
  });

  $("#decisions").addEventListener("input", (e) => {
    const input = e.target.closest(".note-input");
    if (!input) return;
    const index = Number(e.target.closest(".decision").dataset.index);
    current().decisions[index].note = input.value;
    setDirty(true);
    scheduleDraftSave();
  });

  $("#search-input").addEventListener("input", onSearchInput);
  $("#search-results").addEventListener("click", (e) => {
    const li = e.target.closest("li[data-conflict]");
    if (!li) return;
    jumpToConflict(Number(li.dataset.conflict));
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
    const conflict = current();
    const key = e.key.toLowerCase();
    if (/^[1-9]$/.test(e.key)) {
      const structure = conflict.structures[Number(e.key) - 1];
      if (structure) setVerdict(state.decisionIndex, structure.letter);
    } else if (key === "o") setVerdict(state.decisionIndex, "ok");
    else if (key === "u") setVerdict(state.decisionIndex, "?");
    else if (key === "x") setVerdict(state.decisionIndex, "");
    else if (e.key === "ArrowDown") moveFocus(1);
    else if (e.key === "ArrowUp") moveFocus(-1);
    else if (e.key === "ArrowLeft") stepConflict(-1);
    else if (e.key === "ArrowRight") stepConflict(1);
    else if (key === "n") goOpen(1);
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
      svgCache.clear();
      if (loaded()) render();
    })
    .catch((e) => {
      $("#rdkit-status").textContent = "RDKit niedostępny";
      toast(`Nie udało się załadować RDKit.js: ${e.message || e}`, true);
    });
}

init();
