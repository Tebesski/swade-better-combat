import {MODULE_ID, combatActionTaken, report, wrapMethod} from "./shared.mjs";
import {equipmentData, gearChargeTimer, powerState, whole, withInventory} from "./equipment.mjs";
import {runPoweredBehaviors} from "./powered-outcomes.mjs";
import {playCombatSound} from "./weapon-sfx.mjs";
import {flamingBladeEffect} from "./flaming-blade.mjs";

export const gearToggleAction = "bc-gear-toggle";
const configKey = "gearToggle";
const stateKey = "gearToggleState";
const effectKey = "gearToggleEffect";
export const gearToggleConfig = item => item.getFlag(MODULE_ID, configKey) ?? {};
export const gearIsOn = item => !!item.getFlag(MODULE_ID, stateKey)?.id;
const supportsToggle = item => item?.type === "gear" || item?.type === "weapon";
export const gearNeedsCharge = item => (item.type === "weapon" ? gearToggleConfig(item).requiresCharge : equipmentData(item).powered)
  && !powerState(item).active;
export const isGearToggle = (item, action) => supportsToggle(item) && action === gearToggleAction;
export const rechargeUnits = {rounds: "Rounds", minutes: "Minutes", hours: "Hours", days: "Days"};

export function gearUses(config) {
  const uses = config.uses ?? {};
  const max = uses.max == null ? null : whole(uses.max);
  const value = uses.value == null ? max : Math.min(max ?? Infinity, whole(uses.value));
  return {max, value, rechargeAmount: Math.max(1, whole(uses.rechargeAmount ?? 1)),
    rechargeEvery: Math.max(1, whole(uses.rechargeEvery ?? 1)), rechargeUnit: Object.hasOwn(rechargeUnits, uses.rechargeUnit) ? uses.rechargeUnit : "hours"};
}

export function usableDamageEffects(item) {
  return [...item.effects ?? []].flatMap(effect => {
    const damage = effect.getFlag(MODULE_ID, "usableDamage");
    return damage && effect.active && (effect.duration?.value == null || effect.duration.remaining > 0)
      ? [{name: effect.name, bonus: Number(damage.bonus) || 0, flags: damage.flags ?? []}] : [];
  });
}

export const gearBehaviorTypes = {effect: "Apply Effect", macro: "Run Macro", request: "Request Roll", dice: "Roll Dice"};

async function setGearState(item, state) {
  const pack = equipmentData(item).pack;
  const next = item.type === "gear" ? gearChargeTimer(pack, !!state) : pack;
  const path = `flags.${MODULE_ID}.`;
  const update = {[path + (state ? stateKey : "-=" + stateKey)]: state};
  if (pack !== next) update[path + "equipment.pack"] = next;
  if (!await item.update(update)) throw new Error("The gear’s power state could not be saved.");
}

export async function gearBehaviorDocument(item, uuid, type) {
  if (!uuid) return;
  let doc;
  if (type === "effect" && uuid.startsWith(".ActiveEffect.")) {
    const id = uuid.split(".").at(-1);
    doc = item.effects.get(id);
    if (!doc && id === flamingBladeEffect._id && item.isOwner) {
      doc = new CONFIG.ActiveEffect.documentClass(structuredClone(flamingBladeEffect), {parent: item});
    }
  } else {
    doc = await foundry.utils.fromUuid(uuid, {relative: item});
  }
  if (!doc?.testUserPermission(game.user, "LIMITED")) return;
  if (type === "macro" ? doc.documentName === "Macro" : doc.documentName === "ActiveEffect"
    || doc.documentName === "Item" && doc.effects?.size) return doc;
}

function gearEffectData(effect, item, id, transfer, usable) {
  const data = effect.toObject();
  for (const field of ["_id", "_stats", "folder", "sort"]) delete data[field];
  data.origin = item.uuid;
  data.transfer = transfer && data.type !== "modifier";
  data.disabled = false;
  data.start = usable ? CONFIG.ActiveEffect.documentClass.getEffectStart() : null;
  data.duration = usable ? {...data.duration, expired: false} : {};
  ((data.flags ??= {})[MODULE_ID] ??= {})[effectKey] = {source: item.uuid, id, ...(usable && {usable: true})};
  const effectFlags = data.flags["swade-better-effects"];
  if (effectFlags) for (const key of ["lingeringState", "lingeringParent", "lingeringProgress", "lingeringAppliedTurn", "lingeringSource"])
    delete effectFlags[key];
  return data;
}

