import {MODULE_ID, report, wrapMethod} from "./shared.mjs";
import {actingToken, hasCombatEdge} from "./combat-positions.mjs";
import {weaponMeleeReach} from "./equipment.mjs";
import {reachDistance} from "./targeting-range.mjs";
import {t} from "./i18n.mjs";

const sourceKey = "berserkTiming";
const query = `${MODULE_ID}.resolveBerserk`;
const text = (key, data) => t(`${MODULE_ID}.Berserk.${key}`, data);
const pending = new Set();
const tracked = new Map();
const changing = new Set();
const reassigning = new Set();
const state = actor => actor?.flags?.[MODULE_ID]?.[sourceKey];
const isEpisode = effect => effect.flags?.[MODULE_ID]?.berserkEpisode;
const timedEffect = actor => actor.effects.find(isEpisode);
const unconscious = actor => ["incapacitated", "dead", "defeated"].some(id => actor.statuses.has(id));
const designated = actor => game.users.find(user => user.active && !user.isGM && actor.testUserPermission(user, "OWNER"))
  ?? game.users.activeGM ?? (actor.isOwner ? game.user : undefined);
const physicalExceptions = ["nonphysical", "nonphysical-damage", "mental-damage", "psychic-damage"];

export function berserkDamage(context) {
  if (!context?.damage || physicalExceptions.some(flag => context.flags?.includes(flag))) return false;
  if (context.wounds?.taken > 0) return true;
  if (context.wounds?.applied > 0 || context.wounds?.soaked > 0 || context.shakenAfterDamage === false) return false;
  return context.shakenAfterDamage ?? (context.status === 1 || context.status === "shaken");
}

export function berserkStage(completedRounds) {
  return completedRounds >= 10 ? 2 : completedRounds >= 5 ? 1 : 0;
}

function eligible(actor) {
  return actor?.isOwner && hasCombatEdge(actor, "berserk") && !actor.statuses.has("berserk") && !unconscious(actor)
    && !actor.itemTypes.edge.some(edge => edge.effects?.some(effect => effect.active &&
      (effect.statuses.has("berserk") || effect.name.trim().toLowerCase() === "berserk")));
}

async function startBerserk(actor, token) {
  if (!eligible(actor)) return false;
  const ownedToken = token?.actor?.uuid === actor.uuid ? token : actingToken(actor);
  const combat = ownedToken?.combatant?.parent;
  const current = combat?.started ? combat : null;
  const Effect = CONFIG.ActiveEffect.documentClass;
  const effect = await Effect.fromStatusEffect("berserk", {parent: actor});
  const source = effect.toObject();
  source.duration = {...source.duration, value: 10, units: "rounds", expiry: "roundStart"};
  source.start = Effect.getEffectStart(current);
  source.flags = {...source.flags, [MODULE_ID]: {...source.flags?.[MODULE_ID], berserkEpisode: true}};
  await actor.createEmbeddedDocuments("ActiveEffect", [source], {keepId: true});
  if (!actor.statuses.has("berserk")) return false;
  await actor.setFlag(MODULE_ID, sourceKey, {
    combatId: current?.id ?? null, round: current?.round ?? 0, time: game.time.worldTime, stage: 0
  });
  index(actor);
  return true;
}

async function promptBerserk(actor, token) {
  if (!eligible(actor) || pending.has(actor.uuid)) return;
  pending.add(actor.uuid);
  try {
    const title = text("Title");
    const action = await foundry.applications.api.DialogV2.wait({
      window: {title}, content: `<p>${text("Trigger")}</p>`, rejectClose: false,
      buttons: [{action: "smarts", label: text("RollSmarts"), default: true}, {action: "enter", label: text("Enter")}]
    });
    if (action === "enter") return await startBerserk(actor, token);
    if (action !== "smarts" || !eligible(actor)) return;
    const roll = await actor.rollAttribute("smarts", {title, flavour: title, effectFlags: ["berserk-check"]});
    if (roll && (roll.isCritfail || roll.successes === 0)) await startBerserk(actor, token);
  } finally { pending.delete(actor.uuid); }
}

