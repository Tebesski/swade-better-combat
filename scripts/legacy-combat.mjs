import {MODULE_ID, optionalFlag, report, wrapMethod} from "./shared.mjs";
import {attackSource, rollAdjustment} from "./attacks.mjs";
import {canRecoverShaken} from "./stun-charge.mjs";

const toolsId = "swade-tools";
const isVehicle = actor => actor?.type === "vehicle";
const isCreature = actor => ["character", "npc"].includes(actor?.type);

async function toolsRoot(module) {
  const local = new URL(`${foundry.utils.getRoute(`modules/${toolsId}`)}/`, window.location.href);
  const forge = globalThis.ForgeVTT;
  if (!forge?.usingTheForge) return local;
  const cdn = new URL(`bazaar/modules/${toolsId}/${module.version}/`, forge.ASSETS_LIBRARY_URL_PREFIX);
  const loaded = performance.getEntriesByType("resource").some(entry => entry.name.startsWith(cdn.href));
  if (loaded) return cdn;
  const [entry] = module.esmodules;
  const response = entry && await fetch(new URL(entry, local), {method: "HEAD"}).catch(() => null);
  return response?.url.startsWith(cdn.href) ? cdn : local;
}

function modsFor(instance) {
  return (instance.modifiers ?? []).map(({reason, mod}) => ({label: reason, value: mod}));
}

function nativeItemAction(actor, item, {additionalMods = []} = {}) {
  if (!actor?.isOwner || !item) return;
  const damageOnly = !item.system.actions?.trait?.trim() && item.system.damage;
  return game.swade.itemChatCardHelper.handleAction(item, actor, damageOnly ? "damage" : "formula", {additionalMods});
}

function managesRoll(message) {
  const flags = message.flags?.[toolsId];
  if (flags?.usevehicle || isVehicle(message.speakerActor)) return false;
  const kind = message.significantRoll?.options?.rollType;
  return flags?.rolltype === "damage" || !!message.flags?.[MODULE_ID]?.attack
    || (["trait", "damage"].includes(kind) && !flags?.rolltype);
}

async function retarget(message) {
  const tokens = [...game.user.targets].filter(token => token.actor);
  if (!tokens.length) return ui.notifications.warn(game.i18n.localize("SWADETOOLS.NoTarget"));
  const targets = tokens.map(({document: {uuid, name}}) => ({uuid, name}));
  const changes = {"flags.swade.targets": targets};
  const attack = message.getFlag(MODULE_ID, "attack");
  if (attack) changes[`flags.${MODULE_ID}.attack.targets`] = targets.map((target, index) => ({
    ...target, tn: attack.targets?.find(entry => entry.uuid === target.uuid)?.tn
      ?? (attack.kind === "melee" ? tokens[index].actor.system.stats?.parry?.value ?? 4 : 4)
  }));
  if (message.getFlag(MODULE_ID, "damage")) changes[`flags.${MODULE_ID}.damage.targets`] = targets;
  if (optionalFlag(message, "swade-better-effects", "context")) {
    changes["flags.swade-better-effects.context.targetUuids"] = targets.map(target => target.uuid);
  }
  await message.update(changes);
}

function restoreRollToolbar(control) {
  const {chat} = control;
  const html = control.html[0];
  const total = html?.querySelector(".message-content .dice-total");
  if (!total || html.querySelector(".better-combat-tools-toolbar")
    || chat.isContentVisible === false || (!chat.isAuthor && !game.user.isGM)) return;
  const anchor = total.closest(".swade-roll") ?? total.parentElement;
  const footer = html.querySelector(".swade-roll-message footer.roll-interaction");
  control.gmmod = rollAdjustment(chat);
  if (!footer) {
    if (!html.querySelector(".swadetools-relative")) control.addButtons();
    const toolbar = html.querySelector(".swadetools-relative");
    if (toolbar) {
      toolbar.classList.add("better-combat-tools-toolbar");
      anchor.append(toolbar);
    }
    return;
  }
  const doc = html.ownerDocument;
  const toolbar = doc.createElement("div");
  toolbar.className = "swadetools-relative better-combat-tools-toolbar";
  const buttons = doc.createElement("div");
  buttons.className = "swadetools-rollbuttonwrap";
  toolbar.append(buttons);
  anchor.append(toolbar);
  if (control.gmmod) {
    const labels = [...total.querySelectorAll(".result-list .label")];
    for (const label of labels.length ? labels : [total]) {
      const value = Number(label.textContent);
      if (Number.isFinite(value)) label.textContent = value + control.gmmod;
    }
  }

  if (game.user.isGM && !chat.isCritfail) {
    control.addEditButton();
    const legacyTarget = buttons.querySelector(".swadetools-retarget");
    legacyTarget?.remove();
    const item = attackSource(chat) ?? optionalFlag(chat, "swade-better-effects", "context")?.itemUuid;
    if (!chat.flags?.["swade-better-called-shots"]?.shot && item) {
      const target = legacyTarget ?? doc.createElement("button");
      target.type = "button";
      target.className = "swadetools-retarget swadetools-rollbutton";
      target.title = game.i18n.localize("SWADETOOLS.RetargetBtn");
      target.setAttribute("aria-label", target.title);
      target.innerHTML = '<i class="fa-solid fa-crosshairs"></i>';
      target.addEventListener("click", event => {
        event.stopPropagation();
        void retarget(chat).catch(report);
      });
      buttons.append(target);
    }
  }
  const actorBenny = footer.querySelector("button.benny-reroll:not([data-gm-benny])");
  const gmBenny = footer.querySelector("button.benny-reroll[data-gm-benny]");
  const actor = chat.speakerActor;
  const useGmBenny = actor?.type === "npc" && (!actor.bennies || game.settings.get("swade", "hardChoices"));
  const benny = useGmBenny && gmBenny ? gmBenny : actorBenny ?? gmBenny;
  const free = footer.querySelector("button.free-reroll");
  for (const [button, css, icon] of [[free, "swadetools-freereroll", '<i class="fa-solid fa-redo"></i>'],
    [benny, "swadetools-bennyrerroll", ""]]) {
    if (!button || button.disabled) continue;
    button.classList.add(css, "swadetools-rollbutton");
    button.innerHTML = icon;
    buttons.append(button);
  }
  if (!buttons.children.length) toolbar.remove();
}

