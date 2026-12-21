import {attackHitEvaluator} from "./attacks.mjs";
import {chargeTrigger, equipmentData, firstTraitDieIsOne, powerState, withInventory} from "./equipment.mjs";
import {MODULE_ID, calledShotFor, optionalFlag, report} from "./shared.mjs";
import {runPoweredBehaviors} from "./powered-outcomes.mjs";
import {playBurnoutSound, playPoweredSounds} from "./weapon-sfx.mjs";

const pending = new Map();
const calledShotsId = "swade-better-called-shots";
const locations = {head: ["head"], hand: ["arms"], arms: ["arms"], legs: ["legs"],
  limbs: ["arms", "legs"], vitals: ["torso"], "unarmoured-area": [], torso: ["torso"]};
function attackIdFor(message) {
  return message?.getFlag?.(MODULE_ID, "damage")?.attackId
    ?? optionalFlag(message, "swade-better-effects", "context")?.betterCombatAttackId
    ?? (message?.inlineDamageTargetUuid && !message.templateDamageId
      ? message.getFlag?.(MODULE_ID, "attack")?.id ?? message.id : null);
}

function snapshotDefense(actor, location) {
  const toughness = actor.system.stats?.toughness;
  if (!toughness) return null;
  const called = location !== "torso"
    ? game.modules.get(calledShotsId)?.api?.actorShots?.(actor)?.locations.find(shot => shot.id === location) : null;
  const armor = called?.armour ?? toughness.armor;
  return {toughness: Number(toughness.value) - Number(toughness.armor) + Number(armor),
    armor: Number(armor), heavyArmor: called?.heavy ?? actor.hasHeavyArmor, location};
}

export function armorDefenseFor(message, token, location = calledShotFor(message)?.id ?? "torso") {
  const id = attackIdFor(message);
  return id && token?.actor?.getFlag(MODULE_ID, "poweredArmorHits")?.find(entry => entry.id === id && entry.location === location);
}

function reactiveArmor(actor, trigger, location) {
  const coverage = locations[location] ?? locations.torso;
  const effects = game.modules.get("swade-better-effects")?.api;
  const types = actor.items.documentsByType;
  const gear = types ? [...types.armor ?? [], ...types.shield ?? []] : actor.items;
  return gear.filter(item => {
    if (item.type !== "shield" && item.type !== "armor") return false;
    if (!item.isReadied || item.type === "armor" && !coverage.some(part => item.system.locations?.[part])) return false;
    const data = equipmentData(item);
    const configured = Array.isArray(data.poweredActions) && data.poweredActions.some(rule => rule.trigger === trigger);
    const spends = data.powered && data.pack && (configured || !data.automaticDisabled && chargeTrigger(item) === trigger);
    return spends || effects?.runDefensiveApplications && (item.effects?.size || data.pack?.profile?.applications?.length);
  });
}

export async function spendArmorCharges(actor, trigger, id, location = "torso", roll, naturalOne) {
  if (!actor?.isOwner || !id || !reactiveArmor(actor, trigger, location).length) return [];
  return withInventory(actor, async () => {
    const event = `${trigger}:${id}`;
    const updates = [];
    const entries = [];
    const burnedSounds = new Map();
    for (const item of reactiveArmor(actor, trigger, location)) {
      const {available, pack, cost, rules, burnout} = powerState(item, null, trigger);
      const spent = pack?.chargeEvents ?? [];
      if (spent.includes(event)) continue;
      entries.push({item, charged: available, profile: available ? pack.profile : null, rules});
      const burned = trigger === "hit" && available && rules && burnout && (naturalOne ?? (!!roll && firstTraitDieIsOne(roll)));
      if (!available || !(rules ? rules.length : chargeTrigger(item) === trigger && cost)) continue;
      updates.push({_id: item.id, [`flags.${MODULE_ID}.equipment.pack`]: {...pack, burned: burned || pack.burned, charge: burned ? 0 : pack.charge - cost,
        chargeEvents: [...spent.slice(-99), event]}});
      if (burned) burnedSounds.set(item.id, equipmentData(item).soundBurnout);
    }
    if (!updates.length) return entries;
    const snapshots = trigger === "hit" ? actor.getFlag(MODULE_ID, "poweredArmorHits") ?? [] : null;
    const defense = snapshots && !snapshots.some(entry => entry.id === id && entry.location === location)
      ? snapshotDefense(actor, location) : null;
    const updated = await actor.updateEmbeddedDocuments("Item", updates);
    if (burnedSounds.size) for (const {id} of updated) playBurnoutSound(burnedSounds.get(id));
    if (defense && updated.length)
      await actor.setFlag(MODULE_ID, "poweredArmorHits", [...snapshots.slice(-99), {id, ...defense}]);
    if (updated.length === updates.length) return entries;
    const accepted = new Set(updated.map(item => item.id));
    const refused = new Set(updates.filter(update => !accepted.has(update._id)).map(update => update._id));
    return entries.flatMap(entry => !refused.has(entry.item.id) ? [entry]
      : entry.item.effects?.size ? [{item: entry.item, charged: false, profile: null}] : []);
  });
}

function attackerFor(message, context) {
  const uuid = message.getFlag(MODULE_ID, "attack")?.sourceTokenUuid ?? context?.tokenUuid;
  return (uuid && foundry.utils.fromUuidSync(uuid))
    || game.scenes?.get(message.speaker?.scene)?.tokens.get(message.speaker?.token);
}