async function clearEffects(item, state, {deleted = false} = {}) {
  const parents = [!deleted && item, item.actor, ...await Promise.all((state.targets ?? []).map(uuid => foundry.utils.fromUuid(uuid)))];
  const matches = [...new Set(parents.filter(Boolean))].map(parent => [parent, parent.effects.filter(effect => {
    const marker = effect.getFlag(MODULE_ID, effectKey);
    return marker?.source === item.uuid && marker.id === state.id;
  })]).filter(([, effects]) => effects.length);
  if (matches.some(([parent]) => !parent.isOwner)) throw new Error("You need ownership of the affected actor to remove this gear’s effects.");
  const originals = matches.map(([parent, effects]) => [parent, effects.map(effect => effect.toObject())]);
  const restore = async () => {
    for (const [parent, effects] of originals) {
      const missing = effects.filter(effect => !parent.effects.get(effect._id));
      if (!missing.length) continue;
      const restored = await parent.createEmbeddedDocuments("ActiveEffect", missing, {keepId: true});
      if (restored.length !== missing.length) throw new Error("The gear’s effects could not be restored.");
    }
  };
  try {
    for (const [parent, effects] of matches) {
      const removed = await parent.deleteEmbeddedDocuments("ActiveEffect", effects.map(effect => effect.id));
      if (removed.length !== effects.length) throw new Error("The gear’s effects could not be removed.");
    }
  } catch (error) {
    await restore().catch(report);
    throw error;
  }
  return restore;
}

async function turnOff(item, state) {
  const restore = await clearEffects(item, state);
  try { await setGearState(item, null); }
  catch (error) {
    await restore().catch(report);
    throw error;
  }
}

async function applyEffects(item, behaviors, targets, commit, usable = false) {
  const id = foundry.utils.randomID();
  const applications = new Map();
  for (const behavior of behaviors) {
    if (behavior.type !== "effect" || !behavior.uuid) continue;
    const source = await gearBehaviorDocument(item, behavior.uuid, "effect");
    if (!source) throw new Error("An effect linked to this gear is unavailable.");
    const effects = source.documentName === "ActiveEffect" ? [source] : [...source.effects];
    const parents = behavior.recipient === "target" ? [...new Set(targets.map(token => token.actor))]
      : [behavior.recipient === "source" ? item.actor : item];
    if (!parents.length) throw new Error("Target a token before switching this gear on.");
    if (parents.some(parent => !parent.isOwner)) throw new Error("You need ownership of each target to apply this gear’s effects.");
    for (const parent of parents) {
      if (!applications.has(parent)) applications.set(parent, []);
      applications.get(parent).push(...effects.map(effect => gearEffectData(effect, item, id, parent === item, usable)));
    }
  }
  const state = {id, targets: [...applications.keys()].filter(parent => parent !== item && parent !== item.actor).map(parent => parent.uuid)};
  try {
    for (const [parent, effects] of applications) {
      const applied = await parent.createEmbeddedDocuments("ActiveEffect", effects);
      if (applied.length !== effects.length) throw new Error("Could not apply all gear effects.");
    }
    await commit(state);
  } catch (error) {
    await clearEffects(item, state).catch(report);
    throw error;
  }
}

export function editGearToggle(item, change) {
  if (!supportsToggle(item) || !item.isOwner) return;
  return withInventory(item.actor ?? item, async () => {
    const config = gearToggleConfig(item);
    const next = change(structuredClone(config));
    const state = item.getFlag(MODULE_ID, stateKey);
    if (!next.enabled && item.type === "gear" && equipmentData(item).pack) throw new Error("Unload the charge before turning off Toggleable.");
    if (state && (!next.enabled || next.usable)) {
      await turnOff(item, state);
    }
    await item.setFlag(MODULE_ID, configKey, next);
  });
}

const toggling = new WeakSet();

