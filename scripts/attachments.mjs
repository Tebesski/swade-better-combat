import {MODULE_ID, report, wrapMethod} from "./shared.mjs";
import {projectAttachmentEffects} from "./attachment-effects.mjs";
import {clearAttachmentEffectUses} from "./attachment-effect-links.mjs";
import {MOD_SLOT, chassisConfig, chassisMod, chassisMounts, chassisOperating, checkChassisFit} from "./chassis.mjs";

export const ATTACHMENT_TYPE = `${MODULE_ID}.attachment`;
export const STANDARD_SLOTS = Object.freeze(["scope", "muzzle", "stock", "grip", "magazine", "underbarrel", "weapon"]);
const attachmentHosts = new Set(["weapon", "armor", "shield"]);
export const ATTACHMENT_SLOTS = [...STANDARD_SLOTS, "lining", "plating", "harness", "accessory", "boss", "rim"];
export const isAttachmentHost = item => attachmentHosts.has(item?.type);
export const attachmentFlag = item => item?.getFlag?.(MODULE_ID, "attachment") ?? {};
export const attachmentTogglePrefix = "bc-toggle-";
export const isAttachmentToggle = key => typeof key === "string" && key.startsWith(attachmentTogglePrefix);
export const attachmentEnabled = item => !attachmentFlag(item).toggleable || item.getFlag(MODULE_ID, "attachmentOff") !== true;
const functionalAttachment = item => item.type === ATTACHMENT_TYPE && attachmentEnabled(item);
export const normalizeSlot = value => String(value ?? "").trim().toLowerCase().replace(/[^a-z0-9_-]+/g, "-").replace(/^-+|-+$/g, "");
export const slotType = item => item?.type === "weapon" ? normalizeSlot(attachmentFlag(item).slot || "weapon")
  : item?.type === ATTACHMENT_TYPE ? normalizeSlot(attachmentFlag(item).slot || "scope") : "";
export function attachmentSpace(item) {
  if (item.type !== ATTACHMENT_TYPE) return 1;
  const space = Number(attachmentFlag(item).space ?? chassisMod(item)?.spaces ?? 1);
  return Number.isSafeInteger(space) && space > 0 ? space : 1;
}

export function occupiedAttachmentSpaces(items, type) {
  return items.reduce((total, item) => total + (slotType(item) === type ? attachmentSpace(item) : 0), 0);
}

export function attachmentSlots(weapon) {
  const saved = weapon.getFlag(MODULE_ID, "attachmentSlots");
  const chassis = chassisConfig(weapon);
  if (chassis) {
    const mounts = chassisMounts(attachedItems(weapon));
    return {[MOD_SLOT]: chassis.spaces, ...(mounts && {weapon: mounts})};
  }
  if (Array.isArray(saved)) return Object.fromEntries(saved.map(({slot, limit}) => [slot, limit]));
  return saved ?? {};
}

const preparing = new WeakMap();
const prepared = new WeakMap();
const previousHosts = new WeakMap();
const indexedActors = new WeakSet();
const noAttachments = Object.freeze([]);

function indexAttachments(items) {
  const byHost = new Map();
  const mountedItems = new Set();
  for (const item of items) {
    if (item.type !== ATTACHMENT_TYPE && item.type !== "weapon") continue;
    const host = item.getFlag?.(MODULE_ID, "mountedTo");
    if (!host || !slotType(item)) continue;
    mountedItems.add(item.id);
    if (!byHost.has(host)) byHost.set(host, []);
    byHost.get(host).push(item);
  }
  for (const entries of byHost.values()) Object.freeze(entries);
  return {items, size: items.size, byHost, mountedItems};
}

export function installAttachmentPreparation() {
  Hooks.on("createItem", item => prepared.delete(item.actor));
  Hooks.on("updateItem", (item, changes) => {
    const flags = changes.flags ?? {};
    const scope = flags[MODULE_ID] ?? {};
    const prefix = `flags.${MODULE_ID}.`;
    if (Object.hasOwn(flags, `-=${MODULE_ID}`) || ["mountedTo", "-=mountedTo", "attachment", "-=attachment"].some(key =>
      Object.hasOwn(scope, key) || Object.hasOwn(changes, prefix + key))
      || Object.hasOwn(changes, prefix + "attachment.slot")) prepared.delete(item.actor);
  });
  Hooks.on("deleteItem", (item, _options, userId) => {
    prepared.delete(item.actor);
    if (userId !== game.user.id || !item.actor?.isOwner || !isAttachmentHost(item)) return;
    void Promise.resolve().then(async () => {
      const updates = attachedItems(item).map(child => ({_id: child.id, [`flags.${MODULE_ID}.-=mountedTo`]: null,
        [`flags.${MODULE_ID}.-=mountSlot`]: null}));
      if (updates.length) await item.actor.updateEmbeddedDocuments("Item", updates);
    }).catch(report);
  });
  wrapMethod(CONFIG.Actor.documentClass.prototype, "prepareData", function (original, ...args) {
    if (preparing.has(this)) return original(...args);
    indexedActors.add(this);
    prepared.delete(this);
    clearAttachmentEffectUses(this);
    if (!this.items?.size) return original(...args);
    const index = indexAttachments(this.items);
    const {byHost, mountedItems} = index;
    preparing.set(this, index);
    try {
      const previous = previousHosts.get(this);
      if (byHost.size || previous?.size) {
        const hosts = new Set();
        for (const [id, children] of byHost) {
          const item = this.items.get(id);
          if (!isAttachmentHost(item) || mountedItems.has(id)) continue;
          hosts.add(item);
          projectAttachmentEffects(item, usableAttachments(item, children));
        }
        for (const item of previous ?? []) {
          if (!hosts.has(item)) projectAttachmentEffects(item, noAttachments);
        }
        if (hosts.size) previousHosts.set(this, hosts);
        else previousHosts.delete(this);
      }
      const result = original(...args);
      if (index.items === this.items && index.size === this.items.size) prepared.set(this, index);
      return result;
    }
    finally { preparing.delete(this); }
  });
}

