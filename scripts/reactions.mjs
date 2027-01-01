import {attackRollShots} from "./attacks.mjs";
import {attackUsesAmmo, canUse, weaponMeleeReach} from "./equipment.mjs";
import {t} from "./i18n.mjs";
import {isDefaultUnarmed} from "./melee-advantages.mjs";
import {MODULE_ID, attackSkill, calledShotFor, isAttackWeapon, optionalFlag, report} from "./shared.mjs";
import {reachDistance} from "./targeting-range.mjs";

const SETTING = "freeAttackReminders";
const EXTRACTION_QUERY = MODULE_ID + ".chooseExtraction";
const REACTION_QUERY = MODULE_ID + ".freeAttack";
const MESSAGE_FLAG = "freeAttackOffer";
const USES_FLAG = "freeAttackUses";
const text = (key, data) => t(`${MODULE_ID}.Reactions.${key}`, data);
const forcedChains = new Set();
const movements = new Map();
const counterattacks = new Set();
const claims = new Map();
const blocked = ["shaken", "stunned", "bound", "incapacitated", "dead", "defeated", "asleep", "unconscious",
  "paralyzed", "paralysed", "petrified", "restrained"];
const swid = name => String(name ?? "").trim().toLowerCase().replace(/[^a-z0-9]+/g, "-");
const itemsOfType = (actor, type) => (actor?.items?.documentsByType ?? actor?.itemTypes)?.[type] ?? [];
const hasEdge = (actor, key) => itemsOfType(actor, "edge").some(item => swid(item.system.swid) === key || swid(item.name) === key);
const creature = token => ["character", "npc"].includes(token?.actor?.type);
const escape = value => foundry.utils.escapeHTML(String(value ?? ""));
const authority = user => (game.users.activeGM ?? user)?.id === game.user.id;
const resolve = uuid => uuid && foundry.utils.fromUuidSync(uuid);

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

function eligibleMelee(token, combatant = token?.combatant) {
  const actor = token?.actor;
  if (!creature(token) || combatant?.isDefeated || blocked.some(status => actor.statuses.has(status))
    || globalThis.Hooks?.call?.("swadeBetterCombatCanReact", actor, token) === false) return {choices: [], martial: false};
  const martial = hasEdge(actor, "martial-artist") || hasEdge(actor, "martial-warrior");
  const choices = [];
  for (const item of [...itemsOfType(actor, "weapon"), ...itemsOfType(actor, "shield")]) {
    if (!isAttackWeapon(item) || !item.system.isMelee) continue;
    const natural = optionalFlag(item, "swade-grid-inventory", "naturalWeapon") || item.system.isNaturalWeapon;
    if (!item.isReadied && !natural) continue;
    const unarmed = /^(unarmed|unarmed-(?:attack|strike)|fists?)$/.test(swid(item.system.swid) || swid(item.name));
    if (!martial && (isDefaultUnarmed(item) || unarmed && !natural)) continue;
    // The measurement counts adjacent spaces as one; SWADE Reach counts past adjacency.
    const distance = (weaponMeleeReach(item) ?? 0) + 1;
    if (canUse(item, "formula", {notify: false, event: "attack", rounds: attackUsesAmmo(item, "melee") ? 1 : 0})) {
      choices.push({item, distance});
    }
  }
  return {choices, martial};
}

export function freeAttackReach(token, combatant = token?.combatant) {
  const {choices, martial} = eligibleMelee(token, combatant);
  return Math.max(martial ? 1 : 0, ...choices.map(choice => choice.distance));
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

export function movementOpportunities(mover, origin, path, tokens, actions = {}, crossing) {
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
    let prior = origin;
    let entered = false, exited = false;
    for (const {voluntary, point, bounds: stepBox} of steps) {
      const next = near(stepBox, box, margin) && reachDistance(mover, reactor, point, undefined, footprints) <= reach;
      if (voluntary && next !== inside) {
        if (inside && !exited) { exits.push(reactor); exited = true; crossing?.("withdrawal", reactor, prior); }
        if (next && firstStrike && !entered) { entries.push(reactor); entered = true; crossing?.("first", reactor, point); }
        if (exited && (entered || !firstStrike)) break;
      }
      inside = next;
      prior = point;
    }
  }
  return {entries, exits};
}

