import {MODULE_ID, report, wrapMethod} from "./shared.mjs";
import {canManageAmmo, openAmmunitionManager} from "./ammunition-manager.mjs";
import {bindAttachmentPreload, hasAttachmentSlots, isNaturalAttachmentWeapon, openAttachments} from "./attachment-manager.mjs";
import {attachmentModifiers, mountParent} from "./attachments.mjs";
import {openChargeManager} from "./charge-manager.mjs";
import {editWeaponSounds} from "./weapon-sfx.mjs";
import {openAmmunitionSettings, openPowerSettings} from "./ammunition-settings.mjs";
import {rememberGearToggleRows, renderGearToggle} from "./gear-toggle-ui.mjs";
import {ammoCapacity, ammoState, canManageCharge, equipmentData, loadedAmmoRange, powerState, shotgunDamage,
  usesBetterCombatAmmo} from "./equipment.mjs";
import {shotgunDefaults, validDamageFormula} from "./range-damage.mjs";
import {supportsSuppression} from "./suppressive-fire.mjs";
import {renderShieldFields} from "./shields.mjs";

const escape = value => foundry.utils.escapeHTML(String(value ?? ""));

function dialog(title, content, label, callback) {
  return foundry.applications.api.DialogV2.wait({
    window: {title}, classes: ["better-combat-dialog", "standard-form"], position: {width: 460}, content, rejectClose: false,
    buttons: [{action: "save", label, default: true, callback: (_event, button) => callback(new FormData(button.form))},
      {action: "cancel", label: game.i18n.localize("Cancel"), callback: () => false}]
  });
}

export const openReload = openAmmunitionManager;

export async function manageEquipment(kind, {item, actor, token} = {}) {
  const charge = kind === "charge";
  const eligible = charge ? canManageCharge : canManageAmmo;
  const open = charge ? openChargeManager : openReload;
  if (eligible(item)) return open(item);
  const controlled = canvas.tokens?.controlled ?? [];
  const actors = [...new Set(controlled.length ? controlled.map(entry => entry.actor) : [token?.actor ?? actor ?? game.user.character])];
  const items = actors.flatMap(owner => owner?.items.filter(eligible) ?? []);
  if (!items.length) {
    ui.notifications.warn(charge ? "Select a token with equipment that uses charges." : "Select a token with equipment that uses ammunition.");
    return;
  }
  if (items.length === 1) return open(items[0]);
  const uuid = await dialog(charge ? "Manage charges" : "Manage ammunition",
    `<select name="item" aria-label="Equipment">${items.map(entry => `<option value="${escape(entry.uuid)}">
      ${escape(actors.length > 1 ? entry.actor.name + " · " + entry.name : entry.name)}</option>`).join("")}</select>`,
    "Open manager", form => form.get("item"));
  const selected = items.find(entry => entry.uuid === uuid);
  if (selected) return open(selected);
}

const pending = new WeakSet();
const sheetScroll = new WeakMap();
const scrollAreas = ".window-content, .sheet-sidebar, .sheet-body, .sheet-body > [data-tab], .scrollable, .editor-content";

function preserveSheetScroll(app, root) {
  let state = sheetScroll.get(app);
  if (!state) {
    sheetScroll.set(app, state = {});
    wrapMethod(app, "_preRender", function (original, ...args) {
      if (this.element) rememberGearToggleRows(this, this.element);
      state.positions = [...this.element?.querySelectorAll(scrollAreas) ?? []].flatMap((area, index) =>
        area.scrollTop || area.scrollLeft ? [{index, scrollTop: area.scrollTop, scrollLeft: area.scrollLeft}] : []);
      return original(...args);
    });
  }
  const positions = state.positions;
  state.positions = undefined;
  return () => {
    if (!positions?.length || !root.isConnected) return;
    const areas = root.querySelectorAll(scrollAreas);
    for (const {index, scrollTop, scrollLeft} of positions) {
      if (areas[index]) Object.assign(areas[index], {scrollTop, scrollLeft});
    }
  };
}

function activate(item, control, work) {
  if (pending.has(item)) return;
  pending.add(item);
  control.disabled = true;
  Promise.resolve().then(work).catch(report).finally(() => {
    pending.delete(item);
    control.disabled = false;
  });
}

