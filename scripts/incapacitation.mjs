import {automaticVigor, expireInjuries, installInjuryRules, injuryDuration, rollInjury} from "./injuries.mjs";
import {MODULE_ID, optionalFlag, report, wrapMethod} from "./shared.mjs";
import {mountParent} from "./attachments.mjs";
import {stunEffect} from "./stun-charge-rules.mjs";

const INCAPACITATED = "incapacitated";
const BLEEDING = "bleeding-out";
const transitions = new Map();
const bleeding = new Map();
const woundWrites = new Map();
const inventoryId = "swade-grid-inventory";
const defeatedId = () => CONFIG.specialStatusEffects.DEFEATED;
const creature = actor => ["character", "npc"].includes(actor?.type);
function status(actor, id) {
  const matches = effect => effect.statuses.has(id)
    && (id !== INCAPACITATED || (!effect.statuses.has(defeatedId()) && !effect.flags?.[MODULE_ID]?.stunCharge && !effect.flags?.[MODULE_ID]?.sleepingShot));
  return actor.effects.find(effect => effect.active && matches(effect)) ?? actor.effects.find(matches);
}
const automated = effect => effect?.flags?.[MODULE_ID]?.incapacityDefeat;
const removableDefeat = effect => automated(effect) && !effect.flags[MODULE_ID].fatal;
const definition = id => CONFIG.statusEffects[id] ?? CONFIG.statusEffects.find(effect => effect.id === id);
const edge = (actor, swid) => actor.items.some(item => item.type === "edge" && item.system.swid === swid);
const recovery = actor => actor.flags?.[MODULE_ID]?.recovery ?? {};
const enabled = value => value === true || value === "true";
const deathProtected = actor => game.settings.get("swade", "heroesNeverDie") || actor.getFlag("swade", "ignoreBleedOut")
  || enabled(recovery(actor).ignoreBleedOut);
const hardToKill = actor => edge(actor, "hard-to-kill") || enabled(actor.flags?.["swade-core-rules"]?.hardToKill);
function toughWoundLimit(actor) {
  if (!actor.isWildcard) return 0;
  let limit = 0;
  for (const item of actor.items) {
    if (item.type !== "edge") continue;
    if (item.system.swid === "tougher-than-nails") return 5;
    if (item.system.swid === "tough-as-nails") limit = 4;
  }
  return limit;
}
const text = key => game.i18n.localize(key);
const flag = key => `flags.${MODULE_ID}.${key}`;
const label = key => `${MODULE_ID}.Incapacitation.${key}`;

export function woundApplication(value, max, incoming) {
  const total = value + incoming;
  return {value: Math.min(total, max), overflow: total > max};
}

function queue(tasks, actor, work) {
  const key = actor.uuid;
  const task = (tasks.get(key) ?? Promise.resolve()).catch(() => {}).then(work);
  tasks.set(key, task);
  return task.finally(() => { if (tasks.get(key) === task) tasks.delete(key); });
}

export function bleedingOutcome(roll) {
  return {critical: "death", failure: "death", success: "bleeding", raise: "stabilized"}[stabilisationResult(roll)];
}

export function stabilisationResult(roll) {
  if (roll.isCritfail) return "critical";
  if (roll.total < 4) return "failure";
  return roll.total >= 8 ? "raise" : "success";
}

function stabilisationParagraph(roll) {
  const outcome = stabilisationResult(roll);
  return `<p class="better-combat-stabilisation">${text(label("Stabilisation"))} <strong data-result="${outcome}">${text(label(outcome))}</strong>.</p>`;
}

function recoveryOptions(actor, phase) {
  const rule = recovery(actor)[phase] ?? {};
  const bleedOut = phase === "bleedingOut";
  const native = bleedOut ? actor.system.attributes.vigor.bleedOut : null;
  const additionalMods = [];
  if (native?.modifier) additionalMods.push({label: text("SWADE.EffectCallbacks.BleedingOut.BleedOutModifier"), value: native.modifier});
  const value = Number(rule.modifier);
  if (Number.isFinite(value) && value) additionalMods.push({label: text(label(bleedOut ? "BleedingOutModifier" : "IncapacitationModifier")), value});
  return {additionalMods, ignoreWounds: hardToKill(actor) || !!native?.ignoreWounds || enabled(rule.ignoreWounds),
    effectFlags: ["stabilisation", ...(bleedOut ? [BLEEDING] : ["incapacitation", "injury"])]};
}

