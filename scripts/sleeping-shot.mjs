import {MODULE_ID, report} from "./shared.mjs";

export const sleepingShotMacroId = "bcSleepingShot01";
export const sleepingShotMacroUuid = `Compendium.${MODULE_ID}.macros.Macro.${sleepingShotMacroId}`;
const requestKey = "sleepingShotRequest";
const resolveQuery = `${MODULE_ID}.resolveSleepingShot`;
const rollQuery = `${MODULE_ID}.rollSleepingShot`;
const pending = new Set();
const title = "Sleeping Shot · Vigour TN 4";
const owner = (token, user) => token?.actor?.testUserPermission(user, "OWNER") && ["character", "npc"].includes(token.actor.type);
const targetOf = card => {
  const uuid = card?.getFlag(MODULE_ID, requestKey)?.tokenUuid;
  return uuid && foundry.utils.fromUuidSync(uuid);
};

export async function runSleepingShotMacro({targetToken = game.user.targets?.first()?.document, message} = {}) {
  if (!game.user.isGM || !owner(targetToken, game.user)) return;
  const whisper = targetToken.hidden || message?.blind ? game.users.filter(user => user.isGM).map(user => user.id)
    : message?.whisper ?? [];
  const name = foundry.utils.escapeHTML(targetToken.name);
  return ChatMessage.create({speaker: {alias: "Sleeping Shot"}, whisper,
    content: `<p><strong>${name}</strong> must make a Vigour roll at TN 4 or become Incapacitated for one hour.</p>
      <button type="button" data-bc-sleeping-shot>Roll Vigour</button>`,
    flags: {[MODULE_ID]: {[requestKey]: {tokenUuid: targetToken.uuid}}}
  }, {messageMode: whisper.length ? "gm" : "public"});
}

async function rollVigour(token) {
  const roll = await token.actor.rollAttribute("vigor", {title, flavour: title, targetNumber: 4, isRerollable: false,
    effectFlags: ["sleeping-shot"], betterCombatSkipTargeting: true});
  return Number.isFinite(roll?.total) ? {total: roll.total, criticalFailure: !!roll.isCritfail} : null;
}

async function resolveRequest(messageId, user) {
  const card = game.messages.get(messageId);
  const request = card?.getFlag(MODULE_ID, requestKey);
  const token = targetOf(card);
  if (!game.user.isGM || !card?.author?.isGM || !request || request.outcome || pending.has(messageId)
    || !owner(token, user) || card.whisper.length && !user.isGM && !card.whisper.includes(user.id)) return;
  pending.add(messageId);
  try {
    if (token.actor.effects.some(effect => effect.getFlag(MODULE_ID, "sleepingShot") === messageId)) {
      await card.setFlag(MODULE_ID, `${requestKey}.outcome`, "Incapacitated for one hour");
      return;
    }
    const result = user.isSelf ? await rollVigour(token) : await user.query(rollQuery, {messageId}, {timeout: 120000});
    if (!Number.isFinite(result?.total)) return;
    const failed = result.criticalFailure || result.total < 4;
    if (failed) {
      const applied = await token.actor.createEmbeddedDocuments("ActiveEffect", [{name: "Sleeping Shot", type: "base",
        img: "icons/svg/sleep.svg", statuses: ["incapacitated"],
        duration: {value: 1, units: "hours", expiry: null}, start: CONFIG.ActiveEffect.documentClass.getEffectStart(null),
        flags: {core: {overlay: true}, [MODULE_ID]: {sleepingShot: messageId}}}]);
      if (!applied.length) throw new Error("Sleeping Shot could not apply Incapacitated.");
    }
    await card.setFlag(MODULE_ID, `${requestKey}.outcome`, failed ? "Incapacitated for one hour" : "Resisted Sleeping Shot");
  } finally { pending.delete(messageId); }
}

export function installSleepingShot() {
  CONFIG.queries[resolveQuery] = ({messageId}, {user}) => resolveRequest(messageId, user);
  CONFIG.queries[rollQuery] = ({messageId}, {user}) => {
    const card = game.messages.get(messageId);
    const token = targetOf(card);
    if (user.isGM && card?.author?.isGM && card.visible && card.isContentVisible !== false && owner(token, game.user)) return rollVigour(token);
  };
  Hooks.on("renderChatMessageHTML", (card, html) => {
    const button = html.querySelector("[data-bc-sleeping-shot]");
    if (!button) return;
    const outcome = card.getFlag(MODULE_ID, requestKey)?.outcome;
    if (outcome) {
      const result = document.createElement("p");
      result.textContent = outcome;
      button.replaceWith(result);
    } else if (!owner(targetOf(card), game.user)) button.remove();
    else button.addEventListener("click", async () => {
      button.disabled = true;
      try {
        const gm = game.users.activeGM;
        if (gm && !gm.isSelf) await gm.query(resolveQuery, {messageId: card.id}, {timeout: 125000});
        else if (game.user.isGM) await resolveRequest(card.id, game.user);
        else ui.notifications.warn("An active GM is required to resolve Sleeping Shot.");
      } catch (error) { report(error); }
      finally { button.disabled = false; }
    });
  });
}
