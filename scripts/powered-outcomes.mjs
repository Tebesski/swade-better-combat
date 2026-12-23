import {MODULE_ID, report} from "./shared.mjs";
import {poweredOutcomeMatches, rollBehaviors} from "./powered-actions.mjs";
import {STUN_CHARGE_MACRO} from "./stun-charge-rules.mjs";
import {ammoBehaviorRules} from "./ammunition-behaviors.mjs";
import {sleepingShotMacroUuid} from "./sleeping-shot.mjs";

const macroQuery = MODULE_ID + ".poweredMacro";
const powersId = "swade-better-templates";
const fired = new Set();
const escape = value => foundry.utils.escapeHTML(String(value ?? ""));
function actorToken(actor) {
  if (actor?.token) return actor.token;
  const tokens = actor?.getActiveTokens?.(false, true) ?? [];
  return tokens.find(token => token.object?.controlled) ?? tokens[0];
}
const resolve = uuid => uuid && foundry.utils.fromUuidSync(uuid);
const effectsAPI = () => game.modules.get("swade-better-effects")?.api;

function visibleAudience(message, source, target) {
  if (source?.hidden || target?.hidden || message?.blind) return game.users.filter(user => user.isGM).map(user => user.id);
  return message?.whisper ?? [];
}

function speaker(actor, source) {
  return ChatMessage.getSpeaker({actor, token: source, scene: source?.parent});
}

function output(data) {
  return ChatMessage.create(data, {messageMode: data.whisper?.length ? "gm" : "public"});
}

function reserve(id) {
  if (fired.has(id)) return false;
  fired.add(id);
  if (fired.size > 800) fired.delete(fired.values().next().value);
  return true;
}

function powerData(message, damage = false) {
  const key = damage ? "damage" : "attack";
  return damage ? message.flags?.[MODULE_ID]?.damage ?? message.significantRoll?.terms?.[0]?.options?.[MODULE_ID]?.damage
    ?? (!message.inlineDamageTargetUuid && message.getFlag?.(MODULE_ID, key))
    : message.getFlag?.(MODULE_ID, key);
}

async function invokeMacro(uuid, {item, source, target, message, result, id, toggleActive, ammunition}, author) {
  if (uuid === STUN_CHARGE_MACRO) {
    if (game.user.isGM && target) return game.modules.get(MODULE_ID)?.api?.runStunChargeMacro?.({token: target, id});
    return;
  }
  if (uuid === sleepingShotMacroUuid && game.user.isGM) author = game.user;
  if (!author?.isSelf) {
    if (game.user.isGM && author?.active) return author.query(macroQuery, {itemUuid: item.uuid, targetUuid: target?.uuid,
      sourceUuid: source?.uuid, macroUuid: uuid, messageId: message?.id, result, ammunition: !!ammunition});
    return;
  }
  const macro = await foundry.utils.fromUuid(uuid);
  if (macro?.documentName !== "Macro" || !macro.canExecute) return;
  return macro.execute({actor: item.actor, item, token: source?.object ?? null, sourceToken: source,
    targetActor: target?.actor, targetToken: target, message, result, ...(ammunition && {ammunition}),
    ...(toggleActive === undefined ? {} : {toggleActive})});
}

async function applyEffect(document, actor, item) {
  if (!actor?.isOwner) return;
  if (document.type === "swade-better-effects.effect" && effectsAPI()?.applyEffectTemplate)
    return effectsAPI().applyEffectTemplate(document, actor);
  const sources = document.documentName === "ActiveEffect" ? [document] : [...document.effects ?? []];
  const effects = sources.map(effect => {
    const {_id, _stats, folder, sort, ...data} = effect.toObject();
    return {...data, disabled: false, transfer: false, origin: item.uuid, start: CONFIG.ActiveEffect.documentClass.getEffectStart(),
      duration: {...data.duration, expired: false}};
  });
  if (effects.length) await actor.createEmbeddedDocuments("ActiveEffect", effects);
}

async function postPower(power, item, source, whisper) {
  const actor = item.actor;
  const description = await foundry.applications.ux.TextEditor.implementation.enrichHTML(power.system.description ?? "",
    {relativeTo: power, secrets: false});
  const templates = game.modules.get(powersId)?.api;
  const placement = templates?.placeTemplate && templates.readCastAutomation?.(power)?.shapes?.length
    ? '<button type="button" data-bc-place-power>Place template</button>' : "";
  const content = '<article class="better-combat-activated-power"><p><strong>' + power.toAnchor().outerHTML + "</strong></p>"
    + description + placement + "</article>";
  return output({content, speaker: speaker(actor, source), whisper,
    flags: {[MODULE_ID]: {activatedPower: {itemUuid: power.uuid, gearUuid: item.uuid, actorUuid: actor.uuid, tokenUuid: source?.uuid}}}});
}

