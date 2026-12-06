import {attackDamageOptions, attackHitEvaluator, attackSource} from "./attacks.mjs";
import {waitForHitArmor} from "./armor-charges.mjs";
import {applyAutoDamageRoll} from "./damage.mjs";
import {MODULE_ID, calledShotFor, report} from "./shared.mjs";

const setting = "automaticAttackDamage";
const effectsId = "swade-better-effects";
const calledShotsId = "swade-better-called-shots";
const pending = new Map();
const recentAttacks = new Map();
const unsavedResults = new WeakMap();
const maxRecentAttacks = 256;
let enabled = false;

export function registerAutomaticDamage() {
  game.settings.register(MODULE_ID, setting, {
    name: "Resolve attack damage automatically",
    hint: "The active GM applies damage from confirmed hits immediately, without a Soak dialog. Damage stays on the attack card.",
    config: true, scope: "world", type: Boolean, default: false, onChange: value => { enabled = value; }
  });
}

export function automaticHits(message, attack, effects, resolve) {
  const called = calledShotFor(message);
  if (attack.touchAttack || attack.reactionOnly || called?.kind === "item") return [];
  const roll = message.significantRoll;
  if (attack.suppression) {
    const suppression = message.flags?.[MODULE_ID]?.suppression;
    const selected = new Set(suppression?.selected);
    return (suppression?.results ?? []).flatMap((row, shot) => {
      const token = selected.has(row.uuid) && row.outcome === "raise" && resolve(row.uuid);
      return token?.actor ? [{token, shot, skillShot: shot, raise: false, rollFlags: row.flags}] : [];
    });
  }
  if ((message.isCritfail ?? roll?.isCritfail) && !attack.targets?.some(row => row.accidentalHits?.length)) return [];
  const context = effects?.getRollContext?.(message);
  if (context?.request || context?.opposition || context?.response || context?.roll?.some(flag => flag === "test" || flag === "support")) return [];
  const hitsFor = attackHitEvaluator(message, attack);
  const targets = called ? [{uuid: called.tokenUuid, tn: called.targetNumber}] : attack.targets ?? [];
  return targets.flatMap(row => {
    const token = row.uuid && resolve(row.uuid);
    if (!token?.actor || !Number.isFinite(row.tn)) return [];
    const adjustment = !called && context && context.traitTargetUuid !== row.uuid && effects?.traitAdjustment
      ? effects.traitAdjustment(context, token).value - (context.traitApplied ?? 0) : 0;
    const range = context?.attackRanges?.find(range => range.uuid === row.uuid)?.flag;
    const flags = context?.roll;
    const rollFlags = range ? [...(flags ?? []).filter(flag => !/^(?:short|medium|long|extreme)-range$/.test(flag)), range] : flags;
    return hitsFor(row, adjustment)
      .map(({shot, skillShot, raise}) => ({token, shot, skillShot, raise, rollFlags, called}));
  });
}

async function automaticRoll(message, item, {token, raise, rollFlags, called}, effects) {
  const plan = attackDamageOptions(message, {item, token, raise});
  if (!plan) return;
  const effectFlags = rollFlags?.filter(flag => !/^(?:trait|skill|attribute|success|fail|critical-failure|raise-\d+)$/.test(flag)) ?? [];
  if (called) {
    const shots = game.modules.get(calledShotsId)?.api?.actorShots?.(token.actor);
    const location = shots?.locations?.find(entry => entry.id === called.id);
    if (shots && !location) return;
    const name = String(called.name ?? location?.name ?? called.id);
    effectFlags.push("called-shot", `called-shot-${called.id}`, name, ...location?.flags ?? []);
    const modifier = location?.damage;
    if (modifier) plan.options.additionalMods.push({label: `Called Shot · ${name.replace(/[\[\]]/g, "")}`, value: modifier});
  }
  const useEffects = !!effects?.applyAutomaticDamage;
  const roll = await item.rollDamage({...plan.options, suppressChat: true, betterCombatAutoDamage: true,
    ...(useEffects && {sbeInlineTargetUuid: token.uuid}),
    effectFlags,
    ...(called && {[calledShotsId]: {...called, raisedAttack: false}})});
  if (!Number.isFinite(roll?.total)) return;
  const id = foundry.utils.randomID();
  const damage = roll.terms[0]?.options?.[MODULE_ID]?.damage ?? {};
  const context = roll.options[effectsId];
  if (context) {
    context.betterCombatAttackId = damage.attackId;
    context.betterCombatStunCharge = !!damage.stunCharge;
    context.targetUuids = [token.uuid];
    context.hitLocation = called?.id ?? "torso";
    if (called) context.calledShotId = called.id;
  }
  const flags = {[MODULE_ID]: {damage}, ...(context && {[effectsId]: {context}}),
    ...(called && {[calledShotsId]: {shot: called}})};
  const inline = {id: message.id, uuid: message.uuid, documentName: "ChatMessage", author: message.author,
    speaker: message.speaker, whisper: message.whisper, blind: message.blind, significantRoll: roll, rolls: [roll],
    inlineDamageTargetUuid: token.uuid, inlineDamageResultId: id, flags,
    getFlag(scope, key) {
      if (scope === MODULE_ID && key === "adjustment") return 0;
      if (scope === "swade" && key === "targets") return [{uuid: token.uuid, name: token.name}];
      return foundry.utils.getProperty(flags[scope] ?? {}, key) ?? message.getFlag(scope, key);
    },
    updateSource(changes) {
      for (const [path, value] of Object.entries(changes)) foundry.utils.setProperty(inline, path, value);
    }};
  await effects?.snapshotDamageFormulas?.(inline);
  return {inline, id, roll, context};
}

