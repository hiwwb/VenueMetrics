const ext = globalThis.browser ?? globalThis.chrome;
const CLARIVATE_ROOT = "https://api.clarivate.com/apis/wos-journals/v1";
const CROSSREF_ROOT = "https://api.crossref.org/works";
// Leave headroom below the public limits for single records and title searches.
const CROSSREF_REQUEST_INTERVAL_MS = 350;
const CROSSREF_TITLE_INTERVAL_MS = 1500;
const CROSSREF_MIN_COOLDOWN_MS = 60_000;
const MONTH_MS = 30 * 24 * 60 * 60 * 1000;
const RANKING_DATA_REVISION = 2;
const DEFAULT_CCF_URL =
  "https://gist.githubusercontent.com/ayusdixit/3dac1dcc26ece8a2ddbe3da019d671ea/raw/CCF_Ranking_2026.json";
const DEFAULT_ICORE_URL =
  "https://portal.core.edu.au/conf-ranks/?search=&by=all&source=ICORE2026&sort=atitle&page=1";
const PVLDB_TITLE = "Proceedings of the VLDB Endowment";
const PVLDB_ISSN = "2150-8097";
const PVLDB_VENUE_KEY = "journals/pvldb";
let clarivateQueue = Promise.resolve();
let lastClarivateRequestAt = 0;
let crossrefQueue = Promise.resolve();
let lastCrossrefRequestAt = 0;
let lastCrossrefTitleRequestAt = 0;
let crossrefCooldownUntil = 0;
const journalRequests = new Map();
let journalCacheWriteQueue = Promise.resolve();
let rankingRefreshPromise = null;
let settingsUpdateQueue = Promise.resolve();
let jcrSourceUpdateQueue = Promise.resolve();

const normalize = (value) =>
  String(value ?? "")
    .normalize("NFKD")
    .replace(/\p{Diacritic}/gu, "")
    .toLowerCase()
    .replace(/&/g, " and ")
    .replace(/[^a-z0-9]+/g, " ")
    .trim()
    .replace(/\s+/g, " ");

async function getLocal(keys) {
  return ext.storage.local.get(keys);
}

async function setLocal(values) {
  return ext.storage.local.set(values);
}

async function getSettings() {
  const { settings = {} } = await getLocal("settings");
  return {
    ...settings,
    apiKey: settings.apiKey ?? "",
    jcrYear: settings.jcrYear ?? "latest",
    ccfUrl: settings.ccfUrl ?? DEFAULT_CCF_URL,
    icoreUrl: settings.icoreUrl ?? DEFAULT_ICORE_URL,
    crossrefEnabled: settings.crossrefEnabled ?? true
  };
}

function updateSettings(patch) {
  const operation = settingsUpdateQueue.then(async () => {
    const { settings = {} } = await getLocal("settings");
    const merged = { ...settings, ...patch };
    for (const key of ["badges", "pausedHosts", "appearance"]) {
      if (patch[key]) merged[key] = { ...settings[key], ...patch[key] };
    }
    const colorChanges = patch.appearance?.colors;
    if (colorChanges) {
      const savedColors = settings.appearance?.colors ?? {};
      const colors = { ...savedColors };
      for (const source of ["ccf", "icore", "jcr"]) {
        if (colorChanges[source]) colors[source] = { ...savedColors[source], ...colorChanges[source] };
      }
      merged.appearance.colors = colors;
    }
    await setLocal({ settings: merged });
    return getSettings();
  });
  settingsUpdateQueue = operation.catch(() => {});
  return operation;
}

function clarivate(path) {
  const runRequest = async () => {
    const { apiKey } = await getSettings();
    if (!apiKey) {
      throw new Error("Add your Clarivate API key in the extension settings.");
    }

    const wait = Math.max(0, 250 - (Date.now() - lastClarivateRequestAt));
    if (wait) await new Promise((resolve) => setTimeout(resolve, wait));
    lastClarivateRequestAt = Date.now();

    const response = await fetch(`${CLARIVATE_ROOT}${path}`, {
      headers: { "X-ApiKey": apiKey }
    });
    if (!response.ok) {
      const body = await response.text();
      const detail = body.slice(0, 300);
      throw new Error(
        response.status === 401
          ? "Clarivate rejected the API key. Check that the key is active and entitled to the Web of Science Journals API."
          : `Clarivate API returned HTTP ${response.status}${detail ? `: ${detail}` : ""}`
      );
    }
    return response.json();
  };

  const request = clarivateQueue.then(runRequest, runRequest);
  clarivateQueue = request.catch(() => {});
  return request;
}

function paperTitleSimilarity(left, right) {
  const leftTitle = normalize(left);
  const rightTitle = normalize(right);
  if (!leftTitle || !rightTitle) return 0;
  if (leftTitle === rightTitle) return 1;

  const leftWords = leftTitle.split(" ");
  const rightWords = rightTitle.split(" ");
  let previous = Array(rightWords.length + 1).fill(0);
  for (const word of leftWords) {
    const current = [0];
    for (let index = 1; index <= rightWords.length; index += 1) {
      current[index] =
        word === rightWords[index - 1]
          ? previous[index - 1] + 1
          : Math.max(previous[index], current[index - 1]);
    }
    previous = current;
  }
  const sharedWords = previous[rightWords.length];
  // Publisher metadata sometimes joins or splits words in an otherwise identical title.
  if (sharedWords >= 2 && leftWords.join("") === rightWords.join("")) return 0.99;
  return (2 * sharedWords) / (leftWords.length + rightWords.length);
}

function normalizeIssns(...values) {
  const issns = values.flat().map((value) =>
    String(value ?? "").trim().replace(/[\s-]/g, "").toUpperCase()
  );
  return [...new Set(issns.filter((issn) => /^\d{7}[\dX]$/.test(issn)))]
    .map((issn) => issn.slice(0, 4) + "-" + issn.slice(4));
}

function normalizeDoi(value) {
  const doi = String(value ?? "").trim()
    .replace(/^(?:https?:\/\/(?:dx\.)?doi\.org\/|doi:\s*)/i, "");
  return /^10\.\d{4,9}\/[^\s]+$/i.test(doi) ? doi.toLowerCase() : "";
}

