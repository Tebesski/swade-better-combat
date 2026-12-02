import {automaticVigor} from "./injuries.mjs";
import {MODULE_ID, optionalFlag, report} from "./shared.mjs";
import {stunEffect, stunOutcome, usesStunCharge} from "./stun-charge-rules.mjs";
import {equipmentData, powerState, spendPower, whole, withInventory} from "./equipment.mjs";

const INCAPACITATED = "incapacitated";
const attempts = new Map();
const lockKey = "stunShakenLock";
const resolvedKey = "stunResolutions";
const title = "Stun Charge";
const creature = actor => ["character", "npc"].includes(actor?.type);

function sameTurn(a, b) {
  return !!a && !!b && a.combatId === b.combatId && a.round === b.round && a.combatantId === b.combatantId;
}

function turn(combat, current = combat) {
  if (!combat?.started) return null;
  const combatantId = current === combat ? combat.combatant?.id
    : Object.hasOwn(current, "combatantId") ? current.combatantId : combat.turns?.[current.turn]?.id;
  return {combatId: combat.id, round: current.round, combatantId};
}

function queued(actor, work) {
  const task = (attempts.get(actor.uuid) ?? Promise.resolve()).catch(() => {}).then(work);
  attempts.set(actor.uuid, task);
  return task.finally(() => { if (attempts.get(actor.uuid) === task) attempts.delete(actor.uuid); });
}

export function canRecoverShaken(actor, {notify = false} = {}) {
  const lock = actor?.getFlag?.(MODULE_ID, lockKey);
  const combat = lock && game.combats?.get(lock.combatId);
  const nextOwnTurn = combat?.combatant?.actor?.uuid === actor?.uuid && !sameTurn(lock, turn(combat));
  const blocked = !!stunEffect(actor) || combat?.started && !nextOwnTurn;
  if (blocked && notify) ui.notifications.warn(`${actor.name} cannot recover from Shaken until their next turn.`);
  return !blocked;
}

async function stunTarget(token, resultId) {
  const actor = token.actor;
  if (!creature(actor) || !actor.isOwner) return;
  return queued(actor, async () => {
    const saved = actor.getFlag(MODULE_ID, resolvedKey) ?? [];
    if (saved.includes(resultId) || actor.statuses.has(INCAPACITATED) || actor.statuses.has(CONFIG.specialStatusEffects.DEFEATED)) return;
    const rolled = await automaticVigor(actor, roll => title + " · " + (stunOutcome(roll) === "failure"
      ? "Falls Prone and becomes temporarily Incapacitated." : "Resists the stun."), {effectFlags: ["stun-charge"]});
    if (!rolled) return;
    if (stunOutcome(rolled) === "failure") {
      if (!actor.statuses.has("prone")) await actor.toggleActiveEffect("prone", {active: true});
      await actor.createEmbeddedDocuments("ActiveEffect", [{name: title, type: "base", img: "icons/svg/daze.svg",
        statuses: [INCAPACITATED], flags: {core: {overlay: true},
          [MODULE_ID]: {stunCharge: {appliedTurn: turn(token.combatant?.parent ?? game.combat) || null}}}}]);
    }
    if (resultId) await actor.setFlag(MODULE_ID, resolvedKey, [...saved.slice(-99), resultId]);
    return rolled;
  });
}

export async function stunAfterDamage(message, token, {wounds, shaken, id} = {}) {
  if (!game.user.isGM || !(wounds > 0 || shaken)) return;
  const charge = message.getFlag?.(MODULE_ID, "damage") ?? message.significantRoll?.terms?.[0]?.options?.[MODULE_ID]?.damage;
  if (!charge?.stunCharge && !optionalFlag(message, "swade-better-effects", "context")?.betterCombatStunCharge) return;
  await stunTarget(token, `${token.uuid}:${id ?? message.inlineDamageResultId ?? message.id}`).catch(report);
}

