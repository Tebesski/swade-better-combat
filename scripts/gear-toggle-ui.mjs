import {MODULE_ID, report} from "./shared.mjs";
import {editGearToggle, gearBehaviorDocument, gearBehaviorTypes, gearIsOn, gearNeedsCharge, gearToggleAction, gearToggleConfig,
  gearUses, rechargeUnits, toggleGear}
  from "./gear-toggle.mjs";
import {canManageCharge, equipmentData, loadedChargeInfo, withInventory} from "./equipment.mjs";
import {openChargeManager} from "./charge-manager.mjs";
import {openPowerSettings} from "./ammunition-settings.mjs";
import {laserColor} from "./targeting-laser.mjs";

const openRows = new WeakMap();

export function rememberGearToggleRows(app, root) {
  const open = openRows.get(app);
  if (!open) return;
  for (const row of root.querySelectorAll("details[data-gear-behavior]")) {
    const id = row.dataset.gearBehavior;
    if (row.open) open.add(id);
    else open.delete(id);
  }
}

export async function renderGearToggle(app, root, panel) {
  const item = app.document;
  const config = gearToggleConfig(item);
  const {powered, pack} = equipmentData(item);
  const gear = item.type === "gear";
  const info = gear && powered ? loadedChargeInfo(item) : null;
  const editable = app.isEditable && item.isOwner;
  const open = openRows.get(app) ?? new Set();
  openRows.set(app, open);
  const references = new Map();
  const behaviors = await Promise.all((config.enabled ? config.behaviors ?? [] : [])
    .filter(behavior => !config.usable || behavior.type === "effect" || behavior.when !== "off").map(async behavior => {
    const {type, uuid} = behavior;
    const effect = type === "effect", request = type === "request";
    const reference = effect ? "an effect" : type === "macro" ? "a macro" : "";
    const key = type + ":" + uuid;
    if (reference && uuid && !references.has(key)) references.set(key, gearBehaviorDocument(item, uuid, type).catch(() => null));
    const doc = await references.get(key);
    return {...behavior, label: gearBehaviorTypes[type], effect, request, dice: type === "dice", reference,
      link: doc ? {name: doc.name, img: doc.img} : behavior.referenceDisplay, open: open.has(behavior.id),
      whenDefault: behavior.when ?? "on", recipientDefault: behavior.recipient ?? (effect ? "item" : "source"),
      recipients: effect ? {item: "Item", source: "Self", target: "Target"} : request ? {source: "Self", target: "Target"} : null};
  }));
  const active = gearIsOn(item);
  const uses = gearUses(config);
  const blocked = config.usable && uses.value === 0 ? "No uses remaining" : !active && gearNeedsCharge(item) ? "Load a usable charge first" : "";
  const view = await foundry.applications.handlebars.renderTemplate(`modules/${MODULE_ID}/templates/gear-toggle.hbs`, {
    ...config, behaviors, editable, active, canUse: item.isOwner && item.actor?.isOwner, laserColor: laserColor(config.laser?.color),
    gear, powered, hasPack: gear && !!pack, blocked, uses, rechargeUnits, canManage: gear && canManageCharge(item),
    chargeStatus: gear && powered && (info?.name
      ? [info.name, info.status, info.capacity ? `${info.rounds} / ${info.capacity}` : ""].filter(Boolean).join(" · ") : "No charge loaded"),
    types: gearBehaviorTypes, times: {on: "Switched on", off: "Switched off"}
  });
  if (!root.contains(panel)) return;
  panel.innerHTML = view;
  root.querySelector(`details[data-action-id="${gearToggleAction}"]`)?.remove();
  if (!item.isOwner) return;

  function rowSettings(field) {
    const id = field.closest("[data-gear-behavior]")?.dataset.gearBehavior;
    return config.behaviors?.find(behavior => behavior.id === id);
  }

  async function save(control) {
    const key = control.dataset.field;
    if (!key || control.checkValidity?.() === false) return;
    const row = rowSettings(control);
    let value = typeof control.value === "string" ? control.value.trim() : control.value;
    let referenceDisplay;
    if (key === "uuid" && value) {
      const doc = await gearBehaviorDocument(item, value, row.type);
      if (!doc || row.type === "macro" && !doc.canExecute) throw new Error("Choose an accessible " + row.type + ".");
      if (doc.parent === item) value = ".ActiveEffect." + doc.id;
      referenceDisplay = {name: doc.name, img: doc.img};
    }
    if (key === "value" && value && !Roll.validate(value)) throw new Error("Enter a valid dice formula.");
    if (key === "powered") {
      const required = control.checked;
      return withInventory(item.actor ?? item, () => {
        if (equipmentData(item).pack) throw new Error("Unload the charge before changing this setting.");
        return item.setFlag(MODULE_ID, "equipment.powered", required);
      });
    }
    await editGearToggle(item, data => {
      if (key === "enabled") return {...data, enabled: control.checked};
      if (key === "usable") return {...data, usable: control.checked, uses: gearUses(data)};
      if (key === "requiresCharge") return {...data, requiresCharge: control.checked};
      if (key.startsWith("uses.")) {
        const uses = gearUses(data);
        const field = key.slice("uses.".length);
        const number = Number.isFinite(control.valueAsNumber) ? control.valueAsNumber : null;
        uses[field] = field === "rechargeUnit" ? value : number;
        if (field === "value") uses.max = number;
        return {...data, uses: gearUses({uses})};
      }
      if (key === "laserEnabled" || key === "laserColor") {
        const laser = {...data.laser};
        if (key === "laserEnabled") laser.enabled = control.checked;
        else laser.color = laserColor(value);
        return {...data, laser};
      }
      if (key === "on" || key === "off") return {...data, sounds: {...data.sounds, [key]: value}};
      data.behaviors = data.behaviors.map(entry => entry.id !== row?.id ? entry : key === "type" ? {id: entry.id, type: value}
        : {...entry, [key]: value, ...(key === "uuid" && {referenceDisplay: referenceDisplay ?? null})});
      return data;
    });
  }

  for (const details of panel.querySelectorAll("details[data-gear-behavior]")) details.addEventListener("toggle", () => {
    if (details.open) open.add(details.dataset.gearBehavior);
    else open.delete(details.dataset.gearBehavior);
  });
  panel.addEventListener("click", event => {
    const button = event.target.closest("[data-gear-action]");
    if (!button) return;
    event.preventDefault();
    const action = button.dataset.gearAction;
    const row = rowSettings(button);
    if (action === "toggle") return void toggleGear(item).catch(report);
    if (action === "chargeSettings") return void openPowerSettings(item).catch(report);
    if (action === "manageCharge") return void openChargeManager(item).catch(report);
    if (action === "open") return void gearBehaviorDocument(item, row.uuid, row.type).then(doc => {
      if (!doc) return ui.notifications.warn("The linked document could not be opened.");
      return doc.sheet?.render({force: true});
    }).catch(report);
    if (!editable) return;
    if (action === "clear") {
      const field = button.closest("[data-gear-reference]").querySelector("[data-field=uuid]");
      field.value = "";
      return void save(field).catch(report);
    }
    const id = foundry.utils.randomID();
    if (action === "add") {
      open.add(id);
    }
    void editGearToggle(item, data => ({...data, behaviors: action === "add" ? [...data.behaviors ?? [], {id, type: "effect"}]
      : data.behaviors.filter(entry => entry.id !== row.id)})).catch(report);
  });
  if (!editable) return;
  panel.addEventListener("change", event => {
    if (!event.target.dataset.field) return;
    event.stopPropagation();
    void save(event.target).catch(report);
  });
  for (const zone of panel.querySelectorAll("[data-gear-reference]")) {
    zone.addEventListener("dragover", event => event.preventDefault());
    zone.addEventListener("drop", event => {
      event.preventDefault();
      event.stopPropagation();
      const {uuid} = foundry.applications.ux.TextEditor.implementation.getDragEventData(event);
      if (!uuid) return;
      const field = zone.querySelector("[data-field=uuid]");
      field.value = uuid;
      void save(field).catch(report);
    });
  }
}