function normalizeVenueKey(value) {
  const match = String(value ?? "").trim().match(
    /^(?:(?:https?:\/\/(?:www\.)?dblp\.(?:org|uni-trier\.de))?\/db\/)?(conf|journals)\/([\w.+-]+)(?:[/?#]|$)/i
  );
  return match ? match[1].toLowerCase() + "/" + match[2] : "";
}

function crossrefCandidate(item = {}) {
  const eventName = item.event?.name?.trim() ?? "";
  const eventAcronym = item.event?.acronym?.trim() ?? "";
  const seriesTitle = item["container-title"]?.[0]?.trim() ?? "";
  const conference = item.type === "proceedings-article" ||
    (item.type === "book-chapter" && isConferenceName(eventName || seriesTitle));
  const kind = conference ? "conference" : item.type === "journal-article" ? "journal" : "unknown";
  const containerTitle = conference ? eventName || seriesTitle || eventAcronym : seriesTitle;
  const venueNames = conference ? [containerTitle, seriesTitle, eventAcronym] : [containerTitle];
  const editionNames = conference ? [eventName, seriesTitle] : [seriesTitle];

  return {
    title: item.title?.[0] ?? "",
    containerTitle,
    venueNames: [...new Set(venueNames.filter(Boolean))],
    doi: normalizeDoi(item.DOI),
    issns: kind === "journal" ? normalizeIssns(item.ISSN ?? []) : [],
    kind,
    workType: item.type ?? "",
    workshop: editionNames.some(isWorkshopName),
    companion: editionNames.some(isCompanionName),
    year: item.published?.["date-parts"]?.[0]?.[0] ??
      item.issued?.["date-parts"]?.[0]?.[0] ?? null,
    firstAuthor: normalize(item.author?.[0]?.family),
    score: Number(item.score ?? 0)
  };
}

function isPublishedWork(candidate) {
  return candidate?.containerTitle && (candidate.kind !== "unknown" || !candidate.workType);
}

function crossrefRetryTime(response) {
  const now = Date.now();
  const retryAfter = response.headers.get("Retry-After")?.trim() ?? "";
  const requestedTime = /^\d+$/.test(retryAfter) ? now + Number(retryAfter) * 1000 : Date.parse(retryAfter);
  const minimum = now + CROSSREF_MIN_COOLDOWN_MS;
  return Number.isFinite(requestedTime) ? Math.max(minimum, requestedTime) : minimum;
}

function getCrossrefMetadata(key, path, parse) {
  const request = crossrefQueue.then(async () => {
    const { crossrefVenueCache = {}, crossrefCooldownUntil: savedCooldownUntil = 0 } =
      await getLocal(["crossrefVenueCache", "crossrefCooldownUntil"]);
    const cacheKey = "v2:" + key;
    const previous = crossrefVenueCache[cacheKey];
    if (previous && Date.now() - previous.fetchedAt < MONTH_MS) {
      return { value: previous.value };
    }

    crossrefCooldownUntil = Math.max(crossrefCooldownUntil, savedCooldownUntil);
    if (crossrefCooldownUntil > Date.now()) return { retryAt: crossrefCooldownUntil };

    const titleSearch = path.startsWith("?");
    const nextRequest = lastCrossrefRequestAt + CROSSREF_REQUEST_INTERVAL_MS;
    const nextTitleSearch = titleSearch ? lastCrossrefTitleRequestAt + CROSSREF_TITLE_INTERVAL_MS : 0;
    const wait = Math.max(0, Math.max(nextRequest, nextTitleSearch) - Date.now());
    if (wait) await new Promise((resolve) => setTimeout(resolve, wait));
    lastCrossrefRequestAt = Date.now();
    if (titleSearch) lastCrossrefTitleRequestAt = lastCrossrefRequestAt;

    const response = await fetch(CROSSREF_ROOT + path);
    if (response.status === 429) {
      crossrefCooldownUntil = crossrefRetryTime(response);
      await setLocal({ crossrefCooldownUntil });
      return { retryAt: crossrefCooldownUntil };
    }
    if (!response.ok && response.status !== 404) {
      throw new Error("Crossref API returned HTTP " + response.status + ".");
    }
    const value = response.ok ? parse((await response.json()).message) : null;
    const entries = Object.entries({
      ...crossrefVenueCache,
      [cacheKey]: { fetchedAt: Date.now(), value }
    });
    entries.sort(([, left], [, right]) => right.fetchedAt - left.fetchedAt);
    await setLocal({ crossrefVenueCache: Object.fromEntries(entries.slice(0, 300)) });
    return { value };
  });
  crossrefQueue = request.catch(() => {});
  return request;
}

async function lookupCrossrefVenue(message, venueKind) {
  const paperTitle = String(message.paperTitle ?? "").trim();
  const doi = normalizeDoi(message.doi);
  let retryAt;
  if (doi) {
    const path = "/" + doi.split("/").map(encodeURIComponent).join("/");
    const doiResult = await getCrossrefMetadata("doi:" + doi, path, crossrefCandidate);
    const candidate = doiResult.value;
    retryAt = doiResult.retryAt;
    if (isPublishedWork(candidate) &&
        (!paperTitle || !candidate.title || paperTitleSimilarity(paperTitle, candidate.title) >= 0.7)) {
      return { work: { ...candidate, method: "Crossref DOI lookup" } };
    }
  }

  const normalizedTitle = normalize(paperTitle);
  if (!normalizedTitle) return { retryAt };
  const params = new URLSearchParams({
    "query.title": paperTitle,
    rows: "5",
    select: "title,container-title,score,DOI,ISSN,type,event,issued,published,author"
  });
  const titleResult = await getCrossrefMetadata(
    "title:" + normalizedTitle,
    "?" + params,
    (response) => (response?.items ?? []).map(crossrefCandidate)
  );
  retryAt = titleResult.retryAt ?? retryAt;

  const year = Number(message.publicationYear);
  const author = " " + normalize(message.author) + " ";
  const results = (titleResult.value ?? [])
    .filter((candidate) => candidate.title && isPublishedWork(candidate))
    .map((candidate) => {
      const similarity = paperTitleSimilarity(paperTitle, candidate.title);
      const yearMatches = year && year === candidate.year;
      const authorMatches = candidate.firstAuthor && author.includes(" " + candidate.firstAuthor + " ");
      const kindMatches = venueKind !== "unknown" && venueKind === candidate.kind;
      return {
        ...candidate,
        similarity,
        confidence: similarity + (yearMatches ? 0.025 : 0) + (authorMatches ? 0.05 : 0) +
          (kindMatches ? 0.01 : 0)
      };
    })
    .filter((candidate) => candidate.similarity >= 0.9)
    .sort((left, right) => right.confidence - left.confidence || right.score - left.score);
  const [best] = results;
  if (!best) return { retryAt };
  const competing = results.some((candidate) =>
    best.confidence - candidate.confidence < 0.02 &&
    (normalize(best.containerTitle) !== normalize(candidate.containerTitle) ||
      best.workshop !== candidate.workshop || best.companion !== candidate.companion ||
      best.kind !== candidate.kind)
  );
  return competing ? { retryAt } : { work: { ...best, method: "Crossref title lookup" } };
}

function journalCacheKey(title, issns, year) {
  return "journal:" + (issns[0] || normalize(title)) + "|" + year;
}

async function lookupJournal(title, issns = [], forceRefresh = false) {
  const normalizedTitle = normalize(title);
  if (!normalizedTitle && !issns.length) return null;

  const { jcrYear } = await getSettings();
  const cacheKey = journalCacheKey(title, issns, jcrYear);
  const { journalCache = {} } = await getLocal("journalCache");
  const previous = journalCache[cacheKey];
  if (!forceRefresh && previous && Date.now() - previous.fetchedAt < MONTH_MS) {
    return previous.value;
  }
  if (journalRequests.has(cacheKey)) return journalRequests.get(cacheKey);

  const request = fetchJournalReport(title, normalizedTitle, issns, jcrYear, cacheKey);
  journalRequests.set(cacheKey, request);
  try {
    return await request;
  } finally {
    journalRequests.delete(cacheKey);
  }
}

async function fetchJournalReport(title, normalizedTitle, issns, jcrYear, cacheKey) {
  let journal = null;
  let journalId = null;
  for (const query of [...issns, title].filter(Boolean)) {
    const params = new URLSearchParams({ q: query, limit: "10" });
    const search = await clarivate("/journals?" + params);
    const hits = (search.hits ?? []).filter((hit) =>
      /^\/journals\/[\w%-]+$/.test(hit.self ?? "") &&
      (issns.includes(query) || normalize(hit.name) === normalizedTitle ||
        (hit.id && normalize(hit.id) === normalizedTitle))
    );
    for (const hit of hits) {
      const record = await clarivate(hit.self);
      const recordIssns = normalizeIssns(record.issn, record.eIssn, record.previousIssn ?? []);
      if (issns.length && !issns.some((issn) => recordIssns.includes(issn))) continue;
      if (journalId && journalId !== hit.self) return null;
      journal = record;
      journalId = hit.self;
    }
    if (journal) break;
  }

  let value = null;
  const reports = journal?.journalCitationReports ?? [];
  const requestedYear = jcrYear === "latest"
    ? Math.max(0, ...reports.map((report) => Number(report.year)).filter(Number.isInteger))
    : Number(jcrYear);
  if (journal && reports.some((report) => Number(report.year) === requestedYear)) {
    const report = await clarivate(journalId + "/reports/year/" + requestedYear);
    const jif = report.metrics?.impactMetrics?.jif ?? null;
    const categories = (report.ranks?.jif ?? []).map(({ category, edition, quartile, rank }) =>
      ({ category, edition, quartile, rank })
    );
    if (jif !== null || categories.length) {
      value = {
        journal: journal.name,
        year: report.year ?? requestedYear,
        jif,
        categories,
        issns: normalizeIssns(journal.issn, journal.eIssn),
        source: "clarivate"
      };
    }
  }

  const write = journalCacheWriteQueue.then(async () => {
    const { journalCache = {} } = await getLocal("journalCache");
    const entries = Object.entries({
      ...journalCache,
      [cacheKey]: { title, issns, journalId, fetchedAt: Date.now(), value }
    });
    entries.sort(([, left], [, right]) => right.fetchedAt - left.fetchedAt);
    await setLocal({ journalCache: Object.fromEntries(entries.slice(0, 300)) });
  });
  journalCacheWriteQueue = write.catch(() => {});
  await write;
  return value;
}

const LEGACY_JCR_SOURCE_ID = "legacy";

function importedJcrSources(storedImport) {
  if (Array.isArray(storedImport?.sources)) return storedImport.sources;
  if (!Array.isArray(storedImport?.records) || !storedImport.records.length) return [];
  return [{
    id: LEGACY_JCR_SOURCE_ID,
    name: "Previous JCR import",
    importedAt: storedImport.importedAt,
    records: storedImport.records
  }];
}

function updateJcrSources(message) {
  const operation = jcrSourceUpdateQueue.then(async () => {
    const { jcrImport } = await getLocal("jcrImport");
    const sources = [...importedJcrSources(jcrImport)];
    if (message.action === "remove") {
      const remaining = sources.filter((source) => source.id !== message.id);
      const removed = remaining.length !== sources.length;
      if (removed) await setLocal({ jcrImport: { sources: remaining } });
      return { removed };
    }

    if (message.action !== "add" || !Array.isArray(message.sources)) {
      throw new Error("Choose a JCR CSV to add or remove.");
    }

    const ids = new Set(sources.map((source) => source.id));
    let added = 0;
    let duplicates = 0;
    for (const source of message.sources) {
      if (typeof source?.id !== "string" || !source.id || source.id === LEGACY_JCR_SOURCE_ID ||
          typeof source.name !== "string" || !source.name.trim() ||
          !Array.isArray(source.records) || !source.records.length) {
        throw new Error("A JCR source is missing its file name, identifier, or journal records.");
      }
      if (ids.has(source.id)) {
        duplicates += 1;
        continue;
      }
      const { id, name, records } = source;
      const importedAt = Number.isFinite(source.importedAt) ? source.importedAt : Date.now();
      ids.add(id);
      sources.push({ id, name, importedAt, records });
      added += 1;
    }

    if (added) await setLocal({ jcrImport: { sources } });
    return { added, duplicates };
  });
  jcrSourceUpdateQueue = operation.catch(() => {});
  return operation;
}

function linkedJournalRecords(records, initialIssns) {
  const byIssn = new Map();
  for (const record of records) {
    for (const issn of record.issns) {
      if (!byIssn.has(issn)) byIssn.set(issn, []);
      byIssn.get(issn).push(record);
    }
  }

  const linked = new Set();
  const reachableIssns = new Set(initialIssns);
  for (const issn of reachableIssns) {
    for (const record of byIssn.get(issn) ?? []) {
      if (linked.has(record)) continue;
      linked.add(record);
      for (const relatedIssn of record.issns) reachableIssns.add(relatedIssn);
    }
  }
  return linked;
}

function selectImportedJournalRecords(records, normalizedTitle, requestedIssns, requestedYear) {
  const inScope = requestedYear === "latest" ? records : records.filter((record) => record.year === Number(requestedYear));
  const exact = inScope.filter((record) => normalizedTitle && record.normalizedTitle === normalizedTitle);
  // JCR exports and publisher or ranking metadata may differ on the leading article.
  const titleWithoutArticle = normalizedTitle.replace(/^the /, "");
  const named = exact.length || requestedIssns.length || !titleWithoutArticle
    ? exact
    : inScope.filter((record) => record.normalizedTitle.replace(/^the /, "") === titleWithoutArticle);
  const seedIssns = requestedIssns.length ? requestedIssns : named.find((record) => record.issns.length)?.issns;
  if (!seedIssns?.length) return named;

  const linked = linkedJournalRecords(records, seedIssns);
  if (!requestedIssns.length && named.some((record) => record.issns.length && !linked.has(record))) {
    return [];
  }

  // Title-only rows may supplement a confirmed identity if nobody else uses that name in these data.
  const unambiguousTitles = new Set(normalizedTitle ? [normalizedTitle] : []);
  for (const record of linked) {
    if (record.normalizedTitle) unambiguousTitles.add(record.normalizedTitle);
  }
  for (const record of inScope) {
    if (record.issns.length && !linked.has(record)) unambiguousTitles.delete(record.normalizedTitle);
  }
  return inScope.filter((record) =>
    linked.has(record) || (!record.issns.length && unambiguousTitles.has(record.normalizedTitle))
  );
}

function mergeImportedCategories(records) {
  const editionsByCategory = new Map();
  for (const record of records) {
    for (const category of record.categories) {
      const name = normalize(category.category);
      const edition = normalize(category.edition);
      if (!name || !edition) continue;
      if (!editionsByCategory.has(name)) editionsByCategory.set(name, new Set());
      editionsByCategory.get(name).add(edition);
    }
  }

  const combined = new Map();
  for (const record of records) {
    for (const entry of record.categories) {
      const name = normalize(entry.category);
      if (!name || (!entry.rank && !entry.quartile)) continue;
      const knownEditions = editionsByCategory.get(name);
      const inferredEdition = knownEditions?.size === 1 ? knownEditions.values().next().value : "";
      const key = name + "|" + (normalize(entry.edition) || inferredEdition);
      const previous = combined.get(key);
      const rankConflict = previous?.rank && entry.rank && previous.rank !== entry.rank;
      const quartileConflict = previous?.quartile && entry.quartile && previous.quartile !== entry.quartile;
      combined.set(key, {
        category: entry.category,
        edition: entry.edition || previous?.edition || "",
        rank: entry.rank || (quartileConflict ? null : previous?.rank ?? null),
        quartile: entry.quartile || (rankConflict ? null : previous?.quartile ?? null)
      });
    }
  }
  return [...combined.values()];
}

function lookupImportedJournal(sources, title, issns, requestedYear) {
  const records = [];
  for (const source of sources) {
    for (const record of source.records ?? []) {
      const year = Number(record?.year);
      const normalizedTitle = normalize(record?.journal);
      const categories = Array.isArray(record?.categories) ? record.categories : [];
      if (!normalizedTitle || !Number.isInteger(year) || year < 1000 ||
          ((record.jif == null || record.jif === "") && !categories.length)) continue;
      records.push({
        journal: record.journal,
        normalizedTitle,
        year,
        issns: normalizeIssns(record.issns ?? []),
        jif: record.jif ?? null,
        categories,
        importedAt: source.importedAt
      });
    }
  }
  const matching = selectImportedJournalRecords(records, normalize(title), issns, requestedYear);
  if (!matching.length) return null;

  const year = Math.max(...matching.map((record) => record.year));
  const newest = matching.filter((record) => record.year === year)
    .sort((left, right) => (left.importedAt ?? 0) - (right.importedAt ?? 0));
  const latest = newest.at(-1);
  const jif = newest.reduce((retained, record) => record.jif != null && record.jif !== "" ? record.jif : retained, null);
  return {
    journal: latest.journal,
    year,
    jif,
    issns: normalizeIssns(newest.flatMap((record) => record.issns)),
    categories: mergeImportedCategories(newest),
    source: "import",
    importedAt: latest.importedAt
  };
}

function decodeHtml(value) {
  return value
    .replace(/&#x([0-9a-f]+);?/gi, (_, code) =>
      String.fromCodePoint(Number.parseInt(code, 16))
    )
    .replace(/&#([0-9]+);?/g, (_, code) =>
      String.fromCodePoint(Number.parseInt(code, 10))
    )
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">");
}

function cleanHtmlText(value) {
  return decodeHtml(
    value
      .replace(/<(script|style)\b[^>]*>[\s\S]*?<\/\1>/gi, " ")
      .replace(/<[^>]*>/g, " ")
  )
    .replace(/\s+/g, " ")
    .trim();
}

function parseIcoreRows(html) {
  const resultCount = html.match(
    /Showing results\s+(\d+)\s*-\s*(\d+)\s+of\s+(\d+)/i
  );
  const total = resultCount ? Number(resultCount[3]) : null;
  const pageSize = resultCount
    ? Number(resultCount[2]) - Number(resultCount[1]) + 1
    : null;
  const rows = [...html.matchAll(/<tr\b[^>]*>([\s\S]*?)<\/tr>/gi)];
  const venues = [];
  for (const [, row] of rows) {
    if (/<th\b/i.test(row)) continue;
    const rawCells = [...row.matchAll(/<td\b[^>]*>([\s\S]*?)<\/td>/gi)].map(([, cell]) => cell);
    const cells = rawCells.map(cleanHtmlText);
    if (cells.length < 4 || !cells[0] || !cells[2]) continue;
    const dblpUrl = rawCells[5]?.match(/\bhref=["']([^"']+)["']/i)?.[1];
    venues.push({
      title: cells[0],
      acronym: cells[1],
      source: cells[2],
      rank: cells[3],
      category: "ICORE",
      venueKey: dblpUrl ? normalizeVenueKey(decodeHtml(dblpUrl)) : "",
      kind: "conference"
    });
  }
  return { total, pageSize, venues };
}

function getCategoryName(categoryList, id) {
  const category = categoryList.find((item) => item.id === id);
  return category?.english ?? category?.chinese ?? `Category ${id}`;
}

function parseCcf(data) {
  if (!Array.isArray(data.conferences) || !Array.isArray(data.journals)) {
    throw new Error("The CCF source did not contain conferences and journals arrays.");
  }
  const mapEntry = (entry, kind) => {
    const key = normalizeVenueKey(entry.url);
    const prefix = kind === "journal" ? "journals/" : "conf/";
    return {
      title: entry.name,
      acronym: entry.abbr ?? "",
      source: `CCF ${data.year ?? ""}`.trim(),
      rank: entry.rank,
      category: getCategoryName(data.category ?? [], entry.category_id),
      issns: normalizeIssns(entry.issn, entry.eissn, entry.issns),
      venueKey: key.startsWith(prefix) ? key : "",
      kind
    };
  };
  const conferences = data.conferences.map((entry) => mapEntry(entry, "conference"));
  const journals = data.journals.map((entry) => mapEntry(entry, "journal"));
  const records = [...conferences, ...journals];
  const titlesByKey = new Map();
  for (const { venueKey, title } of records) {
    if (!venueKey) continue;
    if (!titlesByKey.has(venueKey)) titlesByKey.set(venueKey, new Set());
    titlesByKey.get(venueKey).add(normalize(stripHistoricalNote(title)));
  }
  for (const record of records) {
    if (titlesByKey.get(record.venueKey)?.size > 1) record.venueKey = "";
  }
  return { conferences, journals, year: data.year ?? null, schemaVersion: RANKING_DATA_REVISION };
}

async function fetchPortalPages(baseUrl, parsePage, sourceName) {
  const url = new URL(baseUrl);
  url.searchParams.set("page", "1");
  const pageOne = await fetch(url);
  if (!pageOne.ok) throw new Error(`${sourceName} source returned HTTP ${pageOne.status}.`);
  const firstHtml = await pageOne.text();
  const firstPage = parsePage(firstHtml);
  if (!firstPage.total || !firstPage.pageSize) {
    throw new Error(`Could not read the ${sourceName} result count and page size.`);
  }
  const pageCount = Math.ceil(firstPage.total / firstPage.pageSize);
  const venues = [...firstPage.venues];

  for (let page = 2; page <= pageCount; page += 1) {
    url.searchParams.set("page", String(page));
    const response = await fetch(url);
    if (!response.ok) {
      throw new Error(`${sourceName} page ${page} returned HTTP ${response.status}.`);
    }
    const pageData = parsePage(await response.text());
    if (pageData.total !== firstPage.total) {
      throw new Error(`${sourceName} result count changed while loading page ${page}.`);
    }
    venues.push(...pageData.venues);
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  if (venues.length === 0) throw new Error(`No ${sourceName} rows were found.`);
  if (venues.length !== firstPage.total) {
    throw new Error(
      `Loaded ${venues.length} of ${firstPage.total} ${sourceName} results; some pages may not have loaded.`
    );
  }
  return venues;
}

async function fetchIcore(baseUrl) {
  return fetchPortalPages(baseUrl, parseIcoreRows, "ICORE");
}

function refreshRankingSources() {
  if (rankingRefreshPromise) return rankingRefreshPromise;
  rankingRefreshPromise = (async () => {
    const settings = await getSettings();
    const { conferenceData = {} } = await getLocal("conferenceData");
    const errors = [];
    let ccf = conferenceData.ccf;
    let icore = conferenceData.icore;
    let icoreTotal = conferenceData.icoreTotal ?? icore?.length ?? 0;
    let icoreSchemaVersion = conferenceData.icoreSchemaVersion;
    let ccfUpdatedAt = conferenceData.ccfUpdatedAt ?? conferenceData.updatedAt ?? null;
    let icoreUpdatedAt = conferenceData.icoreUpdatedAt ?? conferenceData.updatedAt ?? null;

    try {
      const response = await fetch(settings.ccfUrl);
      if (!response.ok) throw new Error(`CCF source returned HTTP ${response.status}.`);
      ccf = parseCcf(await response.json());
      ccfUpdatedAt = Date.now();
    } catch (error) {
      errors.push(`CCF: ${error.message}`);
    }

    try {
      icore = await fetchIcore(settings.icoreUrl);
      icoreTotal = icore.length;
      icoreSchemaVersion = RANKING_DATA_REVISION;
      icoreUpdatedAt = Date.now();
    } catch (error) {
      errors.push(`ICORE: ${error.message}`);
    }

    const statusUpdatedAt = Date.now();
    const updatedAt = errors.length ? conferenceData.updatedAt ?? null : statusUpdatedAt;
    await setLocal({
      conferenceData: {
        ccf,
        icore,
        icoreTotal,
        icoreSchemaVersion,
        ccfUpdatedAt,
        icoreUpdatedAt,
        updatedAt
      },
      sourceSyncStatus: {
        updatedAt: statusUpdatedAt,
        errors
      }
    });
    if (errors.length) {
      throw new Error(errors.join(" "));
    }
    return {
      updatedAt,
      conferenceCount: (ccf?.conferences?.length ?? 0) + (icore?.length ?? 0)
    };
  })().finally(() => {
    rankingRefreshPromise = null;
  });
  return rankingRefreshPromise;
}

const VENUE_NAME_STOP_WORDS = new Set([
  "acm",
  "annual",
  "and",
  "at",
  "conference",
  "conferences",
  "cvf",
  "for",
  "ieee",
  "in",
  "international",
  "journal",
  "journals",
  "of",
  "on",
  "proceedings",
  "symposium",
  "the",
  "transaction",
  "transactions",
  "workshop",
  "workshops"
]);

const GENERIC_ACRONYMS = new Set(["eu", "uk", "us", "usa", "uae"]);

function isWorkshopName(value) {
  return /\bwork[\s-]?shops?\b/i.test(value ?? "");
}

function isCompanionName(value) {
  const text = normalize(value);
  return /\b(?:findings of (?:the )?(?:association for computational linguistics|acl|emnlp|naacl|eacl|aacl)|(?:acl|emnlp|naacl|eacl|aacl)(?: (?:19|20)\d{2})? findings|companion (?:proceedings|volume))\b/.test(text) ||
    /\b(?:proceedings|conference)\b.*\bcompanion\b/.test(text);
}

function isConferenceName(value) {
  return /\b(?:conference|symposium|congress|proceedings|work[\s-]?shop)\b/i.test(value);
}

function inferVenueKind(venue) {
  if (/\b(?:journals?|transactions|letters)\b/i.test(venue)) return "journal";
  return isConferenceName(venue) ? "conference" : "unknown";
}

const HISTORICAL_VENUE_NOTE =
  /\s*\((?:prior to (?:19|20)\d{2}\s+)?(?:was(?:\s+previously)?|formerly|previously)(?:\s+known as)?\s+(.+)\)\s*$/i;

function stripHistoricalNote(title) {
  return String(title ?? "").replace(HISTORICAL_VENUE_NOTE, "");
}

function historicalVenueAlias(title) {
  const note = HISTORICAL_VENUE_NOTE.exec(title ?? "")?.[1] ?? "";
  const alias = note.split(/;|,\s*(?:changed|renamed|merged)\b|\s+(?:until|prior to|pre)\s+(?:19|20)\d{2}\b/i)[0].trim();
  if (/^[A-Z][A-Z\d]{2,11}(?:[/-][A-Z][A-Z\d]{1,11})?$/.test(alias)) return alias;
  if (isConferenceName(alias) && informativeWords(normalize(alias)).size >= 3) return alias;
  return "";
}

function informativeWords(text) {
  return new Set(text.split(" ").filter((word) =>
    word.length > 2 && !VENUE_NAME_STOP_WORDS.has(word) && !/^\d+(?:st|nd|rd|th)?$/.test(word)
  ));
}

const CITATION_PREFIX = /^(?:the|in|proc|proceedings|of|acm|ieee|cvf|usenix|siam|ifip|sigplan|sigsoft|annual|\d+(?:st|nd|rd|th)?)$/;
const CITATION_SUFFIX = /^(?:\d+[a-z]?|vol|volume|issue|no|pp|pages|suppl)$/;
const CONFERENCE_ORDINAL = new RegExp(
  "\\b(?:(?:(?:twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety) )?" +
    "(?:first|second|third|fourth|fifth|sixth|seventh|eighth|ninth)|tenth|eleventh|twelfth|" +
    "thirteenth|fourteenth|fifteenth|sixteenth|seventeenth|eighteenth|nineteenth|" +
    "twentieth|thirtieth|fortieth|fiftieth|sixtieth|seventieth|eightieth|ninetieth|hundredth)\\b",
  "g"
);
const JOURNAL_CONNECTORS = new Set(["a", "an", "the", "and", "at", "for", "in", "of", "on", "to"]);
const SHORT_JOURNAL_WORDS = new Map([
  ["j", "journal"],
  ["l", "letters"],
  ["rev", "review"],
  ["sci", "science"],
  ["trans", "transactions"]
]);

function citedName(venue, name, acronym, conferenceFormat = false) {
  const [leading, trailing, extra] = (" " + venue + " ").split(" " + name + " ");
  if (!name || trailing === undefined || extra !== undefined) return false;
  const tail = acronym
    ? (" " + trailing.trim() + " ").replace(" " + acronym + " ", " ").trim()
    : trailing.trim();
  const prefix = conferenceFormat ? leading.replace(CONFERENCE_ORDINAL, " ") : leading;
  const suffix = conferenceFormat ? tail.replace(/^(?:conference|symposium|congress|meeting)\b/, "").trim() : tail;
  return prefix.trim().split(/\s+/).every((word) => !word || CITATION_PREFIX.test(word)) &&
    suffix.split(" ").every((word) => !word || CITATION_SUFFIX.test(word));
}

function isPvlDbJournal(title, issns, venueKey) {
  if (venueKey && venueKey !== PVLDB_VENUE_KEY) return false;
  if (issns.length) return issns.includes(PVLDB_ISSN);
  if (venueKey) return true;
  const text = normalize(title);
  return [normalize(PVLDB_TITLE), "proc vldb endow", "pvldb"].some((name) => citedName(text, name, ""));
}

function separateConferenceYear(text) {
  return text.replace(/([a-z])((?:19|20)\d{2})(?= |$)/g, "$1 $2");
}

function citedConferenceAcronym(text, acronym) {
  return citedName(separateConferenceYear(text), acronym, "", true);
}

function citedConferenceTitle(venue, text, title, acronym) {
  // Crossref can prefix the complete event name with a label such as "DIS '21:".
  const separator = venue.indexOf(":");
  if (acronym && separator !== -1 && citedConferenceAcronym(normalize(venue.slice(0, separator)), acronym)) {
    text = normalize(venue.slice(separator + 1));
  }
  return citedName(text, title, acronym, true);
}

const CITATION_SPONSORS = new Set(["acm", "ieee", "cvf", "usenix", "siam", "ifip", "sigplan", "sigsoft"]);

function corroboratedAcronymSponsor(text, acronym, record) {
  const [prefix] = (" " + separateConferenceYear(text) + " ").split(" " + acronym + " ");
  const listedWords = new Set(normalize(record.title).split(" "));
  listedWords.add(record.venueKey?.split("/")[1]);
  return prefix.trim().split(" ").some((word) => CITATION_SPONSORS.has(word) && listedWords.has(word));
}

function corroboratedConferenceTitle(venue, title, acronym) {
  const tag = /\s*\(([^()]+)\)\s*(?:(?:19|20)\d{2})?\s*$/.exec(venue);
  if (!tag || !acronym || normalize(tag[1]) !== acronym) return false;
  const citedWords = informativeWords(normalize(venue.slice(0, tag.index)));
  const titleWords = informativeWords(title);
  const overlap = [...citedWords].filter((word) => titleWords.has(word)).length;
  return overlap >= 2 && overlap / citedWords.size >= 0.8 && overlap / titleWords.size >= 0.8;
}

function journalVariant(value) {
  return normalize(String(value ?? "")
    .replace(/\s*\([A-Z][A-Z\d-]{1,11}\)\s*/g, " ")
    .replace(/:\s*(?:an?|the) (?:international )?journal\s*$/i, ""));
}

function isJournalAbbreviation(text, title) {
  const words = (value) => value.split(" ").filter((word) =>
    word && !JOURNAL_CONNECTORS.has(word) && !CITATION_SUFFIX.test(word)
  );
  const abbreviated = words(text);
  const full = words(title);
  if (full.length < 3 || full.length !== abbreviated.length) return false;
  if (full.filter((word) => word.length > 2 && !VENUE_NAME_STOP_WORDS.has(word)).length < 2) return false;
  return abbreviated.every((word, index) =>
    word === full[index] || SHORT_JOURNAL_WORDS.get(word) === full[index] ||
    (word.length >= 3 && full[index].startsWith(word))
  );
}

function venueEdition(title) {
  const currentTitle = stripHistoricalNote(title);
  if (isWorkshopName(currentTitle)) return "workshop";
  if (isCompanionName(currentTitle)) return "companion";
  return "";
}

function scoreVenueName(venue, record, edition) {
  const text = normalize(venue);
  const title = normalize(record.title);
  const currentTitle = normalize(stripHistoricalNote(record.title));
  const acronym = normalize(record.acronym);
  if (!text || !title) return null;
  if (text === title) return { score: 145, method: "exact title" };
  if (currentTitle !== title && text === currentTitle) return { score: 115, method: "current venue title" };
  if (citedName(text, currentTitle, acronym)) {
    return { score: record.kind === "conference" ? 114 : 110, method: "title in citation" };
  }
  if (record.kind === "conference" && currentTitle !== acronym && citedConferenceTitle(venue, text, currentTitle, acronym)) {
    return { score: 110, method: "conference title in citation" };
  }
  if (acronym && !GENERIC_ACRONYMS.has(acronym)) {
    if (text === acronym) return { score: 105, method: "exact acronym" };
    if (!edition && record.kind === "conference" && corroboratedConferenceTitle(venue, currentTitle, acronym)) {
      return { score: 111, method: "conference title and acronym" };
    }
    const acronymMatches = record.kind === "conference"
      ? citedConferenceAcronym(text, acronym)
      : citedName(text, acronym, "");
    if (acronym.length >= 3 && acronymMatches) {
      if (!edition && record.kind === "conference" && corroboratedAcronymSponsor(text, acronym, record)) {
        return { score: 107, method: "publisher-qualified acronym" };
      }
      return { score: 102, method: "acronym in citation" };
    }
  }
  if (edition) return null;

  if (record.kind === "conference" && isCoreRankingSource(record.source)) {
    const historical = historicalVenueAlias(record.title);
    const alias = normalize(historical);
    if (alias && !GENERIC_ACRONYMS.has(alias)) {
      if (isConferenceName(historical) && citedName(text, alias, acronym)) {
        return { score: 112, method: "historical conference title" };
      }
      if (citedConferenceAcronym(text, alias)) return { score: 104, method: "historical conference acronym" };
    }
  }

  if (record.kind === "journal") {
    const variantText = journalVariant(venue);
    const variantTitle = journalVariant(record.title);
    if (variantText && variantText === variantTitle) return { score: 115, method: "journal title variant" };
    if (isJournalAbbreviation(variantText, variantTitle)) return { score: 97, method: "journal abbreviation" };
  }

  // ICORE's DBLP link can preserve a historical event acronym such as NIPS.
  if (isCoreRankingSource(record.source) && record.venueKey?.startsWith("conf/")) {
    const slug = normalize(record.venueKey.slice("conf/".length));
    if (/^[a-z]{3,}$/.test(slug) && !GENERIC_ACRONYMS.has(slug) && citedConferenceAcronym(text, slug)) {
      return { score: 101, method: "DBLP series alias" };
    }
  }

  const venueWords = informativeWords(text);
  const titleWords = informativeWords(currentTitle);
  const overlap = [...titleWords].filter((word) => venueWords.has(word)).length;
  if (overlap < 3 || overlap / titleWords.size < 0.8 || overlap / venueWords.size < 0.8) {
    return null;
  }
  return {
    score: 60 + 20 * overlap / (titleWords.size + venueWords.size),
    method: "similar title"
  };
}

function scoreVenueMatch(venue, record, issns = [], venueKey = "", edition = "") {
  const recordEdition = venueEdition(record.title);
  if (edition && edition !== recordEdition) return null;
  if (issns.length && record.issns?.length) {
    if (!edition && !recordEdition && record.issns.some((issn) => issns.includes(issn))) {
      return { score: 160, method: "ISSN match" };
    }
    return null;
  }

  const match = scoreVenueName(venue, record, edition || recordEdition);
  // A DBLP series may include workshop or companion volumes alongside the main event.
  const keyMatches = !edition && !recordEdition && venueKey && record.venueKey === venueKey;
  if (!keyMatches) return match;
  if (match?.method === "exact title") return { score: 150, method: "exact title" };
  // The default CCF mirror has inaccurate DBLP links, so its key needs textual corroboration.
  if (record.source?.startsWith("CCF") && (!match || match.method === "similar title")) return match;
  return { score: 140, method: "DBLP venue key" };
}

function bestVenueMatch(names, record, issns, venueKey, edition) {
  return names.reduce((best, name) => {
    const match = scoreVenueMatch(name, record, issns, venueKey, edition);
    return match && (!best || match.score > best.score) ? match : best;
  }, null);
}

const RANKING_SOURCES = ["CCF", "ICORE"];

function isCoreRankingSource(source) {
  return /^(?:i?core)(?:\s*20\d{2})?$/i.test(source?.trim() ?? "");
}

function coreRankingYear(source) {
  return Number(source?.trim().match(/20\d{2}$/)?.[0] ?? 0);
}

function matchVenues(venue, candidates, kind, issns, venueKey = "", edition = "") {
  const names = Array.isArray(venue) ? venue : [venue];
  const groups = RANKING_SOURCES.map((source) => {
    const scored = candidates
      .filter((record) => (kind === "unknown" || kind === record.kind) &&
        (source === "ICORE" ? isCoreRankingSource(record.source) : record.source?.startsWith(source)))
      .map((record) => ({ record, ...bestVenueMatch(names, record, issns, venueKey, edition) }))
      .filter((match) => Number.isFinite(match.score));

    if (!scored.length) return { source, matches: [], ambiguous: [] };
    const strongest = Math.max(...scored.map((match) => match.score));
    const top = scored.filter((match) => strongest - match.score < 1.5);
    const identity = ({ record }) => record.kind + ":" + normalize(stripHistoricalNote(record.title));
    const identities = new Set(top.map(identity));
    const withMethod = ({ record, method }) => ({ ...record, matchMethod: method });

    if (identities.size > 1) {
      return { source, matches: [], ambiguous: top.map(withMethod) };
    }
    const selected = identity(top[0]);
    let matches = scored.filter((entry) => identity(entry) === selected);
    if (source === "ICORE") {
      const latestYear = Math.max(...matches.map(({ record }) => coreRankingYear(record.source)));
      matches = matches.filter(({ record }) => coreRankingYear(record.source) === latestYear);
    }
    return { source, matches: matches.map(withMethod), ambiguous: [] };
  });
  return groups;
}

const CONFERENCE_TITLE_METHODS = new Set([
  "exact title", "current venue title", "title in citation", "conference title in citation",
  "conference title and acronym", "historical conference title"
]);

function hasConferenceTitleMatch(rank) {
  return rank.kind === "conference" && CONFERENCE_TITLE_METHODS.has(rank.matchMethod);
}

function mergeRankingResults(original, resolvedBySource, venueKind, edition) {
  return original.map((group, index) => {
    const resolved = resolvedBySource[index];
    const compatible = (rank) => (venueKind === "unknown" || rank.kind === venueKind) &&
      (!edition || venueEdition(rank.title) === edition);
    const matches = group.matches.filter((rank) => rank.matchMethod !== "similar title" && compatible(rank));
    if (resolved.matches.length || resolved.ambiguous.length) {
      // A metadata acronym can point to several conferences even when the page names the event.
      const resolvedTitles = [...resolved.matches, ...resolved.ambiguous].some(hasConferenceTitleMatch);
      if (!matches.some(hasConferenceTitleMatch) || resolvedTitles) return resolved;
    }
    return {
      source: group.source,
      matches,
      ambiguous: group.ambiguous.filter(compatible)
    };
  });
}

function pvlDbConferenceRanks(candidates, paperTitle) {
  if (/^(?:front matter|table of contents|editorial|letter from the editors|erratum|corrigendum|retraction)\b/.test(normalize(paperTitle))) {
    return [];
  }
  // PVLDB is the publication series for VLDB. Publication and conference years may differ.
  const names = ["International Conference on Very Large Data Bases", "International Conference on Very Large Databases"];
  return matchVenues(names, candidates, "conference", [], "conf/vldb").flatMap(({ matches }) =>
    matches.map((rank) => ({ ...rank, matchMethod: "PVLDB conference publication series", associatedConference: true }))
  );
}

async function lookupVenue(message) {
  const venue = String(message.venue ?? "").trim();
  const venueKey = normalizeVenueKey(message.venueKey);
  let edition = message.isWorkshop ? "workshop" : message.isCompanion ? "companion" : venueEdition(venue);
  const inferredKind = inferVenueKind(venue);
  const resolution = {
    originalVenue: String(message.rawVenue ?? venue).trim(),
    normalizedVenue: venue,
    resolvedVenue: null,
    method: "Page citation",
    doi: normalizeDoi(message.doi) || null,
    issns: normalizeIssns(message.issns ?? []),
    venueKey,
    kind: "unknown"
  };

  const [settings, { conferenceData = {}, jcrImport }] = await Promise.all([
    getSettings(), getLocal(["conferenceData", "jcrImport"])
  ]);
  const jcrSources = importedJcrSources(jcrImport);
  const candidates = [
    ...(conferenceData.ccf?.conferences ?? []),
    ...(conferenceData.ccf?.journals ?? []),
    ...(conferenceData.icore ?? [])
  ];
  let kind = message.venueKind === "journal" || message.venueKind === "conference"
    ? message.venueKind
    : inferredKind === "unknown" && resolution.issns.length ? "journal" : inferredKind;
  const pvlDbCitation = !edition && isPvlDbJournal(venue, resolution.issns, venueKey);
  const pageJournalTitle = pvlDbCitation ? PVLDB_TITLE : venue;
  if (edition || venueKey.startsWith("conf/")) kind = "conference";
  else if (pvlDbCitation || venueKey.startsWith("journals/")) kind = "journal";

  let groups = matchVenues(venue, candidates, kind, resolution.issns, venueKey, edition);
  if (!edition && kind !== "journal") {
    const seriesProofs = ["DBLP venue key", "DBLP series alias"];
    const nameProofs = [
      ...CONFERENCE_TITLE_METHODS, "historical conference acronym", "publisher-qualified acronym"
    ];
    groups = groups.map((group, index) => {
      if (group.matches.length || group.ambiguous.length) return group;
      const confirmed = groups[1 - index].matches.find((rank) =>
        rank.kind === "conference" &&
        (seriesProofs.includes(rank.matchMethod) || nameProofs.includes(rank.matchMethod))
      );
      if (!confirmed) return group;
      const names = [stripHistoricalNote(confirmed.title), confirmed.acronym].filter(Boolean);
      const officialCounterpart = confirmed.venueKey && candidates.some((rank) =>
        isCoreRankingSource(rank.source) && rank.venueKey === confirmed.venueKey &&
        !venueEdition(rank.title) && scoreVenueName(confirmed.title, rank, "")
      );
      const seriesKey = seriesProofs.includes(confirmed.matchMethod) ||
        isCoreRankingSource(confirmed.source) || officialCounterpart ? confirmed.venueKey : "";
      const counterpart = matchVenues(names, candidates, "conference", [], seriesKey)[index];
      const established = counterpart.matches.some((rank) =>
        nameProofs.includes(rank.matchMethod) ||
        (seriesKey && rank.venueKey === seriesKey && rank.matchMethod === "DBLP venue key")
      );
      return established ? counterpart : group;
    });
  }
  let work = null;
  let crossrefRetryAt;
  const pageIssns = pvlDbCitation ? normalizeIssns(resolution.issns, PVLDB_ISSN) : resolution.issns;
  const localJournal = kind !== "conference" &&
    lookupImportedJournal(jcrSources, pageJournalTitle, pageIssns, settings.jcrYear);
  const strongMatchMethods = [
    ...CONFERENCE_TITLE_METHODS, "DBLP venue key", "ISSN match", "journal title variant",
    "exact acronym", "acronym in citation", "DBLP series alias", "historical conference acronym", "publisher-qualified acronym"
  ];
  const strongRank = groups.some((group) => group.matches.some(
    (rank) => strongMatchMethods.includes(rank.matchMethod) &&
      (rank.matchMethod !== "exact acronym" || normalize(rank.acronym).length >= 3)
  ));
  // Keep looking up the DOI for conference names recognized inside proceedings wording.
  const needsConferenceDoi = !resolution.doi && (pvlDbCitation || groups.some((group) =>
    group.matches.some((rank) => rank.matchMethod === "conference title in citation")
  ));
  const lookupNeeded = (!strongRank && !localJournal) || needsConferenceDoi ||
    groups.some((group) => group.ambiguous.length) || /(?:\.{3}|…)\s*$/.test(venue);
  if (settings.crossrefEnabled && lookupNeeded && (resolution.doi || message.paperTitle)) {
    try {
      const crossref = await lookupCrossrefVenue(message, kind);
      work = crossref.work;
      crossrefRetryAt = crossref.retryAt;
      if (work) {
        edition = work.workshop ? "workshop" : work.companion ? "companion" : edition;
        if (edition) kind = "conference";
        else if (work.kind !== "unknown") kind = work.kind;
        resolution.issns = kind === "journal" && work.issns.length ? work.issns : resolution.issns;
        resolution.doi = work.doi || resolution.doi;
        const names = work.venueNames.length ? work.venueNames : [work.containerTitle];
        groups = mergeRankingResults(
          groups, matchVenues(names, candidates, kind, resolution.issns, "", edition), kind, edition
        );
      }
    } catch (error) {
      console.error("Crossref venue lookup failed:", error);
    }
  }

  const rankings = groups.flatMap((group) => group.matches);
  const ambiguous = groups.flatMap((group) => group.ambiguous);
  const ccfJournal = rankings.find((record) => record.kind === "journal");
  if (kind === "unknown") {
    if (ccfJournal) kind = "journal";
    else if (rankings.some((record) => record.kind === "conference")) kind = "conference";
  }
  const journalTitle = work?.containerTitle ?? ccfJournal?.title ?? pageJournalTitle;
  const pvlDbJournal = !edition && kind === "journal" &&
    isPvlDbJournal(journalTitle, resolution.issns, work ? "" : venueKey);
  const journalIssns = pvlDbJournal ? normalizeIssns(resolution.issns, PVLDB_ISSN) : resolution.issns;
  let jcr = null;
  let jcrStatus = null;
  const eligible = kind !== "conference" && (journalTitle || resolution.issns.length);
  if (eligible) {
    jcr = lookupImportedJournal(jcrSources, journalTitle, journalIssns, settings.jcrYear);
    if (!jcr && settings.badges?.jcr !== false && settings.apiKey &&
        (kind === "journal" || journalTitle.length >= 3)) {
      try {
        jcr = await lookupJournal(journalTitle, journalIssns);
      } catch (error) {
        jcrStatus = "error";
        console.error("JCR lookup failed:", error);
      }
    }
    if (jcr) {
      kind = "journal";
      jcrStatus = "available";
      resolution.issns = normalizeIssns(resolution.issns, jcr.issns);
    } else if (kind === "journal" && !jcrStatus) {
      jcrStatus = settings.apiKey || jcrSources.some((source) => source.records?.length) ? "not-found" : "unconfigured";
    }
  }

  resolution.kind = edition || kind;
  if (pvlDbJournal) resolution.issns = normalizeIssns(resolution.issns, PVLDB_ISSN);
  resolution.resolvedVenue = work?.containerTitle ?? rankings[0]?.title ?? jcr?.journal ??
    (pvlDbJournal ? PVLDB_TITLE : ambiguous.length ? null : venue || null);
  resolution.method = work?.method ?? rankings[0]?.matchMethod ??
    (jcr ? "Journal metadata match" : "Page citation");
  return {
    rankings: pvlDbJournal ? [...rankings, ...pvlDbConferenceRanks(candidates, message.paperTitle)] : rankings,
    ambiguous,
    jcr,
    jcrStatus,
    resolution,
    crossrefRetryAt,
    crossrefVenue: edition && !rankings.length ? null : work?.containerTitle ?? null
  };
}

async function refreshCachedJournals(force = false) {
  const { journalCache = {} } = await getLocal("journalCache");
  const { jcrYear, apiKey } = await getSettings();
  if (!apiKey) return;
  const refreshed = new Set();
  for (const entry of Object.values(journalCache)) {
    const issns = normalizeIssns(entry.issns);
    if (!entry.title && !issns.length) continue;
    const key = journalCacheKey(entry.title, issns, jcrYear);
    if (refreshed.has(key)) continue;
    refreshed.add(key);
    const currentEntry = journalCache[key];
    if (!force && currentEntry && Date.now() - currentEntry.fetchedAt < MONTH_MS) continue;
    try {
      await lookupJournal(entry.title, issns, true);
    } catch (error) {
      console.error(`JCR refresh failed for ${entry.title}:`, error);
    }
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
}

async function refreshIfStale(force = false) {
  const { conferenceData = {} } = await getLocal("conferenceData");
  const hasCurrentSchema = conferenceData.ccf?.schemaVersion === RANKING_DATA_REVISION &&
    conferenceData.icoreSchemaVersion === RANKING_DATA_REVISION;
  if (force || !hasCurrentSchema || !conferenceData.updatedAt || Date.now() - conferenceData.updatedAt >= MONTH_MS) {
    return refreshRankingSources();
  }
  return { updatedAt: conferenceData.updatedAt };
}

ext.runtime.onInstalled.addListener(() => {
  if (ext.alarms?.create) {
    ext.alarms.create("monthly-refresh", { periodInMinutes: 43200 });
  }
  void refreshIfStale().catch((error) =>
    console.error("Initial ranking refresh failed:", error)
  );
});

ext.runtime.onStartup?.addListener(() => {
  void Promise.all([refreshIfStale(), refreshCachedJournals()]).catch((error) =>
    console.error("Startup ranking refresh failed:", error)
  );
});

ext.alarms?.onAlarm.addListener((alarm) => {
  if (alarm.name !== "monthly-refresh") return;
  void Promise.all([refreshRankingSources(), refreshCachedJournals(true)]).catch((error) =>
    console.error("Monthly refresh failed:", error)
  );
});

ext.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (message?.type === "get-settings") {
    getSettings()
      .then((settings) => sendResponse({ settings }))
      .catch((error) => sendResponse({ error: error.message }));
    return true;
  }

  if (message?.type === "update-settings") {
    updateSettings(message.patch ?? {})
      .then((settings) => sendResponse({ settings }))
      .catch((error) => sendResponse({ error: error.message }));
    return true;
  }

  if (message?.type === "update-jcr-sources") {
    updateJcrSources(message)
      .then(sendResponse)
      .catch((error) => sendResponse({ error: error.message }));
    return true;
  }

  if (message?.type === "lookup-venue") {
    lookupVenue(message)
      .then(sendResponse)
      .catch((error) => {
        console.error("Venue lookup failed:", error);
        sendResponse({ error: error.message });
      });
    return true;
  }

  if (message?.type === "refresh-sources") {
    refreshRankingSources()
      .then(sendResponse)
      .catch((error) => sendResponse({ error: error.message }));
    return true;
  }

  if (message?.type === "refresh-if-stale") {
    refreshIfStale()
      .then(sendResponse)
      .catch((error) => sendResponse({ error: error.message }));
    return true;
  }

  return false;
});