function renderShotgun(item, panel, editable) {
  const data = equipmentData(item);
  const fields = document.createElement("div");
  fields.className = "better-combat-shotgun-fields";
  fields.innerHTML = '<label class="better-combat-toggle"><input type="checkbox"> Is a Shotgun</label>';
  const toggle = fields.querySelector("input");
  toggle.checked = !!data.shotgun;
  toggle.disabled = !editable;
  const property = key => `flags.${MODULE_ID}.equipment.${key}`;
  toggle.addEventListener("change", () => activate(item, toggle, () => {
    const enabled = toggle.checked;
    const modifier = item._source.system.actions?.traitMod?.trim();
    const update = {[property("shotgun")]: enabled};
    if (enabled && (!modifier || /^[-+]?0$/.test(modifier))) {
      update["system.actions.traitMod"] = "+2";
      update[property("shotgunTraitDefault")] = true;
    } else if (!enabled && data.shotgunTraitDefault) {
      if (modifier === "+2") update["system.actions.traitMod"] = "";
      update[property("-=shotgunTraitDefault")] = null;
    }
    return item.update(update);
  }));
  const damages = shotgunDamage(item);
  if (damages) for (const [band, value] of Object.entries(damages)) {
    const row = document.createElement("label");
    row.className = "form-group";
    const input = document.createElement("input");
    input.type = "text";
    input.value = value;
    input.disabled = !editable;
    input.addEventListener("change", () => {
      const formula = input.value.trim();
      if (!validDamageFormula(formula)) {
        input.value = value;
        return ui.notifications.warn("Enter a valid damage formula.");
      }
      return activate(item, input, () => item.update({[property(`shotgunDamage.${band}`)]: formula || shotgunDefaults[band]}));
    });
    row.append(band[0].toUpperCase() + band.slice(1), input);
    fields.append(row);
  }
  panel.append(fields);
}

