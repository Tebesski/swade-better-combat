import {MODULE_ID, report} from "./shared.mjs";
import {missingActorPatterns, soundFlagSources, soundTriggers} from "./sfx-rules.mjs";
import {playCombatSound} from "./weapon-sfx.mjs";

export const sfxEngineSetting = "sfxEngineRules";
const e = value => foundry.utils.escapeHTML(String(value ?? ""));
const options = (choices, selected) => Object.entries(choices).map(([key, label]) =>
  `<option value="${e(key)}"${key === selected ? " selected" : ""}>${e(label)}</option>`).join("");
const clipName = path => String(path ?? "").split(/[\\/]/).at(-1);
const remove = (action, label) => `<button type="button" data-sfx-action="${action}" aria-label="${label}" title="${label}">
  <i class="fa-solid fa-xmark" aria-hidden="true"></i></button>`;

function soundRow(sound = {}, open = false) {
  const trigger = sound.trigger ?? "attack";
  return `<details class="better-combat-sfx-engine-sound"${open ? " open" : ""}>
    <summary><span data-sfx-summary>${e(soundTriggers[trigger])}</span> <span class="hint" data-sfx-clip>${e(clipName(sound.src))}</span></summary>
    <div class="better-combat-sfx-engine-body">
      <div class="better-combat-sfx-engine-pair">
        <label><span>Trigger</span><select data-field="trigger">${options(soundTriggers, trigger)}</select></label>
        <label><span>Delay (ms)</span><input type="number" min="0" step="1" data-field="delay" value="${e(sound.delay ?? 0)}"></label>
      </div>
      <div class="better-combat-sfx-engine-inline">
        <label><span>Sound</span><file-picker type="audio" data-field="src" value="${e(sound.src)}"
          placeholder="assets/sfx/*.ogg"></file-picker></label>
        <button type="button" data-sfx-action="preview" aria-label="Preview sound" title="Preview sound">
          <i class="fa-solid fa-play" aria-hidden="true"></i></button>
        ${remove("remove-sound", "Remove sound")}
      </div>
      <div class="better-combat-sfx-engine-pair">
        <label><span data-sfx-shield>Actor’s shield</span><select data-field="shield">
          ${options({"": "Any", equipped: "Has shield equipped", absent: "No shield equipped"}, sound.shield ?? "")}
        </select></label>
        <label data-sfx-attack><span>Attack result</span><select data-field="result">
          ${options({"": "Any", hit: "Hit", miss: "Missed", distracted: "Distracted only (Suppressive Fire)"}, sound.result ?? "")}
        </select></label>
        <label data-sfx-effect><span>Effect</span><input data-field="effect" value="${e(sound.effect)}"
          placeholder="Any effect, exact name or status ID"></label>
      </div>
      <details class="better-combat-sfx-engine-flags">
        <summary>Better Effects conditions</summary>
        <div class="better-combat-sfx-engine-body">
          <p class="hint">Use commas for AND, semicolons for OR, ! for NOT, and * as a wildcard.</p>
          ${Object.entries(soundFlagSources).map(([key, label]) => `<label><span>${label}</span>
            <input type="text" data-flag="${key}" value="${e(sound.flags?.[key])}" placeholder="${key === "roll" ? "e.g. grapple" : ""}"></label>`).join("")}
        </div>
      </details>
    </div>
  </details>`;
}

function entryRow(entry = {}, open = false) {
  return `<details class="better-combat-sfx-engine-entry"${open ? " open" : ""}>
    <summary><span data-sfx-summary>${e(entry.name || "New entry")}</span></summary>
    <div class="better-combat-sfx-engine-body">
      <div class="better-combat-sfx-engine-inline">
        <label><span>Name</span><input type="text" data-field="name" value="${e(entry.name)}"></label>
        ${remove("remove-entry", "Remove entry")}
      </div>
      <label><span>Actor names</span><input type="text" data-field="actors" value="${e(entry.actors)}"
        placeholder="Goblin-*, Ogre"></label>
      <p class="better-combat-sfx-engine-warning" data-sfx-warning role="status" hidden></p>
      <div class="better-combat-sfx-engine-sounds">${(entry.sounds ?? []).map(sound => soundRow(sound)).join("")}</div>
      <button type="button" data-sfx-action="add-sound"><i class="fa-solid fa-plus" aria-hidden="true"></i> Add sound</button>
    </div>
  </details>`;
}

