(() => {
  const ext = globalThis.browser ?? globalThis.chrome;
  const hostLabels = {
    "scholar.google.com": "Google Scholar",
    "dblp.org": "DBLP",
    "dblp.uni-trier.de": "DBLP",
    "pubmed.ncbi.nlm.nih.gov": "PubMed",
    "arxiv.org": "arXiv"
  };
  const hostname = location.hostname;
  const hostLabel = hostLabels[hostname];
  const panelId = "venuemetrics-badge-details";
  const MAX_TIMEOUT_MS = 2_147_483_647;
  const rankOrder = new Map([["A*", 0], ["A", 1], ["B", 2], ["C", 3]]);
  const workshopName = /\bwork[\s-]?shops?\b/i;
  const companionName = /\b(?:companion (?:proceedings|volume)|proceedings companion|findings of (?:the )?association for computational linguistics)\b|^(?:(?:acl|emnlp|naacl|eacl|aacl) findings|findings(?: of)?[:\s]+(?:acl|emnlp|naacl|eacl|aacl))\b/i;
  let settings = {};
  let settingsChanged = false;
  let processed = new WeakMap();
  let ready = false;
  let refreshTimer;
  let crossrefRetryTimer;
  let nextCrossrefRetryAt = Infinity;
  let previewTimer;
  let dismissTimer;
  let details;
  let restoringFocus = false;

  function textOf(element) {
    if (!element) return "";
    const ownBadges = element.querySelector(".vl-badges");
    if (!ownBadges) return element.textContent.trim();
    const copy = element.cloneNode(true);
    copy.querySelectorAll(".vl-badges").forEach((badge) => badge.remove());
    return copy.textContent.trim();
  }

  function parseVenue(rawVenue) {
    const text = rawVenue.replace(/^(?:Journal ref(?:erence)?|Comments?)\s*:\s*/i, "");
    const date = [
      ...text.matchAll(/[,;(]\s*((?:19|20)\d{2})(?=$|[\s).;,:])/g)
    ].at(-1) ??
      /\s+((?:19|20)\d{2})(?=\s+(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)\b|[;:])/i.exec(text) ??
      /(?:^|\s+)((?:19|20)\d{2})\s*[.)]?\s*$/.exec(text);
    return {
      rawVenue,
      venue: (date ? text.slice(0, date.index) : text).replace(/[,;]\s*$/, "").trim(),
      publicationYear: date ? Number(date[1]) : undefined
    };
  }

  function venueKind(title) {
    if (/\b(?:conference|symposium|congress|work[\s-]?shop)\b/i.test(title)) return "conference";
    if (/\b(?:journal|transactions|letters)\b/i.test(title)) return "journal";
    return "unknown";
  }

  function firstAuthor(text) {
    return text.split(/,|\band\b/i, 1)[0].trim();
  }

  function citationMeta(name) {
    return document.querySelector(`meta[name="citation_${name}"]`)?.content?.trim() ?? "";
  }

  function cleanDoi(value) {
    const doi = String(value ?? "").trim().replace(/^doi:\s*/i, "");
    return /^10\.\d{4,9}\/\S+$/i.test(doi) ? doi : "";
  }

  function doiFromLink(link) {
    try {
      const url = new URL(link.href);
      if (url.hostname !== "doi.org" && url.hostname !== "dx.doi.org") return "";
      return cleanDoi(decodeURIComponent(url.pathname.slice(1)));
    } catch {
      return "";
    }
  }

  function recordDoi(record) {
    const { container, badgeHost, singleArticle } = record;
    const pubmedArticle = singleArticle && hostname === "pubmed.ncbi.nlm.nih.gov";
    const links = pubmedArticle
      ? '.identifiers a[href*="doi.org/"], .journal-actions a[href*="doi.org/"]'
      : 'a[href*="doi.org/"]';
    const citationDoi = singleArticle ? cleanDoi(citationMeta("doi")) : "";
    if (citationDoi && !/^10\.48550\/arxiv\./i.test(citationDoi)) return citationDoi;
    for (const link of container.querySelectorAll(links)) {
      const doi = doiFromLink(link);
      if (doi && !/^10\.48550\/arxiv\./i.test(doi)) return doi;
    }
    const citationText = record.doiText ?? textOf(badgeHost);
    const printedDoi = /\bdoi:\s*(10\.\d{4,9}\/\S+)/i.exec(citationText)?.[1];
    return cleanDoi(printedDoi?.replace(/[.,;]+$/, "")) || citationDoi;
  }

  function scholarRecords() {
    const singleTitle = document.querySelector("#gsc_oci_title");
    const citationFields = document.querySelector("#gsc_oci_table");
    if (singleTitle && citationFields) {
      const fields = new Map(
        [...citationFields.querySelectorAll(".gsc_oci_field")].map((field) =>
          [textOf(field).toLowerCase(), field.nextElementSibling]
        )
      );
      const badgeHost = fields.get("journal") ?? fields.get("conference") ?? fields.get("source") ?? fields.get("book");
      const citation = parseVenue(textOf(badgeHost));
      const date = textOf(fields.get("publication date"));
      return [{
        ...citation,
        container: singleTitle.closest("#gsc_oci") ?? citationFields.parentElement,
        anchor: singleTitle,
        badgeHost,
        author: firstAuthor(textOf(fields.get("authors"))),
        publicationYear: Number(date.match(/^\d{4}\b/)?.[0]) || citation.publicationYear,
        venueKind: fields.has("journal") ? "journal" : fields.has("conference") ? "conference" : venueKind(citation.venue)
      }];
    }
    const profileRows = document.querySelectorAll(".gsc_a_tr");
    if (profileRows.length) {
      return [...profileRows].map((container) => {
        const [authors, venueElement] = container.querySelectorAll(".gsc_a_t .gs_gray");
        const citation = parseVenue(textOf(venueElement));
        return {
          ...citation,
          container,
          anchor: container.querySelector(".gsc_a_at"),
          badgeHost: venueElement,
          author: firstAuthor(textOf(authors)),
          venueKind: venueKind(citation.venue)
        };
      });
    }
    return [...document.querySelectorAll(".gs_r")].map((container) => {
      const badgeHost = container.querySelector(".gs_a");
      const [authors, ...venueAndPublisher] = textOf(badgeHost).split(/\s+-\s+/);
      const lastHasDate = /\b(?:19|20)\d{2}\b/.test(venueAndPublisher.at(-1) ?? "");
      const venueParts = venueAndPublisher.length > 1 && !lastHasDate
        ? venueAndPublisher.slice(0, -1)
        : venueAndPublisher;
      const citation = parseVenue(venueParts.join(" - "));
      return {
        ...citation,
        container,
        anchor: container.querySelector(".gs_rt, h3"),
        badgeHost,
        author: firstAuthor(authors),
        venueKind: venueKind(citation.venue)
      };
    });
  }

  function dblpStreamKey(path) {
    return /^\/?(?:(?:db|rec)\/)?((?:conf|journals)\/[\w.-]+)(?:\/|$)/i.exec(path ?? "")?.[1].toLowerCase();
  }

  function dblpWorkshopEdition(path, venueKey) {
    if (!venueKey?.startsWith("conf/")) return false;
    const series = venueKey.slice(5);
    const edition = path.split("/").at(-1)?.toLowerCase() ?? "";
    return edition.startsWith(series) && /^w\d{2,4}(?:[._-]|$)/.test(edition.slice(series.length));
  }

  function dblpRecords() {
    const entries = [...document.querySelectorAll("li.entry")];
    const seriesPageKey = location.pathname.startsWith("/db/") ? dblpStreamKey(location.pathname) : "";
    const pageTitle = seriesPageKey ? textOf(document.querySelector("h1")) : "";
    return entries.map((container) => {
      const venueLink = [...container.querySelectorAll('a[href*="/db/journals/"], a[href*="/db/conf/"]')]
        .find((link) => (link.hostname === "dblp.org" || link.hostname === "dblp.uni-trier.de" || link.hostname === hostname) &&
          dblpStreamKey(link.pathname) && link.textContent.trim());
      const venuePath = venueLink?.pathname ?? "";
      const venueKey = dblpStreamKey(venuePath) ??
        dblpStreamKey(container.dataset.key ?? container.id) ??
        (entries.length === 1 ? dblpStreamKey(location.pathname) : undefined) ??
        seriesPageKey;
      const badgeHost = venueLink ?? container.querySelector('.venue, .publ, [itemprop="isPartOf"]');
      const citation = parseVenue(textOf(badgeHost) || pageTitle);
      const context = [citation.venue, venueLink?.title, pageTitle].filter(Boolean).join(" ");
      const isWorkshop = workshopName.test(context) ||
        dblpWorkshopEdition(venuePath || location.pathname, venueKey);
      const isCompanion = companionName.test(context) ||
        /(?:findings|companion)\d*\.html$/i.test(venuePath || location.pathname);
      return {
        ...citation,
        container,
        anchor: container.querySelector(".title"),
        badgeHost,
        author: textOf(container.querySelector('[itemprop="author"]')),
        publicationYear: Number(textOf(container.querySelector('[itemprop="datePublished"]'))) || citation.publicationYear,
        venueKey,
        isWorkshop,
        isCompanion,
        venueKind: venueKey
          ? (venueKey.startsWith("journals/") ? "journal" : "conference")
          : container.classList.contains("article") ? "journal"
            : container.classList.contains("inproceedings") ? "conference" : "unknown"
      };
    });
  }

  function pubmedRecords() {
    const results = [...document.querySelectorAll(".docsum, article.full-docsum")]
      .filter((result) => !result.parentElement?.closest(".docsum, article.full-docsum"));
    if (results.length) {
      return results.map((container) => {
        const fullCitation = container.querySelector(".full-journal-citation");
        const badgeHost = container.querySelector(".full-journal-name") ??
          [...container.querySelectorAll(".docsum-journal-citation, .journal-citation")]
            .find((citation) => citation.getClientRects().length) ??
          fullCitation;
        const doiText = textOf(fullCitation ?? badgeHost);
        const citation = parseVenue(textOf(badgeHost));
        return {
          ...citation,
          publicationYear: citation.publicationYear ?? parseVenue(doiText).publicationYear,
          container,
          anchor: container.querySelector(".docsum-title, .full-docsum-title"),
          badgeHost,
          doiText,
          author: firstAuthor(textOf(container.querySelector(".docsum-authors, .full-docsum-authors"))),
          venueKind: "journal"
        };
      });
    }
    const anchor = document.querySelector("h1.heading-title");
    const container = anchor?.closest("article, main") ?? anchor?.parentElement;
    if (!anchor || !container) return [];
    const badgeHost = container.querySelector(".journal-actions .journal-title, .journal-actions .cit");
    const citation = parseVenue(textOf(badgeHost) || citationMeta("journal_title"));
    return [{
      ...citation,
      venue: citationMeta("journal_title") || badgeHost?.title || citation.venue,
      container,
      anchor,
      badgeHost,
      doiText: textOf(container.querySelector(".identifiers")) || textOf(badgeHost),
      author: citationMeta("author"),
      publicationYear: Number(citationMeta("publication_date").slice(0, 4)) || citation.publicationYear,
      venueKind: "journal",
      singleArticle: true
    }];
  }

  function arxivCitation(element, journalRef) {
    const rawVenue = textOf(element);
    if (journalRef) return parseVenue(rawVenue);
    const comment = rawVenue.replace(/^Comments?\s*:\s*/i, "").replace(/\b(proc|int|conf|symp)\.(?=\s)/gi, "$1");
    const publication = /(?:^|[.;]\s+)(?:(?:accepted|presented) (?:at|to|by)|(?:published|to appear) in)\s+(?:the\s+)?(.+?)(?=[.;]\s|$)/i.exec(comment)?.[1];
    if (!publication) return parseVenue(rawVenue);
    const venue = publication
      .replace(/\s+as\s+(?:an?\s+)?(?:oral|poster|spotlight)(?:\s+presentation)?\.?$/i, "")
      .replace(/,\s*(?:vol(?:ume)?|issue|pages?|pp)\.?\s+\d.*$/i, "");
    return { ...parseVenue(venue), rawVenue };
  }

  function arxivRecords() {
    const results = [...document.querySelectorAll(".arxiv-result")];
    const listing = [...document.querySelectorAll("dd .list-title")].map((title) => title.closest("dd"));
    if (results.length || listing.length) {
      return [...new Set([...results, ...listing])].map((container) => {
        const journalRef = container.querySelector(".list-journal-ref");
        const badgeHost = journalRef ?? container.querySelector(".list-comments");
        const citation = arxivCitation(badgeHost, journalRef);
        return {
          ...citation,
          container,
          anchor: container.querySelector(".list-title, .title.mathjax, p.title"),
          badgeHost,
          author: textOf(container.querySelector(".authors a, .list-authors a")),
          venueKind: venueKind(citation.venue)
        };
      });
    }
    const anchor = document.querySelector("h1.title");
    const container = anchor?.closest("#abs, #abs-outer, main") ?? anchor?.parentElement;
    if (!anchor || !container) return [];
    const journalRef = container.querySelector(".journal-ref, .jref");
    const badgeHost = journalRef ?? container.querySelector(".comments");
    const citation = arxivCitation(badgeHost, journalRef);
    return [{
      ...citation,
      container,
      anchor,
      badgeHost,
      author: citationMeta("author") || textOf(container.querySelector(".authors a")),
      venueKind: venueKind(citation.venue),
      singleArticle: true
    }];
  }

  function getRecords() {
    if (hostname === "scholar.google.com") return scholarRecords();
    if (hostname === "dblp.org" || hostname === "dblp.uni-trier.de") return dblpRecords();
    if (hostname === "pubmed.ncbi.nlm.nih.gov") return pubmedRecords();
    if (hostname === "arxiv.org") return arxivRecords();
    return [];
  }

  function element(tag, className, content) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (content != null) node.textContent = content;
    return node;
  }

  function detailLink(label, href) {
    const link = element("a", "vl-details-link", label);
    link.href = href;
    link.target = "_blank";
    link.rel = "noopener noreferrer";
    return link;
  }

  function positionDetails() {
    if (!details) return;
    const { button, panel } = details;
    const anchor = button.getBoundingClientRect();
    const width = document.documentElement.clientWidth;
    const height = document.documentElement.clientHeight;
    if (!button.isConnected || anchor.bottom < 0 || anchor.top > height) {
      closeDetails();
      return;
    }
    const margin = 8;
    const panelHeight = panel.offsetHeight;
    const gap = details.pinned ? 6 : 0;
    const below = anchor.bottom + gap;
    const above = anchor.top - panelHeight - gap;
    const vertical = below + panelHeight > height - margin && above >= margin ? above : below;
    panel.style.left = `${Math.max(margin, Math.min(anchor.left, width - panel.offsetWidth - margin))}px`;
    panel.style.top = `${Math.max(margin, Math.min(vertical, height - panelHeight - margin))}px`;
  }

  function closeDetails(restoreFocus = false) {
    clearTimeout(previewTimer);
    clearTimeout(dismissTimer);
    if (!details) return;
    const { button, panel } = details;
    details = null;
    button.removeAttribute("aria-describedby");
    button.setAttribute("aria-expanded", "false");
    panel.remove();
    if (restoreFocus && button.isConnected) {
      restoringFocus = true;
      button.focus({ preventScroll: true });
      restoringFocus = false;
    }
  }

  function dismissPreview() {
    clearTimeout(previewTimer);
    clearTimeout(dismissTimer);
    if (!details || details.pinned) return;
    dismissTimer = setTimeout(() => {
      if (!details || details.pinned) return;
      const { button, panel } = details;
      const focused = document.activeElement;
      if (!button.matches(":hover") && !panel.matches(":hover") &&
          focused !== button && !panel.contains(focused)) {
        closeDetails();
      }
    }, 175);
  }

  function showDetails(button, info, pinned) {
    closeDetails();
    const panel = element("div", "vl-details");
    panel.id = panelId;
    const interactive = pinned || info.rows.some(([, , href]) => href);
    panel.setAttribute("role", interactive ? "dialog" : "tooltip");
    panel.setAttribute("aria-label", info.heading);
    panel.tabIndex = -1;
    panel.append(element("div", "vl-details-heading", info.heading));

    const facts = element("dl", "vl-details-facts");
    for (const [label, value, href] of info.rows) {
      if (!value) continue;
      const field = element("div", "vl-details-field");
      const entry = element("dd");
      if (href) entry.append(detailLink(value, href));
      else entry.textContent = value;
      field.append(element("dt", "", label), entry);
      facts.append(field);
    }
    panel.append(facts);

    if (info.items?.length) {
      panel.append(element("div", "vl-details-subheading", info.itemLabel));
      const list = element("ul", "vl-details-list");
      for (const item of info.items) list.append(element("li", "", item));
      panel.append(list);
    }
    if (pinned && info.links?.length) {
      const actions = element("div", "vl-details-actions");
      for (const [label, href] of info.links) actions.append(detailLink(label, href));
      panel.append(actions);
    }

    details = { button, panel, pinned };
    panel.addEventListener("pointerenter", () => clearTimeout(dismissTimer));
    panel.addEventListener("pointerleave", dismissPreview);
    panel.addEventListener("focusout", dismissPreview);
    document.body.append(panel);
    positionDetails();
    if (!details) return;
    if (interactive) button.setAttribute("aria-expanded", "true");
    if (pinned) panel.focus({ preventScroll: true });
    else if (!interactive) button.setAttribute("aria-describedby", panelId);
  }

  function badge(label, kind, info) {
    const button = element("button", `vl-badge vl-badge--${kind}`);
    button.type = "button";
    button.setAttribute("aria-label", `${label}, show details`);
    button.setAttribute("aria-haspopup", "dialog");
    button.setAttribute("aria-controls", panelId);
    button.setAttribute("aria-expanded", "false");
    button.append(element("span", "vl-badge-text", label));

    const preview = () => {
      clearTimeout(dismissTimer);
      if (details?.pinned || details?.button === button || restoringFocus) return;
      clearTimeout(previewTimer);
      previewTimer = setTimeout(() => {
        if (button.isConnected && !details?.pinned) showDetails(button, info, false);
      }, 200);
    };
    button.addEventListener("pointerenter", (event) => {
      if (event.pointerType !== "touch") preview();
    });
    button.addEventListener("pointerleave", dismissPreview);
    button.addEventListener("focus", preview);
    button.addEventListener("blur", dismissPreview);
    button.addEventListener("click", (event) => {
      event.stopPropagation();
      if (details?.button === button && details.pinned) closeDetails(true);
      else showDetails(button, info, true);
    });
    return button;
  }

  function description(record, result, resolvedVenue, matchMethod, source, extraLinks = []) {
    const resolution = result.resolution ?? {};
    const doi = cleanDoi(resolution.doi);
    const doiUrl = doi ? "https://doi.org/" + doi.split("/").map(encodeURIComponent).join("/") : "";
    return {
      rows: [
        ["On " + hostLabel, resolution.originalVenue || record.rawVenue || "Venue missing"],
        ["Resolved venue", result.crossrefVenue || resolvedVenue || resolution.resolvedVenue],
        ["Resolution", resolution.method],
        ["Match method", matchMethod === resolution.method ? "" : matchMethod],
        ["Source", source],
        ["DOI", doi, doiUrl],
        ["ISSN", resolution.issns?.join(", ")],
        ["DBLP venue key", resolution.venueKey || record.venueKey]
      ],
      links: extraLinks
    };
  }

  function rankingLabel(ranking) {
    return [ranking.title, ranking.category, ranking.rank, ranking.matchMethod]
      .filter(Boolean).join(" · ");
  }

  function matchesJournal(ranking, journal) {
    if (ranking.kind !== "journal" || !journal) return false;
    if (ranking.issns?.length && journal.issns?.length) {
      return ranking.issns.some((issn) => journal.issns.includes(issn));
    }
    if (!ranking.title || !journal.journal) return false;
    const compareTitles = (left, right) => left.localeCompare(right, undefined, {
      sensitivity: "base",
      ignorePunctuation: true
    }) === 0;
    return compareTitles(ranking.title, journal.journal) ||
      compareTitles(ranking.title.replace(/^the\s+/i, ""), journal.journal.replace(/^the\s+/i, ""));
  }

  function rankingSourceGroups(entries, kind) {
    const groups = new Map();
    for (const entry of entries ?? []) {
      const edition = String(entry.source ?? "").trim();
      let label;
      if (kind === "ccf") {
        if (edition.startsWith("CCF")) label = "CCF";
      } else {
        const match = /^(ICORE|CORE)(?:\s*((?:19|20)\d{2}))?$/i.exec(edition);
        const family = match?.[1].toUpperCase();
        label = family === "CORE" && match[2] ? `CORE ${match[2]}` : family;
      }
      if (!label) continue;
      if (!groups.has(label)) groups.set(label, []);
      groups.get(label).push(entry);
    }
    return groups;
  }

  function conferenceTier(rank) {
    return String(rank).trim().toUpperCase().replace(/^AUSTRALASIAN\s+/, "");
  }

  function appendBadges(record, result, currentSettings) {
    const resolution = result?.resolution ?? {};
    if (!result) return;
    const wrapper = element("span", "vl-badges");
    const resolvedVenue = resolution.resolvedVenue || result.crossrefVenue;
    const showJournalMetrics = currentSettings.badges?.jcr !== false;
    const journal = showJournalMetrics ? result.jcr : null;
    const impactFactor = journal?.jif == null ? "Unavailable" : `${journal.jif} (${journal.year})`;
    const jcrSource = journal?.source === "import" ? "Imported Clarivate JCR data" : "Clarivate Journals API";

    for (const kind of ["ccf", "icore"]) {
      if (currentSettings.badges?.[kind] === false) continue;
      const matches = rankingSourceGroups(result.rankings, kind);
      for (const [source, rankings] of matches) {
        const ranks = [...new Set(rankings.map((ranking) => ranking.rank))]
          .sort((left, right) =>
            (rankOrder.get(conferenceTier(left)) ?? 4) - (rankOrder.get(conferenceTier(right)) ?? 4)
          );
        for (const rank of ranks) {
          const entries = rankings.filter((ranking) => ranking.rank === rank);
          const [entry] = entries;
          const approximate = /similar|fuzzy|partial|journal abbreviation/i.test(entry.matchMethod ?? "");
          const label = `${source} ${approximate ? "~" : ""}${rank}`;
          const edition = [...new Set(entries.map((ranking) => ranking.source))].join(", ");
          const conference = entries.find((ranking) => ranking.associatedConference);
          const info = description(record, result, conference ? resolvedVenue : entry.title, entry.matchMethod, edition);
          if (conference) info.rows.push(["Associated conference", conference.title]);
          if (matchesJournal(entry, journal)) {
            info.rows.push(["Journal Impact Factor", impactFactor], ["JIF source", jcrSource]);
          }
          const rankBadge = badge(label, kind, {
            heading: `${source} rank ${rank}`,
            ...info,
            itemLabel: "Ranking entries",
            items: entries.map(rankingLabel)
          });
          const tier = conferenceTier(rank);
          if (rankOrder.has(tier)) rankBadge.dataset.rank = tier;
          wrapper.append(rankBadge);
        }
      }
      if (matches.size) continue;
      for (const [source, alternatives] of rankingSourceGroups(result.ambiguous, kind)) {
        const edition = [...new Set(alternatives.map((ranking) => ranking.source))].join(", ");
        const uncertainBadge = badge(`${source} ?`, "uncertain", {
          heading: `${source} match uncertain`,
          ...description(record, result, null, null, edition),
          itemLabel: "Possible venues",
          items: alternatives.map(rankingLabel)
        });
        uncertainBadge.dataset.badgeSource = kind;
        wrapper.append(uncertainBadge);
      }
    }

    if (showJournalMetrics) {
      const journalLinks = [
        ["Open Journal Citation Reports", "https://jcr.clarivate.com/jcr/browse-journals"],
        ["Browse SCImago SJR", "https://www.scimagojr.com/"]
      ];
      if (journal) {
        const categories = journal.categories ?? [];
        const quartiles = [...new Set(categories
          .map(({ quartile }) => String(quartile ?? "").trim().toUpperCase())
          .filter((tier) => /^Q[1-4]$/.test(tier)))].sort();
        const jif = journal.jif == null ? "" : `JIF ${journal.jif}`;
        const label = [jif, quartiles.join("/")].filter(Boolean).join(" | ") || "Journal metrics";
        const info = description(record, result, journal.journal, null, jcrSource, journalLinks);
        info.rows.push(["Journal Impact Factor", impactFactor]);
        if (journal.source === "import" && Number.isFinite(journal.importedAt)) {
          info.rows.push(["Imported on", new Date(journal.importedAt).toLocaleDateString()]);
        }
        const journalBadge = badge(label, "jcr", {
          heading: `Journal Citation Reports · ${journal.year}`,
          ...info,
          itemLabel: "JIF category ranks",
          items: categories.map(({ category, edition, rank, quartile }) => [
            category, edition, rank ? `Rank ${rank}` : "", quartile
          ].filter(Boolean).join(" · "))
        });
        if (quartiles.length) journalBadge.dataset.rank = quartiles[0];
        wrapper.append(journalBadge);
      } else if (
        result.jcrStatus && result.jcrStatus !== "available" &&
        (resolution.kind === "journal" || record.venueKind === "journal") &&
        (resolvedVenue || record.venue)
      ) {
        const info = description(record, result, resolvedVenue || record.venue, null, null, journalLinks);
        const messages = {
          unconfigured: "Open JCR through your library or configure a data source in Settings.",
          "not-found": "No metric was found for the journal and selected year.",
          error: "The metric source could not be reached."
        };
        info.rows.push(["Journal Impact Factor", impactFactor], ["JCR", messages[result.jcrStatus]]);
        const metricsBadge = badge("Journal metrics", "resolved", { heading: "Journal metrics", ...info });
        metricsBadge.dataset.badgeSource = "jcr";
        wrapper.append(metricsBadge);
      }
    }

    if (!wrapper.childElementCount) return;
    BadgeAppearance.apply(wrapper, currentSettings.appearance);
    const anchor = record.badgeHost ?? record.anchor ?? record.container;
    const interactive = anchor.closest('a, button, [role="link"], [role="button"]');
    if (interactive || (!record.badgeHost && anchor !== record.container)) {
      (interactive ?? anchor).insertAdjacentElement("afterend", wrapper);
    } else {
      anchor.append(wrapper);
    }
  }

  function paused() {
    return settings.pausedHosts?.[hostname] === true;
  }

  function scheduleCrossrefRetry(retryAt) {
    if (retryAt >= nextCrossrefRetryAt) return;
    clearTimeout(crossrefRetryTimer);
    nextCrossrefRetryAt = retryAt;
    const delay = Math.min(MAX_TIMEOUT_MS, Math.max(0, retryAt - Date.now()));
    crossrefRetryTimer = setTimeout(() => {
      nextCrossrefRetryAt = Infinity;
      scan();
    }, delay);
  }

  async function processRecord(record) {
    const paperTitle = textOf(record.anchor).replace(/^(?:Title:\s*|\[(?:PDF|BOOK|HTML|CITATION)\]\s*)/i, "");
    const doi = recordDoi(record);
    const issns = record.singleArticle
      ? [citationMeta("issn"), citationMeta("eissn")].filter(Boolean)
      : [];
    const isWorkshop = Boolean(record.isWorkshop) || workshopName.test(record.venue);
    const isCompanion = Boolean(record.isCompanion) || companionName.test(record.venue);
    if (!paperTitle && !record.venue && !doi && !record.venueKey) return;
    const signature = JSON.stringify([
      record.venue, record.rawVenue, paperTitle, doi, issns, record.publicationYear, record.author,
      record.venueKind, record.venueKey, isWorkshop, isCompanion
    ]);
    const previous = processed.get(record.container);
    if (previous?.signature === signature) {
      if (!previous.retryAt) return;
      if (previous.retryAt > Date.now()) {
        scheduleCrossrefRetry(previous.retryAt);
        return;
      }
    } else {
      record.container.querySelector(".vl-badges")?.remove();
    }
    const pending = { signature };
    processed.set(record.container, pending);

    try {
      const result = await ext.runtime.sendMessage({
        type: "lookup-venue",
        venue: record.venue,
        rawVenue: record.rawVenue,
        paperTitle,
        doi,
        issns,
        publicationYear: record.publicationYear,
        author: record.author,
        venueKind: record.venueKind,
        venueKey: record.venueKey,
        isWorkshop,
        isCompanion,
        isJournal: record.venueKind === "journal"
      });
      if (processed.get(record.container) !== pending || !record.container.isConnected) return;
      if (result?.error) {
        console.error("VenueMetrics:", result.error);
        return;
      }
      if (Number.isFinite(result?.crossrefRetryAt)) {
        pending.retryAt = result.crossrefRetryAt;
        scheduleCrossrefRetry(pending.retryAt);
      }
      record.container.querySelector(".vl-badges")?.remove();
      if (details && !details.button.isConnected) closeDetails();
      appendBadges(record, result, settings);
    } catch (error) {
      console.error("VenueMetrics message failed:", error);
    }
  }

  function scan() {
    if (!ready || paused()) return;
    for (const record of getRecords()) void processRecord(record);
  }

  function refresh() {
    closeDetails();
    clearTimeout(crossrefRetryTimer);
    nextCrossrefRetryAt = Infinity;
    document.querySelectorAll(".vl-badges").forEach((badge) => badge.remove());
    processed = new WeakMap();
    scan();
  }

  function settingsKeyWithoutAppearance(value) {
    const { appearance, ...lookupSettings } = value ?? {};
    return JSON.stringify(lookupSettings, (_key, setting) =>
      setting && typeof setting === "object" && !Array.isArray(setting)
        ? Object.fromEntries(Object.keys(setting).sort().map((key) => [key, setting[key]]))
        : setting
    );
  }

  const initialized = ext.storage.local.get("settings")
    .then((saved) => {
      if (!settingsChanged) settings = saved.settings ?? {};
    })
    .catch((error) => console.error("VenueMetrics settings could not load:", error))
    .finally(() => {
      ready = true;
      scan();
    });

  ext.runtime.onMessage.addListener((message, _sender, sendResponse) => {
    if (message?.type !== "get-page-status") return;
    void initialized.then(() => sendResponse({ hostname, hostLabel, supported: Boolean(hostLabel), paused: paused() }));
    return true;
  });

  ext.storage.onChanged?.addListener((changes, area) => {
    if (area !== "local") return;
    const settingsUpdate = changes.settings;
    if (settingsUpdate) {
      settingsChanged = true;
      settings = settingsUpdate.newValue ?? {};
    }
    const lookupSettingsChanged = settingsUpdate &&
      settingsKeyWithoutAppearance(settingsUpdate.oldValue) !== settingsKeyWithoutAppearance(settings);
    if (lookupSettingsChanged || changes.conferenceData || changes.jcrImport) {
      refresh();
    } else if (settingsUpdate) {
      document.querySelectorAll(".vl-badges").forEach((wrapper) =>
        BadgeAppearance.apply(wrapper, settings.appearance)
      );
      positionDetails();
    }
  });

  document.addEventListener("keydown", (event) => {
    if (event.key !== "Escape" || !details) return;
    event.preventDefault();
    event.stopPropagation();
    closeDetails(details.pinned || details.panel.contains(document.activeElement));
  }, true);
  document.addEventListener("pointerdown", (event) => {
    if (details?.pinned && !details.panel.contains(event.target) && !details.button.contains(event.target)) closeDetails();
  }, true);
  window.addEventListener("scroll", positionDetails, { capture: true, passive: true });
  window.addEventListener("resize", positionDetails);
  new MutationObserver(() => {
    clearTimeout(refreshTimer);
    refreshTimer = setTimeout(scan, 300);
  }).observe(document.documentElement, { childList: true, subtree: true });
})();
