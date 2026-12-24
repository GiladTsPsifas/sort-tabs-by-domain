/**
 * Options page: load/save dedupe settings (chrome.storage.sync).
 * Depends on common.js (DEFAULT_SETTINGS, SETTINGS_META, loadSettings, saveSettings).
 */

function showStatus(msg) {
  const el = document.getElementById("status");
  if (el) {
    el.textContent = msg;
    if (msg) {
      setTimeout(() => {
        if (el.textContent === msg) {
          el.textContent = "";
        }
      }, 1600);
    }
  }
}

/** @param {unknown} value */
function settingText(value) {
  return Array.isArray(value) ? value.join(", ") : String(value ?? "");
}

/** Download the current settings in the format of config.local.json. */
async function exportSettings() {
  const text = `${JSON.stringify(await loadSettings(), null, 2)}\n`;
  const link = document.createElement("a");
  link.href = URL.createObjectURL(new Blob([text], { type: "application/json" }));
  link.download = "config.local.json";
  link.click();
  URL.revokeObjectURL(link.href);
}

/** @param {File} file a file made by Export, or a colleague's config.local.json */
async function importSettings(file) {
  let data;
  try {
    data = JSON.parse(await file.text());
  } catch (_) {
    showStatus("That file is not valid JSON; nothing was changed");
    return;
  }
  const next = mergeSettings({ ...(await loadSettings()), ...data });
  await saveSettings(next);
  renderOptions(next);
  showStatus("Imported");
}

/**
 * @param {DedupeSettings} settings
 */
function renderOptions(settings) {
  const root = document.getElementById("options-list");
  root.replaceChildren();

  let lastGroup = "";
  for (const meta of SETTINGS_META) {
    if (meta.group && meta.group !== lastGroup) {
      const heading = document.createElement("h3");
      heading.className = "group-label";
      heading.textContent = meta.group;
      root.append(heading);
      lastGroup = meta.group;
    }

    const row = document.createElement("div");
    row.className = "option";

    const label = document.createElement("label");
    label.htmlFor = `opt-${meta.key}`;
    label.textContent = meta.label;

    const help = document.createElement("p");
    help.className = "help";
    help.textContent = meta.help;

    if (meta.type === "text" || meta.type === "number") {
      const input = document.createElement("input");
      input.type = meta.type;
      if (meta.type === "number") {
        input.min = "1";
        input.max = "9";
      }
      input.id = `opt-${meta.key}`;
      input.dataset.key = meta.key;
      input.className = "text-input";
      input.placeholder = meta.placeholder || "";
      input.value = settingText(settings[meta.key]);
      input.addEventListener("change", async () => {
        const next = mergeSettings({ ...(await loadSettings()), [meta.key]: input.value });
        const cleaned = settingText(next[meta.key]);
        const rejected = input.value.trim() && !cleaned;
        input.value = cleaned;
        await saveSettings(next);
        showStatus(rejected ? "That value could not be read, so it was cleared" : "Saved");
      });
      row.append(label, input, help);
    } else {
      const input = document.createElement("input");
      input.type = "checkbox";
      input.id = `opt-${meta.key}`;
      input.dataset.key = meta.key;
      input.checked = Boolean(settings[meta.key]);
      input.addEventListener("change", async () => {
        const next = await loadSettings();
        next[meta.key] = input.checked;
        await saveSettings(next);
        showStatus("Saved");
      });
      row.append(input, label, help);
    }
    root.append(row);
  }
}

async function init() {
  const settings = await loadSettings();
  renderOptions(settings);

  document.getElementById("reset-defaults").addEventListener("click", async () => {
    // Defaults here = config.local.json when there is one, else the built-in ones.
    const base = mergeSettings(await loadWorkplaceConfig());
    await saveSettings(base);
    renderOptions(base);
    showStatus("Defaults restored");
  });
  document.getElementById("export-settings").addEventListener("click", exportSettings);
  const picker = document.getElementById("import-file");
  document.getElementById("import-settings").addEventListener("click", () => picker.click());
  picker.addEventListener("change", async () => {
    if (picker.files[0]) {
      await importSettings(picker.files[0]);
    }
    picker.value = "";
  });
}

init().catch((err) => {
  console.error(err);
  showStatus("Failed to load settings");
});
