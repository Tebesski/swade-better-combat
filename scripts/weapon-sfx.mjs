import {MODULE_ID, report} from "./shared.mjs";
import {ATTACHMENT_TYPE, attachedItems, attachmentEnabled, attachmentFlag} from "./attachments.mjs";

const events = {attack: "Attack", suppressiveFire: "Suppressive Fire", reload: "Reload / Switch type", dry: "Dry shot"};
export const attachmentSoundFields = {attack: "Attack", rof2: "RoF 2", rof3: "RoF 3", rof4: "RoF 4+", suppressiveFire: "Suppressive Fire"};
const audioExtensions = [".ogg", ".mp3", ".wav", ".flac", ".webm", ".m4a", ".aac", ".opus"];
const files = new Map();
const flag = "weaponSounds";
const cacheLimit = 64;
const soundEngine = () => globalThis.game?.modules?.get("swade-sound-engine")?.api;

export function weaponSound(item, event, rolledRate) {
  if (item?.type !== "weapon") return "";
  const action = event.startsWith("rof.") ? event.slice(4) : null;
  const actionData = action && item.system.actions?.additional?.[action];
  const dice = Number(actionData?.dice);
  const rate = rolledRate > 1 ? rolledRate : actionData ? (dice > 1 ? dice : Number(actionData.resourcesUsed)) : item.system.rof;
  const overrideEvent = action ? `rof${Math.min(4, Math.max(2, rate || 2))}` : event;
  if (Object.hasOwn(attachmentSoundFields, overrideEvent)) {
    const attachment = attachedItems(item).findLast(child => child.type === ATTACHMENT_TYPE && attachmentEnabled(child)
      && attachmentFlag(child).weaponSounds?.[overrideEvent]?.trim());
    if (attachment) return attachmentFlag(attachment).weaponSounds[overrideEvent].trim();
  }
  const sounds = item.getFlag?.(MODULE_ID, flag);
  if (action) return sounds?.rof?.[action]?.trim() ?? "";
  const override = sounds?.[event]?.trim();
  if (override) return override;
  const rules = game.settings?.get?.(MODULE_ID, "weaponSoundRules") ?? [];
  const grid = game.modules?.get("swade-grid-inventory")?.api;
  const effects = game.modules?.get("swade-better-effects")?.api;
  let flags;
  const matches = expression => expression.split(";").some(group => group.split(",").every(token => {
    const name = token.trim();
    if (!name) return false;
    if (name.startsWith("#")) return !!grid?.matchesFlag?.(item, name);
    if (!effects?.getFlags || !effects.normalizeFlag) return false;
    flags ??= new Set(effects.getFlags(item));
    return flags.has(effects.normalizeFlag(name));
  }));
  return rules.find(rule => rule[event] && rule.flag && matches(rule.flag))?.[event]
    ?? rules.find(rule => rule[event] && !rule.flag)?.[event] ?? "";
}

function wildcardFiles(pattern) {
  const cached = files.get(pattern);
  if (cached && Date.now() < cached.expiresAt) return cached.request;
  if (files.size >= cacheLimit && !cached) files.delete(files.keys().next().value);
  const entry = {expiresAt: Infinity};
  files.set(pattern, entry);
  entry.request = Promise.resolve().then(() => CONFIG.ux.FilePicker.browse("data", pattern,
    {wildcard: true, extensions: audioExtensions})).then(result => {
    const matches = result.files ?? [];
    entry.expiresAt = Date.now() + (matches.length ? 60_000 : 5_000);
    return matches;
  }).catch(error => {
    if (files.get(pattern) === entry) files.delete(pattern);
    throw error;
  });
  return entry.request;
}

async function soundFile(src) {
  if (!src?.includes("*")) return src;
  const choices = await wildcardFiles(src);
  return choices[Math.floor(Math.random() * choices.length)];
}

