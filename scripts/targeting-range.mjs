import {t as sbsI18n} from "./i18n.mjs";
const ATTRIBUTES = {
  agi: "agility", agility: "agility", sma: "smarts", sm: "smarts", smarts: "smarts",
  spi: "spirit", spirit: "spirit", str: "strength", strength: "strength", vig: "vigor", vigor: "vigor"
};

// Range formulas are deterministic. Dice, functions and executable expressions are excluded.
export function rangeNumber(text, values = {}) {
  const input = String(text).trim().replace(/[×]/g, "*")
    .replace(/\bx(?=\s*(?:\d|@|\())/gi, "*").replace(/(\d|\))\s*x\s*(?=\d|@|\()/gi, "$1*");
  const tokens = input.match(/@?[a-z_][\w.]*|(?:\d+(?:\.\d+)?|\.\d+)|[()+*/-]|\S/gi) ?? [];
  if (!tokens.length || tokens.length > 64) return null;
  let cursor = 0;
  function primary(depth) {
    if (depth > 12) throw new Error(sbsI18n("swade-better-combat.UI.Rangeexpressiontoodeep_587ea9697d"));
    const token = tokens[cursor++];
    if (token === "+") return primary(depth + 1);
    if (token === "-") return -primary(depth + 1);
    if (token === "(") {
      const result = sum(depth + 1);
      if (tokens[cursor++] !== ")") throw new Error(sbsI18n("swade-better-combat.UI.Invalidrange_37ef0f0cb3"));
      return result;
    }
    if (/^(?:\d+(?:\.\d+)?|\.\d+)$/.test(token ?? "")) return Number(token);
    const path = token?.replace(/^@/, "");
    const key = path?.toLowerCase();
    const value = values[key] ?? values.systemValue?.(path);
    if (!Number.isFinite(value)) throw new Error(sbsI18n("swade-better-combat.UI.Unknownrangevalue_4c867e4f5c"));
    return value;
  }
  function product(depth) {
    let value = primary(depth);
    while (["*", "/"].includes(tokens[cursor])) {
      const operation = tokens[cursor++];
      const operand = primary(depth);
      value = operation === "*" ? value * operand : value / operand;
    }
    return value;
  }
  function sum(depth) {
    let value = product(depth);
    while (["+", "-"].includes(tokens[cursor])) {
      const operation = tokens[cursor++];
      const operand = product(depth);
      value += operation === "+" ? operand : -operand;
    }
    return value;
  }
  try {
    const result = sum(0);
    return cursor === tokens.length && Number.isFinite(result) && result > 0 ? result : null;
  } catch { return null; }
}

export function rangeValues(actor, labels = {}) {
  const values = {};
  function numericData(data, prefix = "", depth = 0) {
    if (!data || typeof data !== "object" || depth > 4) return;
    for (const [key, value] of Object.entries(data)) {
      const path = prefix + key;
      if (Number.isFinite(value)) values[path.toLowerCase()] = value;
      else if (typeof value === "string" && /^\d+(?:\.\d+)?$/.test(value)) values[path.toLowerCase()] = Number(value);
      else if (value && typeof value === "object") numericData(value, path + ".", depth + 1);
    }
  }
  const rollData = actor?.getRollData?.(false);
  numericData(rollData);
  values.systemValue = path => {
    if (!path?.startsWith("system.") || !rollData) return undefined;
    const value = foundry.utils.getProperty(rollData, path);
    if (typeof value === "boolean") return Number(value);
    if (typeof value === "string" && /^[+-]?(?:\d+(?:\.\d+)?|\.\d+)$/.test(value.trim())) return Number(value);
    return value;
  };
  for (const [alias, attribute] of Object.entries(ATTRIBUTES)) {
    const die = actor?.system?.attributes?.[attribute]?.die;
    if (die) {
      const value = Math.min(die.sides, 12) + (Number(die.modifier) || 0) + Math.max(0, (die.sides - 12) / 2);
      values[alias] = values["attribute." + attribute] = value;
    }
  }
  for (const [attribute, label] of Object.entries(labels)) {
    if (values[attribute] && /^[a-z_][\w.]*$/i.test(label)) values[label.toLowerCase()] = values[attribute];
  }
  return values;
}

export function parseTargetRange(text, values = {}) {
  const clean = String(text ?? "").trim().replace(/[″"]/g, "").replace(/\s*(?:inches|inch|in\.)\s*$/i, "").trim();
  if (!clean) return null;
  // Slash-separated ascending numbers are the familiar short/medium/long range notation.
  const parts = clean.split("/");
  if (parts.length >= 2 && parts.length <= 4) {
    const increments = parts.map(part => rangeNumber(part, values));
    if (increments.every((value, index) => value !== null && (!index || value >= increments[index - 1]))) return increments;
  }
  const value = rangeNumber(clean, values);
  return value === null ? null : [value];
}

export function parseReach(text, localized = "Reach") {
  const value = String(text ?? "").trim().replace(/[″"]$/, "").trim().toLowerCase();
  for (const label of new Set(["reach", String(localized).trim().toLowerCase()])) {
    if (!label || !value.startsWith(label)) continue;
    const suffix = value.slice(label.length).trim();
    if (!suffix) return 1;
    const bonus = /^\+\s*(\d+)$/.exec(suffix);
    if (bonus && Number.isSafeInteger(1 + Number(bonus[1]))) return 1 + Number(bonus[1]);
  }
  return null;
}

function occupiedCenters(token, position, grid, cache) {
  let positions = cache?.get(token);
  if (positions?.has(position)) return positions.get(position);
  const centers = token.getOccupiedGridSpaceOffsets(position).map(offset => grid.getCenterPoint(offset));
  if (cache) {
    if (!positions) cache.set(token, positions = new Map());
    positions.set(position, centers);
  }
  return centers;
}

const currentPosition = Object.freeze({});

export function attackPosition(token) {
  return globalThis.game?.modules?.get("swade-better-vehicles")?.api?.boardedVehicle?.(token) ?? token;
}

export function attackDistance(source, target) {
  const origin = attackPosition(source), destination = attackPosition(target);
  if (!origin || !destination || (origin.parent && destination.parent && origin.parent !== destination.parent)) return Infinity;
  const scene = origin.parent ?? destination.parent;
  return scene?.grid.measurePath([origin.getCenterPoint(), destination.getCenterPoint()], {})?.distance ?? Infinity;
}

export function reachDistance(source, target, from = currentPosition, to = currentPosition, cache) {
  if (from === currentPosition) source = attackPosition(source);
  if (to === currentPosition) target = attackPosition(target);
  const grid = source.parent?.grid;
  if (!grid || source.parent !== target.parent) return Infinity;
  const unit = grid.distance || 1;
  if ((from.level ?? source.level) !== (to.level ?? target.level)) return Infinity;
  if (grid.isGridless) {
    const a = source.getSize(from), b = target.getSize(to);
    const ax = from.x ?? source.x, ay = from.y ?? source.y, bx = to.x ?? target.x, by = to.y ?? target.y;
    const x = Math.max(0, ax - bx - b.width, bx - ax - a.width);
    const y = Math.max(0, ay - by - b.height, by - ay - a.height);
    const z = Math.abs((from.elevation ?? source.elevation ?? 0) - (to.elevation ?? target.elevation ?? 0)) / unit;
    return Math.hypot(1 + Math.hypot(x, y) / grid.size, z);
  }
  const starts = occupiedCenters(source, from, grid, cache);
  const ends = occupiedCenters(target, to, grid, cache);
  let closest = Infinity;
  for (const a of starts) for (const b of ends) {
    closest = Math.min(closest, grid.measurePath([a, b]).distance / unit);
    if (closest === 0) return 0;
  }
  return Number.isFinite(closest) ? closest : grid.measurePath([source.getCenterPoint(from), target.getCenterPoint(to)]).distance / unit;
}

export function rangeBand(distance, increments) {
  if (!Number.isFinite(distance) || !increments?.length) return "";
  const index = increments.findIndex(value => distance <= value);
  return index === 0 ? "short" : index === 1 && increments.length > 2 ? "medium" : "long";
}
