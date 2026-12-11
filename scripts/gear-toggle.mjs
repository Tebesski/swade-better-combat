import {MODULE_ID, combatActionTaken, report, wrapMethod} from "./shared.mjs";
import {equipmentData, gearChargeTimer, powerState, withInventory} from "./equipment.mjs";
import {runPoweredBehaviors} from "./powered-outcomes.mjs";
import {playCombatSound} from "./weapon-sfx.mjs";

export const gearToggleAction = "bc-gear-toggle";
const configKey = "gearToggle";
const stateKey = "gearToggleState";
const effectKey = "gearToggleEffect";
export const gearToggleConfig = item => item.getFlag(MODULE_ID, configKey) ?? {};
export const gearIsOn = item => !!item.getFlag(MODULE_ID, stateKey)?.id;
export const gearNeedsCharge = item => !!equipmentData(item).powered && !powerState(item).active;
export const isGearToggle = (item, action) => item?.type === "gear" && action === gearToggleAction;

export const gearBehaviorTypes = {effect: "Apply Effect", macro: "Run Macro", request: "Request Roll", dice: "Roll Dice"};

async function setGearState(item, state) {
  const pack = equipmentData(item).pack;
  const next = gearChargeTimer(pack, !!state);
  const path = `flags.${MODULE_ID}.`;
  const update = {[path + (state ? stateKey : "-=" + stateKey)]: state};
  if (pack !== next) update[path + "equipment.pack"] = next;
  if (!await item.update(update)) throw new Error("The gear’s power state could not be saved.");
}

export async function gearBehaviorDocument(item, uuid, type) {
  if (!uuid) return;
  const doc = uuid.startsWith(".ActiveEffect.") ? item.effects.get(uuid.split(".").at(-1)) : await foundry.utils.fromUuid(uuid);
  if (!doc?.testUserPermission(game.user, "LIMITED")) return;
  if (type === "macro" ? doc.documentName === "Macro" : doc.documentName === "ActiveEffect"
    || doc.documentName === "Item" && doc.effects?.size) return doc;
}

function gearEffectData(effect, item, id, transfer) {
  const data = effect.toObject();
  for (const field of ["_id", "_stats", "folder", "sort"]) delete data[field];
  data.origin = item.uuid;
  data.transfer = transfer && data.type !== "modifier";
  data.disabled = false;
  data.start = null;
  data.duration = {};
  ((data.flags ??= {})[MODULE_ID] ??= {})[effectKey] = {source: item.uuid, id};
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

async function applyEffects(item, behaviors, targets) {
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
      applications.get(parent).push(...effects.map(effect => gearEffectData(effect, item, id, parent === item)));
    }
  }
  const state = {id, targets: [...applications.keys()].filter(parent => parent !== item && parent !== item.actor).map(parent => parent.uuid)};
  try {
    for (const [parent, effects] of applications) {
      const applied = await parent.createEmbeddedDocuments("ActiveEffect", effects);
      if (applied.length !== effects.length) throw new Error("Could not apply all gear effects.");
    }
    await setGearState(item, state);
  } catch (error) {
    await clearEffects(item, state).catch(report);
    throw error;
  }
}

export function editGearToggle(item, change) {
  if (item.type !== "gear" || !item.isOwner) return;
  return withInventory(item.actor ?? item, async () => {
    const config = gearToggleConfig(item);
    const next = change(structuredClone(config));
    const state = item.getFlag(MODULE_ID, stateKey);
    if (!next.enabled && equipmentData(item).pack) throw new Error("Unload the charge before turning off Toggleable.");
    if (state && !next.enabled) {
      await turnOff(item, state);
    }
    await item.setFlag(MODULE_ID, configKey, next);
  });
}

const toggling = new WeakSet();

export async function toggleGear(item) {
  if (item?.type !== "gear" || !item.isOwner || !item.actor?.isOwner || toggling.has(item)) return;
  toggling.add(item);
  try {
    const targets = [...game.user.targets].map(token => token.document ?? token).filter(token => token.actor);
    const event = await withInventory(item.actor, async () => {
      const config = gearToggleConfig(item);
      if (!config.enabled) return;
      const state = item.getFlag(MODULE_ID, stateKey);
      const behaviors = config.behaviors ?? [];
      if (state) {
        await turnOff(item, state);
      } else {
        if (gearNeedsCharge(item)) throw new Error("Load a usable charge before switching this gear on.");
        await applyEffects(item, behaviors, targets);
      }
      const when = state ? "off" : "on";
      return {behaviors: behaviors.filter(behavior => behavior.type !== "effect" && (behavior.when ?? "on") === when),
        toggleActive: !state, sound: config.sounds?.[when]};
    });
    if (!event) return;
    combatActionTaken(item.actor, {item, action: event.toggleActive ? "Switch on" : "Switch off"});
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
    if (this.type === "gear" && this.system.actions?.additional && gearToggleConfig(this).enabled) {
      this.system.actions.additional[gearToggleAction] = {name: "Toggle: " + this.name, type: "macro", resourcesUsed: 0, resolved: true};
    }
    return result;
  });
  Hooks.on("preCreateItem", (item, data) => {
    if (item.type !== "gear" || !item.getFlag(MODULE_ID, stateKey)) return;
    item.updateSource({[`flags.${MODULE_ID}.-=${stateKey}`]: null,
      effects: (data.effects ?? item.toObject().effects).filter(effect => !effect.flags?.[MODULE_ID]?.[effectKey])});
  });
  Hooks.on("deleteItem", (item, _options, userId) => {
    if (item.type !== "gear" || userId !== game.user.id) return;
    const state = item.getFlag(MODULE_ID, stateKey);
    if (state) void clearEffects(item, state, {deleted: true}).catch(report);
  });
  const stopIfUnpowered = (item, userId) => {
    if (item.type !== "gear" || !item.actor?.isOwner || !gearToggleConfig(item).enabled) return;
    const authority = game.users.activeGM ?? (userId ? game.users.get(userId)
      : game.users.find(user => user.active && item.actor?.testUserPermission(user, "OWNER")));
    if (!authority?.isSelf) return;
    const running = gearIsOn(item);
    const pack = equipmentData(item).pack;
    if (running ? !gearNeedsCharge(item) : pack === gearChargeTimer(pack, false)) return;
    void withInventory(item.actor, async () => {
      const state = item.getFlag(MODULE_ID, stateKey);
      if (state) {
        if (!gearNeedsCharge(item)) return;
        await turnOff(item, state);
      } else {
        const current = equipmentData(item).pack;
        const paused = gearChargeTimer(current, false);
        if (current !== paused) await item.setFlag(MODULE_ID, "equipment.pack", paused);
      }
    }).catch(report);
  };
  Hooks.on("updateItem", (item, _changes, _options, userId) => stopIfUnpowered(item, userId));
  Hooks.on("swadeBetterCombatGearChargeTimer", stopIfUnpowered);
}