export async function playCombatSound(src, {broadcast = true, prepared} = {}) {
  const cues = soundEngine();
  if (cues?.play) return !!(await cues.play(src, {broadcast, prepared}));
  if (prepared) src = await prepared || src;
  if (src?.includes("*")) src = await soundFile(src);
  if (!src) return false;
  await foundry.audio.AudioHelper.play({src, channel: "interface"}, broadcast);
  return true;
}

export async function playWeaponSound(item, event, fallback, rolledRate, options) {
  if (!event.startsWith("rof.") && !globalThis.game?.settings?.settings?.has(`${MODULE_ID}.weaponSoundRules`)) return;
  try {
    await playCombatSound(weaponSound(item, event, rolledRate) || (fallback ? weaponSound(item, fallback, rolledRate) : ""), options);
  } catch (error) {
    console.warn(`${MODULE_ID} | Weapon sound`, error);
  }
}

function attackSoundPath(item, action, rate, kind) {
  if (kind === "melee" && item.system.isRanged)
    return weaponSound(item, "melee", rate) || weaponSound(item, "attack", rate);
  const resources = item.system.actions?.additional?.[action]?.resourcesUsed ?? 0;
  return (rate > 1 || resources > 1 ? weaponSound(item, `rof.${action}`, rate) : "") || weaponSound(item, "attack", rate);
}

export function prepareAttackSound(item, action, rate, kind) {
  const pattern = attackSoundPath(item, action, rate, kind);
  if (!pattern) return;
  const cues = soundEngine();
  if (cues?.prepare) {
    const sounds = item.getFlag?.(MODULE_ID, flag);
    if (sounds) cues.preload?.([sounds.reload, sounds.dry]);
    return {pattern, file: cues.prepare(pattern).catch(() => undefined)};
  }
  const file = soundFile(pattern);
  const prepared = {pattern, file};
  void file.then(src => {
    if (!src || game.audio?.locked) return;
    const sound = prepared.sound = game.audio?.create?.({src, context: game.audio.interface, preload: false});
    if (sound && !sound.loaded) return sound.load();
  }).catch(() => {}); // Playback reports errors if this sound is actually used.
  return prepared;
}

export async function playAttackSound(item, action, rate, kind, prepared) {
  try {
    const path = attackSoundPath(item, action, rate, kind);
    const file = prepared?.pattern === path ? prepared.file.catch(() => undefined) : undefined;
    await playCombatSound(path, {broadcast: true, prepared: file});
  } catch (error) {
    console.warn(`${MODULE_ID} | Weapon sound`, error);
  }
}

export function playPoweredSounds(rules, key) {
  for (const src of new Set(rules?.map(rule => rule[key]).filter(Boolean))) {
    void playCombatSound(src).catch(error => console.warn(MODULE_ID + " | Powered action sound", error));
  }
}

export function playBurnoutSound(src) {
  if (src) void playCombatSound(src, {broadcast: true}).catch(error => console.warn(MODULE_ID + " | Burnout sound", error));
}

const escape = value => foundry.utils.escapeHTML(String(value ?? ""));
const inputs = data => Object.entries(events).map(([key, label]) =>
  `<label><span>${label}</span><file-picker type="audio" name="${key}" value="${escape(data?.[key])}" placeholder="assets/sfx/*.ogg"></file-picker></label>`).join("");
const readInputs = root => Object.fromEntries(Object.keys(events).map(key => [key,
  root.querySelector(`file-picker[name="${key}"]`).value.trim()]));
const ruleRow = rule => `<div class="better-combat-sfx-rule">
  <label><span>Item flags</span><input name="flags" value="${escape(rule?.flag)}" placeholder="Blank for all weapons"></label>
  ${inputs(rule)}
  <button type="button" data-remove-rule aria-label="Remove rule"><i class="fa-solid fa-xmark" aria-hidden="true"></i></button>
</div>`;

