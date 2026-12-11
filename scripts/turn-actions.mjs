import {t} from "./i18n.mjs";
import {MODULE_ID, report} from "./shared.mjs";

const choices = [
  {action: "one", radioId: "map-none"},
  {action: "two", radioId: "map-2"},
  {action: "three", radioId: "map-4"}
];
const text = (key, data) => t(`${MODULE_ID}.TurnActions.${key}`, data);
const setting = "mapPrompt";

export function registerTurnActions() {
  game.settings.register(MODULE_ID, setting, {
    name: `${MODULE_ID}.TurnActions.Setting`, hint: `${MODULE_ID}.TurnActions.Hint`,
    scope: "client", config: true, type: Boolean, default: true
  });
}

export function canPlanTurn(actor, user, users) {
  if (!actor?.isOwner) return false;
  if (!user.isGM || user.character?.uuid === actor.uuid) return true;
  if ((users.activeGM ?? user).id !== user.id) return false;
  return !users.some(player => player.active && !player.isGM && actor.testUserPermission(player, "OWNER"));
}

export function installTurnActions() {
  let turn;
  let prompt;
  let promptUpdate = Promise.resolve();
  const rollSelections = new WeakMap();

  function applySelection(app, root) {
    if (!(app instanceof game.swade.RollDialog) || !app.isTraitRoll) return;
    if (app.ctx.roll.options?.betterCombatFreeAttack) return;
    const actor = app.ctx.actor ?? app.ctx.item?.actor;
    const planned = actor?.uuid === turn?.actorUuid ? turn?.radioId : undefined;
    let selection = rollSelections.get(app);
    if (!planned && !selection) return;
    if (!selection) {
      selection = {original: root.querySelector('input[name="map"]:checked')?.id ?? "map-none"};
      rollSelections.set(app, selection);
    }
    if (selection.root !== root) {
      selection.listener?.abort();
      selection.root = root;
      selection.listener = new AbortController();
      root.addEventListener("change", event => {
        if (!selection.applying && event.target.name === "map" && event.target.checked) selection.manual = event.target.id;
      }, {signal: selection.listener.signal});
    }
    const radioId = selection.manual ?? planned ?? selection.original;
    const radio = root.querySelector(`input[name="map"]#${radioId}`);
    if (!radio || radio.checked) return;
    selection.applying = true;
    try {
      radio.checked = true;
      radio.dispatchEvent(new Event("change", {bubbles: true}));
    } finally { selection.applying = false; }
  }

  function refreshRolls() {
    for (const app of foundry.applications.instances.values()) {
      if (app.rendered) applySelection(app, app.element);
    }
  }

  function syncPrompt() {
    // Foundry serializes operations per window. A new window can finish opening
    // before the previous one finishes closing unless both share this queue.
    promptUpdate = promptUpdate.then(async () => {
      if (prompt?.turn === turn) return;
      if (prompt) await prompt.app.close({animate: false});
      const current = turn;
      if (!current || current.dismissed || !game.settings.get(MODULE_ID, setting)) return;
      const app = new foundry.applications.api.DialogV2({
        classes: ["better-combat-turn-actions"],
        window: {title: text("Title")},
        position: {width: 380},
        content: "<p>" + foundry.utils.escapeHTML(text("Question", {name: current.name})) + "</p>",
        buttons: choices.map(({action}) => ({action, label: text(action)})),
        submit(action) {
          if (turn !== current) return;
          current.radioId = choices.find(choice => choice.action === action)?.radioId;
          refreshRolls();
        }
      });
      prompt = {app, turn: current};
      app.addEventListener("close", () => {
        current.dismissed = true;
        if (prompt?.app === app) prompt = undefined;
      }, {once: true});
      try { await app.render({force: true}); }
      catch (error) {
        if (prompt?.app === app) prompt = undefined;
        throw error;
      }
    }).catch(report);
    return promptUpdate;
  }

  function setTurn(next) {
    if (!turn && !next) return;
    const hadPenalty = turn?.radioId;
    turn = next;
    if (hadPenalty) refreshRolls();
    return syncPrompt();
  }

  function updateTurn(combat, changes, options) {
    const {actor, id, name} = combat.combatant ?? {};
    if (!combat.isActive || !combat.started || combat.system?.awaitingNextRound || !id) {
      if (turn?.combatId === combat.id) return setTurn();
      return;
    }
    if (changes.active && turn && turn.combatId !== combat.id && !("turn" in changes || "round" in changes)) return setTurn();
    if (options?.turnEvents === false || !("turn" in changes || "round" in changes)) return;
    const key = `${combat.round}:${id}`;
    if (turn?.combatId === combat.id && turn.key === key) return;
    return setTurn(canPlanTurn(actor, game.user, game.users) ? {combatId: combat.id, key, actorUuid: actor.uuid, name} : undefined);
  }

  Hooks.on("updateCombat", updateTurn);
  Hooks.on("combatTurnChange", (combat, _previous, current) => {
    if (current.round === combat.round && current.combatantId === combat.combatant?.id) return updateTurn(combat, {turn: combat.turn});
  });
  Hooks.on("deleteCombat", combat => { if (turn?.combatId === combat.id) return setTurn(); });
  Hooks.on("canvasTearDown", () => setTurn());
  Hooks.on("renderApplicationV2", applySelection);
}