export function attachedItems(weapon) {
  const actor = weapon?.actor;
  if (!isAttachmentHost(weapon) || !actor) return noAttachments;
  const index = preparing.get(actor) ?? prepared.get(actor);
  if (index && index.items === actor.items && index.size === actor.items.size) return index.byHost.get(weapon.id) ?? noAttachments;
  if (indexedActors.has(actor)) {
    const next = indexAttachments(actor.items);
    prepared.set(actor, next);
    return next.byHost.get(weapon.id) ?? noAttachments;
  }
  return actor.items.filter(item => item.getFlag?.(MODULE_ID, "mountedTo") === weapon.id && slotType(item));
}

export function mountParent(item) {
  const id = slotType(item) && item?.getFlag?.(MODULE_ID, "mountedTo");
  const parent = id && item.actor?.items.get(id);
  return isAttachmentHost(parent) && parent.id !== item.id && !parent.getFlag(MODULE_ID, "mountedTo") ? parent : null;
}

export function attachmentFlags(item) {
  return [...new Set(usableAttachments(item, attachedItems(item)).flatMap(child => attachmentFlag(child).flags ?? []))];
}

export function chassisCarryMultiplier(actor) {
  const mule = actor.itemTypes?.armor?.some(host => {
    if (!chassisConfig(host)) return false;
    const children = attachedItems(host);
    return chassisOperating(host, children) && children.some(item => chassisMod(item)?.group === "mule-pack");
  });
  return mule ? 8 / 5 : 1;
}

export function addChassisSkillModifiers(actor, skill, _roll, modifiers) {
  for (const host of actor.itemTypes?.armor ?? []) {
    if (!chassisConfig(host)) continue;
    for (const item of usableAttachments(host, attachedItems(host))) {
      const bonus = chassisMod(item)?.skill;
      if (!bonus) continue;
      const localized = game.i18n.localize("SWADE.Skills." + bonus.name);
      if (skill?.system.swid === bonus.name.toLowerCase() || skill?.name === localized || skill?.name === bonus.name)
        modifiers.push({label: item.name, value: bonus.value});
    }
  }
}

function usableAttachments(host, children) {
  const power = chassisConfig(host) && chassisOperating(host, children);
  return children.filter(item => functionalAttachment(item) && (!chassisMod(item)?.requiresPower || power));
}

export function overrideDamageDice(formula = "", count, die) {
  if (count == null && die == null) return formula;
  const firstDie = /(?<![\w.@])(\d*)d(\d+)(?!\d)/i;
  if (firstDie.test(formula)) return formula.replace(firstDie, (_match, amount, sides) =>
    `${count ?? amount}d${die ?? sides}`);
  return die == null ? formula : `${formula}${formula.trim() ? "+" : ""}${count ?? 1}d${die}`;
}

export function attachmentModifiers(weapon, children = attachedItems(weapon)) {
  const stats = {}, actions = {}, templates = {}, penalties = {}, sources = {};
  let recoil = 0;
  const chassis = chassisConfig(weapon);
  const powered = chassis && chassisOperating(weapon, children);
  for (const item of children) {
    if (item.type !== ATTACHMENT_TYPE) continue;
    const data = attachmentFlag(item);
    const mod = chassisMod(item);
    if (data.toggleable) actions[attachmentTogglePrefix + item.id] = {
      name: `Toggle: ${item.name}`, type: "macro", resourcesUsed: 0, resolved: true
    };
    if (!attachmentEnabled(item) || mod?.requiresPower && !powered) continue;
    recoil += Number(data.recoil) || 0;
    for (const [key, value] of Object.entries(data.stats ?? {})) {
      if (value != null && value !== "") {
        stats[key] = value;
        sources[key] = item.name;
      }
    }
    for (const [key, value] of Object.entries(data.templates ?? {})) {
      if (typeof value === "boolean") {
        templates[key] = value;
        sources["templates." + key] = item.name;
      }
    }
    for (const [band, value] of Object.entries(data.penalties ?? {})) {
      penalties[band] = (penalties[band] ?? 0) + Number(value);
    }
    const actionKey = mod?.sharedActions ? `chassis-${mod.group}` : item.id;
    for (const [key, action] of Object.entries(data.actions ?? {})) actions[`bc-${actionKey}-${key}`] = {...action};
  }
  if (chassis) {
    const panels = children.filter(item => chassisMod(item)?.group === "armor-panel" && attachmentEnabled(item));
    if (panels.length) {
      stats.armor = (stats.armor ?? Number(weapon._source?.system?.armor ?? weapon.system.armor)) + panels.length;
      sources.armor = panels[0].name;
    }
  }
  return {stats, actions, templates, penalties, sources, recoil};
}