export function editWeaponSounds(item) {
  if (!item.isOwner) return;
  const data = item.getFlag(MODULE_ID, flag);
  const actions = Object.entries(item.system.actions?.additional ?? {})
    .filter(([id, action]) => Number(action.resourcesUsed) > 1 && Object.hasOwn(item._source.system.actions?.additional ?? {}, id))
    .map(([id, action]) => ({id, label: action.name || id}));
  if (data?.rof?.formula) actions.unshift({id: "formula", label: "Default action with multiple attack dice"});
  const rof = actions.map(({id, label}, index) => `<label><span>Rate of Fire · ${escape(label)}</span>
    <file-picker type="audio" name="rof-${index}" value="${escape(data?.rof?.[id])}" placeholder="assets/sfx/*.ogg"></file-picker></label>`).join("");
  const melee = item.system.isMelee && item.system.isRanged ? `<label><span>Melee attack</span>
    <file-picker type="audio" name="melee" value="${escape(data?.melee)}" placeholder="Use Attack SFX"></file-picker></label>` : "";
  return foundry.applications.api.DialogV2.wait({
    classes: ["better-combat-weapon-sfx"], window: {title: `${item.name} · SFX`}, position: {width: 450},
    content: `<div class="better-combat-sfx-fields">${inputs(data)}${melee}${rof}</div>
      <p class="hint">Blank fields use the matching world defaults. Use * to choose a random matching file.</p>`,
    buttons: [{action: "save", label: "Save", default: true,
      callback: (_event, button) => item.setFlag(MODULE_ID, flag, {...readInputs(button.form),
        ...(melee && {melee: button.form.querySelector('file-picker[name="melee"]').value.trim()}),
        rof: Object.fromEntries(actions.map(({id}, index) =>
          [id, button.form.querySelector(`file-picker[name="rof-${index}"]`).value.trim()]))})}],
    rejectClose: false
  });
}

export function registerWeaponSounds() {
  const warmRules = rules => soundEngine()?.preload?.(rules.flatMap(rule => Object.keys(events).map(key => rule[key])));
  game.settings.register(MODULE_ID, "weaponSoundRules", {scope: "world", config: false, type: Array, default: [],
    onChange: rules => {
      files.clear();
      if (game.ready) warmRules(rules);
    }});
  Hooks.once("ready", () => warmRules(game.settings.get(MODULE_ID, "weaponSoundRules")));
  class WeaponSoundRules extends foundry.applications.api.ApplicationV2 {
    render() {
      return foundry.applications.api.DialogV2.wait({
        classes: ["better-combat-weapon-sfx"], window: {title: "Weapon SFX library", resizable: true},
        position: {width: 860}, rejectClose: false,
        content: `<p class="hint">Use #tag for Inventory Flag Tags and bare names for Better Effects flags.
          Commas require all flags, semicolons separate alternatives. Blank flags match all weapons. Use * for a random matching file.</p>
          <div class="better-combat-sfx-rules">${game.settings.get(MODULE_ID, "weaponSoundRules").map(ruleRow).join("")}</div>
          <button type="button" data-add-rule>Add rule</button>`,
        render: (_event, dialog) => {
          const root = dialog.element;
          root.querySelector("[data-add-rule]").addEventListener("click", () =>
            root.querySelector(".better-combat-sfx-rules").insertAdjacentHTML("beforeend", ruleRow()));
          root.querySelector(".better-combat-sfx-rules").addEventListener("click", event =>
            event.target.closest("[data-remove-rule]")?.closest(".better-combat-sfx-rule")?.remove());
        },
        buttons: [{action: "save", label: "Save", default: true, callback: (_event, button) =>
          game.settings.set(MODULE_ID, "weaponSoundRules", [...button.form.querySelectorAll(".better-combat-sfx-rule")]
            .map(row => ({flag: row.querySelector('[name="flags"]').value.trim(), ...readInputs(row)}))
            .filter(rule => Object.keys(events).some(key => rule[key])))}]
      }).catch(report);
    }
  }
  game.settings.registerMenu(MODULE_ID, "weaponSfx", {name: "Weapon SFX library", label: "Edit SFX rules",
    icon: "fa-solid fa-volume-high", type: WeaponSoundRules, restricted: true});
}
