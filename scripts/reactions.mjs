import {attackOutcome} from "./attacks.mjs";
import {attackUsesAmmo, canUse, weaponRangeInput} from "./equipment.mjs";
import {MODULE_ID, calledShotFor, optionalFlag, report} from "./shared.mjs";
import {parseReach, reachDistance} from "./targeting-range.mjs";

const SETTING = "freeAttackReminders";
const EXTRACTION_QUERY = MODULE_ID + ".chooseExtraction";
const forcedChains = new Set();
const movements = new Map();
const counterattacks = new Set();
const blocked = ["shaken", "stunned", "bound", "incapacitated", "dead", "defeated", "asleep", "unconscious",
  "paralyzed", "paralysed", "petrified", "restrained"];
const swid = name => String(name ?? "").trim().toLowerCase().replace(/[^a-z0-9]+/g, "-");
const itemsOfType = (actor, type) => (actor?.items?.documentsByType ?? actor?.itemTypes)?.[type] ?? [];
const hasEdge = (actor, key) => itemsOfType(actor, "edge").some(item => swid(item.system.swid) === key || swid(item.name) === key);
const creature = token => ["character", "npc"].includes(token?.actor?.type);
const escape = value => foundry.utils.escapeHTML(String(value ?? ""));
const authority = user => (game.users.activeGM ?? user)?.id === game.user.id;

function encounterFor(token, combatant) {
  if (!creature(token)) return null;
  combatant ??= token.combatant;
  if (!combatant || combatant.token?.uuid !== token.uuid || combatant.isDefeated || combatant.isIncapacitated
    || token.actor.statuses.has("incapacitated")) return null;
  return combatant.parent;
}

function shareEncounter(a, b) {
  const encounter = encounterFor(a);
  return !!encounter && encounter === encounterFor(b);
}

export function freeAttackReach(token, combatant = token?.combatant) {
  const actor = token?.actor;
  if (!creature(token) || combatant?.isDefeated || blocked.some(status => actor.statuses.has(status))
    || globalThis.Hooks?.call?.("swadeBetterCombatCanReact", actor, token) === false) return 0;
  const martial = hasEdge(actor, "martial-artist") || hasEdge(actor, "martial-warrior");
  let reach = martial ? 1 : 0;
  const label = game.i18n.localize("SWADE.Reach");
  for (const item of itemsOfType(actor, "weapon")) {
    if (!item.system.isMelee) continue;
    const natural = optionalFlag(item, "swade-grid-inventory", "naturalWeapon") || item.system.isNaturalWeapon;
    if (!item.isReadied && !natural) continue;
    const unarmed = /^(unarmed|unarmed-(?:attack|strike)|fists?)$/.test(swid(item.system.swid) || swid(item.name));
    if (unarmed && !natural && !martial) continue;
    // The measurement counts adjacent spaces as one; SWADE Reach counts past adjacency.
    const distance = (parseReach(weaponRangeInput(item, "formula", {includeAmmo: false}), label) ?? 0) + 1;
    if (distance > reach && canUse(item, "formula", {notify: false, event: "attack", rounds: attackUsesAmmo(item, "melee") ? 1 : 0})) reach = distance;
  }
  return reach;
}

export function opponents(a, b) {
  return a.actor?.uuid !== b.actor?.uuid && Math.sign(a.disposition) * Math.sign(b.disposition) === -1;
}

export function extractionLimit(actor) {
  return hasEdge(actor, "improved-extraction") ? 3 : hasEdge(actor, "extraction") ? 1 : 0;
}

export function voluntarySegment(waypoint, action = {}) {
  return !action.teleport && waypoint.action !== "displace" && !/^(?:forced|push|knockback|dragged)(?:-|$)/i.test(waypoint.action ?? "");
}

function movementSegments(origin, path, actions) {
  let from = origin;
  return Array.from(path, waypoint => {
    const to = {...from, ...waypoint};
    const segment = {from, to, voluntary: voluntarySegment(waypoint, actions[waypoint.action])};
    from = to;
    return segment;
  });
}

function* positions(token, segments) {
  const size = token.parent.grid.size || 100;
  for (const {from, to, voluntary} of segments) {
    const steps = voluntary ? Math.max(1, Math.ceil(Math.hypot(to.x - from.x, to.y - from.y) / (size / 2))) : 1;
    for (let step = 1; step <= steps; step++) {
      const ratio = step / steps;
      yield {voluntary, point: {...to, x: from.x + (to.x - from.x) * ratio, y: from.y + (to.y - from.y) * ratio,
        elevation: (from.elevation ?? 0) + ((to.elevation ?? 0) - (from.elevation ?? 0)) * ratio}};
    }
  }
}

function bounds(token, position) {
  const {width, height} = token.getSize(position);
  const x = position?.x ?? token.x, y = position?.y ?? token.y;
  return {left: x, top: y, right: x + width, bottom: y + height};
}

