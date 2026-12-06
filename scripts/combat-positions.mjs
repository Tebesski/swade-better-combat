import {MODULE_ID, report, wrapMethod} from "./shared.mjs";
import {mountParent, requiresTwoHands} from "./attachments.mjs";
import {freeAttackReach, opponents, voluntarySegment} from "./reactions.mjs";
import {reachDistance} from "./targeting-range.mjs";

const slug = value => String(value ?? "").trim().toLowerCase().replace(/[^a-z0-9]+/g, "-");
export const hasCombatEdge = (actor, id) => actor?.itemTypes?.edge?.some(item =>
  [slug(item.name), slug(item.system.swid)].includes(id)) ?? false;

export function oversizedPenalty(actor, twoHanded, usesBothHands) {
  if (!twoHanded || usesBothHands || hasCombatEdge(actor, "oversize-weapon-master")) return 0;
  return hasCombatEdge(actor, "oversize-weapon-adept") ? -2 : -4;
}

export function actingToken(actor) {
  if (actor?.token) return actor.token;
  const tokens = actor?.getActiveTokens?.(false, true) ?? [];
  return tokens.find(token => token.object?.controlled) ?? tokens[0];
}

export function adjacentTokens(source, target, spaces) {
  const grid = source.parent?.grid;
  if (!grid?.isSquare) return reachDistance(source, target) <= 1;
  if (source.parent !== target.parent || source.level !== target.level) return false;
  const occupied = token => {
    if (!spaces) return token.getOccupiedGridSpaceOffsets();
    if (!spaces.has(token)) spaces.set(token, token.getOccupiedGridSpaceOffsets());
    return spaces.get(token);
  };
  const first = occupied(source), second = occupied(target);
  return first.some(a => second.some(b => Math.abs(a.i - b.i) <= 1 && Math.abs(a.j - b.j) <= 1));
}

export function weaponPosition(item, actor, kind, targets, token = actingToken(actor)) {
  if (item?.type !== "weapon" || !kind || item.system.isVehicular || mountParent(item)) return {};
  const twoHanded = requiresTwoHands(item), closeQuarters = hasCombatEdge(actor, "close-quarters-combat");
  const penalty = oversizedPenalty(actor, twoHanded, item.system.equipStatus === CONFIG.SWADE.CONST.EQUIP_STATE.TWO_HANDS);
  if (kind !== "ranged" || !token?.parent) return {penalty};
  const spaces = new WeakMap();
  const adjacent = targets.some(target => adjacentTokens(token, target, spaces));
  if (twoHanded && adjacent && !closeQuarters) return {blocked: true, penalty};
  if (closeQuarters && targets.length && !adjacent) return {penalty};
  const footprints = new WeakMap();
  const square = token.parent.grid?.isSquare;
  let engaged = false;
  for (const enemy of token.parent.tokens) {
    if (!enemy.actor || !opponents(token, enemy) || enemy.actor.statuses.has("incapacitated")) continue;
    const distance = square ? undefined : reachDistance(token, enemy, undefined, undefined, footprints);
    const adjacent = square ? adjacentTokens(token, enemy, spaces) : distance <= 1;
    const reach = adjacent ? 0 : freeAttackReach(enemy, null);
    if (!adjacent && (!reach || (distance ?? reachDistance(token, enemy, undefined, undefined, footprints)) > reach)) continue;
    if (!enemy.combatant?.isDefeated) { engaged = true; break; }
  }
  return {penalty, vulnerable: engaged};
}

const effectKey = "positionalEffect";
const standing = new Map();
const turnDuration = {value: 1, units: "rounds", expiry: "turnStart"};
const positionalDuration = actor => actingToken(actor)?.combatant?.parent?.started ? turnDuration : {value: 6, units: "seconds"};

