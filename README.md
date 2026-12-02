# VenueMetrics

An independent, local-first browser extension for showing conference/journal rankings and Clarivate JCR metrics on Google Scholar, dblp, PubMed, and arXiv.

## Features

- Shows CCF conference and journal ranks from the configured CCF JSON source.
- Shows ICORE conference ranks from the configured public conference-rankings page.
- Shows linked VLDB conference rankings alongside the journal metrics for Proceedings of the VLDB Endowment (PVLDB).
- Shows Journal Impact Factor and category ranks and quartiles from Clarivate's Journals API or a locally imported JCR CSV.
- Uses DOI and venue metadata from Crossref when a citation needs resolving. Venue matching uses identifiers when available and marks uncertain name matches with `~` or `?`.
- Hover over a badge or focus it with the keyboard to see the original citation, resolved venue, and match evidence. Click or press Enter to keep the details open.
- Open the browser toolbar popup to pause badges for the current site, change visible badges, refresh ranking data, or open Settings.
- Stores settings, imported JCR data, and caches in this browser. Ranking sources are refreshed monthly. Crossref lookups can be switched off in **Settings → Matching & Privacy**.

## Clarivate setup

The Web of Science Journals API requires a paid Clarivate entitlement and an API key. Add your key in **Settings → Data Sources**. The key is stored locally and sent in the `X-ApiKey` header to `api.clarivate.com`.

If your library provides Journal Citation Reports access, export the journals you need from **Browse Journals** as a CSV with ISSN, Category, JIF, JIF Rank, and JIF Quartile. If your access terms permit local use of the export, open **Settings → Data Sources → JCR CSV**. Add one or more CSV files and enter a metric year for files that omit it. Each file stays in your browser and can be removed individually. VenueMetrics combines complementary categories for the same journal and year, using the most recently imported value when metrics overlap.

The default JCR year is `latest`. Select a four-digit year to show matching data for that year.

## Ranking sources

The defaults point to the CCF JSON Gist and ICORE 2026 results page. Source data is fetched at runtime and cached locally; it is not included in the extension archive. The ICORE loader follows every result page and checks that all reported entries were received. Settings shows loaded counts against portal totals. You can change the source URLs in Settings. Updates are attempted at installation/startup and every 30 days. Use **Refresh ranking sources now** to refresh on demand.

## Chrome

1. Open `chrome://extensions`.
2. Enable **Developer mode**.
3. Choose **Load unpacked** and select `chrome/`.
4. Pin **VenueMetrics** from Chrome’s Extensions menu. Reload any previously open research tabs.

To apply source updates to an existing unpacked installation, click **Reload** on VenueMetrics at `chrome://extensions`, then reload your research tabs.

Generate the zip with:

```sh
python3 scripts/build-chrome.py
```

## Safari

The macOS Safari build is in `safari/`. It includes VenueMetrics 0.2.23, built for Apple silicon and Intel Macs, and its Xcode project.

1. Open `safari/VenueMetrics.app` once to make the extension available to Safari.
2. In **Safari → Settings → Advanced**, enable **Show features for web developers**.
3. In **Safari → Settings → Developer**, enable **Allow unsigned extensions** for this locally signed build. Safari resets this switch when you quit.
4. In **Safari → Settings → Extensions**, enable **VenueMetrics** and grant access to the research sites where you want badges.

To rebuild the app from its included sources, open `safari/VenueMetrics.xcodeproj` in Xcode. The app and extension are configured to sign locally.

For temporary testing, choose **Safari → Settings → Developer → Add Temporary Extension…** and select `safari/VenueMetrics Extension/Resources/`. Safari removes temporary extensions after 24 hours or when you quit.

[Apple's Safari web extension installation guide](https://developer.apple.com/documentation/safariservices/running-your-safari-web-extension)

## Sources and limitations

- Clarivate: [Web of Science Journals API](https://developer.clarivate.com/apis/wos-journal) and [API key access](https://developer.clarivate.com/help/api-access#key_access).
- CCF: the configured JSON URL is a user-provided third-party Gist; it may change or become unavailable.
- ICORE: rankings are fetched from the configured public ICORE portal page; the page layout may change.
- Crossref: [REST API](https://www.crossref.org/documentation/retrieve-metadata/rest-api/); paper-title lookups are cached locally and used to resolve incomplete venue names.
- Authorized JCR exports can be imported using [Clarivate's Browse Journals export](https://journalcitationreports.zendesk.com/hc/en-gb/articles/28351400868625-Browsing-Journals). Coverage depends on the journals, metrics, and years in your export or API entitlement.