async function markCombatants(actor, active) {
  for (const combat of game.combats ?? []) {
    const updates = [];
    for (const entry of combat.combatants) {
      if (!entry.canUserModify(game.user, "update") || entry.actor?.uuid !== actor.uuid) continue;
      if (active && !entry.defeated) updates.push({_id: entry.id, defeated: true, [flag("incapacityDefeat")]: true});
      else if (!active && entry.getFlag(MODULE_ID, "incapacityDefeat")) {
        updates.push({_id: entry.id, defeated: false, [flag("incapacityDefeat")]: false});
      }
    }
    if (updates.length) await combat.updateEmbeddedDocuments("Combatant", updates);
  }
}

function syncCombatants(actor) {
  const defeat = status(actor, defeatedId());
  return markCombatants(actor, !!status(actor, INCAPACITATED)?.active || !!(defeat && !removableDefeat(defeat)));
}

// A bleeding effect is visible on the actor sheet. Keep private damage details
// on the originating private chat card, including when bleeding lasts for rounds.
async function deathOriginReference(origin) {
  if (!origin || !origin.blind && !origin.whisper?.length) return origin;
  const reference = {messageId: origin.messageId, target: origin.target, privateRoll: true};
  const message = game.messages.get(origin.messageId);
  if (message?.isOwner && (message.blind || message.whisper?.length)) {
    const id = foundry.utils.randomID();
    try {
      await message.setFlag(MODULE_ID, "deathOrigins." + id, origin);
      reference.record = id;
    } catch (error) { console.warn(MODULE_ID + " | Recording private damage origin", error); }
  }
  return reference;
}

async function markDefeated(actor, fatal = false, origin) {
  const existing = status(actor, defeatedId());
  if (existing) {
    const changes = {};
    if (existing.disabled) changes.disabled = false;
    if (fatal && !existing.flags?.[MODULE_ID]?.fatal) changes[flag("fatal")] = true;
    if (Object.keys(changes).length) await existing.update(changes, origin ? {betterCombatDeath: origin} : {});
  } else if (fatal && origin) {
    const data = (await CONFIG.ActiveEffect.documentClass.fromStatusEffect(defeatedId(), {parent: actor})).toObject();
    foundry.utils.setProperty(data, "flags.core.overlay", true);
    data.flags[MODULE_ID] = {incapacityDefeat: true, fatal: true};
    await actor.createEmbeddedDocuments("ActiveEffect", [data], {keepId: true, betterCombatDeath: origin});
  } else {
    const data = foundry.utils.deepClone(definition(defeatedId()));
    data.flags = foundry.utils.mergeObject(data.flags ?? {}, {[MODULE_ID]: {incapacityDefeat: true, fatal}});
    await actor.toggleActiveEffect(data, {active: true, overlay: true});
  }
  await markCombatants(actor, true);
}

async function applyIncapacitated(actor, {automatic, sfx, damageApplicationId} = {}) {
  await stunEffect(actor)?.delete();
  let effect = status(actor, INCAPACITATED);
  const defeat = defeatedId();
  const Effect = CONFIG.ActiveEffect.documentClass;
  if (automatic && !effect && !status(actor, defeat) && Effect.fromStatusEffect) {
    const keys = [INCAPACITATED, defeat, ...(!actor.statuses.has("shaken") ? ["shaken"] : []),
      ...(!actor.isWildcard && !actor.statuses.has("prone") ? ["prone"] : [])];
    // One embedded write also keeps synthetic token preparation and redraws together.
    const effects = await Promise.all(keys.map(async key => {
      const data = (await Effect.fromStatusEffect(key, {parent: actor})).toObject();
      if (key === INCAPACITATED || key === defeat) data.flags.core = {...data.flags.core, overlay: true};
      if (key === defeat) data.flags[MODULE_ID] = {incapacityDefeat: true, fatal: false};
      if (key === "prone" && damageApplicationId) {
        foundry.utils.setProperty(data, flag("damageApplicationId"), damageApplicationId);
      }
      return data;
    }));
    await actor.createEmbeddedDocuments("ActiveEffect", effects, {keepId: true, betterCombatSfx: sfx});
    effect = status(actor, INCAPACITATED);
  }
  if (!effect) await actor.toggleActiveEffect(INCAPACITATED, {active: true, overlay: true});
  else if (effect.disabled || !effect.getFlag("core", "overlay")) {
    await effect.update({disabled: false, "flags.core.overlay": true});
  }
  if (!status(actor, INCAPACITATED)?.active) throw new Error(`Foundry could not apply Incapacitated to ${actor.name}.`);
  await markDefeated(actor);
}