export async function exposeRangedAttacker(actor) {
  if (!actor?.isOwner) return;
  const combatant = actingToken(actor)?.combatant;
  const combat = combatant?.parent?.started ? combatant.parent : null;
  const Effect = CONFIG.ActiveEffect.documentClass;
  // The next turn can occur before a full round has elapsed, for example after a reaction.
  const duration = {value: combat ? null : 6, units: "seconds", expiry: combat ? "turnStart" : null, expired: false};
  const start = Effect.getEffectStart(combat);
  if (combat) start.combatant = combatant.id;
  const legacy = actor.effects.find(effect => effect.active && effect.flags?.[MODULE_ID]?.[effectKey] === "exposed");
  if (legacy) {
    const name = game.i18n.localize(CONFIG.statusEffects.vulnerable.name);
    if (legacy.name !== name) await legacy.update({name, ...(combat ? {duration, start} : {})});
    return;
  }
  if (actor.statuses.has("vulnerable")) return;
  const effect = await Effect.fromStatusEffect("vulnerable", {parent: actor});
  const existing = actor.effects.get(effect.id);
  if (existing) await existing.update({duration, disabled: false, start});
  else await Effect.create({...effect.toObject(), duration, start}, {parent: actor, keepId: true});
}

export function waitForStanding(actor) {
  return standing.get(actor.uuid);
}

async function standFromProne(actor, damageApplicationId) {
  // Keep hit-related movement costs separate so reverting one hit preserves other movement spent.
  const existing = !damageApplicationId && actor.effects.find(effect => {
    const flags = effect.flags?.[MODULE_ID];
    return effect.active && flags?.[effectKey] === "stood" && !flags.damageApplicationId;
  });
  const change = {key: "system.pace.ground", type: "add", phase: "initial", value: (Number(existing?.system?.changes[0]?.value) || 0) - 2};
  if (existing) await existing.update({"system.changes": [change]});
  else await actor.createEmbeddedDocuments("ActiveEffect", [{
    name: "Stood from Prone", img: "systems/swade/assets/icons/status/status_prone.svg", duration: positionalDuration(actor),
    system: {changes: [change]}, flags: {[MODULE_ID]: {[effectKey]: "stood", ...(damageApplicationId ? {damageApplicationId} : {})}}
  }]);
  const name = foundry.utils.escapeHTML(actor.name);
  await ChatMessage.create({speaker: ChatMessage.getSpeaker({actor}),
    content: `<p>${name} stood up from Prone as a free action and wasted 2″ of his movement.</p>`});
}

export function installProneMovement() {
  const token = CONFIG.Token.objectClass.prototype;
  wrapMethod(token, "_getMovementCostFunction", function (original, options) {
    const cost = original(options);
    if (!this.actor?.statuses.has("prone")) return cost;
    return (from, to, distance, segment) => {
      const actual = cost ? cost(from, to, distance, segment) : distance;
      return voluntarySegment(segment, segment.actionConfig) ? actual * 2 : actual;
    };
  });
  for (const event of ["Delete", "Update"]) {
    Hooks.on(`pre${event}ActiveEffect`, (effect, ...args) => {
      const options = args.at(-2);
      if (options.revertingDamage || effect.parent?.documentName !== "Actor" || !effect.active || !effect.statuses.has("prone")) return;
      // Foundry may replace embedded document instances while applying the operation.
      (options.betterCombatProne ??= {})[effect.id] = effect.flags?.[MODULE_ID]?.damageApplicationId ?? null;
    });
    Hooks.on(`${event.toLowerCase()}ActiveEffect`, (effect, ...args) => {
      const prone = args.at(-2).betterCombatProne;
      if (args.at(-1) !== game.user.id || !prone || !Object.hasOwn(prone, effect.id) || effect.parent.statuses.has("prone")) return;
      const actor = effect.parent;
      const damageApplicationId = prone[effect.id];
      args.at(-2).betterCombatProne = null;
      const task = (standing.get(actor.uuid) ?? Promise.resolve())
        .then(() => standFromProne(actor, damageApplicationId)).catch(report);
      standing.set(actor.uuid, task);
      void task.finally(() => { if (standing.get(actor.uuid) === task) standing.delete(actor.uuid); });
    });
  }
}