async function requestRoll(behavior, actor, token, name, whisper) {
  if (!actor || !behavior.trait?.trim()) return;
  const trait = behavior.trait.trim(), tn = Number(behavior.tn) || 4;
  const effects = effectsAPI();
  if (effects?.postApplicationRequest && effects.buildRollRequest)
    return effects.postApplicationRequest(effects.buildRollRequest({trait, tn}), {actor, token, name, whisper});
  return output({speaker: {alias: name}, whisper,
    content: "<p>" + escape(actor.name) + ' · <button type="button" data-bc-roll-request>' + escape(trait) + " · TN " + tn + "</button></p>",
    flags: {[MODULE_ID]: {poweredRequest: {actorUuid: actor.uuid, trait, tn}}}});
}

export async function runPoweredBehaviors(rules, event) {
  const {item, target, result, message, id} = event;
  if (!item?.actor) return;
  const source = event.source ?? actorToken(item.actor);
  const author = event.author ?? message?.author ?? game.user;
  const whisper = visibleAudience(message, source, target);
  const notes = [];
  for (const rule of rules ?? []) {
    if (rule.trigger === "successful-attack" && event.success === false) continue;
    for (const behavior of rule.behaviors ?? []) {
      if (rollBehaviors.has(behavior.type) || !poweredOutcomeMatches(behavior, result)) continue;
      const usesSource = behavior.recipient === "source" || !behavior.recipient && ["hit", "damage-taken"].includes(rule.trigger);
      const recipient = usesSource ? item.actor : target?.actor ?? item.actor;
      const recipientToken = usesSource ? source : target ?? source;
      const targetKey = ["power", "chat", "note"].includes(behavior.type) ? null : recipientToken?.uuid;
      if (id && !reserve(JSON.stringify([id, item.uuid, targetKey, rule.id, behavior.id]))) continue;
      try {
        if (behavior.type === "note" && behavior.value) notes.push({name: rule.name, text: behavior.value});
        if (behavior.type === "chat" && behavior.value) await output({speaker: speaker(item.actor, source), whisper,
          content: "<p>" + escape(behavior.value).replace(/\r?\n/g, "<br>") + "</p>"});
        if (behavior.type === "request") await requestRoll(behavior, recipient, recipientToken, rule.name, whisper);
        if (behavior.type === "macro" && behavior.uuid) await invokeMacro(behavior.uuid, {...event, source}, author);
        if (behavior.type === "dice" && behavior.value) {
          const roll = await new Roll(behavior.value, item.actor.getRollData()).evaluate();
          await roll.toMessage({speaker: speaker(item.actor, source), flavor: escape(rule.name), whisper},
            {messageMode: whisper.length ? "gm" : game.settings.get("core", "messageMode")});
        }
        if (["effect", "power"].includes(behavior.type) && behavior.uuid) {
          const document = await foundry.utils.fromUuid(behavior.uuid);
          if (!document?.testUserPermission(author, "LIMITED")) continue;
          if (behavior.type === "effect") await applyEffect(document, recipient, item);
          else if (document.type === "power") await postPower(document, item, source, whisper);
        }
      } catch (error) { report(error); }
    }
  }
  if (!notes.length) return;
  const original = message?.id && game.messages.get(message.id);
  if (original?.isOwner && (!whisper.length || original.whisper.length && original.whisper.every(user => whisper.includes(user)))) {
    const saved = original.getFlag(MODULE_ID, "poweredNotes") ?? [];
    await original.setFlag(MODULE_ID, "poweredNotes", [...saved, ...notes]);
  } else await output({speaker: speaker(item.actor, source), whisper,
    content: notes.map(note => "<p><strong>" + escape(note.name) + "</strong> · " + escape(note.text) + "</p>").join("")});
}

export async function poweredAfterDamage(message, token, result) {
  if (!game.user.isGM || !(result.shaken || result.wounds > 0)) return;
  const data = powerData(message, true);
  const ammunition = data?.profiles?.find(profile => profile.kind === "ammo" && profile.ammoBehaviors);
  const ammoRules = ammoBehaviorRules(ammunition, result);
  if (!data?.powerRules?.length && !ammoRules.length) return;
  const item = resolve(data.itemUuid);
  const source = resolve(data.sourceTokenUuid) ?? game.scenes?.get(message.speaker?.scene)?.tokens.get(message.speaker?.token);
  const event = {item, target: token.document ?? token, source, message, result,
    id: result.id ?? message.inlineDamageResultId ?? message.id};
  await runPoweredBehaviors(data.powerRules, event);
  await runPoweredBehaviors(ammoRules, {...event, ammunition});
}