async function dropHeldItems(actor) {
  const grid = game.modules.get(inventoryId);
  if (grid?.active && grid.api?.storeHeldItems) return grid.api.storeHeldItems(actor);
  const {OFF_HAND, MAIN_HAND, TWO_HANDS, EQUIPPED, CARRIED, STORED} = CONFIG.SWADE.CONST.EQUIP_STATE;
  const hands = [OFF_HAND, MAIN_HAND, TWO_HANDS];
  const held = actor.items.filter(item => !item.flags?.[inventoryId]?.naturalWeapon && !mountParent(item)
    && (hands.includes(item.system.equipStatus) || item.type === "shield" && item.system.equipStatus === EQUIPPED));
  if (!held.length) return [];
  const updates = held.map(item => ({_id: item.id, "system.equipStatus": grid?.active ? STORED : CARRIED}));
  return (await actor.updateEmbeddedDocuments("Item", updates)).map(item => item.name);
}

async function fallProne(actor, damageApplicationId) {
  if (!actor.statuses.has("prone")) {
    const prone = damageApplicationId ? foundry.utils.deepClone(definition("prone")) : "prone";
    if (damageApplicationId) foundry.utils.setProperty(prone, flag("damageApplicationId"), damageApplicationId);
    await actor.toggleActiveEffect(prone, {active: true});
  }
  return dropHeldItems(actor).catch(error => { report(error); return []; });
}

function fallParagraph(name, dropped) {
  const items = foundry.utils.escapeHTML(new Intl.ListFormat(game.i18n.lang).format(dropped));
  return `<p>${game.i18n.format(label(dropped.length ? "FallAndDrop" : "Fall"), {name, items})}</p>`;
}

async function postOutcome(actor, content) {
  await ChatMessage.create({speaker: ChatMessage.getSpeaker({actor}), content},
    {messageMode: game.settings.get("core", "messageMode")});
}

async function cheatDeath(actor) {
  if (!edge(actor, "harder-to-kill")) return null;
  const roll = await new Roll("1d2").evaluate({allowInteractive: false});
  return {total: roll.total, survives: roll.total === 2};
}

function survivalParagraph(attempt) {
  return attempt ? `<p>${game.i18n.format(label(attempt.survives ? "HarderToKillSurvived" : "HarderToKillFailed"), attempt)}</p>` : "";
}

function deathrattleAttack(actor, target, source) {
  if (!edge(actor, "deathrattle") || !globalThis.canvas?.ready || target?.parent !== canvas.scene || source?.scene !== canvas.scene.id) return null;
  const attacker = canvas.tokens.get(source.token);
  if (!attacker?.actor || attacker.actor.uuid === actor.uuid || !attacker.visible) return null;
  const effects = game.modules.get("swade-better-effects")?.api;
  const weapons = actor.itemTypes.weapon.filter(item => item.isReadied && (item.system.isMelee
    || effects?.getFlags(item).includes("thrown")
    || [text("SWADE.Skills.Athletics"), "athletics"].some(name => name.toLowerCase() === item.system.actions?.trait?.trim().toLowerCase())));
  if (weapons.length) return {attacker, weapons};
}

