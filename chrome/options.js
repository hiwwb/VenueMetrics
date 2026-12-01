const ext = globalThis.browser ?? globalThis.chrome;
const form = document.querySelector("#settings-form");
const sourceFields = document.querySelector("#source-fields");
const badgeInputs = [...document.querySelectorAll("[data-badge]")];
const crossrefInput = document.querySelector("#crossref-enabled");
const refreshButton = document.querySelector("#refresh-now");
const appearanceFields = document.querySelector("#appearance-fields");
const appearancePreview = document.querySelector("#badge-preview");
const appearanceSource = document.querySelector("#badge-color-source");
const resetSourceColors = document.querySelector("#reset-source-colors");
const colorControls = [...document.querySelectorAll("[data-appearance-color]")].map((input) => ({
  key: input.dataset.appearanceColor,
  input,
  inputsBySource: new Map()
}));
const appearanceStatus = document.querySelector("#appearance-status");
const appearanceInputs = [...document.querySelectorAll("[data-appearance]")];
const appearanceOutputs = new Map([...document.querySelectorAll("[data-appearance-value]")]
  .map((output) => [output.dataset.appearanceValue, output]));
const automaticSwatches = { textColor: "#202124", boxColor: "#f5f5f7" };
const appearanceSourceLabels = { ccf: "CCF", icore: "CORE / ICORE", jcr: "JCR" };
const generalStatus = document.querySelector("#general-status");
const matchingStatus = document.querySelector("#matching-status");
const syncStatus = document.querySelector("#sync-status");
const saveStatus = document.querySelector("#save-status");
const inputs = {
  apiKey: document.querySelector("#api-key"),
  jcrYear: document.querySelector("#jcr-year"),
  ccfUrl: document.querySelector("#ccf-url"),
  icoreUrl: document.querySelector("#icore-url")
};
const dateFormatter = new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" });
const pendingSwitches = new Map();
const appearanceDraft = new Map();
const pendingAppearance = new Map();
const savedFields = {};
let preferences = {};
let importedFileCount = 0;
let importedRecordCount = 0;

function report(element, message, error = false) {
  element.textContent = message;
  element.dataset.error = String(error);
}

async function settingsRequest(type, patch) {
  const result = await ext.runtime.sendMessage({ type, patch });
  if (!result?.settings) throw new Error(result?.error || "Settings could not be loaded.");
  return result.settings;
}

function canRenderSwitch(input) {
  return !input.disabled && !pendingSwitches.has(input);
}

function currentAppearanceValue(key, savedValue) {
  return appearanceDraft.get(key) ?? pendingAppearance.get(key)?.value ?? savedValue;
}

function colorField(source, key) {
  return source + "." + key;
}

function renderAppearance(stored) {
  const appearance = BadgeAppearance.normalize(stored);
  for (const input of appearanceInputs) {
    const key = input.dataset.appearance;
    const value = currentAppearanceValue(key, appearance[key]);
    appearance[key] = value;
    if (input.type === "checkbox") {
      input.checked = value;
      continue;
    }
    const percentage = `${value}%`;
    if (input.value !== String(value)) input.value = String(value);
    input.setAttribute("aria-valuetext", percentage);
    appearanceOutputs.get(key).value = percentage;
  }
  const source = appearanceSource.value;
  const colors = appearance.colors[source];
  for (const { key, inputsBySource } of colorControls) {
    const value = currentAppearanceValue(colorField(source, key), colors[key]);
    colors[key] = value;
    const swatch = value || automaticSwatches[key];
    const input = inputsBySource.get(source);
    if (input && input.value !== swatch) input.value = swatch;
    appearanceOutputs.get(key).value = value ? value.toUpperCase() : "Automatic";
  }
  resetSourceColors.disabled = !colors.textColor && !colors.boxColor;
  BadgeAppearance.apply(appearancePreview, appearance);
}

function appearanceEntries(patch) {
  const { colors, ...shared } = patch;
  const changes = Object.entries(shared);
  for (const [source, fields] of Object.entries(colors ?? {})) {
    for (const [key, value] of Object.entries(fields)) changes.push([colorField(source, key), value]);
  }
  return changes;
}

async function saveAppearance(patch, success = "") {
  const update = Symbol();
  const changes = appearanceEntries(patch);
  for (const [key, value] of changes) {
    appearanceDraft.delete(key);
    pendingAppearance.set(key, { update, value });
  }
  renderAppearance(preferences.appearance);
  report(appearanceStatus, "");
  try {
    await settingsRequest("update-settings", { appearance: patch });
    const { settings = {} } = await ext.storage.local.get("settings");
    preferences = settings;
    report(appearanceStatus, success);
  } catch (error) {
    report(appearanceStatus, error.message, true);
  } finally {
    for (const [key] of changes) {
      if (pendingAppearance.get(key)?.update === update) pendingAppearance.delete(key);
    }
    renderPreferences(preferences);
  }
}

