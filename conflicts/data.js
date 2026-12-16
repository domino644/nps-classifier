"use strict";

// Pure data layer for the conflict review tool: CSV in, conflict objects out,
// CSV back. No DOM access here, so it can be exercised outside the browser.

const VERDICT_COL = "verdict";
const NOTES_COL = "notes";
const REQUIRED_COLS = ["conflict_id", "structure_id", "name", "source", "smiles", "name_key"];
const SPECIAL_VERDICTS = { ok: "bez błędu", "?": "nie wiem", new: "inna struktura" };
const AUTO_NOTE = /^auto rule/i;
const OVERRIDE_NOTE = /^odrzucono podpowiedź/i;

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

/** Split a stored note into the automatic justification and the reviewer's own text. */
function splitNote(note) {
  const parts = String(note || "").split(" | ");
  const auto = parts.find((p) => AUTO_NOTE.test(p) || OVERRIDE_NOTE.test(p)) || "";
  const human = parts.filter((p) => p !== auto).join(" | ");
  return { auto, human };
}

/** Rebuild the stored note from the automatic justification and the reviewer's text. */
function joinNote(decision) {
  const pieces = [];
  if (decision.autoNote) {
    const kept = decision.autoVerdict && decision.verdict !== decision.autoVerdict
      ? `odrzucono podpowiedź automatyczną (${decision.autoVerdict}: ${decision.autoNote})`
      : decision.autoNote;
    pieces.push(kept);
  }
  if (decision.note) pieces.push(decision.note);
  return pieces.join(" | ");
}

/**
 * Group claim rows into conflicts.
 *
 * Each conflict holds the candidate structures (lettered A, B, C ...) and the
 * decisions, one per distinct name: which letter does this name denote?
 */
function buildConflicts(header, rows) {
  const col = Object.fromEntries(header.map((h, i) => [h, i]));
  const missing = REQUIRED_COLS.filter((c) => !(c in col));
  if (missing.length) throw new Error(`brakuje kolumn: ${missing.join(", ")}`);

  const get = (row, name) => (col[name] === undefined ? "" : (row[col[name]] ?? "").trim());
  const byId = new Map();

  rows.forEach((row, rowIndex) => {
    const id = get(row, "conflict_id");
    if (!id) return;
    if (!byId.has(id)) byId.set(id, { id, structures: new Map(), decisions: new Map() });
    const conflict = byId.get(id);

    const letter = get(row, "structure_id");
    if (!conflict.structures.has(letter)) {
      conflict.structures.set(letter, {
        letter,
        smiles: get(row, "smiles"),
        inchi: get(row, "inchi"),
        formula: get(row, "formula"),
        sources: new Set(),
        usedInDataset: get(row, "used_in_dataset") === "1",
      });
    }
    conflict.structures.get(letter).sources.add(get(row, "source"));

    const key = get(row, "name_key");
    if (!conflict.decisions.has(key)) {
      conflict.decisions.set(key, {
        conflictId: id,
        key,
        claims: [],
        rowIndexes: [],
        verdict: "",
        note: "",
        autoNote: "",
        autoVerdict: "",
      });
    }
    const decision = conflict.decisions.get(key);
    decision.rowIndexes.push(rowIndex);
    decision.claims.push({
      rowIndex,
      name: get(row, "name"),
      source: get(row, "source"),
      cas: get(row, "cas"),
      letter,
      sourcesAgreeing: Number(get(row, "sources_agreeing")) || 0,
      pubchemName: get(row, "pubchem_name_match"),
      pubchemNameCid: get(row, "pubchem_name_cid"),
      pubchemCas: get(row, "pubchem_cas_match"),
      pubchemCasCid: get(row, "pubchem_cas_cid"),
    });

    const verdict = get(row, VERDICT_COL);
    if (verdict) decision.verdict = verdict;
    const { auto, human } = splitNote(get(row, NOTES_COL));
    if (auto && !decision.autoNote) decision.autoNote = auto;
    if (human && !decision.note) decision.note = human;
  });

  const conflicts = [];
  for (const conflict of byId.values()) {
    conflict.structures = [...conflict.structures.values()].sort((a, b) =>
      a.letter.localeCompare(b.letter),
    );
    conflict.decisions = [...conflict.decisions.values()];
    for (const decision of conflict.decisions) {
      // a verdict already in the file counts as automatic when it came with an
      // "auto rule ..." note, so the reviewer sees what is a suggestion
      if (decision.autoNote && AUTO_NOTE.test(decision.autoNote)) {
        decision.autoVerdict = decision.verdict;
        decision.fromAuto = true;
      }
      decision.displayName = decision.claims
        .map((c) => c.name)
        .filter((v, i, a) => a.indexOf(v) === i)
        .sort((a, b) => a.length - b.length)[0] || decision.key;
      decision.spellings = decision.claims
        .map((c) => c.name)
        .filter((v, i, a) => a.indexOf(v) === i);
      const pubchem = decision.claims.map((c) => c.pubchemName).filter(Boolean);
      decision.pubchemLetter = new Set(pubchem).size === 1 ? pubchem[0] : "";
      const backing = new Map();
      for (const claim of decision.claims) {
        if (!backing.has(claim.letter)) backing.set(claim.letter, new Set());
        backing.get(claim.letter).add(claim.source);
      }
      decision.backing = backing;
      decision.disputed = backing.size > 1;
    }
    // a conflict is interesting when PubChem disagrees with the source majority
    conflict.contested = conflict.decisions.some((d) => {
      if (!d.pubchemLetter || !d.disputed) return false;
      const counts = [...d.backing.entries()].map(([letter, s]) => [letter, s.size]);
      const best = Math.max(...counts.map(([, n]) => n));
      const leaders = counts.filter(([, n]) => n === best).map(([letter]) => letter);
      return leaders.length === 1 && leaders[0] !== d.pubchemLetter;
    });
    conflicts.push(conflict);
  }
  return conflicts;
}

const isDecided = (decision) => Boolean(decision.verdict);
const conflictDone = (conflict) => conflict.decisions.every(isDecided);

function stats(conflicts) {
  let decided = 0;
  let auto = 0;
  let open = 0;
  let doneConflicts = 0;
  for (const conflict of conflicts) {
    for (const decision of conflict.decisions) {
      if (!decision.verdict) open++;
      else if (decision.fromAuto && decision.verdict === decision.autoVerdict) auto++;
      else decided++;
    }
    if (conflictDone(conflict)) doneConflicts++;
  }
  return { decided, auto, open, doneConflicts, conflicts: conflicts.length };
}

/** Write the decisions back into the raw rows, ready for serialisation. */
function applyToRows(conflicts, rows, col) {
  for (const conflict of conflicts) {
    for (const decision of conflict.decisions) {
      const note = joinNote(decision);
      for (const index of decision.rowIndexes) {
        rows[index][col[VERDICT_COL]] = decision.verdict;
        rows[index][col[NOTES_COL]] = note;
      }
    }
  }
  return rows;
}

if (typeof module === "object" && module.exports) {
  module.exports = {
    parseCSV, toCSV, buildConflicts, stats, applyToRows, splitNote, joinNote,
    isDecided, conflictDone, SPECIAL_VERDICTS, VERDICT_COL, NOTES_COL,
  };
}