async function spendManualStunCharge(item, action) {
  if (!item.isOwner || !item.actor?.isOwner) return false;
  action ??= Object.keys(item.system.actions?.additional ?? {}).find(key => usesStunCharge(item.system.actions.additional[key]));
  const data = equipmentData(item);
  const configured = data.poweredActions?.some(rule => rule.trigger === "action" && rule.action === action && rule.enabled !== false);
  if (configured) {
    const expected = powerState(item, action);
    if (!expected.allowed || !expected.rules?.length) return false;
    await spendPower(item, action, {expected});
    return true;
  }
  return withInventory(item.actor, async () => {
    const rule = equipmentData(item).actions?.[action];
    const cost = whole(rule?.cost);
    if (!rule?.required && !rule?.pack && !cost) return true;
    const {active, pack} = powerState(item, action);
    if (!active || rule.pack && rule.pack !== pack.profile.code || pack.charge < cost) return false;
    if (cost) await item.setFlag(MODULE_ID, "equipment.pack", {...pack, charge: pack.charge - cost});
    return true;
  });
}

export async function runStunChargeMacro({item, action, token, id} = {}) {
  if (!game.user.isGM) return ui.notifications.warn("Only the GM can apply Stun Charge manually.");
  const targets = (token ? [token] : [...(game.user.targets?.size ? game.user.targets : globalThis.canvas?.tokens?.controlled ?? [])])
    .map(target => target.document ?? target).filter(({actor}) => creature(actor) && actor.isOwner
      && !actor.statuses.has(INCAPACITATED) && !actor.statuses.has(CONFIG.specialStatusEffects.DEFEATED));
  if (!targets.length) {
    if (!token || item) ui.notifications.warn("Select or target a creature for Stun Charge.");
    return;
  }
  if (item && !await spendManualStunCharge(item, action)) return ui.notifications.warn("Stun Charge needs a compatible loaded charge and an available powered action.");
  for (const target of targets) await stunTarget(target, id);
}

function recover(actor, stamp) {
  return queued(actor, async () => {
    const lock = actor.getFlag(MODULE_ID, lockKey);
    if (lock?.combatId === stamp.combatId && !sameTurn(lock, stamp)) await actor.unsetFlag(MODULE_ID, lockKey);
    const effect = stunEffect(actor);
    const state = effect?.flags[MODULE_ID].stunCharge;
    if (!state || sameTurn(state.appliedTurn, stamp) || sameTurn(state.lastTurn, stamp)) return;
    const roll = await automaticVigor(actor, result => title + " · Recovery. " + {
      failure: "Remains temporarily Incapacitated. Roll again at the start of the next turn.",
      success: "Recovers from Stun Charge and is Shaken. Recovery from Shaken starts next turn.",
      raise: "Recovers immediately and clears Shaken."
    }[stunOutcome(result)], {effectFlags: ["stun-charge", "recovery"]});
    if (!roll || !effect.active) return;
    const outcome = stunOutcome(roll);
    if (outcome === "failure") {
      await effect.update({[`flags.${MODULE_ID}.stunCharge.lastTurn`]: stamp});
      return;
    }
    if (outcome === "success") await actor.setFlag(MODULE_ID, lockKey, stamp);
    await effect.delete();
    await actor.toggleActiveEffect("shaken", {active: outcome === "success"});
  });
}

export function installStunCharge() {
  const combatant = CONFIG.Combatant.documentClass.prototype;
  const native = Object.getOwnPropertyDescriptor(combatant, "isIncapacitated");
  if (native?.get) Object.defineProperty(combatant, "isIncapacitated", {...native, get() {
    const temporary = stunEffect(this.actor);
    if (temporary && !this.actor.effects.some(effect => effect !== temporary && effect.active && effect.statuses.has(INCAPACITATED))) return false;
    return native.get.call(this);
  }});
  const recoverShaken = game.swade.effectCallbacks.get("shaken");
  game.swade.effectCallbacks.set("shaken", effect => {
    if (canRecoverShaken(effect.parent, {notify: true})) return recoverShaken?.(effect);
  });
  Hooks.on("combatTurnChange", (combat, previous, current) => {
    const stamp = turn(combat, current);
    if (!stamp || sameTurn(stamp, turn(combat, previous)) || current.round < previous.round) return;
    const actor = combat.combatants.get(stamp.combatantId)?.actor;
    if (!creature(actor) || !(stunEffect(actor) || actor.getFlag(MODULE_ID, lockKey))) return;
    const owner = game.users.activeGM ?? game.users.find(user => user.active && actor.testUserPermission(user, "OWNER"));
    if (owner?.id === game.user.id) return recover(actor, stamp).catch(report);
  });
}
