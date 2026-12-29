import {MODULE_ID, report, tokensFor} from "./shared.mjs";
import {attackSource, rollAdjustment} from "./attacks.mjs";
import {applyWounds} from "./incapacitation.mjs";
import {damageBreakdown} from "./damage-breakdown.mjs";
import {armorDefenseFor, spendArmorForDamage, waitForHitArmor} from "./armor-charges.mjs";
import {stunAfterDamage} from "./stun-charge.mjs";
import {poweredAfterDamage} from "./powered-outcomes.mjs";

export {applyWounds};

export function canApplyDamage(actor, context, wounds, status) {
  context.betterCombat = true;
  if (Hooks.call("swadeBetterCombatPreApplyDamage", actor, context, wounds, status) === false) return false;
  // Targeted Damage unconditionally vetoes the system hook. Better Combat's
  // resolver has already replaced that module's entry point on these cards.
  return game.modules.get("swade-targeted-damage")?.active
    || Hooks.call("swadePreCalcWounds", actor, context, wounds, status) !== false;
}

const QUERY = `${MODULE_ID}.resolveDamage`;
const APPLY = `${MODULE_ID}.applyDamage`;
const open = new Map();
const applying = new Map();
const unrecordedResults = new WeakMap();
const statusIcon = id => `<img src="systems/swade/assets/icons/status/status_${id}.svg" alt="">`;

export function calculateDamage({damage, ap = 0, toughness, armor = 0, heavyArmor = false, heavyWeapon = false,
  shaken = false, hardy = false, woundCap = false}) {
  const effectiveToughness = toughness - Math.min(Math.max(0, ap), Math.max(0, armor));
  const excess = damage - effectiveToughness;
  const blocked = heavyArmor && !heavyWeapon;
  if (excess < 0 || blocked) return {effectiveToughness, blocked, shaken: false, wounds: 0, doubleShaken: false};
  const doubleShaken = excess < 4 && shaken && !hardy;
  const wounds = doubleShaken ? 1 : Math.floor(excess / 4);
  return {effectiveToughness, blocked, shaken: true, wounds: woundCap ? Math.min(4, wounds) : wounds, doubleShaken};
}

export function damageTargets(message) {
  const saved = recordedTargets(message);
  if (saved.length) return saved;
  if (storedTargets(message)?.length || message.flags?.["swade-tools"]?.usetarget) return [];
  const scene = globalThis.canvas;
  return [...game.user.targets ?? [], ...(!game.user.targets?.size ? scene?.tokens?.controlled ?? [] : [])]
    .map(token => token.document ?? token).filter(token => token.actor);
}

function storedTargets(message) {
  const damage = message.getFlag(MODULE_ID, "damage")?.targets;
  return damage?.length ? damage : message.getFlag("swade", "targets");
}

function recordedTargets(message) {
  const saved = storedTargets(message);
  if (saved?.length) return tokensFor(message, saved);
  const tools = message.flags?.["swade-tools"];
  if (!tools?.usetarget) return [];
  const sceneId = message.speaker?.scene;
  const scene = sceneId ? game.scenes.get(sceneId) : globalThis.canvas?.scene;
  return [...new Set(String(tools.usetarget).split(","))].map(id => scene?.tokens.get(id)).filter(token => token?.actor);
}

function isDamage(message) {
  const roll = message?.significantRoll;
  return Number.isFinite(roll?.total) && (roll.options?.rollType === "damage"
    || roll instanceof CONFIG.Dice.DamageRoll || message.flags?.["swade-tools"]?.rolltype === "damage");
}

function permission(message, token, user) {
  if (!message || !token?.actor || !user) return false;
  if (token.hidden && !user.isGM && !token.testUserPermission(user, "OWNER")) return false;
  if (user.isGM) return true;
  const authored = message.author?.id === user.id;
  const canSee = !message.blind && (!message.whisper?.length || message.whisper.includes(user.id) || authored);
  if (!canSee || !authored && !token.actor.testUserPermission(user, "OWNER")) return false;
  const saved = storedTargets(message) ?? [];
  if (saved.length) return saved.some(target => target.uuid === token.uuid);
  return !message.flags?.["swade-tools"]?.usetarget || recordedTargets(message).some(target => target.uuid === token.uuid);
}

function damageResolved(message, token) {
  return message.getFlag(MODULE_ID, resolvedPath(token)) === token.uuid
    || message.getFlag(MODULE_ID, "resolved." + token.id) === token.uuid
    || unrecordedResults.get(message)?.has(token.uuid);
}

const resolvedPath = token => `resolvedByScene.${token.parent.id}.${token.id}`;