export function applyAttachments(item) {
  if (!isAttachmentHost(item) || !item.actor) return;
  const host = mountParent(item);
  if (host) {
    const {CARRIED, MAIN_HAND, TWO_HANDS} = CONFIG.SWADE.CONST.EQUIP_STATE;
    // The host may still be preparing its own data in this pass.
    const held = Number(host._source.system.equipStatus);
    item.system.equipStatus = chassisConfig(host) && !chassisOperating(host, attachedItems(host)) ? CARRIED
      : held === TWO_HANDS ? TWO_HANDS : held > CARRIED ? MAIN_HAND : CARRIED;
  }
  const children = attachedItems(item);
  if (!children.length) return;
  const {stats, actions, templates} = attachmentModifiers(item, children);
  const {trait, traitMod, twoHanded, damageDice, damageDie, ...values} = stats;
  for (const [key, value] of Object.entries(values)) if (key in item.system) item.system[key] = value;
  if (item.type === "weapon" && (damageDice != null || damageDie != null))
    item.system.damage = overrideDamageDice(item.system.damage, damageDice, damageDie);
  if (trait !== undefined) item.system.actions.trait = trait;
  if (traitMod !== undefined) item.system.actions.traitMod = traitMod;
  if (item.type === "weapon" && twoHanded && !/two.?hand/i.test(item.system.notes ?? ""))
    item.system.notes = [item.system.notes, "Two-Handed"].filter(Boolean).join("; ");
  Object.assign(item.system.actions.additional, actions);
  if (item.system.templates) Object.assign(item.system.templates, templates);
}

export function requiresTwoHands(item) {
  const configured = attachmentModifiers(item).stats.twoHanded ?? item.getFlag(MODULE_ID,"requiresTwoHands");
  if (typeof configured==="boolean") return configured;
  const hands = {twoHanded:false};
  globalThis.Hooks?.callAll?.("swadeBetterCombatWeaponHands",item,hands);
  return hands.twoHanded;
}

export function attachmentFit(weapon, replacing) {
  if (!isAttachmentHost(weapon) || mountParent(weapon)) return () => false;
  const limits = attachmentSlots(weapon);
  const other = attachedItems(weapon).filter(entry => entry !== replacing);
  const used = new Map();
  for (const item of other) {
    const type = slotType(item);
    used.set(type, (used.get(type) ?? 0) + attachmentSpace(item));
  }
  const chassis = chassisConfig(weapon);
  return item => {
    const type = slotType(item);
    if (!type || item.uuid === weapon.uuid || mountParent(item) || attachedItems(item).length
      || (used.get(type) ?? 0) + attachmentSpace(item) > (Number(limits[type]) || 0)) return false;
    if (chassis) return type === (item.type === "weapon" ? "weapon" : MOD_SLOT) && checkChassisFit(item, other);
    return !chassisMod(item);
  };
}

export function canMount(weapon, item, replacing) {
  return attachmentFit(weapon, replacing)(item);
}

export function attachmentLayout(weapon) {
  const groups = new Map(Object.entries(attachmentSlots(weapon)).map(([type, limit]) => [type,
    Array.from({length: Math.max(0, Number(limit) || 0)}, (_, index) => ({type, index, item: null}))]));
  const unassigned = [];
  for (const item of attachedItems(weapon)) {
    const type = slotType(item);
    const index = item.getFlag(MODULE_ID, "mountSlot");
    const slot = Number.isSafeInteger(index) && groups.get(type)?.[index];
    if (slot && !slot.item) slot.item = item;
    else unassigned.push({type, item});
  }
  const overflow = [];
  for (const entry of unassigned) {
    const slot = groups.get(entry.type)?.find(slot => !slot.item);
    if (slot) slot.item = entry.item;
    else overflow.push(entry);
  }
  for (const slots of groups.values()) {
    for (const anchor of slots.filter(slot => slot.item)) {
      const space = attachmentSpace(anchor.item);
      if (space === 1) continue;
      const after = [...slots.slice(anchor.index + 1), ...slots.slice(0, anchor.index)];
      const free = after.filter(slot => !slot.item);
      for (const [index, slot] of free.slice(0, space - 1).entries()) {
        slot.item = anchor.item;
        slot.reserved = {position: index + 2, space};
      }
    }
  }
  return {slots: [...groups.values()].flat(), overflow};
}