async function offerDeathrattle(actor, {attacker, weapons}) {
  const name = foundry.utils.escapeHTML(attacker.name);
  const id = await foundry.applications.api.DialogV2.wait({
    window: {title: text(label("Deathrattle"))},
    content: `<p>${game.i18n.format(label("DeathrattlePrompt"), {name})}</p>`,
    buttons: [...weapons.map(item => ({action: item.id, label: item.name})),
      {action: "skip", label: text(label("DeclineDeathrattle")), callback: () => false}],
    rejectClose: false
  });
  const item = id && actor.items.get(id);
  if (!item?.isReadied || !attacker.actor) return;
  const previous = [...game.user.targets].map(token => token.id);
  canvas.tokens.setTargets([attacker.id], {mode: "replace"});
  try {
    await game.swade.itemChatCardHelper.handleAction(item, actor, "formula", {});
  } finally {
    canvas.tokens.setTargets(previous, {mode: "replace"});
  }
}

async function startBleeding(actor, damageApplicationId, origin) {
  const existing = status(actor, BLEEDING);
  if (existing?.active) return;
  const combat = game.combat;
  const index = combat?.turns.findIndex(entry => entry.actor?.uuid === actor.uuid) ?? -1;
  const bleedingStart = combat?.started && index >= 0 ? {combatId: combat.id, round: combat.round + Number(index <= combat.turn)} : null;
  if (existing) {
    const update = {disabled: false, [flag("bleedingStart")]: bleedingStart, [flag("lastBleedingRoll")]: null, [flag("bleedingSource")]: origin ?? null};
    if (damageApplicationId) {
      const prior = existing._source.flags?.[MODULE_ID];
      update[flag("damageApplicationId")] = damageApplicationId;
      update[flag("damageBleedingBefore")] = {disabled: existing._source.disabled,
        bleedingStart: prior?.bleedingStart ?? null, lastBleedingRoll: prior?.lastBleedingRoll ?? null, bleedingSource: prior?.bleedingSource ?? null,
        damageApplicationId: prior?.damageApplicationId ?? null};
    }
    await existing.update(update);
    return;
  }
  const data = foundry.utils.deepClone(definition(BLEEDING));
  data.flags = foundry.utils.mergeObject(data.flags ?? {}, {[MODULE_ID]: {bleedingStart, bleedingSource: origin ?? null}});
  if (damageApplicationId) data.flags[MODULE_ID].damageApplicationId = damageApplicationId;
  await actor.toggleActiveEffect(data, {active: true});
}

export function incapacitate(actor, location, target, source, damage) {
  if (!creature(actor) || !actor.isOwner) return;
  return queue(transitions, actor, async () => {
    const damageApplicationId = damage?.damageApplicationId;
    const alreadyIncapacitated = status(actor, INCAPACITATED)?.active;
    await applyIncapacitated(actor, damage);
    damage?.onIncapacitated?.(!alreadyIncapacitated);
    if (alreadyIncapacitated) return;
    if (!actor.isWildcard) return fallProne(actor, damageApplicationId);
    const reaction = deathrattleAttack(actor, target, source);
    let dropped = reaction ? null : await fallProne(actor, damageApplicationId);
    const name = foundry.utils.escapeHTML(actor.name);
    const roll = await automaticVigor(actor, text("SWADE.DamageApplicator.Incapacitation.InjuryRoll"), recoveryOptions(actor, "incapacitation"));
    if (!roll) return postOutcome(actor, fallParagraph(name, dropped ?? await fallProne(actor, damageApplicationId)));
    const protectedFromDeath = deathProtected(actor);
    const duration = injuryDuration(roll, protectedFromDeath);
    const attempt = duration === "fatal" ? await cheatDeath(actor) : null;
    if (duration === "fatal" && !attempt?.survives) await markDefeated(actor, true, await deathOriginReference(damage?.origin));
    const startsBleeding = duration === "permanent" && !protectedFromDeath;
    if (startsBleeding) await startBleeding(actor, damageApplicationId, await deathOriginReference(damage?.origin));
    const preventInjury = enabled(recovery(actor).preventInjury);
    const key = {fatal: "Dies", permanent: startsBleeding ? "PermanentInjury" : "PermanentInjuryHND",
      healed: "TemporaryInjury", day: "ShortInjury"}[duration];
    const outcome = attempt?.survives ? "" : duration !== "fatal" && preventInjury
      ? `<p>${game.i18n.format(label(startsBleeding ? "BleedingWithoutInjury" : "InjuryPrevented"), {name})}</p>`
      : game.i18n.format(`SWADE.DamageApplicator.Incapacitation.${key}`, {name});
    const suffersInjury = duration !== "fatal" && !preventInjury;
    if (reaction) {
      if (suffersInjury) await rollInjury(actor, duration, location, damageApplicationId).catch(report);
      await offerDeathrattle(actor, reaction).catch(report);
      dropped = await fallProne(actor, damageApplicationId);
    }
    await postOutcome(actor, stabilisationParagraph(roll) + fallParagraph(name, dropped) + outcome + survivalParagraph(attempt));
    if (!reaction && suffersInjury) await rollInjury(actor, duration, location, damageApplicationId);
  });
}