function mountColorInputs(source) {
  for (const control of colorControls) {
    const { key } = control;
    let input = control.inputsBySource.get(source);
    if (!input) {
      // Bind each native picker to its source even if it fires change after switching the selector.
      input = control.inputsBySource.size ? control.input.cloneNode() : control.input;
      control.inputsBySource.set(source, input);
      input.addEventListener("input", () => {
        appearanceDraft.set(colorField(source, key), input.value);
        renderAppearance(preferences.appearance);
      });
      input.addEventListener("change", () => {
        void saveAppearance({ colors: { [source]: { [key]: input.value } } });
      });
    }
    if (input !== control.input) {
      control.input.replaceWith(input);
      control.input = input;
    }
  }
}

function updateAppearanceSource() {
  const source = appearanceSource.value;
  mountColorInputs(source);
  const grades = source === "jcr" ? ["Q1", "Q2", "Q3", "Q4"] : ["A*", "A", "B", "C"];
  const prefix = source === "jcr" ? "JIF 5.3 |" : source.toUpperCase();
  appearancePreview.replaceChildren(...grades.map((rank) => {
    const badge = document.createElement("span");
    badge.className = "vl-badge vl-badge--" + source;
    badge.dataset.rank = rank;
    const label = document.createElement("span");
    label.className = "vl-badge-text";
    label.textContent = prefix + " " + rank;
    badge.append(label);
    return badge;
  }));
  renderAppearance(preferences.appearance);
}

for (const input of appearanceInputs) {
  const key = input.dataset.appearance;
  const readValue = () => input.type === "checkbox" ? input.checked
    : BadgeAppearance.normalize({ [key]: input.valueAsNumber })[key];
  if (input.type === "range") {
    const [min, max] = BadgeAppearance.ranges[key];
    input.min = String(min);
    input.max = String(max);
  }
  input.addEventListener("input", () => {
    appearanceDraft.set(key, readValue());
    renderAppearance(preferences.appearance);
  });
  input.addEventListener("change", () => {
    void saveAppearance({ [key]: readValue() });
  });
}

appearanceSource.addEventListener("change", updateAppearanceSource);
resetSourceColors.addEventListener("click", () => {
  const source = appearanceSource.value;
  void saveAppearance({ colors: { [source]: BadgeAppearance.defaults.colors[source] } },
    "Default colors restored for " + appearanceSourceLabels[source] + ".");
});
document.querySelector("#reset-appearance").addEventListener("click", () => {
  void saveAppearance(BadgeAppearance.defaults, "Defaults restored.");
});

function renderPreferences(settings) {
  preferences = settings;
  renderAppearance(settings.appearance);
  for (const input of badgeInputs) {
    if (canRenderSwitch(input)) input.checked = settings.badges?.[input.dataset.badge] !== false;
  }
  if (canRenderSwitch(crossrefInput)) crossrefInput.checked = settings.crossrefEnabled !== false;

  const status = document.querySelector("#clarivate-status");
  const details = [];
  if (settings.apiKey) {
    const year = settings.jcrYear ?? "latest";
    details.push(year === "latest" ? "API key saved · Latest metric year" : `API key saved · ${year} metrics`);
  }
  if (importedFileCount) {
    const files = importedFileCount === 1 ? "file" : "files";
    const records = importedRecordCount === 1 ? "record" : "records";
    details.push(`${importedFileCount.toLocaleString()} local CSV ${files} · ${importedRecordCount.toLocaleString()} ${records}`);
  }
  status.textContent = details.join(" · ") || "API key or local import required for badges";
}

function renderSource(name, { edition, count, updatedAt, errors }) {
  document.querySelector(`#${name}-edition`).textContent = edition ?? "";
  document.querySelector(`#${name}-count`).textContent = count;
  const validDate = Number.isFinite(updatedAt) && updatedAt > 0;
  const stale = validDate && Date.now() - updatedAt >= 30 * 24 * 60 * 60 * 1000;
  document.querySelector(`#${name}-updated`).textContent = validDate
    ? `${stale ? "Stale · " : "Updated "}${dateFormatter.format(updatedAt)}`
    : "No refresh recorded";
  const sourceErrors = errors
    .filter((error) => error.startsWith(`${name.toUpperCase()}:`))
    .map((error) => error.slice(name.length + 1).trim());
  document.querySelector(`#${name}-error`).textContent = sourceErrors.join(" ");
}