export async function endBerserk(actor) {
  if (!actor?.isOwner || !actor.statuses.has("berserk") || unconscious(actor) || pending.has(actor.uuid)) return false;
  pending.add(actor.uuid);
  try {
    const label = text("End");
    const roll = await actor.rollAttribute("smarts", {title: label, flavour: label, effectFlags: ["berserk-check"],
      additionalMods: [{label, value: -2}]});
    if (!roll || roll.isCritfail || !(roll.successes > 0) || !actor.statuses.has("berserk")) return false;
    await actor.toggleActiveEffect("berserk", {active: false});
    return true;
  } finally { pending.delete(actor.uuid); }
}

function index(actor) {
  if (actor && state(actor)) tracked.set(actor.uuid, actor.token?.uuid ?? null);
  else if (actor) tracked.delete(actor.uuid);
}

async function advanceEpisode(actor, now) {
  const info = state(actor);
  if (!info || !actor.isOwner || changing.has(actor.uuid)) return;
  const authority = game.users.activeGM ?? designated(actor);
  if (authority?.id !== game.user.id) return;
  const effect = timedEffect(actor);
  if (!effect || effect.disabled) {
    await actor.unsetFlag(MODULE_ID, sourceKey);
    return;
  }
  const combat = info.combatId && game.combats.get(info.combatId);
  const rounds = combat?.started ? combat.round - info.round : Math.floor((now - info.time) / (CONFIG.time.roundTime || 6));
  const stage = berserkStage(rounds);
  if (stage <= info.stage) return;
  changing.add(actor.uuid);
  try {
    const {value, max} = actor.system.fatigue;
    const after = Math.min(value + stage - info.stage, max + 1);
    await actor.update({"system.fatigue.value": Math.max(value, after), [`flags.${MODULE_ID}.${sourceKey}.stage`]: stage});
    if (after > max && !actor.statuses.has("incapacitated")) {
      await actor.toggleActiveEffect("incapacitated", {active: true});
    }
    if (stage === 2 && actor.effects.get(effect.id)) await effect.delete();
  } finally { changing.delete(actor.uuid); }
}

function tick(now, combat) {
  for (const [uuid, tokenUuid] of tracked) {
    const actor = tokenUuid ? foundry.utils.fromUuidSync(tokenUuid)?.actor : foundry.utils.fromUuidSync(uuid);
    if (!actor) { tracked.delete(uuid); continue; }
    if (combat && state(actor)?.combatId !== combat.id) continue;
    void advanceEpisode(actor, now).catch(report);
  }
}

export function recklessTargets(source, intended, candidates, reach, measure = reachDistance) {
  return candidates.filter(token => token.actor && !token.hidden && !token.isSecret && token.level === source.level
    && !token.combatant?.isDefeated && token.uuid !== source.uuid && !intended.has(token.uuid) && measure(source, token) <= reach
    && !source.object?.checkCollision?.(token.getCenterPoint(), {origin: source.getCenterPoint(), type: "move", mode: "any"}));
}

async function recklessAbandon(message) {
  const {attack} = message.flags?.[MODULE_ID] ?? {};
  const roll = message.significantRoll;
  if (message.author?.id !== game.user.id || !message.isContentVisible || !(message.isCritfail ?? roll?.isCritfail)
    || attack?.kind !== "melee" || !attack.fighting || !attack.berserk || !attack.itemUuid
    || attack.berserkReassigned || !attack.targets?.length || reassigning.has(message.id)) return;
  const source = foundry.utils.fromUuidSync(attack.sourceTokenUuid);
  const item = foundry.utils.fromUuidSync(attack.itemUuid);
  if (!source?.parent || source.parent !== canvas.scene || item?.type !== "weapon") return;
  if (attack.targets.every(target => target.outOfReach)) return;
  const reach = (attack.meleeReach ?? weaponMeleeReach(item, attack.action) ?? 0) + 1;
  const intended = new Set(attack.targets.map(target => target.uuid));
  const options = recklessTargets(source, intended, source.parent.tokens.contents, reach);
  if (!options.length) return;
  reassigning.add(message.id);
  try {
    const victim = options[Math.floor(Math.random() * options.length)];
    const targets = [{uuid: victim.uuid, name: victim.name, tn: 4, accidentalHits: [0]}];
    await message.update({
      [`flags.${MODULE_ID}.attack.targets`]: targets,
      [`flags.${MODULE_ID}.attack.bystandersApplied`]: true,
      [`flags.${MODULE_ID}.attack.berserkReassigned`]: true,
      "flags.swade.targets": [{uuid: victim.uuid, name: victim.name}],
      ...(message.flags?.["swade-better-called-shots"]?.shot ? {"flags.swade-better-called-shots.-=shot": null} : {})
    });
  } finally { reassigning.delete(message.id); }
}