async function markResolved(message, token) {
  try {
    if (await message.setFlag(MODULE_ID, resolvedPath(token), token.uuid)) return;
  } catch (error) { console.error(MODULE_ID + " | Recording damage resolution", error); }
  if (!unrecordedResults.has(message)) unrecordedResults.set(message, new Set());
  unrecordedResults.get(message).add(token.uuid);
  ui.notifications.warn(`Damage was applied to ${token.name}, but Foundry could not record the result on the chat card.`);
}

function previewDamage(message, token, {damage, ap, heavyWeapon, soaked}) {
  const actor = token.actor;
  const defense = actor.system.stats?.toughness ?? actor.system.toughness;
  if (!defense) return null;
  const powered = armorDefenseFor(message, token);
  const result = calculateDamage({damage, ap, toughness: powered?.toughness ?? defense.total ?? defense.value,
    armor: powered?.armor ?? defense.armor, heavyArmor: powered?.heavyArmor ?? actor.hasHeavyArmor ?? actor.system.toughness?.heavyArmor,
    heavyWeapon, shaken: actor.statuses.has("shaken"), hardy: actor.getFlag("swade", "hardy"), woundCap: game.settings.get("swade", "woundCap")});
  return {...result, remaining: Math.max(0, result.wounds - soaked), canSoak: result.wounds > 0 && actor.type !== "vehicle"};
}

async function applyDamageRequest({messageId, tokenUuid, values}, {user}) {
  const message = game.messages.get(messageId);
  const token = await foundry.utils.fromUuid(tokenUuid);
  if (!game.user.isGM || !user.isGM || !isDamage(message) || !token?.actor?.isOwner
    || !Number.isFinite(values?.damage) || !Number.isFinite(values?.ap) || values.ap < 0
    || !Number.isSafeInteger(values?.soaked) || values.soaked < 0 || typeof values.heavyWeapon !== "boolean") {
    throw new Error("This damage cannot be resolved.");
  }
  return commitDamage(message, token, values);
}

export async function applyAutoDamageRoll(message, token) {
  if (!game.user.isGM || !token?.actor?.isOwner || !isDamage(message)) return false;
  const roll = message.significantRoll;
  let applied;
  try {
    return await commitDamage(message, token, {damage: roll.total, ap: roll.ap, heavyWeapon: roll.isHeavyWeapon, soaked: 0},
      result => { applied = result; });
  } catch (error) {
    if (!applied) throw error;
    report(error);
    return applied;
  }
}

async function commitDamage(message, token, values, onApplied) {
  const actor = token.actor;
  const key = actor.uuid;
  const task = (applying.get(key) ?? Promise.resolve()).catch(() => {}).then(async () => {
    if (!onApplied && damageResolved(message, token)) return false;
    await waitForHitArmor(message);
    if (onApplied) {
      const vehicle = actor.type === "vehicle" && game.modules.get("swade-better-vehicles")?.api?.takeDamage;
      if (vehicle) {
        const result = await vehicle(actor, {total: values.damage, ap: values.ap, heavyWeapon: values.heavyWeapon, message, betterCombat: true}, token);
        if (!result) return result;
        const applied = {wounds: result.wounds ?? 0, shaken: false};
        onApplied(applied);
        await poweredAfterDamage(message, token, applied);
        return applied;
      }
      const effects = game.modules.get("swade-better-effects")?.api;
      if (actor.type !== "vehicle" && effects?.applyAutomaticDamage) return effects.applyAutomaticDamage(message, token, {onApplied});
    }
    const result = previewDamage(message, token, values);
    if (!result) return false;
    const {ap, damage, heavyWeapon, soaked} = values;
    const {remaining} = result;
    const fullySoaked = soaked > 0 && remaining === 0;
    const status = remaining ? 2 : result.shaken && !fullySoaked ? 1 : 0;
    const context = {betterCombat: true, damage: {total: damage, ap}, status, wounds: {applied: result.wounds, taken: remaining, soaked},
      doubleShaken: result.doubleShaken, isHeavyWeapon: heavyWeapon, tokenUuid: token.uuid,
      flags: message.flags?.["swade-better-effects"]?.context?.roll};
    if (!canApplyDamage(actor, context, remaining, status)) return false;
    const wasShaken = actor.statuses.has("shaken");
    const injuries = remaining ? await applyWounds(actor, token, remaining, {gritty: !result.doubleShaken,
      location: message.flags?.["swade-better-called-shots"]?.shot?.id, source: message.speaker, message, automatic: !!onApplied,
      appliedDamage: damage, damageFlags: context.flags}) : {};
    const shaken = result.shaken && !fullySoaked;
    context.shakenAfterDamage = shaken;
    if (actor.type !== "vehicle" && (fullySoaked || result.shaken) && actor.statuses.has("shaken") !== shaken) {
      try {
        await actor.toggleActiveEffect("shaken", {active: shaken});
        if (actor.statuses.has("shaken") !== shaken) throw new Error(`Foundry could not update Shaken for ${token.name ?? actor.name}.`);
      } catch (error) {
        if (!remaining) throw error;
        report(error);
      }
    }
    const applied = {wounds: remaining, shaken: !wasShaken && actor.statuses.has("shaken"), ...injuries};
    context.shakenByDamage = applied.shaken;
    if (onApplied) onApplied({...applied, damage});
    else await markResolved(message, token);
    await spendArmorForDamage(message, token, applied);
    Hooks.callAll("swadeTakeDamage", actor, context, message);
    await stunAfterDamage(message, token, applied);
    await poweredAfterDamage(message, token, applied);
    return onApplied ? {...applied, damage} : true;
  });
  applying.set(key, task);
  try { return await task; }
  finally { if (applying.get(key) === task) applying.delete(key); }
}