function near(a, b, margin) {
  return a.left - b.right <= margin && b.left - a.right <= margin
    && a.top - b.bottom <= margin && b.top - a.bottom <= margin;
}

export function movementOpportunities(mover, origin, path, tokens, actions = {}) {
  const entries = [], exits = [];
  const encounter = encounterFor(mover);
  if (!encounter) return {entries, exits};
  const segments = movementSegments(origin, path, actions);
  if (!segments.some(segment => segment.voluntary)) return {entries, exits};
  const initial = bounds(mover, origin);
  const extent = {...initial};
  for (const {from, to} of segments) {
    const {width, height} = mover.getSize(to);
    extent.left = Math.min(extent.left, from.x, to.x);
    extent.right = Math.max(extent.right, Math.max(from.x, to.x) + width);
    extent.top = Math.min(extent.top, from.y, to.y);
    extent.bottom = Math.max(extent.bottom, Math.max(from.y, to.y) + height);
  }
  const footprints = new WeakMap();
  const seen = new Set();
  let steps;
  // Foundry looks up token.combatant by scanning this same roster.
  for (const candidate of tokens ?? encounter.combatants) {
    const reactor = tokens ? candidate : candidate.token;
    if (reactor?.parent !== mover.parent || !opponents(mover, reactor) || seen.has(reactor.uuid)) continue;
    seen.add(reactor.uuid);
    const combatant = tokens ? reactor.combatant : candidate;
    if (encounterFor(reactor, combatant) !== encounter) continue;
    const reach = freeAttackReach(reactor, combatant);
    if (!reach) continue;
    const box = bounds(reactor);
    // Allow for diagonal and hex spacing, fractional positions, and snapping.
    const margin = (2 * reach + 1) * (mover.parent.grid.size || 100);
    if (!near(extent, box, margin)) continue;
    steps ??= Array.from(positions(mover, segments), step => ({...step, bounds: bounds(mover, step.point)}));
    const firstStrike = hasEdge(reactor.actor, "first-strike") || hasEdge(reactor.actor, "improved-first-strike");
    let inside = near(initial, box, margin) && reachDistance(mover, reactor, origin, undefined, footprints) <= reach;
    let entered = false, exited = false;
    for (const {voluntary, point, bounds: stepBox} of steps) {
      const next = near(stepBox, box, margin) && reachDistance(mover, reactor, point, undefined, footprints) <= reach;
      if (voluntary && next !== inside) {
        if (inside && !exited) { exits.push(reactor); exited = true; }
        if (next && firstStrike && !entered) { entries.push(reactor); entered = true; }
        if (exited && (entered || !firstStrike)) break;
      }
      inside = next;
    }
  }
  return {entries, exits};
}

async function extractionDialog(exits, limit) {
  const choices = exits.map(token => `<label><input type="checkbox" name="opponent" value="${escape(token.uuid)}"> ${escape(token.name)}</label>`).join("");
  const selected = await foundry.applications.api.DialogV2.prompt({
    window: {title: limit > 1 ? "Improved Extraction" : "Extraction"},
    classes: ["better-combat-dialog", "standard-form"], rejectClose: false,
    content: `<p>Choose up to ${limit} opponents whose Free Attacks are negated.</p><div class="better-combat-extraction">${choices}</div>`,
    render: (_event, app) => {
      const fields = [...app.element.querySelectorAll('[name="opponent"]')];
      app.element.addEventListener("change", () => {
        const full = fields.filter(field => field.checked).length >= limit;
        for (const field of fields) field.disabled = full && !field.checked;
      });
    },
    ok: {label: "Apply", callback: (_event, button) => new FormData(button.form).getAll("opponent").slice(0, limit)}
  });
  return selected ?? [];
}

async function chooseExtraction(exits, limit, mover, user) {
  if (!limit) return new Set();
  const choices = exits.map(({uuid, name}) => ({uuid, name}));
  if (choices.length <= limit) return new Set(choices.map(token => token.uuid));
  const ownerMoves = user?.active && !user.isGM && mover.testUserPermission(user, "OWNER") && !mover.hidden && exits.every(token => !token.hidden);
  const selected = ownerMoves && !user.isSelf
    ? await user.query(EXTRACTION_QUERY, {choices, limit}, {timeout: 120000}).catch(() => extractionDialog(choices, limit))
    : await extractionDialog(choices, limit);
  return new Set(choices.filter(({uuid}) => Array.isArray(selected) && selected.includes(uuid)).slice(0, limit).map(({uuid}) => uuid));
}

async function remind(reactor, mover, reason, original) {
  if (!shareEncounter(reactor, mover)) return;
  const restricted = reactor.hidden || mover.hidden;
  if (restricted && !game.user.isGM) return;
  const whisper = restricted ? game.users.filter(user => user.isGM).map(user => user.id) : original?.whisper ?? [];
  await ChatMessage.create({
    speaker: {alias: "Free Attack"}, whisper, blind: !!original?.blind,
    content: `<p>You have triggered a Free Attack, because ${escape(reason)}!</p><p><strong>${escape(reactor.name)}</strong> may make a Free Attack against <strong>${escape(mover.name)}</strong>.</p>`
  }, {messageMode: original?.blind ? "blind" : whisper.length ? "gm" : "public"});
}

