const COLUMN_NAMES = {
  journal: /^(?:journal(?: name| title)?|full journal title|full title|source title)$/,
  issn: /^(?:issn|print issn|e issn|eissn|electronic issn|issn eissn|issn e issn)$/,
  year: /^(?:jcr year|jif year|metric year|year)$/,
  impact: /^(?:(?:19|20)\d{2} )?(?:jif|journal impact factor)(?: (?:19|20)\d{2})?$/,
  category: /^(?:categories|category|jcr category|web of science category|wos category)$/,
  edition: /^(?:edition|index|citation index)$/,
  rank: /^(?:jif rank|jif ranking|jif rank in category|jcr rank|rank in category)$/,
  quartile: /^(?:jif quartile|jcr quartile|quartile|quartile in category)$/
};

function readCsv(text) {
  const rows = [];
  let row = [];
  let value = "";
  let quoted = false;
  for (let index = 0; index < text.length; index += 1) {
    const character = text[index];
    if (character === '"' && quoted && text[index + 1] === '"') {
      value += '"';
      index += 1;
    } else if (character === '"' && (quoted || !value.trim())) {
      quoted = !quoted;
    } else if (!quoted && character === ",") {
      row.push(value.trim());
      value = "";
    } else if (!quoted && (character === "\n" || character === "\r")) {
      row.push(value.trim());
      rows.push(row);
      row = [];
      value = "";
      if (character === "\r" && text[index + 1] === "\n") index += 1;
    } else {
      value += character;
    }
  }
  if (quoted) throw new Error("The CSV has an unclosed quoted field.");
  if (row.length || value) rows.push([...row, value.trim()]);
  return rows;
}

const cleanHeader = (value) => value.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
const readYear = (value) => /^(?:19|20)\d{2}$/.test(value) ? Number(value) : null;
const splitValues = (value) => value.split(/[;|\r\n]+/).map((part) => part.trim()).filter(Boolean);
const journalKey = (value) => value
  .normalize("NFKC")
  .toLowerCase()
  .replace(/[^\p{Letter}\p{Number}]+/gu, " ")
  .trim();

function readCategories(category, edition, rank, quartile) {
  const categories = splitValues(category);
  const editions = splitValues(edition);
  const ranks = splitValues(rank);
  const quartiles = splitValues(quartile);
  return categories.flatMap((name, index) => {
    const rawRank = ranks.length === categories.length ? ranks[index] : "";
    const cleanRank = /^(?:\d+|=?\d+\s*\/\s*\d+)$/.test(rawRank)
      ? rawRank.replace(/\s+/g, "")
      : null;
    const rawQuartile = quartiles.length === categories.length ? quartiles[index].toUpperCase() : "";
    const cleanQuartile = /^Q[1-4]$/.test(rawQuartile) ? rawQuartile : null;
    if (!cleanRank && !cleanQuartile) return [];
    return [{
      category: name,
      edition: editions.length === categories.length ? editions[index] : "",
      rank: cleanRank,
      quartile: cleanQuartile
    }];
  });
}