export function renderEquipment(app, root) {
  const item = app.document;
  if (item?.documentName !== "Item" || !root?.querySelector) return;
  const properties = root.querySelector('.sheet-body > section[data-tab="properties"]');
  if (!properties) return;
  if (!["weapon", "armor", "shield", "gear"].includes(item.type)) return;
  const restoreScroll = preserveSheetScroll(app, root);
  const editable = app.isEditable && item.isOwner;
  if (item.type === "shield") renderShieldFields(item, root, editable);
  if (["weapon", "armor", "shield"].includes(item.type)) {
    const group = properties.querySelector('[name="system.charges.hasCharges"]')?.closest(".form-group");
    if (group) {
      group.classList.add("better-combat-hidden-native-field");
      group.hidden = true;
    }
  }
  const trackAmmo = usesBetterCombatAmmo(item);
  if (item.type === "weapon") {
    const hideNativeAmmo = trackAmmo || !item.system.isRanged;
    for (const field of ["ammo", "reloadType", "ppReloadCost"]) {
      const group = properties.querySelector(`[name="system.${field}"]`)?.closest(".form-group");
      if (hideNativeAmmo && group) {
        group.classList.add("better-combat-hidden-native-field");
        group.hidden = true;
      } else if (group?.classList.contains("better-combat-hidden-native-field")) {
        group.classList.remove("better-combat-hidden-native-field");
        group.hidden = false;
      }
    }
  }
  if (properties.querySelector(".better-combat-equipment")) return restoreScroll();
  const panel = document.createElement("fieldset");
  panel.className = "better-combat-equipment";
  const legend = document.createElement("legend");
  legend.textContent = "Better Combat";
  panel.append(legend);
  function button(label, work) {
    const control = document.createElement("button");
    control.type = "button";
    control.textContent = label;
    control.disabled = !editable;
    control.addEventListener("click", () => activate(item, control, work));
    panel.append(control);
    return control;
  }
  function hint(value) {
    const status = document.createElement("p");
    status.className = "hint";
    status.textContent = value;
    panel.append(status);
  }
  if (item.type === "gear" || item.type === "weapon") {
    const region = document.createElement("div");
    panel.append(region);
    void renderGearToggle(app, root, region).catch(report).finally(() => {
      if (root.contains(region)) restoreScroll();
    });
  }
  if (item.type !== "gear") {
    const data = equipmentData(item);
    function toggle(key, text) {
      const label = document.createElement("label");
      label.className = "better-combat-toggle";
      const control = document.createElement("input");
      control.type = "checkbox";
      control.checked = !!data[key];
      const inUse = key === "powered" ? !!data.pack : trackAmmo && !!data.ammo && !!ammoState(item).profile;
      control.disabled = !editable || inUse;
      if (inUse) control.title = key === "powered" ? "Unload the charge first" : "Unload the magazine first";
      control.addEventListener("change", () => activate(item, control, () => {
        const update = {[`flags.${MODULE_ID}.equipment.${key}`]: control.checked};
        if (key !== "powered" && (key === "disableAmmo" ? control.checked : !control.checked)) {
          update[`flags.${MODULE_ID}.equipment.-=ammo`] = null;
        }
        return item.update(update);
      }));
      label.append(control, text);
      panel.append(label);
    }
    if (item.type === "weapon") {
      const label = document.createElement("label");
      label.className = "better-combat-toggle";
      const input = document.createElement("input");
      input.type = "checkbox";
      input.checked = !!item.getFlag(MODULE_ID, "requiresTwoHands");
      input.disabled = !editable;
      input.addEventListener("change", () => activate(item, input, () => item.setFlag(MODULE_ID, "requiresTwoHands", input.checked)));
      label.append(input, "Two Handed");
      panel.append(label);
    }
    toggle("powered", "Use charges");
    if (data.powered) {
      const {pack, active, expired} = powerState(item);
      const timeLeft = Number.isFinite(pack?.expiresAt) && !expired ? pack.expiresAt - game.time.worldTime : 0;
      const duration = timeLeft > 0 ? ` · ${timeLeft >= 3600 ? `${Math.ceil(timeLeft / 3600)} h` : `${Math.ceil(timeLeft / 60)} min`} remaining` : "";
      hint(!pack ? "No charge loaded" : pack.burned || expired ? `${pack.profile.name} · ${expired ? "Expired" : "Burned out"}`
        : `${pack.profile.name} · ${pack.profile.capacity ? `${pack.charge} / ${pack.profile.capacity} charges` : active ? "Ready" : "Unpowered"}${duration}`);
      button("Power settings", () => openPowerSettings(item));
      if (canManageCharge(item)) button("Manage charges", () => openChargeManager(item));
    }
    if (item.type === "weapon") {
      if (item.system.isRanged) toggle("disableAmmo", "Don't use Better Combat ammunition");
      else toggle("trackAmmo", "Uses ammunition");
      if (item.system.isRanged) renderShotgun(item, panel, editable);
      if (trackAmmo) {
        const label = document.createElement("label");
        label.className = "better-combat-toggle";
        const input = document.createElement("input");
        input.type = "checkbox";
        input.checked = data.autoReload === true;
        input.disabled = !editable;
        label.title = "Load compatible ammunition as part of the attack, including while Running.";
        input.addEventListener("change", () => activate(item, input,
          () => item.setFlag(MODULE_ID, "equipment.autoReload", input.checked)));
        label.append(input, "Auto-reload");
        panel.append(label);
      }
      if (item.system.isRanged && item.system.shots > 0) {
        const label = document.createElement("label");
        label.className = "better-combat-toggle";
        const input = document.createElement("input");
        input.type = "checkbox";
        input.checked = supportsSuppression(item);
        input.disabled = !editable;
        input.addEventListener("change", () => activate(item, input,
          () => item.setFlag(MODULE_ID, "equipment.suppressiveFire", input.checked)));
        label.append(input, "Supports Suppressive Fire");
        panel.append(label);
      }
      if (trackAmmo) {
        const ammo = ammoState(item);
        const current = root.querySelector('[name="system.currentShots"]');
        const capacity = root.querySelector('[name="system.shots"]');
        if (current && capacity) {
          capacity.id = current.id;
          current.parentElement.querySelector(".flex-separator")?.remove();
          current.remove();
        }
        root.querySelector(".loaded-ammo")?.remove();
        hint(`${ammo.rounds} / ${ammoCapacity(item)} · ${ammo.profile?.name ?? (ammo.rounds ? "Untyped rounds" : "Empty magazine")}`);
        button("Ammunition settings", () => openAmmunitionSettings(item));
        if (canManageAmmo(item)) button("Manage ammunition", () => openReload(item));
      }
    }
    if (hasAttachmentSlots(item)) bindAttachmentPreload(button("Attachments", () => openAttachments(item)), item);
    else if (editable && game.user.isGM && !isNaturalAttachmentWeapon(item) && !mountParent(item))
      button("Configure attachment slots", () => openAttachments(item));
    if (item.type === "weapon") button("SFX", () => editWeaponSounds(item));
    renderOverrides(item, root, trackAmmo);
  }
  properties.prepend(panel);
  if (!["gear", "weapon"].includes(item.type)) restoreScroll();
}