async function actorDirectoryNames() {
  const names = new Set();
  const add = actors => { for (const actor of actors) if (actor.name) names.add(actor.name.trim().toLowerCase()); };
  add(game.actors);
  const packs = [...game.packs].filter(pack => pack.documentName === "Actor" && pack.visible);
  const failures = [];
  for (let i = 0; i < packs.length; i += 6) {
    const results = await Promise.allSettled(packs.slice(i, i + 6).map(pack => pack.getIndex()));
    for (const [index, result] of results.entries()) {
      if (result.status === "fulfilled") add(result.value);
      else failures.push(packs[i + index].title);
    }
  }
  return {names, failures};
}

const field = (row, key) => row.querySelector(`[data-field="${key}"]`).value.trim();
const attackTrigger = trigger => trigger === "attack" || trigger === "attacked";
const effectTrigger = trigger => trigger === "effect" || trigger === "incapacitated";

function updateSound(row) {
  const trigger = field(row, "trigger");
  row.querySelector("[data-sfx-summary]").textContent = soundTriggers[trigger];
  row.querySelector("[data-sfx-attack]").hidden = !attackTrigger(trigger);
  row.querySelector("[data-sfx-effect]").hidden = !effectTrigger(trigger);
  row.querySelector("[data-sfx-shield]").textContent = attackTrigger(trigger) ? "Defender’s shield" : "Actor’s shield";
}

function readEntries(form) {
  return [...form.querySelectorAll(".better-combat-sfx-engine-entry")].map(row => ({
    name: field(row, "name"), actors: field(row, "actors"),
    sounds: [...row.querySelectorAll(".better-combat-sfx-engine-sound")].map(sound => {
      const trigger = field(sound, "trigger");
      const flags = Object.fromEntries([...sound.querySelectorAll("[data-flag]")]
        .map(input => [input.dataset.flag, input.value.trim()]).filter(([, value]) => value));
      return {trigger, src: field(sound, "src"), delay: Number(field(sound, "delay")) || 0,
        shield: field(sound, "shield"), ...(attackTrigger(trigger) && {result: field(sound, "result")}),
        ...(effectTrigger(trigger) && {effect: field(sound, "effect")}), flags};
    })
  }));
}

