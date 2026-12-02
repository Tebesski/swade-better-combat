import {STUN_CHARGE_MACRO, usesStunCharge} from "./stun-charge-rules.mjs";

const common = {chat: "Send Chat Message", note: "Note", macro: "Execute Macro", effect: "Apply Effect",
  request: "Request Roll", power: "Activate Power"};
export const behaviorTypes = {
  attack: {flags: "Add Flags", attack: "Modify Attack", range: "Modify Range", ...common},
  damage: {flags: "Add Flags", damage: "Modify Damage", ap: "Add AP", heavy: "Add Heavy Weapon", ...common},
  action: common, hit: common, "damage-taken": common
};
export const rollBehaviors = new Set(["flags", "attack", "range", "damage", "ap", "heavy"]);

export function automaticPowerAction(rule, data) {
  return rule.automatic ?? (rule.trigger === "action" || !data.automaticDisabled);
}

function matchesCharge(rule, pack) {
  return pack && (!rule.pack || rule.pack === pack.profile.code)
    && (rule.mode !== "continuous" || pack.profile.duration > 0);
}

function chargeCost(rule, pack) {
  return rule.mode === "continuous" || rule.legacy && !pack.profile.capacity ? 0 : Number(rule.cost) || 0;
}

export function legacyPoweredActions(item, data) {
  if (Array.isArray(data.poweredActions)) return data.poweredActions;
  const trigger = data.chargeTrigger ?? (data.chargeOnHit ? "damage" : "action");
  const rules = [];
  if (trigger !== "action") {
    const stun = trigger === "damage" && Object.values(item.system.actions?.additional ?? {}).some(usesStunCharge);
    rules.push({id: "legacy-trigger", name: {"successful-attack": "On successful attack", "damage-taken": "On taking damage",
      attack: "Attack", damage: "Damage", hit: "On hit"}[trigger], trigger, mode: "spend", cost: data.chargeCost ?? 1,
      burnout: item.type === "weapon" && data.burnout !== false, pack: "", legacy: true,
      behaviors: stun ? [{id: "legacy-stun", type: "macro", uuid: STUN_CHARGE_MACRO}] : []});
  }
  for (const [id, rule] of Object.entries(data.actions ?? {})) {
    if (!rule.required && !rule.cost && !rule.pack) continue;
    const action = item.system.actions?.additional?.[id];
    if (usesStunCharge(action) && trigger === "damage") continue;
    rules.push({id: "legacy-" + id, name: action?.name ?? (id === "formula" ? "Attack" : "Damage"),
      trigger: "action", action: id, mode: "spend", cost: rule.cost ?? 0, pack: rule.pack ?? "", burnout: item.type === "weapon" && data.burnout !== false,
      legacy: true, behaviors: []});
  }
  // Old packs used without a trigger applied their bonuses passively.
  if (trigger === "action" && data.powered && (data.pack || data.requiresPower || rules.length)) {
    for (const event of item.type === "weapon" ? ["attack", "damage"] : ["hit", "damage-taken"]) {
      rules.push({id: "legacy-passive-" + event, name: {"damage-taken": "On taking damage"}[event] ?? event,
        trigger: event, mode: "spend", cost: 0, burnout: item.type === "weapon" && event === "attack" && data.burnout !== false,
        pack: "", legacy: true, behaviors: []});
    }
  }
  return rules;
}

export function selectPoweredActions(data, action, event, active) {
  const pack = data.pack;
  const automatic = [], armed = [];
  for (const rule of data.poweredActions) {
    if (rule.enabled === false) continue;
    const matches = rule.trigger === "action" ? action != null && rule.action === action
      : rule.trigger === event || rule.trigger === "successful-attack" && event === "attack";
    if (!matches) continue;
    if (automaticPowerAction(rule, data)) automatic.push(rule);
    else if (rule.armed) armed.push(rule);
  }
  const candidates = automatic.concat(armed);
  const explicit = candidates.filter(rule => rule.trigger === "action");
  const replacesLegacy = explicit.some(rule => rule.legacy && rule.cost > 0);
  let cost = 0, hitCost = 0;
  const rules = [];
  for (const rule of candidates) {
    if (!active || !matchesCharge(rule, pack)) continue;
    if (rule.legacy && rule.trigger !== "action" && replacesLegacy) continue;
    const spend = chargeCost(rule, pack);
    if (spend < 0 || spend + cost + hitCost > (pack.charge ?? 0)) continue;
    if (rule.trigger === "successful-attack") hitCost += spend;
    else cost += spend;
    rules.push(rule);
  }
  const required = !!data.requiresPower || explicit.length > 0;
  const configured = candidates.some(rule => matchesCharge(rule, pack));
  const available = rules.length > 0 || active && !!data.requiresPower && !configured;
  return {rules, available, required, allowed: !required || available && explicit.every(rule => rules.includes(rule)),
    cost, hitCost, actionCost: rules.some(rule => rule.trigger === "action") ? cost : 0,
    burnout: rules.some(rule => rule.burnout)};
}

