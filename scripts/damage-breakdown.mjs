import {MODULE_ID} from "./shared.mjs";

export function damageBreakdown(roll, doc = document) {
  const parts = (roll?.dice ?? []).map(die => die.getTooltipData?.()).filter(part => part?.rolls?.length);
  const breakdown = doc.createElement("div");
  breakdown.className = "better-combat-dice-breakdown";
  if (!parts.length) {
    breakdown.textContent = game.i18n.localize(`${MODULE_ID}.Damage.NoDice`);
    return breakdown;
  }

  const totals = doc.createElement("div");
  totals.className = "better-combat-dice-totals";
  for (const {formula, flavor, rolls, total} of parts) {
    const dice = doc.createElement("div");
    dice.className = "better-combat-dice-set";
    dice.setAttribute("role", "group");
    dice.setAttribute("aria-label", flavor ? `${formula} · ${flavor}` : formula);
    for (const {classes, result} of rolls) {
      const face = doc.createElement("span");
      face.className = `better-combat-die ${classes}`;
      face.textContent = result;
      dice.append(face);
    }

    const row = doc.createElement("div");
    const label = doc.createElement("span");
    const expression = doc.createElement("strong");
    expression.textContent = formula;
    label.append(expression);
    if (flavor) {
      const name = doc.createElement("span");
      name.className = "better-combat-dice-flavor";
      name.textContent = flavor;
      label.append(name);
    }
    const value = doc.createElement("strong");
    value.textContent = total;
    row.append(label, dice, value);
    totals.append(row);
  }
  breakdown.append(totals);
  return breakdown;
}