async function armorReacts(message, token, trigger, id, location, context, result, naturalOne) {
  const entries = await spendArmorCharges(token.actor, trigger, id, location, message.significantRoll, naturalOne);
  const effects = game.modules.get("swade-better-effects")?.api;
  if (entries?.length) {
    const attacker = attackerFor(message, context ?? effects?.getRollContext?.(message));
    await effects?.runDefensiveApplications?.(message, token, attacker, entries, trigger, id);
    for (const {item, rules} of entries) {
      if (!rules?.length) continue;
      playPoweredSounds(rules, "soundUse");
      const author = game.users.find?.(user => user.active && !user.isGM && token.actor.testUserPermission(user, "OWNER")) ?? game.user;
      await runPoweredBehaviors(rules, {item, target: attacker, source: token, message, id, result, author});
    }
  }
}

export async function spendArmorForDamage(message, token, {wounds, shaken, id, location} = {}) {
  if (!game.user.isGM || !(wounds > 0 || shaken)) return;
  const resultId = id ?? message.inlineDamageResultId ?? message.id;
  const hitLocation = location ?? calledShotFor(message)?.id ?? optionalFlag(message, "swade-better-effects", "context")?.hitLocation;
  if (resultId) await armorReacts(message, token, "damage-taken", `${token.uuid}:${resultId}`, hitLocation, null, {wounds, shaken}).catch(report);
}

export function waitForHitArmor(message) {
  const attack = message?.flags?.[MODULE_ID]?.attack;
  return pending.get(attackIdFor(message) ?? (attack && (attack.id ?? message.id)));
}

async function chargeHitTargets(message, attack, id) {
  if (attack.suppression) {
    const suppression = message.getFlag(MODULE_ID, "suppression");
    const selected = new Set(suppression?.selected);
    for (const row of suppression?.results ?? []) {
      if (row.outcome !== "raise" || !selected.has(row.uuid)) continue;
      const token = foundry.utils.fromUuidSync(row.uuid);
      if (token?.actor?.isOwner) await armorReacts(message, token, "hit", id, "torso", null, null, row.naturalOne);
    }
    return;
  }
  const called = calledShotFor(message);
  if (called && (called.kind === "item" || !Number.isFinite(called.targetNumber))) return;
  const location = called?.id ?? "torso";
  const rows = called ? [{...attack.targets?.find(row => row.uuid === called.tokenUuid), uuid: called.tokenUuid, tn: called.targetNumber}]
    : attack.targets ?? [];
  const targets = rows.flatMap(row => {
    const token = row.uuid && foundry.utils.fromUuidSync(row.uuid);
    return token?.actor?.isOwner && reactiveArmor(token.actor, "hit", location).length ? [{row, token}] : [];
  });
  if (!targets.length || (message.isCritfail ?? message.significantRoll?.isCritfail) && !rows.some(row => row.accidentalHits?.length)) return;
  const effects = game.modules.get("swade-better-effects")?.api;
  const context = !called && effects?.getRollContext?.(message);
  const hitsFor = attackHitEvaluator(message, attack);
  for (const {row, token} of targets) {
    const conditional = context && context.traitTargetUuid !== row.uuid && effects.traitAdjustment
      ? effects.traitAdjustment(context, token).value - (context.traitApplied ?? 0) : 0;
    if (hitsFor(row, conditional).length) await armorReacts(message, token, "hit", id, location, context);
  }
}

function queueHitArmor(message, suppressionOnly = false) {
  if (game.users.activeGM?.id !== game.user.id || message.isContentVisible === false) return;
  const attack = message.getFlag(MODULE_ID, "attack");
  if (!attack?.kind || attack.reactionOnly || suppressionOnly && !attack.suppression) return;
  const hasHitsToCheck = attack.suppression ? message.getFlag(MODULE_ID, "suppression")?.selected?.length
    : message.significantRoll?.options?.rollType !== "damage" && Number.isFinite(message.significantRoll?.total)
      && (attack.targets?.length || calledShotFor(message)?.tokenUuid);
  if (!hasHitsToCheck) return;
  const id = attack.id ?? message.id;
  const task = Promise.resolve(pending.get(id)).catch(() => {}).then(() => chargeHitTargets(message, attack, id))
    .catch(report).finally(() => { if (pending.get(id) === task) pending.delete(id); });
  pending.set(id, task);
}

export function installArmorCharges() {
  Hooks.on("createChatMessage", message => queueHitArmor(message));
  Hooks.on("updateChatMessage", (message, changes) => {
    const combat = changes.flags?.[MODULE_ID];
    if (Object.hasOwn(changes, `flags.${MODULE_ID}.suppression.selected`) || combat?.suppression?.selected !== undefined) {
      queueHitArmor(message, true);
      return;
    }
    if (message.getFlag(MODULE_ID, "attack")?.suppression) return;
    if (Object.hasOwn(changes, "rolls") || combat?.attack?.targets !== undefined || combat?.adjustment !== undefined
      || Object.hasOwn(changes, `flags.${MODULE_ID}.attack.targets`) || Object.hasOwn(changes, `flags.${MODULE_ID}.adjustment`)
      || changes.flags?.["swade-tools"]?.gmmod !== undefined || Object.hasOwn(changes, "flags.swade-tools.gmmod")) {
      queueHitArmor(message);
    }
  });
}