async function extractionDialog(exits, limit) {
  const choices = exits.map(token => `<div class="flexrow"><label><input type="checkbox" name="opponent" value="${escape(token.uuid)}"> ${escape(token.name)}</label><button type="button" class="icon fa-solid fa-location-crosshairs" data-locate="${escape(token.uuid)}" aria-label="${escape(text("Locate"))}" data-tooltip-text="${escape(text("Locate"))}"></button></div>`).join("");
  const selected = await foundry.applications.api.DialogV2.prompt({
    window: {title: limit > 1 ? "Improved Extraction" : "Extraction"},
    classes: ["better-combat-dialog", "standard-form"], rejectClose: false,
    content: `<p>Choose up to ${limit} opponents whose Free Attacks are negated.</p><div class="better-combat-extraction">${choices}</div>`,
    render: (_event, app) => {
      const fields = [...app.element.querySelectorAll('[name="opponent"]')];
      for (const button of app.element.querySelectorAll("[data-locate]")) {
        button.addEventListener("click", () => void locateToken(button.dataset.locate).catch(report));
      }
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
  const ownerMoves = user?.active && !user.isGM && mover.testUserPermission(user, "OWNER") && !mover.hidden && !mover.isSecret
    && exits.every(token => !token.hidden && !token.isSecret);
  const selected = ownerMoves && !user.isSelf
    ? await user.query(EXTRACTION_QUERY, {choices, limit}, {timeout: 120000}).catch(() => extractionDialog(choices, limit))
    : await extractionDialog(choices, limit);
  return new Set(choices.filter(({uuid}) => Array.isArray(selected) && selected.includes(uuid)).slice(0, limit).map(({uuid}) => uuid));
}

export function reactionLimit(actor, kind) {
  if (kind === "first") return hasEdge(actor, "improved-first-strike") ? 3 : Number(hasEdge(actor, "first-strike"));
  if (kind === "counter") return hasEdge(actor, "improved-counterattack") ? 3 : Number(hasEdge(actor, "counterattack"));
  return 1;
}

export function reactionPeriod(combat, kind, limit) {
  if (!combat?.started || combat.system?.awaitingNextRound || !combat.combatant?.id) return null;
  return kind === "withdrawal" || kind === "first" && limit === 1
    ? `${combat.round}` : `${combat.round}:${combat.combatant.id}`;
}

function attackChoices(reactor, target, position) {
  const distance = reachDistance(reactor, target, undefined, position);
  return eligibleMelee(reactor).choices.filter(({item, distance: reach}) => {
    const trait = item.system.actions?.trait;
    return distance <= reach && (!trait || attackSkill({name: trait}) === "fighting");
  }).map(choice => choice.item);
}

function reactionOffer(reactor, target, kind, position) {
  const combat = encounterFor(reactor);
  const limit = reactionLimit(reactor.actor, kind);
  const period = reactionPeriod(combat, kind, limit);
  if (!limit || !period) return null;
  return {reactor: reactor.uuid, target: target.uuid, combat: combat.id, kind, period, turn: combat?.combatant?.id,
    ...(position && {position: {x: position.x, y: position.y, elevation: position.elevation, level: position.level}})};
}

const fightingSkill = actor => itemsOfType(actor, "skill").find(skill => attackSkill(skill) === "fighting");

async function locateToken(uuid, select = false) {
  const token = resolve(uuid);
  if (!token || !game.user.isGM && (token.hidden || token.isSecret) && !token.isOwner) return;
  if (token.parent !== canvas.scene) await token.parent.view();
  if (token.parent !== canvas.scene || !token.object?.visible && !game.user.isGM) return;
  const point = token.getCenterPoint();
  if (select && token.isOwner) token.object?.control({releaseOthers: true});
  const locate = game.modules.get("swade-better-setting")?.api?.locateCanvasPoint;
  const shared = !token.hidden && !token.isSecret;
  if (locate) await locate(point, {shared});
  else await Promise.all([canvas.animatePan(point), shared && canvas.ping(point, {pull: false})]);
}

function reminder(reactor, mover, reason, kind, position) {
  if (!shareEncounter(reactor, mover)) return;
  const offer = reactionOffer(reactor, mover, kind, position);
  if (!offer) return;
  return {...offer, reason, reactorName: reactor.name, targetName: mover.name,
    restricted: reactor.hidden || mover.hidden || reactor.isSecret || mover.isSecret};
}

async function postReminders(entries, batches = new Map(), original) {
  const groups = Map.groupBy(entries.filter(Boolean).filter(entry => !entry.restricted || game.user.isGM),
    entry => entry.restricted ? "restricted" : "visible");
  for (const [group, additions] of groups) {
    const whisper = group === "restricted" ? game.users.filter(user => user.isGM).map(user => user.id) : original?.whisper ?? [];
    const previous = batches.get(group);
    const offers = [...(previous?.getFlag(MODULE_ID, MESSAGE_FLAG) ?? []), ...additions];
    const content = offers.map((offer, index) =>
      `<section data-free-attack-row="${index}"><p>${escape(offer.reason)}</p><p><strong>${escape(offer.reactorName)}</strong> may make a Free Attack against <strong>${escape(offer.targetName)}</strong>.</p></section>`).join("");
    const flags = {[MODULE_ID]: {[MESSAGE_FLAG]: offers}};
    if (previous) await previous.update({content, flags});
    else batches.set(group, await ChatMessage.create({speaker: {alias: text("Attack")}, whisper, blind: !!original?.blind, content, flags},
      {messageMode: original?.blind ? "blind" : whisper.length ? "gm" : "public"}));
  }
}

function offerFor(id) {
  const [messageId, row] = id.split(".");
  const message = game.messages.get(messageId);
  const offers = message?.getFlag(MODULE_ID, MESSAGE_FLAG);
  return {message, offer: Array.isArray(offers) ? offers[Number(row)] : offers};
}

function eligibleOffer(id, user) {
  const {message, offer} = offerFor(id);
  if (!offer || !user || !message.author?.isGM || !game.settings.get(MODULE_ID, SETTING)) return null;
  if (!user.isGM && (message.blind || message.whisper?.length && !message.whisper.includes(user.id))) return null;
  const reactor = resolve(offer.reactor), target = resolve(offer.target);
  if (!shareEncounter(reactor, target) || !opponents(reactor, target)
    || !user.isGM && (reactor.hidden || target.hidden || reactor.isSecret || target.isSecret)) return null;
  if (!reactor.actor.testUserPermission(user, "OWNER")) return null;
  const combat = encounterFor(reactor);
  const limit = reactionLimit(reactor.actor, offer.kind);
  const period = reactionPeriod(combat, offer.kind, limit);
  // Older withdrawal cards stored a turn-scoped period. The round is still valid.
  const offeredPeriod = offer.kind === "withdrawal" ? offer.period.split(":")[0] : offer.period;
  if (!limit || combat.id !== offer.combat || period !== offeredPeriod) return null;
  if (!fightingSkill(reactor.actor) || !attackChoices(reactor, target, offer.position).length) return null;
  return {offer, reactor, target, combatant: reactor.combatant, limit};
}

function useLog(state) {
  const {offer, combatant, reactor} = state;
  const round = Number(offer.period.split(":")[0]);
  const events = new Map();
  for (const entry of combatant.parent.combatants) {
    if (entry.actor !== reactor.actor) continue;
    const saved = entry.getFlag(MODULE_ID, USES_FLAG);
    if (saved?.round === round) for (const event of saved.events) events.set(event.id, event);
  }
  return {round, events: [...events.values()]};
}

export function reactionAvailable(log, offer, id, limit) {
  const events = log.events ?? [];
  if (events.some(event => event.id === id)) return false;
  if (offer.kind === "withdrawal") return true;
  const uses = events.filter(event => event.kind === offer.kind && event.period === offer.period);
  return uses.length < limit && (offer.kind !== "first" || uses.every(event => event.target !== offer.target));
}

function updateAttackButton(button) {
  if (button.dataset.resolving) return;
  const id = button.dataset.reactionOffer;
  const state = eligibleOffer(id, game.user);
  button.disabled = !state || !reactionAvailable(useLog(state), state.offer, id, state.limit);
  if (button.disabled) button.dataset.tooltipText = text("Unavailable");
  else delete button.dataset.tooltipText;
}

function refreshAttackButtons(combat) {
  for (const button of document.querySelectorAll(".better-combat-free-attack[data-reaction-offer]")) {
    if (offerFor(button.dataset.reactionOffer).offer?.combat === combat.id) updateAttackButton(button);
  }
}

const usageEffect = "reactionUsage";
const usagePeriod = (offer, limit) => ({combat: offer.combat, kind: offer.kind, period: offer.period, limit});
function matchingUsage(actor, kind, combat) {
  return actor.effects.find(effect => {
    const used = effect.flags?.[MODULE_ID]?.[usageEffect];
    return used?.kind === kind && used.combat === combat;
  });
}

async function displayUsage(state, events) {
  const {offer, reactor, limit} = state;
  if (offer.kind === "withdrawal") return;
  const count = events.filter(event => event.kind === offer.kind && event.period === offer.period).length;
  const label = text(offer.kind === "first" ? "FirstUsed" : "CounterUsed");
  const name = limit > 1 ? `${label} (${count})` : label;
  const actor = reactor.actor;
  const existing = matchingUsage(actor, offer.kind, offer.combat);
  const flags = {[MODULE_ID]: {[usageEffect]: usagePeriod(offer, limit)}};
  if (existing) await existing.update({name, disabled: false, flags});
  else await actor.createEmbeddedDocuments("ActiveEffect", [{name, type: "base", img: "icons/svg/sword.svg", flags,
    system: {changes: []}}]);
}

async function expireUsage(combat, ended = false) {
  if (game.users.activeGM?.id !== game.user.id) return;
  const actors = new Set(Array.from(combat.combatants, combatant => combatant.actor).filter(Boolean));
  await Promise.all([...actors].map(actor => {
    const ids = actor.effects.filter(effect => {
      const used = effect.flags?.[MODULE_ID]?.[usageEffect];
      if (!used || used.combat !== combat.id) return false;
      return ended || Number(used.period.split(":")[0]) < combat.round ||
        combat.combatant && used.period.includes(":") && used.period !== `${combat.round}:${combat.combatant.id}`;
    }).map(effect => effect.id);
    if (ids.length) return actor.deleteEmbeddedDocuments("ActiveEffect", ids);
  }));
}

async function removeDepartedUsage(combatant) {
  const {actor, parent: combat} = combatant;
  if (!actor || game.users.activeGM?.id !== game.user.id || combat.combatants.some(entry => entry.actor === actor)) return;
  const ids = actor.effects.filter(effect => effect.flags?.[MODULE_ID]?.[usageEffect]?.combat === combat.id).map(effect => effect.id);
  if (ids.length) await actor.deleteEmbeddedDocuments("ActiveEffect", ids);
}

async function manageClaim({phase, id, itemId, rollId}, user) {
  if (!game.user.isGM || !authority(game.user) || typeof id !== "string") return false;
  const {offer} = offerFor(id);
  const key = resolve(offer?.reactor)?.actor?.uuid;
  if (!key) return false;
  const claim = claims.get(key);
  if (phase === "release") {
    if (claim?.id === id && claim.user === user.id) claims.delete(key);
    return true;
  }
  if (phase === "finish") {
    const rolled = game.messages.get(rollId);
    if (claim?.id !== id || claim.user !== user.id || !claim.verified || rolled?.author?.id !== user.id
      || rolled.getFlag(MODULE_ID, "attack")?.freeAttack !== id) return false;
    try {
      const {state} = claim;
      const log = useLog(state);
      const event = {id, kind: offer.kind, period: offer.period, target: offer.target};
      if (reactionAvailable(log, offer, id, state.limit)) {
        const events = [...log.events, event];
        await state.combatant.setFlag(MODULE_ID, USES_FLAG, {...log, events});
        if (reactionPeriod(state.combatant.parent, offer.kind, state.limit) === offer.period) {
          await displayUsage(state, events).catch(report);
        }
      }
      return true;
    } finally { claims.delete(key); }
  }
  const state = eligibleOffer(id, user);
  if (!state || !reactionAvailable(useLog(state), offer, id, state.limit)
    || !attackChoices(state.reactor, state.target, offer.position).some(item => item.id === itemId)) return false;
  if (phase === "reserve") {
    if (claim && Date.now() - claim.time < 300000 && (claim.verified || game.users.get(claim.user)?.active !== false)) return false;
    claims.set(key, {id, itemId, user: user.id, time: Date.now(), state});
    return true;
  }
  if (phase === "verify" && claim?.id === id && claim.itemId === itemId && claim.user === user.id && !claim.verified) {
    claim.verified = true;
    claim.time = Date.now();
    return true;
  }
  return false;
}

function requestClaim(phase, id, data = {}) {
  const gm = game.users.activeGM;
  if (!gm) return false;
  const request = {phase, id, ...data};
  return gm.id === game.user.id ? manageClaim(request, game.user) : gm.query(REACTION_QUERY, request);
}

export function verifyFreeAttack(id, item) {
  const {offer} = offerFor(id);
  const targets = [...game.user.targets];
  if (targets.length !== 1 || targets[0].document?.uuid !== offer?.target) return false;
  return requestClaim("verify", id, {itemId: item?.id});
}

let resolving = false;

async function rollFreeAttack(offerId) {
  if (resolving) return;
  const state = eligibleOffer(offerId, game.user);
  if (!state || !reactionAvailable(useLog(state), state.offer, offerId, state.limit)) return ui.notifications.warn(text("Unavailable"));
  const {reactor, target} = state;
  const choices = attackChoices(reactor, target, state.offer.position);
  if (!choices.length || !globalThis.canvas?.ready || canvas.scene !== target.parent || !target.object?.visible && !game.user.isGM) {
    return ui.notifications.warn(text("Unavailable"));
  }
  resolving = true;
  try {
    const id = await foundry.applications.api.DialogV2.wait({
      window: {title: text("Attack")},
      content: `<p>${escape(text("ChooseWeapon", {target: target.name}))}</p>`,
      buttons: [...choices.map(item => ({action: item.id, label: item.name})),
        {action: "skip", label: text("Skip"), callback: () => false}], rejectClose: false
    });
    const item = reactor.actor.items.get(id);
    if (!item) return;
    if (!await requestClaim("reserve", offerId, {itemId: item.id})) return ui.notifications.warn(text("Unavailable"));
    const previous = [...game.user.targets].map(token => token.id);
    try {
      canvas.tokens.setTargets([target.id], {mode: "replace"});
      const actor = reactor.actor;
      const skill = fightingSkill(actor);
      if (!skill) return ui.notifications.warn(text("NeedsFighting"));
      const roll = await actor.rollSkill(skill.id, {item, rof: 1, betterCombatSkipTargeting: true, betterCombatFreeAttack: offerId,
        betterCombatReactionPosition: state.offer.position,
        additionalMods: [...item.traitModifiers], effectFlags: ["free-attack"], flavour: text("Attack")});
      if (roll?.messageId && !await requestClaim("finish", offerId, {rollId: roll.messageId})) ui.notifications.warn(text("Unrecorded"));
    } finally {
      if (game.user.targets.size === 1 && [...game.user.targets][0]?.id === target.id) canvas.tokens.setTargets(previous, {mode: "replace"});
      await requestClaim("release", offerId);
    }
  } finally { resolving = false; }
}

function remember(collection, key) {
  if (collection.has(key)) return false;
  collection.add(key);
  if (collection.size > 400) collection.delete(collection.values().next().value);
  return true;
}

function onMove(mover, move, operation, user) {
  const movementKey = mover.uuid + ":" + (move.chain?.[0] ?? move.id);
  const forced = operation.betterCombatForced === true || operation.betterCombatForced?.includes?.(mover.uuid)
    || forcedChains.has(movementKey);
  if (forced) {
    remember(forcedChains, movementKey);
    return;
  }
  if (operation.isUndo || operation.isPaste || !authority(user) || !game.settings.get(MODULE_ID, SETTING)
    || !creature(mover) || !["dragging", "keyboard", "ruler"].includes(move.method) && !operation.betterCombatVoluntary) return;
  const combat = encounterFor(mover);
  const round = reactionPeriod(combat, "withdrawal", 1);
  if (!round) return;
  const key = `${combat.id}:${round}:${movementKey}`;
  const crossings = new Map();
  const {entries, exits} = movementOpportunities(mover, move.origin, move.passed.waypoints, undefined, CONFIG.Token.movement.actions,
    (kind, token, point) => crossings.set(`${kind}:${token.uuid}`, point));
  if (!entries.length && !exits.length) return;
  if (!movements.has(key)) {
    movements.set(key, {remaining: extractionLimit(mover.actor), seen: new Set(), pending: Promise.resolve(), batches: new Map()});
    if (movements.size > 120) movements.delete(movements.keys().next().value);
  }
  const state = movements.get(key);
  state.pending = state.pending.catch(() => {}).then(async () => {
    if (reactionPeriod(combat, "withdrawal", 1) !== round) return;
    const eligible = token => shareEncounter(token, mover) && (game.user.isGM || !token.hidden && !mover.hidden);
    const offers = [];
    for (const token of entries.filter(eligible)) if (remember(state.seen, `enter:${token.uuid}`))
      offers.push(reminder(token, mover, `${mover.name} entered ${token.name}’s reach (First Strike)`, "first", crossings.get(`first:${token.uuid}`)));
    const withdrawals = exits.filter(eligible).filter(token => remember(state.seen, `exit:${token.uuid}`));
    const protectedTargets = await chooseExtraction(withdrawals, state.remaining, mover, user);
    if (reactionPeriod(combat, "withdrawal", 1) !== round) return;
    state.remaining -= protectedTargets.size;
    for (const token of withdrawals) if (!protectedTargets.has(token.uuid))
      offers.push(reminder(token, mover, `${mover.name} withdrew from ${token.name}’s reach`, "withdrawal", crossings.get(`withdrawal:${token.uuid}`)));
    await postReminders(offers, state.batches);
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
  const attacker = resolve(attack.sourceTokenUuid) ?? game.scenes?.get(message.speaker?.scene)?.tokens.get(message.speaker?.token);
  if (!encounterFor(attacker) || message.flags?.["swade-better-effects"]?.context?.opposition
    || message.flags?.["swade-better-effects"]?.context?.request) return;
  const called = calledShotFor(message);
  const effects = game.modules.get("swade-better-effects")?.api;
  const context = effects?.getRollContext?.(message);
  const shotsFor = attackRollShots(message, attack, {skillIndices: true});
  const reminders = [];
  for (const {uuid} of called?.tokenUuid ? [{uuid: called.tokenUuid}] : attack.targets ?? []) {
    const target = resolve(uuid);
    if (!shareEncounter(attacker, target) || !opponents(attacker, target)
      || !["counterattack", "improved-counterattack"].some(edge => hasEdge(target.actor, edge))) continue;
    const reach = freeAttackReach(target);
    if (!reach || reachDistance(target, attacker) > reach) continue;
    const additional = !called && context ? effects.traitAdjustment(context, target).value - (context.traitApplied ?? 0) : 0;
    const row = attack.targets?.find(entry => entry.uuid === uuid);
    const tn = called?.targetNumber ?? row?.tn;
    if (!Number.isFinite(tn) || row?.outOfReach || row?.accidentalHits?.length) continue;
    for (const shot of shotsFor(row, additional, tn, message.isCritfail ?? roll.isCritfail)) {
      if (!shot.hit && remember(counterattacks, `${attack.id ?? message.id}:${uuid}:${shot.skillShot}`)) {
        reminders.push(reminder(target, attacker, `${attacker.name} failed a Fighting roll against ${target.name} (Counterattack)`, "counter"));
      }
    }
  }
  await postReminders(reminders, undefined, message);
}

export function registerReactions() {
  game.settings.register(MODULE_ID, SETTING, {name: "Free Attack reminders", scope: "world", config: true, type: Boolean, default: true});
}

export function installReactions() {
  CONFIG.queries[EXTRACTION_QUERY] = ({choices, limit}, {user}) => {
    if (user.isGM) return extractionDialog(choices, limit);
  };
  CONFIG.queries[REACTION_QUERY] = (data, {user}) => manageClaim(data, user);
  Hooks.on("moveToken", onMove);
  Hooks.on("createChatMessage", message => { void onAttack(message).catch(report); });
  Hooks.on("updateCombat", (combat, changed) => {
    if (Object.hasOwn(changed, "round") || Object.hasOwn(changed, "turn")) {
      void expireUsage(combat).catch(report);
    }
    if (Object.hasOwn(changed, "round") || Object.hasOwn(changed, "turn")
      || Object.hasOwn(changed.system ?? {}, "awaitingNextRound")) {
      refreshAttackButtons(combat);
    }
  });
  Hooks.on("updateCombatant", (combatant, changes) => {
    if (changes.flags?.[MODULE_ID]?.[USES_FLAG]) refreshAttackButtons(combatant.parent);
  });
  Hooks.on("deleteCombatant", combatant => {
    void removeDepartedUsage(combatant).catch(report);
    refreshAttackButtons(combatant.parent);
  });
  Hooks.on("deleteCombat", combat => {
    void expireUsage(combat, true).catch(report);
    refreshAttackButtons(combat);
  });
  Hooks.on("renderChatMessageHTML", (message, root) => {
    const offers = message.getFlag(MODULE_ID, MESSAGE_FLAG);
    if (!offers || !message.isContentVisible) return;
    (Array.isArray(offers) ? offers : [offers]).forEach((offer, index) => {
      const id = Array.isArray(offers) ? `${message.id}.${index}` : message.id;
      const row = root.querySelector(`[data-free-attack-row="${index}"]`) ?? root.querySelector(".message-content");
      if (!row || row.querySelector(".better-combat-reaction-controls")) return;
      const controls = document.createElement("div");
      controls.className = "better-combat-reaction-controls";
      const locate = document.createElement("button");
      locate.type = "button";
      locate.className = "icon fa-solid fa-location-crosshairs";
      locate.dataset.tooltipText = text("Locate");
      locate.setAttribute("aria-label", text("Locate"));
      locate.addEventListener("click", () => void locateToken(offer.reactor, true).catch(report));
      controls.append(locate);
      if (resolve(offer.reactor)?.actor?.testUserPermission(game.user, "OWNER")) {
        const button = document.createElement("button");
        button.type = "button";
        button.className = "better-combat-free-attack";
        button.textContent = text("Attack");
        button.dataset.reactionOffer = id;
        updateAttackButton(button);
        button.addEventListener("click", async () => {
          button.disabled = true;
          button.dataset.resolving = "true";
          try { await rollFreeAttack(id); } catch (error) { report(error); }
          finally {
            delete button.dataset.resolving;
            updateAttackButton(button);
          }
        });
        controls.append(button);
      }
      row.append(controls);
    });
  });
}