export function waitForIncapacitation(actor) {
  return transitions.get(actor.uuid)?.catch(report);
}

export async function applyWounds(actor, token, incoming, {
  gritty = false, location, source, message, automatic = false, damageApplicationId, appliedDamage, damageFlags, damageTargetFlags
} = {}) {
  return queue(woundWrites, actor, async () => {
    const {value, max} = actor.system.wounds;
    const result = woundApplication(value, max, incoming);
    const context = optionalFlag(message, "swade-better-effects", "context");
    const sfx = message && {messageId: message.id, targetUuid: token?.uuid,
      sourceUuid: context?.tokenUuid, itemUuid: context?.itemUuid,
      rollFlags: damageFlags ?? context?.roll, targetFlags: damageTargetFlags,
      rollContext: context && {actorUuid: context.actorUuid, itemUuid: context.itemUuid, attacker: context.attacker, item: context.item}};
    if (result.value !== value) {
      const updated = await actor.update({"system.wounds.value": result.value}, sfx && {betterCombatSfx: sfx});
      if (!updated || actor.system.wounds.value !== result.value)
        throw new Error(`Foundry or another module prevented the Wound update for ${actor.name}.`);
    }
    const woundsAdded = actor.system.wounds.value - value;
    let incapacitated = false;
    if (result.overflow) {
      const origin = message && {messageId: message.id, target: token?.uuid, sourceToken: context?.tokenUuid,
        sourceActor: context?.actorUuid, damage: appliedDamage ?? message.significantRoll?.total, flags: damageFlags ?? context?.roll ?? [],
        location: location ?? context?.calledShotId, whisper: Array.from(message.whisper ?? []), blind: !!message.blind,
        chain: message.flags?.["swade-better-called-shots"]?.reactionChain ?? []};
      const committed = Promise.withResolvers();
      const onIncapacitated = changed => {
        incapacitated = changed;
        if (changed && !woundsAdded) Hooks.callAll("swadeBetterCombatWoundOverflow", actor, sfx);
        committed.resolve();
      };
      const transition = creature(actor) ? incapacitate(actor, location, token, source, {automatic, sfx, onIncapacitated, damageApplicationId, origin})
        : applyIncapacitated(actor).then(() => onIncapacitated(true));
      if (transition) {
        const recovery = transition.catch(error => {
          if (!woundsAdded && !incapacitated) throw error;
          report(error);
        });
        await (automatic ? Promise.race([committed.promise, recovery]) : recovery);
      }
    }
    else if (gritty && incoming > 0 && actor.isWildcard && game.settings.get("swade", "grittyDamage")) {
      await rollInjury(actor, "healed", location, damageApplicationId).catch(report);
    }
    return {woundsAdded, incapacitated};
  });
}