function remember(collection, key) {
  if (collection.has(key)) return false;
  collection.add(key);
  if (collection.size > 400) collection.delete(collection.values().next().value);
  return true;
}

function onMove(mover, move, operation, user) {
  const key = mover.uuid + ":" + (move.chain?.[0] ?? move.id);
  const forced = operation.betterCombatForced === true || operation.betterCombatForced?.includes?.(mover.uuid)
    || forcedChains.has(key);
  if (forced) {
    remember(forcedChains, key);
    return;
  }
  if (operation.isUndo || operation.isPaste || !authority(user) || !game.settings.get(MODULE_ID, SETTING)
    || !creature(mover) || !["dragging", "keyboard", "ruler"].includes(move.method) && !operation.betterCombatVoluntary) return;
  const {entries, exits} = movementOpportunities(mover, move.origin, move.passed.waypoints, undefined, CONFIG.Token.movement.actions);
  if (!entries.length && !exits.length) return;
  if (!movements.has(key)) {
    movements.set(key, {remaining: extractionLimit(mover.actor), seen: new Set(), pending: Promise.resolve()});
    if (movements.size > 120) movements.delete(movements.keys().next().value);
  }
  const state = movements.get(key);
  state.pending = state.pending.catch(() => {}).then(async () => {
    const eligible = token => shareEncounter(token, mover) && (game.user.isGM || !token.hidden && !mover.hidden);
    for (const token of entries.filter(eligible)) if (remember(state.seen, `enter:${token.uuid}`))
      await remind(token, mover, `${mover.name} entered ${token.name}’s reach (First Strike)`);
    const withdrawals = exits.filter(eligible).filter(token => remember(state.seen, `exit:${token.uuid}`));
    const protectedTargets = await chooseExtraction(withdrawals, state.remaining, mover, user);
    state.remaining -= protectedTargets.size;
    for (const token of withdrawals) if (!protectedTargets.has(token.uuid))
      await remind(token, mover, `${mover.name} withdrew from ${token.name}’s reach`);
  }).catch(report);
  return state.pending;
}

async function onAttack(message) {
  const gm = game.users.activeGM;
  const coordinator = gm && (!message.whisper.length || message.whisper.includes(gm.id) || message.blind) ? gm : message.author;
  if (!game.settings.get(MODULE_ID, SETTING) || coordinator?.id !== game.user.id || !message.isContentVisible) return;
  const attack = message.getFlag(MODULE_ID, "attack");
  const roll = message.significantRoll;
  if (!attack?.fighting || attack.kind !== "melee" || !Number.isFinite(roll?.total)) return;
  const resolve = uuid => uuid && foundry.utils.fromUuidSync(uuid);
  const attacker = resolve(attack.sourceTokenUuid) ?? game.scenes?.get(message.speaker?.scene)?.tokens.get(message.speaker?.token);
  if (!encounterFor(attacker) || message.flags?.["swade-better-effects"]?.context?.opposition
    || message.flags?.["swade-better-effects"]?.context?.request) return;
  const called = calledShotFor(message);
  const effects = game.modules.get("swade-better-effects")?.api;
  const context = effects?.getRollContext?.(message);
  for (const {uuid} of called?.tokenUuid ? [{uuid: called.tokenUuid}] : attack.targets ?? []) {
    const target = resolve(uuid);
    if (!shareEncounter(attacker, target) || !opponents(attacker, target)
      || !["counterattack", "improved-counterattack"].some(edge => hasEdge(target.actor, edge))) continue;
    const reach = freeAttackReach(target);
    if (!reach || reachDistance(target, attacker) > reach) continue;
    const additional = !called && context ? effects.traitAdjustment(context, target).value - (context.traitApplied ?? 0) : 0;
    const outcome = attackOutcome(message, target, additional, called?.targetNumber);
    if (outcome && !outcome.hit && remember(counterattacks, `${attack.id ?? message.id}:${uuid}`))
      await remind(target, attacker, `${attacker.name} failed a Fighting roll against ${target.name} (Counterattack)`, message);
  }
}

export function registerReactions() {
  game.settings.register(MODULE_ID, SETTING, {name: "Free Attack reminders", scope: "world", config: true, type: Boolean, default: true});
}

export function installReactions() {
  CONFIG.queries[EXTRACTION_QUERY] = ({choices, limit}, {user}) => {
    if (user.isGM) return extractionDialog(choices, limit);
  };
  Hooks.on("moveToken", onMove);
  Hooks.on("createChatMessage", message => { void onAttack(message).catch(report); });
}