async function readSourceStatus() {
  const { conferenceData = {}, sourceSyncStatus = {}, jcrImport } = await ext.storage.local.get([
    "conferenceData", "sourceSyncStatus", "jcrImport"
  ]);
  const errors = sourceSyncStatus.errors ?? [];
  const { ccf, icore, icoreTotal, updatedAt, ccfUpdatedAt, icoreUpdatedAt } = conferenceData;
  const sources = Array.isArray(jcrImport?.sources) ? jcrImport.sources : jcrImport?.records?.length ? [jcrImport] : [];
  importedFileCount = sources.length;
  importedRecordCount = sources.reduce((count, source) => count + (source.records?.length ?? 0), 0);

  renderSource("ccf", {
    edition: ccf?.year,
    count: ccf ? `${ccf.conferences?.length ?? 0} conferences · ${ccf.journals?.length ?? 0} journals` : "Waiting for ranking data",
    updatedAt: ccfUpdatedAt ?? (ccf ? updatedAt : null),
    errors
  });
  const coreEditions = [...new Set((icore ?? []).flatMap(({ source }) => {
    const edition = /^(i?core)\s*(20\d{2})$/i.exec(source?.trim() ?? "");
    return edition ? [`${edition[1].toUpperCase()} ${edition[2]}`] : [];
  }))].sort((left, right) => Number(right.slice(-4)) - Number(left.slice(-4)));
  renderSource("icore", {
    edition: coreEditions.join(" · "),
    count: icore ? `${icore.length} of ${icoreTotal ?? icore.length} conference records` : "Waiting for ranking data",
    updatedAt: icoreUpdatedAt ?? (icore ? updatedAt : null),
    errors
  });
  renderPreferences(preferences);
}

for (const input of [...badgeInputs, crossrefInput]) {
  input.addEventListener("change", async () => {
    const status = input === crossrefInput ? matchingStatus : generalStatus;
    const patch = input.dataset.badge
      ? { badges: { [input.dataset.badge]: input.checked } }
      : { crossrefEnabled: input.checked };
    const update = Symbol();
    pendingSwitches.set(input, update);
    report(status, "");
    try {
      await settingsRequest("update-settings", patch);
      const { settings = {} } = await ext.storage.local.get("settings");
      preferences = settings;
    } catch (error) {
      report(status, error.message, true);
    } finally {
      if (pendingSwitches.get(input) === update) pendingSwitches.delete(input);
      renderPreferences(preferences);
    }
  });
}

form.addEventListener("invalid", (event) => {
  if (event.target.type === "url") form.querySelector("details").open = true;
}, true);

form.addEventListener("submit", async (event) => {
  event.preventDefault();
  const fields = Object.fromEntries(Object.entries(inputs).map(([key, input]) => [key, input.value.trim()]));
  fields.jcrYear = fields.jcrYear.toLowerCase() || "latest";
  if (fields.jcrYear !== "latest" && !/^\d{4}$/.test(fields.jcrYear)) {
    report(saveStatus, "Enter a four-digit JCR year or use latest.", true);
    inputs.jcrYear.focus();
    return;
  }
  const patch = Object.fromEntries(Object.entries(fields).filter(([key, value]) => savedFields[key] !== value));
  sourceFields.disabled = true;
  report(saveStatus, "");
  try {
    const settings = Object.keys(patch).length ? await settingsRequest("update-settings", patch) : { ...preferences, ...fields };
    for (const [key, input] of Object.entries(inputs)) {
      savedFields[key] = settings[key] ?? "";
      input.value = savedFields[key];
    }
    report(saveStatus, "Source settings saved.");
  } catch (error) {
    report(saveStatus, error.message, true);
  } finally {
    sourceFields.disabled = false;
  }
});

refreshButton.addEventListener("click", async () => {
  refreshButton.disabled = true;
  report(syncStatus, "Refreshing ranking sources…");
  try {
    const result = await ext.runtime.sendMessage({ type: "refresh-sources" });
    if (result?.error) throw new Error(result.error);
    report(syncStatus, "Ranking sources refreshed.");
  } catch {
    report(syncStatus, "Couldn’t refresh all sources. See the source status above.", true);
  } finally {
    refreshButton.disabled = false;
  }
});

ext.storage.onChanged?.addListener((changes, area) => {
  if (area !== "local") return;
  if (changes.settings) renderPreferences(changes.settings.newValue ?? {});
  if (changes.conferenceData || changes.sourceSyncStatus || changes.jcrImport) {
    void readSourceStatus().catch(() => report(syncStatus, "Couldn’t load source status.", true));
  }
});

async function initialize() {
  try {
    const settings = await settingsRequest("get-settings");
    for (const [key, input] of Object.entries(inputs)) {
      savedFields[key] = settings[key] ?? "";
      input.value = savedFields[key];
    }
    sourceFields.disabled = false;
    appearanceFields.disabled = false;
    for (const input of [...badgeInputs, crossrefInput]) input.disabled = false;
    renderPreferences(settings);
    await readSourceStatus();
  } catch (error) {
    report(syncStatus, error.message, true);
  }
  void ext.runtime.sendMessage({ type: "refresh-if-stale" }).catch(() => {});
}

updateAppearanceSource();
void initialize();