export function installBerserk() {
  const effects = CONFIG.ActiveEffect.documentClass.prototype;
  // Berserk applies its last Fatigue before deleting the status.
  wrapMethod(effects, "isExpiryEvent", function (original, ...args) {
    return !isEpisode(this) && original(...args);
  });
  wrapMethod(effects, "handleTurnExpirations", function (original, ...args) {
    if (!isEpisode(this)) return original(...args);
  });
  CONFIG.queries[query] = async ({actorUuid, tokenUuid}, {user}) => {
    const actor = await foundry.utils.fromUuid(actorUuid);
    if (!actor || !actor.testUserPermission(user, "OWNER")) return;
    await promptBerserk(actor, tokenUuid && foundry.utils.fromUuidSync(tokenUuid));
  };
  Hooks.on("swadeTakeDamage", (actor, context) => {
    if (!eligible(actor) || !berserkDamage(context)) return;
    const user = designated(actor);
    if (!user || user.id === game.user.id) {
      void promptBerserk(actor, context.tokenUuid && foundry.utils.fromUuidSync(context.tokenUuid)).catch(report);
    } else {
      void user.query(query, {actorUuid: actor.uuid, tokenUuid: context.tokenUuid ?? null}).catch(report);
    }
  });
  Hooks.once("ready", () => {
    const initialize = actor => {
      index(actor);
      const info = state(actor);
      if (!info || (game.users.activeGM ?? designated(actor))?.id !== game.user.id) return;
      const effect = timedEffect(actor);
      if (!effect || Number.isFinite(effect._source.duration?.value)) return;
      const combat = game.combats.get(info.combatId);
      void effect.update({duration: {value: 10, units: "rounds", expiry: "roundStart"},
        start: {...CONFIG.ActiveEffect.documentClass.getEffectStart(combat ?? null), time: info.time, round: info.round || null}})
        .catch(report);
    };
    for (const actor of game.actors) initialize(actor);
    for (const scene of game.scenes) for (const token of scene.tokens) {
      if (!token.actorLink && token.delta?._source?.flags?.[MODULE_ID]?.[sourceKey]) initialize(token.actor);
    }
    tick(game.time.worldTime);
  });
  Hooks.on("updateActor", (actor) => {
    if (state(actor) || tracked.has(actor.uuid)) index(actor);
  });
  Hooks.on("deleteActor", actor => tracked.delete(actor.uuid));
  Hooks.on("createToken", token => {
    if (!token.actorLink && token.delta?._source?.flags?.[MODULE_ID]?.[sourceKey]) index(token.actor);
  });
  Hooks.on("updateToken", (token, changes) => {
    if ("delta" in changes && !token.actorLink) index(token.actor);
  });
  Hooks.on("deleteToken", token => {
    if (!token.actorLink && token.actor) tracked.delete(token.actor.uuid);
  });
  Hooks.on("createActiveEffect", effect => {
    if (isEpisode(effect)) index(effect.parent);
  });
  const clearBerserkTimer = (effect, userId) => {
    const actor = effect.parent;
    if (userId === game.user.id && isEpisode(effect) && state(actor) && actor.isOwner) {
      void actor.unsetFlag(MODULE_ID, sourceKey).catch(report);
    }
  };
  Hooks.on("deleteActiveEffect", (effect, _options, userId) => clearBerserkTimer(effect, userId));
  Hooks.on("updateActiveEffect", (effect, changes, _options, userId) => {
    if (changes.disabled === true) clearBerserkTimer(effect, userId);
  });
  Hooks.on("updateWorldTime", time => tick(time));
  Hooks.on("updateCombat", (combat, change) => {
    if (Number.isFinite(change.round)) tick(game.time.worldTime, combat);
  });
  Hooks.on("createChatMessage", message => void recklessAbandon(message).catch(report));
  Hooks.on("updateChatMessage", (message, change) => {
    if (change.rolls) void recklessAbandon(message).catch(report);
  });
}