function bleed(actor, combat, round) {
  return queue(bleeding, actor, async () => {
    const effect = status(actor, BLEEDING);
    if (!effect?.active || !actor.isOwner || status(actor, defeatedId())?.flags?.[MODULE_ID]?.fatal) return;
    const flags = effect.flags?.[MODULE_ID];
    const last = flags?.lastBleedingRoll, start = flags?.bleedingStart;
    if (last?.combatId === combat.id && last.round >= round || start?.combatId === combat.id && start.round > round) return;
    const roll = await automaticVigor(actor, text("SWADE.EffectCallbacks.BleedingOut.Title"), recoveryOptions(actor, "bleedingOut"));
    if (!roll) return;
    await effect.update({[flag("lastBleedingRoll")]: {combatId: combat.id, round}});
    const result = deathProtected(actor) ? "stabilized" : bleedingOutcome(roll);
    const attempt = result === "death" ? await cheatDeath(actor) : null;
    if (result === "death" && !attempt?.survives) await markDefeated(actor, true, flags?.bleedingSource);
    if (result !== "bleeding") await effect.delete();
    const resultLabel = {death: "Fail", bleeding: "Success", stabilized: "Raise"}[result];
    const summary = `${actor.name} · ${text(`SWADE.EffectCallbacks.BleedingOut.${resultLabel}`)}`;
    const outcome = attempt?.survives ? "" : `<p>${foundry.utils.escapeHTML(summary)}</p>`;
    await postOutcome(actor, stabilisationParagraph(roll) + outcome + survivalParagraph(attempt));
  });
}

function scheduleBleeding(combat, previous, current) {
  if (!combat.started || current.round < previous.round) return;
  const run = (combatants, round) => {
    for (const actor of new Set(combatants.map(entry => entry.actor))) {
      if (!actor?.isWildcard || !actor.statuses.has(BLEEDING)) continue;
      const owner = game.users.activeGM ?? game.users.find(user => user.active && actor.testUserPermission(user, "OWNER"));
      if (owner?.id === game.user.id) void bleed(actor, combat, round).catch(report);
    }
  };
  const advancedRound = current.round > previous.round;
  if (advancedRound && previous.round > 0) run(combat.turns, previous.round);
  const start = advancedRound ? 0 : (previous.turn ?? -1) + 1;
  if (current.turn != null && current.turn >= start) run(combat.turns.slice(start, current.turn + 1), current.round);
}

function capWounds(actor, changes, options) {
  if (!creature(actor)) return;
  const value = foundry.utils.getProperty(changes, "system.wounds.value");
  const nextMax = foundry.utils.getProperty(changes, "system.wounds.max");
  if (value === undefined && nextMax === undefined) return;
  const max = Math.max(Number(nextMax ?? actor.system.wounds.max), toughWoundLimit(actor));
  const incoming = Number(value ?? actor.system.wounds.value);
  if (!(incoming > max)) return;
  foundry.utils.setProperty(changes, "system.wounds.value", max);
  // At the cap, Foundry would discard the unchanged value before updateActor.
  if (actor.system._source.wounds.value === max) options.diff = false;
  options.betterCombatWoundOverflow ??= {};
  options.betterCombatWoundOverflow[actor.uuid] = true;
}