function bindEditor(root) {
  const list = root.querySelector(".better-combat-sfx-engine-list");
  const checks = new Map();
  let directory;
  const validate = row => {
    if (!directory) return;
    const missing = missingActorPatterns(field(row, "actors"), directory.names);
    const warning = row.querySelector("[data-sfx-warning]");
    warning.textContent = missing.length ? `No matching world or compendium actors found for ${missing.join(", ")}.` : "";
    warning.hidden = !missing.length;
    const input = row.querySelector('input[data-field="actors"]');
    if (missing.length) input.setAttribute("aria-invalid", "true");
    else input.removeAttribute("aria-invalid");
  };
  const prepareEntry = row => {
    const warning = row.querySelector("[data-sfx-warning]");
    warning.id = `better-combat-sfx-warning-${foundry.utils.randomID()}`;
    row.querySelector('input[data-field="actors"]').setAttribute("aria-describedby", warning.id);
    row.querySelectorAll(".better-combat-sfx-engine-sound").forEach(updateSound);
  };
  [...list.children].forEach(prepareEntry);
  void actorDirectoryNames().then(result => {
    if (!root.isConnected) return;
    directory = result;
    const status = root.querySelector("[data-sfx-directory]");
    status.hidden = !result.failures.length;
    status.textContent = result.failures.length ? `Could not check these actor compendiums: ${result.failures.join(", ")}.` : "";
    [...list.children].forEach(validate);
  }).catch(error => {
    if (!root.isConnected) return;
    const status = root.querySelector("[data-sfx-directory]");
    status.textContent = "Actor names could not be checked.";
    console.warn(`${MODULE_ID} | SFX actor directory`, error);
  });
  root.addEventListener("input", event => {
    const input = event.target;
    const row = input.closest(".better-combat-sfx-engine-entry");
    if (!row) return;
    if (input.dataset.field === "name") row.querySelector("[data-sfx-summary]").textContent = input.value.trim() || "New entry";
    const picker = input.closest('file-picker[data-field="src"]');
    if (picker) picker.closest(".better-combat-sfx-engine-sound").querySelector("[data-sfx-clip]").textContent = clipName(picker.value);
    if (input.dataset.field === "actors") {
      clearTimeout(checks.get(row));
      checks.set(row, setTimeout(() => { checks.delete(row); if (row.isConnected) validate(row); }, 150));
    }
  });
  root.addEventListener("change", event => {
    if (event.target.dataset.field === "trigger") updateSound(event.target.closest(".better-combat-sfx-engine-sound"));
    if (event.target.matches('file-picker[data-field="src"]'))
      event.target.closest(".better-combat-sfx-engine-sound").querySelector("[data-sfx-clip]").textContent = clipName(event.target.value);
  });
  root.addEventListener("click", event => {
    const button = event.target.closest("[data-sfx-action]");
    if (!button) return;
    const row = button.closest(".better-combat-sfx-engine-entry");
    switch (button.dataset.sfxAction) {
      case "add-entry":
        list.insertAdjacentHTML("beforeend", entryRow({}, true));
        prepareEntry(list.lastElementChild);
        list.lastElementChild.querySelector("input").focus();
        break;
      case "remove-entry": row.remove(); break;
      case "add-sound": {
        const sounds = row.querySelector(".better-combat-sfx-engine-sounds");
        sounds.insertAdjacentHTML("beforeend", soundRow({}, true));
        updateSound(sounds.lastElementChild);
        sounds.lastElementChild.querySelector("select").focus();
        break;
      }
      case "remove-sound": button.closest(".better-combat-sfx-engine-sound").remove(); break;
      case "preview": {
        const path = field(button.closest(".better-combat-sfx-engine-sound"), "src");
        if (!path) { ui.notifications.warn("Choose a sound to preview."); break; }
        void playCombatSound(path).then(played => {
          if (!played) ui.notifications.warn("No audio files match this path.");
        }).catch(report);
        break;
      }
    }
  });
}

export function registerSfxEngine(onChange) {
  game.settings.register(MODULE_ID, sfxEngineSetting, {scope: "world", config: false, type: Array, default: [], onChange});
  class SfxEngineCompendium extends foundry.applications.api.ApplicationV2 {
    render() {
      return foundry.applications.api.DialogV2.wait({
        classes: ["better-combat-sfx-engine"], window: {title: "SFX Engine compendium", resizable: true},
        position: {width: 650, top: Math.round(window.innerHeight * 0.12)},
        content: `<p class="hint">Separate actor names with commas. Use * in names and file paths to match multiple results.</p>
          <p class="better-combat-sfx-engine-warning" data-sfx-directory role="status">Checking actor names…</p>
          <div class="better-combat-sfx-engine-list">${game.settings.get(MODULE_ID, sfxEngineSetting).map(entry => entryRow(entry)).join("")}</div>
          <button type="button" data-sfx-action="add-entry"><i class="fa-solid fa-plus" aria-hidden="true"></i> Add entry</button>`,
        render: (_event, dialog) => bindEditor(dialog.element),
        buttons: [{action: "save", label: "Save", default: true, callback: (_event, button) =>
          game.settings.set(MODULE_ID, sfxEngineSetting, readEntries(button.form))}]
      }).catch(report);
    }
  }
  game.settings.registerMenu(MODULE_ID, "sfxEngine", {name: "SFX Engine compendium", label: "Manage actor sounds",
    icon: "fa-solid fa-waveform", type: SfxEngineCompendium, restricted: true});
}