async function resolveOne(message, token) {
  const actor = token.actor;
  await waitForHitArmor(message);
  if (damageResolved(message, token)) return;
  const roll = message.significantRoll;
  const weapon = attackSource(message);
  const variant = weapon?.system.actions?.additional?.[message.flags?.["swade-tools"]?.useaction];
  const values = {
    damage: roll.total + rollAdjustment(message),
    ap: Math.max(0, roll.ap ?? variant?.ap ?? weapon?.system.ap ?? 0),
    heavyWeapon: roll.isHeavyWeapon ?? !!(variant?.isHeavyWeapon || weapon?.system.isHeavyWeapon),
    soaked: 0
  };
  const vehicle = game.modules.get("swade-better-vehicles")?.api?.takeDamage;
  if (actor.type === "vehicle" && vehicle) {
    const result = await vehicle(actor, {total: values.damage, ap: values.ap, heavyWeapon: values.heavyWeapon, message, betterCombat: true}, token);
    if (result) {
      await markResolved(message, token);
      await poweredAfterDamage(message, token, {wounds: result.wounds ?? 0, shaken: false});
    }
    return;
  }

  const display = foundry.applications.api.DialogV2;
  const breakdown = damageBreakdown(roll).outerHTML;
  let breakdownOpen = false, attempted = false;
  while (!damageResolved(message, token)) {
    const content = `<label class="form-group"><span>Damage</span><input name="damage" type="number" value="${values.damage}" required></label>
      <label class="form-group"><span>Armor piercing</span><input name="ap" type="number" min="0" value="${values.ap}" required></label>
      <label class="better-combat-toggle"><input name="heavyWeapon" type="checkbox" ${values.heavyWeapon ? "checked" : ""}>${game.i18n.localize("SWADE.HeavyWeapon")}</label>
      <details class="better-combat-damage-breakdown" ${breakdownOpen ? "open" : ""}>
        <summary>${game.i18n.localize(MODULE_ID + ".Damage.Breakdown")}</summary>
        ${breakdown}
      </details>
      <button type="button" data-recalculate>Recalculate</button>
      <p class="hint" data-heavy-armor hidden>Heavy Armor requires a Heavy Weapon.</p>
      <div class="better-combat-damage-outcome" role="status"></div>`;
    function refresh(form) {
      const {damage, ap, heavyWeapon} = form.elements;
      let result = null;
      if (damage.validity.valid && ap.validity.valid) {
        const next = {damage: damage.valueAsNumber, ap: ap.valueAsNumber, heavyWeapon: heavyWeapon.checked};
        if (Object.entries(next).some(([key, value]) => values[key] !== value)) {
          Object.assign(values, next, {soaked: 0});
          attempted = false;
        }
        result = previewDamage(message, token, values);
      }
      form.querySelector("[data-heavy-armor]").hidden = !result?.blocked;
      form.querySelector('[data-action="apply"]').disabled = !result;
      form.querySelector('[data-action="free"]').hidden = !result?.canSoak || attempted;
      const benny = form.querySelector('[data-action="benny"]');
      benny.hidden = !result?.canSoak;
      benny.disabled = !(actor.system.bennies?.value > 0);
      const outcome = form.querySelector(".better-combat-damage-outcome");
      const text = !result ? "" : values.soaked && !result.remaining ? "All wounds soaked" : result.shaken
        ? '<span class="better-combat-shaken">' + statusIcon("shaken") + game.i18n.localize("SWADE.Shaken") + "</span>" : "No effect";
      const wounded = result?.remaining ? '<span>+</span><span class="better-combat-wounded">' + statusIcon("bleeding_out")
        + "Wounded (" + result.remaining + ")</span>" : "";
      outcome.innerHTML = text + wounded;
      return result;
    }
    const button = (action, label) => ({action, label, callback: (_event, button) => {
      breakdownOpen = button.form.querySelector(".better-combat-damage-breakdown").open;
      return refresh(button.form) ? action : false;
    }});
    const response = await display.wait({window: {title: token.name + " · Resolve damage"},
      classes: ["standard-form", "better-combat-dialog", "better-combat-ammo-window", "better-combat-native-resolver"],
      rejectClose: false, content, buttons: [button("benny", "Spend Benny to Soak"), button("free", "Free Soak"),
        {action: "cancel", label: game.i18n.localize("Cancel")}, {...button("apply", "Apply result"), default: true}],
      render: (_event, app) => {
        const form = app.element.querySelector("form");
        form.addEventListener("input", event => { if (["damage", "ap", "heavyWeapon"].includes(event.target.name)) refresh(form); });
        form.querySelector("[data-recalculate]").addEventListener("click", () => refresh(form));
        refresh(form);
      }});
    if (!response || response === "cancel") return;
    if (response === "apply") {
      const request = {messageId: message.id, tokenUuid: token.uuid, values};
      const gm = game.users.activeGM;
      if (gm && !gm.isSelf) await gm.query(APPLY, request);
      else await applyDamageRequest(request, {user: game.user});
      return;
    }
    const spend = response === "benny";
    if (spend) {
      if (!(actor.system.bennies?.value > 0)) continue;
      await actor.spendBenny();
    }
    const mods = [{label: "Soak", value: actor.system.attributes.vigor.soakBonus ?? 0}];
    if (game.settings.get("swade", "unarmoredHero") && actor.isUnarmored) mods.push({label: "Unarmored Hero", value: 2});
    if (spend && attempted && actor.getFlag("swade", "elan")) mods.push({label: "Elan", value: 2});
    const soak = await actor.rollAttribute("vigor", {title: "Soak Roll", additionalMods: mods, isRerollable: false});
    if (!soak) continue;
    attempted = true;
    if (!soak.isCritfail) values.soaked = Math.max(values.soaked, Math.floor(soak.total / 4));
  }
}