export function parseJcrCsv(text, fallbackYear = "") {
  const rows = readCsv(text.replace(/^\uFEFF/, ""));
  const headerIndex = rows.findIndex((row) => {
    const headers = row.map(cleanHeader);
    return headers.some((name) => COLUMN_NAMES.journal.test(name)) &&
      headers.some((name) => COLUMN_NAMES.impact.test(name) || COLUMN_NAMES.rank.test(name) || COLUMN_NAMES.quartile.test(name));
  });
  if (headerIndex < 0) {
    throw new Error("Choose a JCR CSV with journal names and JIF, JIF Rank, or JIF Quartile columns.");
  }
  const headers = rows[headerIndex].map(cleanHeader);
  const column = Object.fromEntries(
    Object.entries(COLUMN_NAMES).map(([key, pattern]) => [key, headers.findIndex((name) => pattern.test(name))])
  );
  const impactColumns = headers.flatMap((name, index) => COLUMN_NAMES.impact.test(name) ? [index] : []);
  if (impactColumns.length > 1) {
    throw new Error("Export one JIF year per CSV to keep each value paired with its year.");
  }
  const headerYear = readYear(headers[column.impact]?.match(/\b(?:19|20)\d{2}\b/)?.[0] ?? "");
  const issnColumns = headers.flatMap((name, index) => COLUMN_NAMES.issn.test(name) ? [index] : []);
  const records = new Map();
  let skipped = 0;

  for (const row of rows.slice(headerIndex + 1)) {
    const journal = row[column.journal] ?? "";
    const key = journalKey(journal);
    if (!key) continue;
    const impact = row[column.impact] ?? "";
    const jif = /^<?\s*\d+(?:\.\d+)?$/.test(impact) ? impact.replace(/\s+/g, "") : null;
    const rank = row[column.rank] ?? "";
    const quartile = row[column.quartile] ?? "";
    const categories = readCategories(row[column.category] ?? "", row[column.edition] ?? "", rank, quartile);
    if (!categories.length && (/\d/.test(rank) || /\bQ[1-4]\b/i.test(quartile))) skipped += 1;
    if (!jif && !categories.length) continue;
    const year = readYear(row[column.year] ?? "") ?? headerYear ?? readYear(fallbackYear);
    if (!year) {
      throw new Error("Enter the four-digit JCR metric year for this CSV.");
    }
    const issns = issnColumns.flatMap((index) =>
      [...(row[index] ?? "").matchAll(/\b(\d{4})-?(\d{3}[\dX])\b/gi)]
        .map((match) => (match[1] + "-" + match[2]).toUpperCase())
    );
    const recordKey = key + "|" + year;
    const record = records.get(recordKey) ?? { journal, issns: [], year, jif: null, categories: [] };
    if (record.issns.length && issns.length && !issns.some((id) => record.issns.includes(id))) {
      throw new Error("A journal title has conflicting ISSNs for the same year. Check the CSV before importing.");
    }
    if (record.jif && jif && Number(record.jif) !== Number(jif) && record.jif !== jif) {
      throw new Error("A journal has conflicting JIF values for the same year. Check the CSV before importing.");
    }
    record.jif ??= jif;
    record.issns = [...new Set([...record.issns, ...issns])];
    for (const category of categories) {
      const existing = record.categories.find((value) => value.category === category.category && value.edition === category.edition);
      if (existing) {
        if ((existing.rank && category.rank && existing.rank !== category.rank) ||
            (existing.quartile && category.quartile && existing.quartile !== category.quartile)) {
          throw new Error("A category has conflicting ranks for the same journal and year.");
        }
        existing.rank ??= category.rank;
        existing.quartile ??= category.quartile;
      } else {
        record.categories.push(category);
      }
    }
    records.set(recordKey, record);
  }
  if (!records.size) {
    throw new Error("No usable journal metrics found. Include Category with JIF Rank or JIF Quartile.");
  }
  return { records: [...records.values()], skipped };
}

function importedSources(importState) {
  if (Array.isArray(importState?.sources)) return importState.sources;
  if (!importState?.records?.length) return [];
  return [{
    id: "legacy",
    name: "Previous JCR import",
    importedAt: importState.importedAt,
    records: importState.records
  }];
}