export function installIncapacitation() {
  const image = definition(INCAPACITATED)?.img;
  const defeated = definition(defeatedId());
  if (defeated && image) defeated.img = image;
  Hooks.on("swadeActorPrepareDerivedData", actor => {
    if (creature(actor)) actor.system.wounds.max = Math.max(actor.system.wounds.max, toughWoundLimit(actor));
  });
  wrapMethod(CONFIG.ActiveEffect.documentClass.prototype, "prepareDerivedData", function (original, ...args) {
    const result = original(...args);
    const defeated = this.statuses.has(defeatedId());
    const incapacitation = this.statuses.has(INCAPACITATED);
    const bleeding = this.statuses.has(BLEEDING);
    if (!defeated && !incapacitation && !bleeding) return result;
    const actor = this.parent;
    const incapacitated = (defeated || bleeding) && actor?.documentName === "Actor" && status(actor, INCAPACITATED)?.active;
    if (defeated && image) this.img = image;
    if (defeated && incapacitated) {
      this.showIcon = CONST.ACTIVE_EFFECT_SHOW_ICON.NEVER;
    } else if (incapacitation || defeated) {
      this.showIcon = CONST.ACTIVE_EFFECT_SHOW_ICON.ALWAYS;
      this.flags.core ??= {};
      this.flags.core.overlay = true;
    } else if (incapacitated && bleeding && this.flags.core?.overlay) {
      this.flags.core.overlay = false;
    }
    return result;
  });
  Hooks.on("modifyTokenAttribute", ({attribute, value, isDelta, isBar}, updates, actor) => {
    if (!isBar || attribute !== "wounds" || !creature(actor)) return;
    const wounds = actor.system.wounds;
    const requested = isDelta ? wounds.value + value : value;
    // Let capWounds see the requested value before Foundry's bar clamp.
    if (requested > wounds.max) updates["system.wounds.value"] = requested;
  });
  Hooks.on("preUpdateActor", capWounds);
  Hooks.on("updateActor", (actor, changes, options, userId) => {
    if (!creature(actor) || userId !== game.user.id || !actor.isOwner) return;
    if (options.betterCombatWoundOverflow?.[actor.uuid]) void incapacitate(actor)?.catch(report);
    else if (!options.revertingDamage && foundry.utils.getProperty(changes, "system.wounds.value") === 0) void expireInjuries(actor, true).catch(report);
  });
  Hooks.on("swadeIncapacitation", (actor, statuses) => {
    if (!creature(actor) || !actor.isOwner) return;
    statuses.length = 0;
    void incapacitate(actor)?.catch(report);
    return false;
  });
  async function sync(effect, userId, becameActive = false) {
    const actor = effect.parent;
    if (actor?.documentName !== "Actor" || !creature(actor) || !effect.statuses.has(INCAPACITATED)
      || effect.statuses.has(defeatedId()) || effect.flags?.[MODULE_ID]?.stunCharge || effect.flags?.[MODULE_ID]?.sleepingShot) return;
    const active = status(actor, INCAPACITATED)?.active;
    const defeat = status(actor, defeatedId());
    const handling = transitions.has(actor.uuid);
    const managesCombatants = (game.users.activeGM?.id ?? userId) === game.user.id;
    if (!active && game.user.id === userId && actor.isOwner && removableDefeat(defeat)) {
      await queue(transitions, actor, async () => {
        // Several effects can be removed in a single document update.
        if (status(actor, INCAPACITATED)?.active) return;
        const current = status(actor, defeatedId());
        if (removableDefeat(current)) await current.delete();
        if (managesCombatants) await syncCombatants(actor);
      });
      return;
    }
    if (!handling && managesCombatants) await syncCombatants(actor);
    if (game.user.id !== userId || !actor.isOwner || handling || transitions.has(actor.uuid)) return;
    if (active) await queue(transitions, actor, async () => {
      if (!status(actor, INCAPACITATED)?.active) return;
      await applyIncapacitated(actor);
      if (!becameActive) return;
      const dropped = await fallProne(actor);
      if (actor.isWildcard) await postOutcome(actor, fallParagraph(foundry.utils.escapeHTML(actor.name), dropped));
    });
  }
  Hooks.on("createActiveEffect", (effect, options, userId) => {
    if (!options.revertingDamage) void sync(effect, userId, true).catch(report);
  });
  Hooks.on("updateActiveEffect", (effect, changes, options, userId) => {
    if (!options.revertingDamage) void sync(effect, userId, changes.disabled === false).catch(report);
  });
  Hooks.on("deleteActiveEffect", (effect, options, userId) => {
    if (!options.revertingDamage) void sync(effect, userId).catch(report);
  });
  Hooks.on("canvasReady", canvas => {
    if (game.users.activeGM?.id !== game.user.id) return;
    for (const actor of new Set(canvas.tokens.placeables.map(token => token.actor))) {
      if (creature(actor) && status(actor, INCAPACITATED)?.active) {
        void queue(transitions, actor, () => applyIncapacitated(actor)).catch(report);
      }
    }
  });
  Hooks.on("combatTurnChange", scheduleBleeding);
  const nativeBleed = game.swade.effectCallbacks.get(BLEEDING);
  game.swade.effectCallbacks.set(BLEEDING, effect => effect.parent?.isWildcard ? undefined : nativeBleed?.(effect));
  installInjuryRules();
}