async function openRequest({messageId, tokenUuid}, {user}) {
  if (!game.user.isGM || !user.isGM) throw new Error("Only a GM can resolve damage.");
  const message = game.messages.get(messageId);
  const token = await foundry.utils.fromUuid(tokenUuid);
  if (!token?.actor?.isOwner || !isDamage(message) || !permission(message, token, user)) throw new Error("This damage request is unavailable.");
  const key = `${messageId}:${tokenUuid}`;
  if (open.has(key)) return {opened: true};
  const pending = resolveOne(message, token).catch(report).finally(() => open.delete(key));
  open.set(key, pending);
  return {opened: true};
}

export async function resolveMessageDamage(message, {tokens} = {}) {
  if (!game.user.isGM) return ui.notifications.warn("Only a GM can resolve damage.");
  const recipients = (tokens ?? damageTargets(message)).map(token => token.document ?? token)
    .filter(token => permission(message, token, game.user));
  if (!recipients.length) {
    ui.notifications.warn("No available damage target. Target or select a token to resolve an untargeted roll.");
    return;
  }
  const effects = game.modules.get("swade-better-effects")?.api;
  for (const token of recipients) {
    if (damageResolved(message, token)) continue;
    if (effects?.resolveMessageDamage && token.actor.type !== "vehicle") {
      await effects.resolveMessageDamage(message, {tokens: [token]});
      continue;
    }
    await openRequest({messageId: message.id, tokenUuid: token.uuid}, {user: game.user});
  }
}

export function installDamage() {
  CONFIG.queries[QUERY] = openRequest;
  CONFIG.queries[APPLY] = applyDamageRequest;
  const calledShot = message => message?.flags?.["swade-better-called-shots"]?.shot
    ?? message?.significantRoll?.options?.["swade-better-called-shots"];
  Hooks.on("renderChatMessageHTML", (message, html) => {
    if (!isDamage(message) || message.isContentVisible === false) return;
    html.querySelector(".wounds-calc")?.remove();
  });
  Hooks.on("getChatMessageContextOptions", (_app, entries) => {
    const messageFor = element => game.messages.get(element.dataset.messageId);
    entries.push({
      label: "SWADE.DamageApplicator.ApplyDamage.Label",
      icon: "fa-solid fa-burst",
      visible: element => {
        const message = messageFor(element);
        return isDamage(message) && message.isContentVisible !== false && calledShot(message)?.kind !== "item"
          && !element.querySelector('[data-action="target-damage"]')
          && game.user.isGM;
      },
      onClick: (_event, element) => {
        const message = messageFor(element);
        const shot = calledShot(message);
        const token = shot?.tokenUuid && foundry.utils.fromUuidSync(shot.tokenUuid);
        if (shot?.tokenUuid && !token) return ui.notifications.warn("The original target is no longer available.");
        return resolveMessageDamage(message, token ? {tokens: [token]} : undefined).catch(report);
      }
    });
  });
}