async function sourceId(records) {
  const bytes = new TextEncoder().encode(JSON.stringify(records));
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

function initializeImport(section) {
  const ext = globalThis.browser ?? globalThis.chrome;
  section.innerHTML = [
    '<h3>JCR CSV files</h3>',
    '<p class="muted">If you have library access to JCR, export your journals with ISSN, Category, JIF, JIF Rank, and JIF Quartile. Add authorized CSVs to use these metrics locally without an API key.</p>',
    '<p class="muted jcr-merge-note">Newer imports take priority when values overlap. Categories from different files can be combined.</p>',
    '<form class="jcr-import-form">',
    '<label class="field">CSV files<input class="jcr-file" type="file" accept=".csv,text/csv" required multiple></label>',
    '<label class="field">Metric year for files without a year<input class="jcr-year" type="text" inputmode="numeric" maxlength="4" placeholder="2025"></label>',
    '<div class="actions"><button class="button primary" type="submit">Add CSV files</button></div>',
    '</form>',
    '<ul class="jcr-sources" aria-label="Imported JCR files"></ul>',
    '<div class="jcr-import-result" role="status">',
    '<p class="jcr-result-summary"></p>',
    '<ul class="jcr-file-notes"></ul>',
    '</div>'
  ].join("");
  const form = section.querySelector("form");
  const fileInput = section.querySelector(".jcr-file");
  const yearInput = section.querySelector(".jcr-year");
  const submit = form.querySelector("button[type=submit]");
  const list = section.querySelector(".jcr-sources");
  const result = section.querySelector(".jcr-import-result");
  const resultSummary = result.querySelector(".jcr-result-summary");
  const resultNotes = result.querySelector(".jcr-file-notes");
  let busy = false;
  const dateFormatter = new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" });
  let receivedStorageChange = false;

  function report(message, notes = [], error = false) {
    result.dataset.error = String(error);
    resultSummary.textContent = message;
    resultNotes.replaceChildren(...notes.map((note) => {
      const item = document.createElement("li");
      item.textContent = note;
      return item;
    }));
  }

  function setBusy(value) {
    busy = value;
    submit.disabled = fileInput.disabled = yearInput.disabled = value;
    for (const button of list.querySelectorAll("button")) button.disabled = value;
  }

  function renderSources(importState) {
    const sources = [...importedSources(importState)].reverse()
      .sort((left, right) => (right.importedAt ?? 0) - (left.importedAt ?? 0));
    list.replaceChildren(...sources.map(({ id, name, importedAt, records }) => {
      const item = document.createElement("li");
      const summary = document.createElement("div");
      const title = document.createElement("p");
      title.className = "jcr-source-name";
      title.textContent = name;
      const detail = document.createElement("p");
      detail.className = "muted jcr-source-detail";
      const years = [...new Set(records.map((record) => record.year))].sort((a, b) => b - a);
      const count = records.length;
      const info = [years.join(", "), count.toLocaleString() + (count === 1 ? " journal record" : " journal records")];
      if (Number.isFinite(importedAt) && importedAt > 0) info.push("Imported " + dateFormatter.format(importedAt));
      detail.textContent = info.join(" · ");
      summary.append(title, detail);
      const button = document.createElement("button");
      button.className = "button jcr-remove";
      button.type = "button";
      button.textContent = "Remove";
      button.dataset.sourceId = id;
      button.setAttribute("aria-label", "Remove " + name);
      button.disabled = busy;
      item.append(summary, button);
      return item;
    }));
  }

  async function updateSources(action, details) {
    const response = await ext.runtime.sendMessage({ type: "update-jcr-sources", action, ...details });
    if (!response || response.error) {
      throw new Error(response?.error || "Couldn’t update the local JCR files.");
    }
    return response;
  }

  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    const files = Array.from(fileInput.files ?? []);
    if (!files.length || busy) return;
    const fallbackYear = yearInput.value.trim();
    setBusy(true);
    report("Checking selected CSV files…");
    try {
      const sources = [];
      const errors = [];
      const warnings = [];
      for (const file of files) {
        try {
          if (file.size > 2 * 1024 * 1024) throw new Error("Choose a CSV under 2 MB.");
          const { records, skipped } = parseJcrCsv(await file.text(), fallbackYear);
          sources.push({ id: await sourceId(records), name: file.name, importedAt: Date.now(), records });
          if (skipped) {
            warnings.push("Some ranks or quartiles in " + file.name + " could not be paired with a category.");
          }
        } catch (error) {
          errors.push("Couldn’t import " + file.name + ". " + error.message);
        }
      }
      if (errors.length) {
        report("The files could not be added. Fix the following and try again.", errors, true);
        return;
      }

      const { added, duplicates } = await updateSources("add", { sources });
      fileInput.value = "";
      const messages = [];
      if (added) messages.push("Added " + added + (added === 1 ? " CSV file." : " CSV files."));
      if (duplicates) messages.push(duplicates + (duplicates === 1 ? " file was" : " files were") + " already imported.");
      report(messages.join(" "), warnings);
    } catch (error) {
      report(error.message, [], true);
    } finally {
      setBusy(false);
    }
  });

  list.addEventListener("click", async (event) => {
    const button = event.target.closest("button[data-source-id]");
    if (!button || busy) return;
    const hadFocus = document.activeElement === button;
    setBusy(true);
    report("");
    try {
      const { removed } = await updateSources("remove", { id: button.dataset.sourceId });
      report(removed ? "CSV file removed." : "The file has already been removed.");
    } catch (error) {
      report(error.message, [], true);
    } finally {
      setBusy(false);
      if (hadFocus) (button.isConnected ? button : submit).focus();
    }
  });

  ext.storage.onChanged?.addListener((changes, area) => {
    if (area !== "local" || !changes.jcrImport) return;
    receivedStorageChange = true;
    renderSources(changes.jcrImport.newValue);
  });
  void ext.storage.local.get("jcrImport").then(({ jcrImport }) => {
    if (!receivedStorageChange) renderSources(jcrImport);
  }).catch((error) => report(error.message, [], true));
}

if (typeof document !== "undefined") {
  const section = document.querySelector("#jcr-import");
  if (section) initializeImport(section);
}
