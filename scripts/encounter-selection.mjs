import {report} from "./shared.mjs";

const selections = new WeakMap();
const listening = new WeakSet();
const selectedClass = "better-combat-selected";
const rowSelector = ".combatant[data-combatant-id]";

function stateFor(tracker) {
  let state = selections.get(tracker);
  if (!state || state.combat !== tracker.viewed) {
    state = {combat: tracker.viewed, ids: new Set(), busy: false};
    selections.set(tracker, state);
  }
  return state;
}

function selectedCombatants(state) {
  return [...state.ids].map(id => state.combat?.combatants.get(id)).filter(Boolean);
}

function refreshSelection(tracker, root) {
  const state = stateFor(tracker);
  for (const id of state.ids) {
    if (!state.combat?.combatants.has(id)) state.ids.delete(id);
  }
  for (const row of root.querySelectorAll(rowSelector)) {
    row.classList.toggle(selectedClass, state.ids.has(row.dataset.combatantId));
  }
}

function renderSelection(tracker, root) {
  if (!game.user.isGM) return;
  refreshSelection(tracker, root);
  if (listening.has(root)) return;
  listening.add(root);
  const selectionRow = event => event.shiftKey && event.button === 0
    && !event.target.closest("button, input, select, textarea, a")
    && event.target.closest(rowSelector);
  root.addEventListener("click", event => {
    const row = selectionRow(event);
    if (!row) return;
    const state = stateFor(tracker);
    const id = row.dataset.combatantId;
    if (!state.combat?.combatants.has(id)) return;
    event.preventDefault();
    event.stopImmediatePropagation();
    if (!state.ids.delete(id)) state.ids.add(id);
    refreshSelection(tracker, root);
  }, {capture: true});
  root.addEventListener("dblclick", event => {
    if (selectionRow(event)) event.stopImmediatePropagation();
  }, {capture: true});
}

async function setHold(combatants, held) {
  for (const combatant of combatants) {
    const combat = combatant.parent;
    if (!combat?.combatants.has(combatant.id) || !!combatant.roundHeld === held) continue;
    await combatant.toggleHold();
    // SWADE's Holding effect can stamp the pre-encounter round (zero).
    if (held && !combatant.roundHeld) await combatant.setRoundHeld(Math.max(1, combat.round));
  }
}

function removeCombatants(combat, combatants) {
  return combat.deleteEmbeddedDocuments("Combatant", combatants.map(combatant => combatant.id));
}

async function rerollInitiative(combat, combatants) {
  const eligible = combatants.map(combatant => combatant.group?.system.leaderCombatant ?? combatant)
    .filter(combatant => !combatant.roundHeld && !combatant.isDefeated && !combatant.turnLost);
  const ids = [...new Set(eligible.map(combatant => combatant.id))];
  if (ids.length) await combat.rollInitiative(ids);
  else ui.notifications.warn("None of the selected combatants can draw initiative.");
}

function addContextOptions(tracker, entries) {
  if (!game.user.isGM) return;
  const option = (label, icon, run, filter = () => true) => ({
    label, icon,
    visible: () => selectedCombatants(stateFor(tracker)).some(filter),
    onClick: async () => {
      const state = stateFor(tracker);
      const selected = selectedCombatants(state).filter(filter);
      if (state.busy || !game.user.isGM || !selected.length) return;
      state.busy = true;
      try { await run(state.combat, selected); }
      catch (error) { report(error); }
      finally {
        state.busy = false;
        if (tracker.element?.isConnected) refreshSelection(tracker, tracker.element);
      }
    }
  });
  entries.push(
    option("Surprise Round", "fa-solid fa-hand-back-fist", (_combat, selected) => setHold(selected, true)),
    option("Remove combatants", "fa-solid fa-user-minus", removeCombatants),
    option("Re-roll Initiative", "fa-solid fa-arrows-rotate", rerollInitiative),
    option("Unhold", "fa-solid fa-hand", (_combat, selected) => setHold(selected, false), combatant => !!combatant.roundHeld)
  );
}

export function installEncounterSelection() {
  Hooks.on("renderCombatTracker", renderSelection);
  Hooks.on("deactivateCombatTracker", tracker => {
    if (!selections.delete(tracker)) return;
    if (tracker.element) refreshSelection(tracker, tracker.element);
  });
  Hooks.on("getCombatContextOptions", addContextOptions);
}
