import {MODULE_ID, report, wrapMethod} from "./shared.mjs";
import {projectAttachmentEffects} from "./attachment-effects.mjs";
import {clearAttachmentEffectUses} from "./attachment-effect-links.mjs";

export const ATTACHMENT_TYPE = `${MODULE_ID}.attachment`;
export const STANDARD_SLOTS = Object.freeze(["scope", "muzzle", "stock", "grip", "magazine", "underbarrel", "weapon"]);
const protectiveSlots = {armor: ["lining", "plating", "harness", "accessory"], shield: ["boss", "rim", "grip", "accessory"]};
const attachmentHosts = new Set(["weapon", "armor", "shield"]);
export const ATTACHMENT_SLOTS = [...new Set([...STANDARD_SLOTS, ...Object.values(protectiveSlots).flat()])];
export const isAttachmentHost = item => attachmentHosts.has(item?.type);
export const attachmentFlag = item => item?.getFlag?.(MODULE_ID, "attachment") ?? {};
export const attachmentTogglePrefix = "bc-toggle-";
export const isAttachmentToggle = key => typeof key === "string" && key.startsWith(attachmentTogglePrefix);
export const attachmentEnabled = item => !attachmentFlag(item).toggleable || item.getFlag(MODULE_ID, "attachmentOff") !== true;
const functionalAttachment = item => item.type === ATTACHMENT_TYPE && attachmentEnabled(item);
export const normalizeSlot = value => String(value ?? "").trim().toLowerCase().replace(/[^a-z0-9_-]+/g, "-").replace(/^-+|-+$/g, "");
export const slotType = item => item?.type === "weapon" ? normalizeSlot(attachmentFlag(item).slot || "weapon")
  : item?.type === ATTACHMENT_TYPE ? normalizeSlot(attachmentFlag(item).slot || "scope") : "";

export function attachmentSlots(weapon) {
  const saved = weapon.getFlag(MODULE_ID, "attachmentSlots");
  if (Array.isArray(saved)) return Object.fromEntries(saved.map(({slot, limit}) => [slot, limit]));
  return saved
    ?? Object.fromEntries((protectiveSlots[weapon.type] ?? STANDARD_SLOTS).map(key => [key, 1]));
}

const preparing = new WeakMap();
const prepared = new WeakMap();
const indexedActors = new WeakSet();
const noAttachments = Object.freeze([]);

function indexAttachments(items) {
  const byHost = new Map();
  const mountedItems = new Set();
  for (const item of items) {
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
      for (const item of this.items) if (isAttachmentHost(item)) {
        const children = byHost.get(item.id) ?? [];
        projectAttachmentEffects(item, mountedItems.has(item.id) ? [] : children.filter(functionalAttachment));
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
  return [...new Set(attachedItems(item).filter(functionalAttachment)
    .flatMap(child => attachmentFlag(child).flags ?? []))];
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
  for (const item of children) {
    if (item.type !== ATTACHMENT_TYPE) continue;
    const data = attachmentFlag(item);
    if (data.toggleable) actions[attachmentTogglePrefix + item.id] = {
      name: `Toggle: ${item.name}`, type: "macro", resourcesUsed: 0, resolved: true
    };
    if (!attachmentEnabled(item)) continue;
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
    for (const [key, action] of Object.entries(data.actions ?? {})) actions[`bc-${item.id}-${key}`] = {...action};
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
    item.system.equipStatus = held === TWO_HANDS ? TWO_HANDS : held > CARRIED ? MAIN_HAND : CARRIED;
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
  return attachmentModifiers(item).stats.twoHanded ?? item.getFlag(MODULE_ID, "requiresTwoHands") === true;
}

export function canMount(weapon, item, replacing) {
  const type = slotType(item);
  if (!isAttachmentHost(weapon) || !type || item.uuid === weapon.uuid || mountParent(weapon) || mountParent(item) || attachedItems(item).length) return false;
  const limit = Number(attachmentSlots(weapon)[type]) || 0;
  return attachedItems(weapon).filter(entry => entry !== replacing && slotType(entry) === type).length < limit;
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
  return {slots: [...groups.values()].flat(), overflow};
}