function renderOverrides(item, root, trackAmmo) {
  const {actions, sources} = attachmentModifiers(item);
  const base = item._source.system;
  const edits = new Map();
  const add = (key, source, value, replace = false) => {
    if (value == null || value === "" || !source) return;
    const current = edits.get(key);
    edits.set(key, {sources: new Set([...(replace ? [] : current?.sources ?? []), source]), value});
  };
  for (const [key, source] of Object.entries(sources)) {
    const field = ["trait", "traitMod"].includes(key) ? "actions." + key : ["damageDice", "damageDie"].includes(key) ? "damage"
      : key === "twoHanded" ? "notes" : key;
    add(field, source, foundry.utils.getProperty(item.system, field));
  }
  if (trackAmmo) {
    const {rounds, profile} = ammoState(item);
    if (rounds && profile) {
      const range = item.system.isRanged && loadedAmmoRange(item);
      if (range && range !== item.system.range) add("range", profile.name, range, true);
      if (profile.attack) {
        const modifier = item.system.actions.traitMod || "0";
        const total = Number.isFinite(Number(modifier)) ? Number(modifier) + profile.attack
          : `${modifier}${profile.attack > 0 ? "+" : ""}${profile.attack}`;
        add("actions.traitMod", profile.name, total);
      }
      if (profile.ap) add("ap", profile.name, Math.max(0, Number(item.system.ap) + profile.ap));
      if (profile.damageOverride) add("damage", profile.name, typeof profile.damageOverride === "string" ? profile.damageOverride
        : Object.entries(profile.damageOverride).map(([band, formula]) => `${band[0].toUpperCase() + band.slice(1)} ${formula}`).join(" · "), true);
      else if (profile.damage) add("damage", profile.name, [item.system.damage, profile.damage].filter(Boolean).join(
        /^[+-]/.test(profile.damage) ? "" : "+"));
      if (profile.heavy && !item.system.isHeavyWeapon) add("isHeavyWeapon", profile.name, true);
      if (profile.weight && item.system.weight !== base.weight) add("weight", profile.name, item.system.weight);
    }
  }
  for (const key of Object.keys(actions)) root.querySelector(`details[data-action-id="${CSS.escape(key)}"]`)?.remove();
  for (const key of new Set([...edits.keys(), "weight", ...(item.type === "armor" ? ["armor", "toughness", "isHeavyArmor"] : [])])) {
    const original = foundry.utils.getProperty(base, key);
    if (original === undefined) continue;
    const controls = [...root.querySelectorAll(`[name="system.${CSS.escape(key)}"]`)];
    for (const control of controls) {
      if (control.type === "checkbox") control.checked = original;
      else if (control.type === "radio") control.checked = String(original) === control.value;
      else control.value = original;
    }
    const edit = edits.get(key);
    const group = controls[0]?.closest(".form-group");
    const name = (group?.matches("label") ? group : group?.querySelector(":scope > label")) ?? controls[0]?.labels?.[0];
    if (!name || !edit || edit.value === original) continue;
    const newValue = typeof edit.value === "boolean" ? (edit.value ? "Yes" : "No")
      : controls.find(control => control.type === "radio" && String(edit.value) === control.value)?.labels?.[0]?.textContent.trim()
        ?? controls[0].querySelector?.(`option[value="${CSS.escape(String(edit.value))}"]`)?.textContent ?? edit.value;
    const last = name.lastChild;
    if (last?.nodeType === Node.TEXT_NODE) last.textContent = last.textContent.trimEnd();
    if (!name.querySelector(".better-combat-override-mark")) {
      const mark = document.createElement("span");
      mark.className = "better-combat-override-mark";
      mark.textContent = "*";
      name.append(mark);
    }
    const tooltip = `<strong>Overridden by ${escape([...edit.sources].join(", "))}</strong><br>${escape(newValue)}`;
    for (const node of [name, name.control, ...controls]) if (node) node.dataset.tooltipHtml = tooltip;
  }
}
