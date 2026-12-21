import {equipmentData, loadedAmmoInfo, loadedChargeInfo} from "./equipment.mjs";
import {report} from "./shared.mjs";
import {legacyPoweredActions} from "./powered-actions.mjs";

const escape = value => foundry.utils.escapeHTML(String(value ?? ""));
const signed = value => value > 0 ? "+" + value : String(value);
const icon = "icons/weapons/ammunition/arrows-war-white.webp";
const loadedChargeWindows = new Map();
const poweredActionWindows = new Map();

export async function supplyDescription(item, raw) {
  const description = typeof raw === "string" ? raw : raw?.value;
  return description?.trim() ? foundry.applications.ux.TextEditor.implementation.enrichHTML(description,
    {relativeTo: item, secrets: item.isOwner}) : "";
}

export function supplyModifiers(profile, charge = false) {
  if (!profile) return [];
  const p = profile;
  return [
    p.attack && ["Attack", signed(p.attack)], p.damage && ["Damage", p.damage], p.ap && ["AP", signed(p.ap)],
    ...(typeof p.damageOverride === "string" ? [["Override damage", p.damageOverride]]
      : Object.entries(p.damageOverride ?? {}).map(([band, formula]) => [band[0].toUpperCase() + band.slice(1) + " damage", formula])),
    p.heavy && [charge ? "Heavy Weapon / Armor" : "Heavy Weapon", "Yes"],
    p.range && ["Range", p.range], p.rangeScale && ["Range", `×${p.rangeScale}`],
    p.damageDieSteps && ["Base damage die", `${signed(p.damageDieSteps)} ${Math.abs(p.damageDieSteps) === 1 ? "step" : "steps"}`],
    p.armor && ["Armor", signed(p.armor)], p.toughness && ["Toughness", signed(p.toughness)],
    p.raiseDie && ["Raise die", "d" + p.raiseDie], p.duration && ["Duration", p.duration / 3600 + " hours"],
    p.expendable && ["Expendable", "Yes"], p.flags?.length && ["Flags", p.flags.join(", ")],
    p.attackNote && ["Attack note", p.attackNote], p.damageNote && ["Damage note", p.damageNote]
  ].filter(Boolean);
}

export function supplySummary(profile, charge = false) {
  return supplyModifiers(profile, charge).filter(([label]) => !label.endsWith("note"))
    .map(([label, value]) => value === "Yes" ? label : `${label} ${value}`).join(" · ");
}

function supplyDialogOptions(title, content, extra) {
  return {
    window: {title}, position: {width: 380}, classes: ["better-combat-ammo-window", "better-combat-supply-window", "standard-form"], content,
    buttons: [...(extra ? [extra] : []), {action: "close", label: game.i18n.localize("Close")}]
  };
}

function supplyDialog(title, content, extra) {
  return foundry.applications.api.DialogV2.wait(supplyDialogOptions(title, content, extra));
}

export function openPoweredActionDescription(item, id) {
  if (!item) return;
  const key = JSON.stringify([item.uuid, id]);
  const current = poweredActionWindows.get(key);
  if (current) return current.then(dialog => dialog.close());

  const rule = legacyPoweredActions(item, equipmentData(item)).find(action => action.id === id);
  if (!rule) return;
  const content = rule.description?.trim() || "No description provided.";
  const dialog = new foundry.applications.api.DialogV2(
    supplyDialogOptions(rule.name, `<p class="better-combat-powered-description">${escape(content)}</p>`)
  );
  const forget = () => {
    if (poweredActionWindows.get(key) === rendered) poweredActionWindows.delete(key);
  };
  dialog.addEventListener("close", forget, {once: true});
  const rendered = dialog.render({force: true}).then(() => dialog).catch(error => {
    forget();
    throw error;
  });
  poweredActionWindows.set(key, rendered);
  return rendered;
}

function header(info, name, status) {
  return `<header class="better-combat-supply-heading"><img src="${escape(info.img || icon)}" alt="">
    <div><strong>${escape(name)}</strong><div class="hint">${escape(status)}</div></div></header>`;
}

function modifierList(info, charge) {
  const modifiers = supplyModifiers(info.profile, charge);
  return modifiers.length ? `<dl>${modifiers.map(([label, value]) => `<dt>${escape(label)}</dt><dd>${escape(value)}</dd>`).join("")}</dl>` : "";
}

export function showSupplyMechanics(info, charge) {
  const content = `<section class="better-combat-supply-view">${header(info, info.name, "")}
    ${modifierList(info, charge) || '<p class="hint">No additional modifiers.</p>'}</section>`;
  return supplyDialog(charge ? "Charge details" : "Ammunition details", content, info.uuid ? {
    action: "item", label: "Open item sheet", callback: () => {
      void foundry.utils.fromUuid(info.uuid).then(item => item?.sheet?.render({force: true})).catch(report);
    }
  } : null);
}

export async function openSupplyView(item, charge = false) {
  const key = item.uuid ?? item;
  const current = charge && loadedChargeWindows.get(key);
  if (current) {
    if (current.dialog) return current.dialog.close();
    loadedChargeWindows.delete(key);
    return;
  }
  const info = charge ? loadedChargeInfo(item) : loadedAmmoInfo(item);
  if (!info) return;
  const entry = {};
  if (charge) loadedChargeWindows.set(key, entry);
  const forget = () => {
    if (loadedChargeWindows.get(key) === entry) loadedChargeWindows.delete(key);
  };
  const name = info.name || (charge ? "No charge loaded" : info.rounds ? "Untyped ammunition" : "No ammunition loaded");
  const status = charge ? info.name && [info.status, info.capacity && `${info.rounds} / ${info.capacity} charges`,
    info.timeLeft && `${Math.ceil(info.timeLeft / 60)} min left`].filter(Boolean).join(" · ")
    : [`${info.rounds} / ${info.capacity} rounds`, info.shotName].filter(Boolean).join(" · ");
  try {
    const description = await supplyDescription(item, info.description);
    if (charge && loadedChargeWindows.get(key) !== entry) return;
    const body = `<section class="better-combat-supply-view">${header(info, name, status)}
      ${description ? `<div class="better-combat-supply-description">${description}</div>` : ""}
      ${charge ? modifierList(info, true) : ""}
      </section>`;
    if (charge) {
      entry.dialog = new foundry.applications.api.DialogV2(supplyDialogOptions("Loaded charge", body));
      entry.dialog.addEventListener("close", forget, {once: true});
      return await entry.dialog.render({force: true});
    }
    return supplyDialog("Loaded ammunition", body,
      info.name ? {action: "details", label: "Ammunition details", callback: () => {
        void showSupplyMechanics(info, false).catch(report);
      }} : null);
  } catch (error) {
    forget();
    throw error;
  }
}
