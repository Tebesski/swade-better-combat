export const damageBands = ["short", "medium", "long", "extreme"];
export const shotgunDefaults = {short: "3d6", medium: "2d6", long: "1d6"};

export function damageRangeBand(distance, ranges) {
  if (!Number.isFinite(distance) || !ranges || ranges.length < 3) return undefined;
  if (distance <= ranges[0]) return "short";
  if (distance <= ranges[1]) return "medium";
  return distance <= ranges[2] ? "long" : "extreme";
}

export function measuredRangeBand(source, target, ranges) {
  if (!source?.parent || source.parent !== target?.parent || !ranges?.length) return undefined;
  const distance = source.parent.grid.measurePath([source.getCenterPoint(), target.getCenterPoint()]).distance;
  return damageRangeBand(distance, ranges);
}

export function supplyDamageOverride(data) {
  if (data.damageByRange !== true) return String(data.damageOverride ?? "").trim() || undefined;
  const entries = damageBands.map(band => [band, String(data.rangeDamage?.[band] ?? "").trim()]).filter(([, formula]) => formula);
  return entries.length ? Object.fromEntries(entries) : undefined;
}

export function validDamageFormula(formula) {
  return !formula || Roll.validate(formula.replace(/@\w[\w.]*/g, "1"));
}

export function rangedDamageFormula(base, {band, shotgun, ammunition, damageDieSteps} = {}) {
  const ammoFormula = typeof ammunition === "string" ? ammunition : ammunition?.[band];
  const formula = ammoFormula || shotgun?.[band === "extreme" ? "long" : band] || base;
  if (!damageDieSteps) return formula;
  const dice = [4, 6, 8, 10, 12];
  return formula.replace(/(?<![\w.@])(\d*)d(4|6|8|10|12)(?!\d)/i, (_, count, faces) => {
    const index = Math.max(0, Math.min(dice.length - 1, dice.indexOf(Number(faces)) + damageDieSteps));
    return `${count}d${dice[index]}`;
  });
}