function hitKey(attack, target, shot) {
  return attack.kind === "ranged" && attack.rof > 1 && !attack.suppression ? shot : `${target}:${shot}`;
}

function recordedHits(message, attack, rows) {
  const key = attack.id ?? message.id;
  let recorded = recentAttacks.get(key);
  if (!recorded) {
    recorded = new Set();
    const roll = message.significantRoll;
    if (attack.id && (roll?.rerollMode || roll?.options?.rerollMode)) {
      // Recover results when a reroll follows a reload of the world.
      for (const other of game.messages) {
        if (other === message || other.flags?.[MODULE_ID]?.attack?.id !== attack.id) continue;
        const results = unsavedResults.get(other)?.rows ?? other.flags[MODULE_ID].automaticDamage ?? [];
        for (const row of results)
          recorded.add(hitKey(attack, row.uuid, row.skillShot ?? row.shot));
      }
    }
  }
  for (const row of rows) recorded.add(hitKey(attack, row.uuid, row.skillShot ?? row.shot));
  recentAttacks.delete(key);
  recentAttacks.set(key, recorded);
  if (recentAttacks.size > maxRecentAttacks) recentAttacks.delete(recentAttacks.keys().next().value);
  return recorded;
}

async function resolveAttack(message, attack) {
  const item = attackSource(message);
  if (!item?.isOwner) return;
  const effects = game.modules.get(effectsId)?.api;
  const hits = automaticHits(message, attack, effects, foundry.utils.fromUuidSync);
  const saved = unsavedResults.get(message);
  const rows = saved?.rows ?? [...message.flags?.[MODULE_ID]?.automaticDamage ?? []];
  const recorded = recordedHits(message, attack, rows);
  const updates = saved?.updates ?? {};
  const oldCount = rows.length;
  if (hits.length) await waitForHitArmor(message);
  for (const hit of hits) {
    const {token, shot, skillShot, raise} = hit;
    const key = hitKey(attack, token.uuid, skillShot);
    if (recorded.has(key)) continue;
    try {
      const result = await automaticRoll(message, item, hit, effects);
      if (!result) continue;
      const {inline, id, roll, context} = result;
      const applied = await applyAutoDamageRoll(inline, token);
      if (!applied) continue;
      recorded.add(key);
      rows.push({uuid: token.uuid, name: token.name, shot, skillShot, total: roll.total,
        wounds: applied.woundsAdded ?? applied.wounds, incapacitated: applied.incapacitated, shaken: applied.shaken});
      if (context && applied.state && !hit.called)
        Object.assign(updates, effects?.automaticDamageCardUpdates?.(token, {id, roll: roll.toJSON(), context,
          state: applied.state, shot, raise, undo: applied.undo}));
    } catch (error) { report(error); }
  }
  if (!saved && rows.length === oldCount) return;
  unsavedResults.set(message, {rows, updates});
  try {
    const updated = await message.update({...updates, [`flags.${MODULE_ID}.automaticDamage`]: rows});
    if (!updated) throw new Error("Foundry refused the chat update.");
    unsavedResults.delete(message);
  } catch (error) {
    console.warn(`${MODULE_ID} | Recording automatic damage`, error);
    ui.notifications.warn("Damage was applied, but its result could not be saved on the attack card.");
  }
}

function queue(message, suppressionOnly = false) {
  if (!enabled || game.users.activeGM?.id !== game.user.id || message.isContentVisible === false || message.visible === false) return;
  const attack = message.flags?.[MODULE_ID]?.attack;
  if (!attack?.kind || attack.reactionOnly || attack.touchAttack || suppressionOnly && !attack.suppression) return;
  if (attack.suppression && !message.flags?.[MODULE_ID]?.suppression?.selected?.length) return;
  if (!attack.suppression && !attack.targets?.length && !calledShotFor(message)?.tokenUuid) return;
  const key = attack.itemUuid ?? attack.id ?? message.id;
  const task = (pending.get(key) ?? Promise.resolve()).then(() => resolveAttack(message, attack)).catch(report);
  pending.set(key, task);
  void task.finally(() => { if (pending.get(key) === task) pending.delete(key); });
}

export function installAutomaticDamage() {
  enabled = game.settings.get(MODULE_ID, setting);
  Hooks.on("createChatMessage", message => queue(message));
  Hooks.on("updateChatMessage", (message, changes) => {
    const key = `flags.${MODULE_ID}.suppression.selected`;
    if (Array.isArray(changes[key] ?? foundry.utils.getProperty(changes, key))) queue(message, true);
  });
  Hooks.on("renderChatMessageHTML", (message, html) => {
    const rows = unsavedResults.get(message)?.rows ?? message.flags?.[MODULE_ID]?.automaticDamage;
    if (!rows?.length || message.isContentVisible === false || html.querySelector(".better-combat-automatic-damage")) return;
    const section = document.createElement("details");
    section.className = "better-combat-automatic-damage";
    const summary = document.createElement("summary");
    summary.textContent = "Automatic damage";
    const list = document.createElement("ul");
    for (const row of rows) {
      if (!game.user.isGM) {
        const token = foundry.utils.fromUuidSync(row.uuid);
        if (!token || token.hidden && !token.isOwner) continue;
      }
      const item = document.createElement("li");
      const wounds = row.wounds ? `${row.wounds} ${row.wounds === 1 ? "wound" : "wounds"}` : "";
      const outcome = [row.incapacitated ? "Incapacitated" : row.shaken ? "Shaken" : "", wounds].filter(Boolean).join(" + ");
      item.textContent = `${row.name} · ${row.total}${game.user.isGM ? " · " + (outcome || "No new effect") : ""}`;
      list.append(item);
    }
    if (!list.childElementCount) return;
    section.append(summary, list);
    (html.querySelector(".swade-roll-message") ?? html).append(section);
  });
}
