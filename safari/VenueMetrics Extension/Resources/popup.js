const ext = globalThis.browser ?? globalThis.chrome;
const badgeInputs = [...document.querySelectorAll("[data-badge]")];
const pauseInput = document.querySelector("#pause-site");
const sitePanel = document.querySelector("#site-panel");
const siteName = document.querySelector("#site-name");
const siteState = document.querySelector("#site-state");
const status = document.querySelector("#popup-status");
const refreshButton = document.querySelector("#refresh-sources");
const pendingSwitches = new Map();
let page;
let preferences = {};
let settingsReady = false;

function report(message, error = false) {
  status.textContent = message;
  status.dataset.error = String(error);
}

function canRenderSwitch(input) {
  return !input.disabled && !pendingSwitches.has(input);
}

function renderPreferences(settings) {
  preferences = settings;
  for (const input of badgeInputs) {
    if (canRenderSwitch(input)) input.checked = settings.badges?.[input.dataset.badge] !== false;
  }
  if (page) {
    const paused = settings.pausedHosts?.[page.hostname] === true;
    if (canRenderSwitch(pauseInput)) pauseInput.checked = paused;
    sitePanel.dataset.state = paused ? "paused" : "active";
    siteState.textContent = paused ? "Paused on this site" : "Active on this site";
  }
}

async function readPreferences() {
  const { settings = {} } = await ext.storage.local.get("settings");
  renderPreferences(settings);
}

async function updateSwitch(input, patch) {
  const update = Symbol();
  pendingSwitches.set(input, update);
  report("");
  try {
    const result = await ext.runtime.sendMessage({ type: "update-settings", patch });
    if (!result?.settings) throw new Error(result?.error || "Couldn’t save the change.");
    await readPreferences();
  } catch (error) {
    report(error.message, true);
  } finally {
    if (pendingSwitches.get(input) === update) pendingSwitches.delete(input);
    renderPreferences(preferences);
  }
}

for (const input of badgeInputs) {
  input.addEventListener("change", () => {
    void updateSwitch(input, { badges: { [input.dataset.badge]: input.checked } });
  });
}

pauseInput.addEventListener("change", () => {
  if (page) void updateSwitch(pauseInput, { pausedHosts: { [page.hostname]: pauseInput.checked } });
});

refreshButton.addEventListener("click", async () => {
  refreshButton.disabled = true;
  report("Refreshing ranking sources…");
  try {
    const result = await ext.runtime.sendMessage({ type: "refresh-sources" });
    if (result?.error) throw new Error(result.error);
    report("Ranking sources refreshed.");
  } catch {
    report("Couldn’t refresh all sources. See Settings for details.", true);
  } finally {
    refreshButton.disabled = false;
  }
});

document.querySelector("#settings").addEventListener("click", async () => {
  try {
    await ext.runtime.openOptionsPage();
    window.close();
  } catch {
    report("Couldn’t open Settings.", true);
  }
});

ext.storage.onChanged?.addListener((changes, area) => {
  if (area === "local" && changes.settings) renderPreferences(changes.settings.newValue ?? {});
});

async function discoverSite() {
  try {
    const [tab] = await ext.tabs.query({ active: true, currentWindow: true });
    if (tab?.id == null) return null;
    const response = await ext.tabs.sendMessage(tab.id, { type: "get-page-status" });
    return response?.supported && response.hostname ? response : null;
  } catch {
    return null;
  }
}

async function initialize() {
  const loadSettings = readPreferences().then(() => {
    settingsReady = true;
    for (const input of badgeInputs) input.disabled = false;
    renderPreferences(preferences);
  }).catch(() => report("Couldn’t load settings.", true));

  page = await discoverSite();
  if (page) {
    siteName.textContent = page.hostLabel || page.hostname;
    siteState.textContent = page.paused ? "Paused on this site" : "Active on this site";
  } else {
    siteName.textContent = "No supported page detected";
    siteState.textContent = "Open or reload Scholar, DBLP, PubMed, or arXiv.";
  }
  await loadSettings;
  pauseInput.disabled = !page || !settingsReady;
  renderPreferences(preferences);
}

void initialize();