export async function installLegacyCombat(nativeMacro) {
  const tools = game.modules.get(toolsId);
  if (!tools?.active) return;
  const base = await toolsRoot(tools);
  const classes = await Promise.all(["SheetControl", "SystemRoll", "ItemDialog", "RollControl", "StatusIcon", "CharUp", "CombatControl"]
    .map(name => import(new URL(`scripts/class/${name}.js`, base))));
  const [SheetControl, SystemRoll, ItemDialog, RollControl, StatusIcon, CharUp, CombatControl] = classes.map(entry => entry.default.prototype);

  // Let the system bind its own sheet controls for creature actors.
  wrapMethod(SheetControl, "rebindAll", function (original, ...args) {
    if (isVehicle(this.sheet?.actor)) return original(...args);
  });
  wrapMethod(SystemRoll, "rollAtt", function (original, attribute, ...args) {
    if (isVehicle(this.actor) || this.vehicle) return original(attribute, ...args);
    if (this.actor?.isOwner) return this.actor.rollAttribute(attribute, {additionalMods: modsFor(this)});
  });
  wrapMethod(SystemRoll, "rollSkill", function (original, id, ...args) {
    if (isVehicle(this.actor) || this.vehicle) return original(id, ...args);
    if (!this.actor?.isOwner) return;
    const skill = this.actor.items.find(entry => entry.type === "skill" && [entry.id, entry.name].includes(id));
    return this.actor.rollSkill(skill?.id ?? null, {additionalMods: modsFor(this)});
  });
  wrapMethod(SystemRoll, "rollRun", function (original, ...args) {
    if (isVehicle(this.actor) || this.vehicle) return original(...args);
    if (this.actor?.isOwner) return this.actor.rollRunningDie();
  });
  wrapMethod(SystemRoll, "rollDamage", function (original, id, ...args) {
    if (isVehicle(this.actor) || this.vehicle) return original(id, ...args);
    if (this.actor?.isOwner) return this.actor.items.get(id)?.rollDamage({additionalMods: modsFor(this)});
  });
  wrapMethod(ItemDialog, "showDialog", function (original, ...args) {
    if (isVehicle(this.actor) || this.vehicle) return original(...args);
    if (["weapon", "power"].includes(this.item?.type)) return nativeItemAction(this.actor, this.item);
    return original(...args);
  });
  wrapMethod(RollControl, "doActions", function (original, ...args) {
    return managesRoll(this.chat) ? restoreRollToolbar(this) : original(...args);
  });
  wrapMethod(StatusIcon, "markDefeated", function (original, ...args) {
    if (!isCreature(this.getActor())) return original(...args);
  });
  wrapMethod(CombatControl, "unshaken", function (original, combatant, ...args) {
    if (canRecoverShaken(combatant?.actor, {notify: true})) return original(combatant, ...args);
  });
  wrapMethod(CharUp, "wildOrExtra", function (original, ...args) {
    if (!isCreature(this.actor)) return original(...args);
    const key = "system.wounds.max";
    const saved = this.updates[key];
    const result = original(...args);
    if (saved === undefined) delete this.updates[key];
    else this.updates[key] = saved;
    return result;
  });
  wrapMethod(game.swade, "swadetoolsAttack", (original, actor, item, ...args) =>
    isVehicle(actor) || !["weapon", "power"].includes(item?.type) ? original(actor, item, ...args) : nativeItemAction(actor, item));
  wrapMethod(game.swade, "rollItemMacro", (original, ...args) => {
    const actor = ChatMessage.getSpeakerActor(ChatMessage.getSpeaker());
    return isVehicle(actor) ? original(...args) : nativeMacro(...args);
  });

  // The chat log can render its first batch before the Tools adapters finish loading.
  for (const card of ui.chat.element?.querySelectorAll(".chat-message[data-message-id]") ?? []) {
    const message = game.messages.get(card.dataset.messageId);
    if (!message || !managesRoll(message) || card.querySelector(".better-combat-tools-toolbar")) continue;
    if (card.querySelector(".swadetools-relative") && card.querySelector(".swade-roll-message")) {
      void ui.chat.updateMessage(message).catch(report);
    } else {
      restoreRollToolbar(new RollControl.constructor(message, $(card), message.author));
    }
  }
}