export async function toggleGear(item) {
  if (!supportsToggle(item) || !item.isOwner || !item.actor?.isOwner || toggling.has(item)) return;
  toggling.add(item);
  try {
    const targets = [...game.user.targets].map(token => token.document ?? token).filter(token => token.actor);
    const event = await withInventory(item.actor, async () => {
      const config = gearToggleConfig(item);
      if (!config.enabled) return;
      const state = item.getFlag(MODULE_ID, stateKey);
      const behaviors = config.behaviors ?? [];
      const usable = config.usable === true;
      if (usable) {
        const uses = gearUses(config);
        if (uses.value === 0) throw new Error(`${item.name} has no uses remaining.`);
        if (gearNeedsCharge(item)) throw new Error("Load a compatible charge before using this item.");
        if (behaviors.some(behavior => behavior.type === "request" && behavior.recipient === "target"
          && (behavior.when ?? "on") === "on") && !targets.length) throw new Error("Target a token before using this item.");
        await applyEffects(item, behaviors, targets, async () => {
          if (uses.value !== null && !await item.setFlag(MODULE_ID, "gearToggle.uses", {...uses, value: uses.value - 1}))
            throw new Error("The remaining uses could not be saved.");
        }, true);
      } else if (state) {
        await turnOff(item, state);
      } else {
        if (gearNeedsCharge(item)) throw new Error("Load a usable charge before switching this gear on.");
        await applyEffects(item, behaviors, targets, state => setGearState(item, state));
      }
      const when = !usable && state ? "off" : "on";
      return {behaviors: behaviors.filter(behavior => behavior.type !== "effect" && (behavior.when ?? "on") === when),
        toggleActive: when === "on", sound: config.sounds?.[when], usable};
    });
    if (!event) return;
    combatActionTaken(item.actor, {item, action: event.usable ? "Use" : event.toggleActive ? "Switch on" : "Switch off"});
    void playCombatSound(event.sound).catch(error => console.warn(MODULE_ID + " | Gear sound", error));
    const {behaviors, toggleActive} = event;
    for (const behavior of behaviors) {
      const rule = behavior.type === "request" ? {...behavior, recipient: behavior.recipient ?? "source"} : behavior;
      const recipients = rule.type === "request" && rule.recipient === "target" ? targets : [targets[0]];
      if (!recipients.length) ui.notifications.warn("Target a token to request a roll from it.");
      for (const target of recipients) await runPoweredBehaviors([{name: item.name, behaviors: [rule]}], {item, target, toggleActive});
    }
    return toggleActive;
  } finally { toggling.delete(item); }
}

export function installGearToggles() {
  wrapMethod(CONFIG.Item.documentClass.prototype, "prepareDerivedData", function (original, ...args) {
    const result = original(...args);
    if (supportsToggle(this) && this.system.actions?.additional && gearToggleConfig(this).enabled) {
      const {usable} = gearToggleConfig(this);
      this.system.actions.additional[gearToggleAction] = {name: (usable ? "Use: " : "Toggle: ") + this.name,
        type: "macro", resourcesUsed: 0, resolved: true};
    }
    return result;
  });
  Hooks.on("preCreateItem", (item, data) => {
    if (!supportsToggle(item)) return;
    const effects = data.effects ?? item.toObject().effects;
    if (!item.getFlag(MODULE_ID, stateKey) && !effects.some(effect => effect.flags?.[MODULE_ID]?.[effectKey])) return;
    item.updateSource({[`flags.${MODULE_ID}.-=${stateKey}`]: null,
      effects: effects.filter(effect => !effect.flags?.[MODULE_ID]?.[effectKey])});
  });
  Hooks.on("deleteItem", (item, _options, userId) => {
    if (!supportsToggle(item) || userId !== game.user.id) return;
    const state = item.getFlag(MODULE_ID, stateKey);
    if (state) void clearEffects(item, state, {deleted: true}).catch(report);
  });
  const stopIfUnpowered = (item, userId) => {
    if (!supportsToggle(item) || !item.actor?.isOwner || !gearToggleConfig(item).enabled) return;
    const authority = game.users.activeGM ?? (userId ? game.users.get(userId)
      : game.users.find(user => user.active && item.actor?.testUserPermission(user, "OWNER")));
    if (!authority?.isSelf) return;
    const running = gearIsOn(item);
    const pack = equipmentData(item).pack;
    if (running ? !gearNeedsCharge(item) : item.type !== "gear" || pack === gearChargeTimer(pack, false)) return;
    void withInventory(item.actor, async () => {
      const state = item.getFlag(MODULE_ID, stateKey);
      if (state) {
        if (!gearNeedsCharge(item)) return;
        await turnOff(item, state);
      } else if (item.type === "gear") {
        const current = equipmentData(item).pack;
        const paused = gearChargeTimer(current, false);
        if (current !== paused) await item.setFlag(MODULE_ID, "equipment.pack", paused);
      }
    }).catch(report);
  };
  Hooks.on("updateItem", (item, _changes, _options, userId) => stopIfUnpowered(item, userId));
  Hooks.on("swadeBetterCombatGearChargeTimer", stopIfUnpowered);
}
