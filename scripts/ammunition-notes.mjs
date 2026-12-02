import {MODULE_ID} from "./shared.mjs";

export function ammunitionNote(profiles, kind) {
  const field = kind === "attack" ? "attackNote" : "damageNote";
  const sources = profiles?.filter(profile => profile[field]) ?? [];
  if (!sources.length) return null;
  const notes = document.createElement("div");
  for (const profile of sources) {
    const entry = document.createElement("div");
    entry.className = "better-combat-ammo-note";
    const label = document.createElement("strong");
    label.textContent = `${profile.name} · ${kind === "attack" ? "Attack note" : "Damage note"}`;
    const body = document.createElement("div");
    body.textContent = profile[field];
    entry.append(label, body);
    notes.append(entry);
  }
  return notes;
}

export function renderAmmunitionNote(message, html) {
  if (message.isContentVisible === false || message.visible === false) return;
  const content = html.querySelector(".message-content") ?? html;
  if (content.querySelector(":scope > [data-better-combat-ammunition-note]")) return;
  const damage = message.getFlag(MODULE_ID, "damage");
  const attack = message.getFlag(MODULE_ID, "attack");
  const note = ammunitionNote((damage ?? attack)?.profiles, damage ? "damage" : "attack");
  if (note) {
    note.dataset.betterCombatAmmunitionNote = "";
    content.append(note);
  }
}