// During a roll, a named Action can share the pool with the weapon's regular attack or damage trigger.
export function poweredActionAvailability(item, data, active) {
  const actions = legacyPoweredActions(item, data);
  const {pack} = data;
  if (!pack) return [];
  const config = {...data, poweredActions: actions};
  const contexts = new Map();
  return actions.filter(rule => !rule.pack || rule.pack === pack.profile.code).map(rule => {
    const automatic = automaticPowerAction(rule, data);
    const event = rule.trigger === "successful-attack" ? "attack" : rule.trigger === "action"
      ? rule.action === "damage" || item.system.actions?.additional?.[rule.action]?.type === "damage" ? "damage"
        : rule.action === "formula" || item.system.actions?.additional?.[rule.action]?.type === "trait" ? "attack" : "action"
      : rule.trigger;
    const action = rule.action || null;
    const cost = chargeCost(rule, pack);
    let affordable = false;
    if (active && rule.enabled !== false && (rule.trigger !== "action" || action) && matchesCharge(rule, pack)) {
      const key = JSON.stringify([event, action]);
      if (!contexts.has(key)) {
        const selected = selectPoweredActions(config, action, event, active);
        contexts.set(key, {selected, ids: new Set(selected.rules.map(entry => entry.id))});
      }
      const {selected, ids} = contexts.get(key);
      if (automatic || rule.armed) affordable = ids.has(rule.id);
      else if (rule.legacy) {
        // A named legacy action can replace the passive charge trigger, so re-evaluate it in context.
        const simulated = [...actions.filter(entry => entry !== rule), {...rule, armed: true}];
        affordable = selectPoweredActions({...config, poweredActions: simulated}, action, event, active).rules.some(entry => entry.id === rule.id);
      } else affordable = cost >= 0 && cost + selected.cost + selected.hitCost <= (pack.charge ?? 0);
    }
    return {...rule, automatic, affordable, blocked: automatic || !affordable, chargeCost: cost};
  });
}

export function poweredRollChanges(rules = []) {
  const changes = {mods: [], flags: [], ap: 0, heavy: false, damage: [], range: "", raiseDie: 0};
  for (const rule of rules) for (const behavior of rule.behaviors ?? []) {
    const {type, value} = behavior;
    if (type === "flags") changes.flags.push(...String(value ?? "").split(/[,\n]/).map(flag => flag.trim().toLowerCase()).filter(Boolean));
    if (type === "attack" && Number(value)) changes.mods.push({label: rule.name, value: Number(value)});
    if (type === "range" && value) changes.range = value;
    if (type === "ap") changes.ap += Number(value) || 0;
    if (type === "heavy") changes.heavy = true;
    if (type === "damage") {
      changes.damage.push(behavior);
      if (behavior.mode === "raise") changes.raiseDie = Number(value) || 0;
    }
  }
  return changes;
}

export function poweredDamageFormula(formula, changes) {
  for (const {mode, value} of changes.damage) {
    if (!value) continue;
    if (mode === "replace") formula = String(value);
    else if (mode === "add") formula += /^[+-]/.test(value) ? value : "+" + value;
    else if (mode === "step") {
      const sides = [4, 6, 8, 10, 12];
      formula = String(formula).replace(/(?<![\w.@])(\d*)d(4|6|8|10|12)(?!\d)/i, (match, count, die) =>
        count + "d" + sides[Math.min(4, Math.max(0, sides.indexOf(Number(die)) + (Math.trunc(Number(value)) || 0)))]);
    }
  }
  return formula;
}

export function poweredOutcomeMatches(behavior, result) {
  if (behavior.condition === "shaken") return !!result?.shaken;
  if (behavior.condition === "wounded") return result?.wounds > 0;
  return true;
}