export async function ammunitionOnUse(data, message, item = resolve(data.itemUuid)) {
  if (!data.ammoUsed) return;
  const ammunition = data.profiles?.find(profile => profile.kind === "ammo" && profile.ammoBehaviors);
  const [rule] = ammoBehaviorRules(ammunition);
  if (!rule) return;
  const targets = (data.targets ?? []).map(target => resolve(target.uuid)).filter(Boolean);
  const event = {item, message, ammunition, source: resolve(data.sourceTokenUuid), id: data.id ?? message.id};
  for (const behavior of rule.behaviors) {
    const recipients = behavior.type === "macro" ? [targets[0]] : targets;
    for (const target of recipients) await runPoweredBehaviors([{...rule, behaviors: [behavior]}], {...event, target});
  }
}

export function installPoweredOutcomes() {
  CONFIG.queries[macroQuery] = async (data, {user}) => {
    if (!user.isGM) return;
    const item = await foundry.utils.fromUuid(data.itemUuid);
    if (!item?.actor?.isOwner) return;
    const message = game.messages.get(data.messageId);
    let ammunition;
    if (data.ammunition) {
      if (message?.author?.id !== game.user.id) return;
      // Inline damage resolves from a temporary damage message backed by the original attack card.
      const snapshot = (data.result && powerData(message, true)) || powerData(message);
      if (snapshot?.itemUuid !== item.uuid) return;
      ammunition = snapshot.profiles?.find(profile => profile.kind === "ammo" && profile.ammoBehaviors?.macro?.uuid === data.macroUuid);
      if (!ammoBehaviorRules(ammunition, data.result).some(rule => rule.behaviors.some(behavior => behavior.type === "macro"))) return;
    } else if (!item.getFlag(MODULE_ID, "equipment")?.poweredActions?.some(rule =>
      rule.behaviors?.some(behavior => behavior.type === "macro" && behavior.uuid === data.macroUuid))) return;
    return invokeMacro(data.macroUuid, {item, source: resolve(data.sourceUuid), target: resolve(data.targetUuid),
      message, result: data.result, ammunition}, game.user);
  };
  Hooks.on("createChatMessage", message => {
    const gm = game.users.activeGM;
    const owner = gm && (!message.whisper.length || message.whisper.includes(gm.id)) ? gm : message.author;
    if (owner?.id !== game.user.id || !message.isContentVisible) return;
    const data = powerData(message);
    if (!data?.powerRules?.length && !(data?.ammoUsed && data.profiles?.some(profile => profile.ammoBehaviors))) return;
    const item = resolve(data.itemUuid);
    void (async () => {
      if (data.powerRules?.length) {
        const rules = data.powerRules.filter(rule => rule.trigger !== "successful-attack" || data.powerPaidOnHit);
        const targets = (data.targets ?? []).map(target => resolve(target.uuid)).filter(Boolean);
        for (const target of targets.length ? targets : [null])
          await runPoweredBehaviors(rules, {item, source: resolve(data.sourceTokenUuid), target, message, id: data.id ?? message.id});
      }
      await ammunitionOnUse(data, message, item);
    })().catch(report);
  });
  Hooks.on("renderChatMessageHTML", (message, html) => {
    if (!message.isContentVisible) return;
    const notes = message.getFlag(MODULE_ID, "poweredNotes");
    if (notes?.length && !html.querySelector(".better-combat-powered-notes")) {
      const section = document.createElement("div");
      section.className = "better-combat-powered-notes";
      for (const note of notes) {
        const row = document.createElement("p");
        row.textContent = note.name + " · " + note.text;
        section.append(row);
      }
      (html.querySelector(".message-content") ?? html).append(section);
    }
    const activation = message.getFlag(MODULE_ID, "activatedPower");
    const place = html.querySelector("[data-bc-place-power]");
    if (activation && place) {
      const actor = resolve(activation.actorUuid);
      const templates = game.modules.get(powersId)?.api;
      if (!actor?.isOwner || !templates?.placeTemplate) place.remove();
      else place.addEventListener("click", () => {
        const source = activation.tokenUuid ? resolve(activation.tokenUuid) : actorToken(actor);
        void Promise.resolve().then(() => templates.placeTemplate(activation.itemUuid, null, {source, chatMessageId: message.id})).catch(report);
      });
    }
    const request = message.getFlag(MODULE_ID, "poweredRequest");
    const roll = html.querySelector("[data-bc-roll-request]");
    if (request && roll) {
      const actor = resolve(request.actorUuid);
      if (!actor?.isOwner) roll.remove();
      else roll.addEventListener("click", () => {
        const key = request.trait.toLowerCase();
        const attribute = Object.entries(CONFIG.SWADE.attributes).find(([id, data]) => [id, game.i18n.localize(data.long).toLowerCase()].includes(key));
        const skill = actor.itemTypes.skill?.find(item => [item.name.toLowerCase(), item.system.swid].includes(key));
        const options = {targetNumber: request.tn};
        void (attribute ? actor.rollAttribute(attribute[0], options) : actor.rollSkill(skill?.id, options)).catch(report);
      });
    }
  });
}
