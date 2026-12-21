import {MODULE_ID, calledShotFor, report} from "./shared.mjs";
import {adjacentTokens} from "./combat-positions.mjs";
import {measuredRangeBand} from "./range-damage.mjs";
import {attackPosition} from "./targeting-range.mjs";

const setting = "trademarkPreventsBystanders";
const pending = new Map();
const fromUuid = uuid => uuid && foundry.utils.fromUuidSync(uuid);
const modifier = message => Number(message.flags?.[MODULE_ID]?.adjustment ?? message.flags?.["swade-tools"]?.gmmod) || 0;

export function attackDice(roll) {
  return roll?.terms?.[0]?.rolls?.map(child => {
    const die = child.dice[0];
    return {face: die?.results[0]?.result, total: child.total, wild: die?.constructor.DENOMINATION === "w"};
  }) ?? [];
}

export function assignedSkillDice(attack, dice) {
  const indices = dice.flatMap((die, index) => die.wild ? [] : [index]);
  const targets = attack?.targets ?? [];
  // Assign skill dice in targeting order. Extra dice go to the last selected target.
  return new Map(targets.map((target, index) => [target.uuid, target.skillDice ??
    (index === targets.length - 1 ? indices.slice(index) : indices.slice(index, index + 1))]));
}

export function replacedSkillDie(roll, dice) {
  const results = roll.terms[0]?.results;
  if (!results || !dice.some((die, index) => die.wild && results[index]?.active && !results[index]?.discarded)) return -1;
  return dice.findIndex((die, index) => !die.wild && results[index]?.discarded);
}

export function replaceBystanderShots(attack, dice, replacements) {
  const assigned = assignedSkillDice(attack, dice);
  const byDie = new Map(replacements.map(shot => [shot.die, shot]));
  const victims = new Map();
  return attack.targets.flatMap(target => {
    const skillDice = assigned.get(target.uuid);
    const added = [];
    const remaining = skillDice.filter(index => {
      const replacement = byDie.get(index);
      if (replacement?.from !== target.uuid) return true;
      const {from, die, ...victim} = replacement;
      let entry = victims.get(victim.uuid);
      if (!entry) {
        entry = {...victim, skillDice: [], accidentalHits: []};
        victims.set(victim.uuid, entry);
        added.push(entry);
      }
      entry.accidentalHits.push(die);
      return false;
    });
    return remaining.length || !skillDice.length ? [{...target, skillDice: remaining}, ...added] : added;
  });
}

export function missedBystanderDice(dice, {rof = 1, shotgun, bonus, tn}) {
  const wild = dice.find(die => die.wild);
  if (rof === 1 && !shotgun && wild && wild.total + bonus >= tn) return [];
  const threshold = rof > 1 || shotgun ? 2 : 1;
  return dice.flatMap((die, index) => !die.wild && die.face <= threshold && die.total + bonus < tn ? [index] : []);
}

function crossesFootprint(source, target, candidate) {
  const footprint = attackPosition(candidate);
  const a = attackPosition(source).getCenterPoint(), b = attackPosition(target).getCenterPoint(), c = footprint.getCenterPoint();
  const dx = b.x - a.x, dy = b.y - a.y;
  const progress = ((c.x - a.x) * dx + (c.y - a.y) * dy) / (dx * dx + dy * dy);
  if (!(progress > 0 && progress < 1)) return false;
  const {width, height} = footprint.getSize();
  return Math.abs(c.x - a.x - dx * progress) <= width / 2 && Math.abs(c.y - a.y - dy * progress) <= height / 2;
}

const signature = message => JSON.stringify([message.significantRoll?.total, attackDice(message.significantRoll),
  modifier(message), calledShotFor(message)?.targetNumber,
  message.flags?.[MODULE_ID]?.attack?.targets]);

async function notifyBystanders(message) {
  if (game.users.activeGM?.id !== game.user.id || !game.user.isGM) return;
  const attack = message.flags?.[MODULE_ID]?.attack;
  const roll = message.significantRoll;
  if (attack?.kind !== "ranged" || attack.suppression || attack.bystandersApplied || !attack.targets?.length
    || !["shooting", "athletics"].includes(attack.skillId) || !Number.isFinite(roll?.total)) return;
  const dice = attackDice(roll);
  const threshold = attack.rof > 1 || attack.shotgun ? 2 : 1;
  if (!dice.some(die => !die.wild && die.face <= threshold)) return;
  const item = fromUuid(attack.itemUuid), source = fromUuid(attack.sourceTokenUuid);
  if (!source?.parent || item?.type !== "weapon" || (game.settings.get(MODULE_ID, setting) && Number(item.system.trademark) > 0)) return;
  const check = signature(message);
  if (pending.get(message.id) === check) return;
  const selected = new Set([source.uuid, ...attack.targets.map(target => target.uuid)]);
  const bonus = roll.total - roll.terms[0].total + modifier(message);
  const assigned = assignedSkillDice(attack, dice);
  const replaced = replacedSkillDie(roll, dice), wild = dice.find(die => die.wild);
  const bystanders = [];
  const shot = calledShotFor(message);
  const effects = game.modules.get("swade-better-effects")?.api;
  const context = effects?.getRollContext?.(message);
  for (const entry of attack.targets) {
    const target = fromUuid(entry.uuid);
    if (!target || target.parent !== source.parent || target.level !== source.level) continue;
    const assignedDice = assigned.get(entry.uuid);
    if (!assignedDice.length) continue;
    const adjustment = context ? effects.traitAdjustment(context, target).value - (context.traitApplied ?? 0) : 0;
    const tn = shot?.tokenUuid === entry.uuid && Number.isFinite(shot.targetNumber) ? shot.targetNumber : entry.tn;
    const misses = missedBystanderDice(dice, {rof: attack.rof, shotgun: attack.shotgun, bonus: bonus + adjustment, tn})
      .filter(die => assignedDice.includes(die) && (die !== replaced || wild.total + bonus + adjustment < tn));
    if (!misses.length) continue;
    const pool = source.parent.tokens.filter(candidate => candidate.actor && candidate.level === source.level
      && !selected.has(candidate.uuid) && !candidate.combatant?.isDefeated
      && (adjacentTokens(target, candidate) || crossesFootprint(source, target, candidate)));
    if (!pool.length) continue;
    for (const die of misses) {
      const {uuid, name} = pool[Math.floor(Math.random() * pool.length)];
      bystanders.push({from: entry.uuid, die, uuid, name, tn: 4});
    }
  }
  if (!bystanders.length) return;
  pending.set(message.id, check);
  const names = [...new Set(bystanders.map(choice => foundry.utils.escapeHTML(choice.name)))];
  const buttonLabel = bystanders.length === 1 ? "Reassign target" : "Reassign targets";
  await ChatMessage.create({whisper: game.users.filter(user => user.isGM).map(user => user.id),
    content: `<p>You have missed and accidentally hit ${names.join(", ")}.</p><button type="button" data-apply-bystanders>${buttonLabel}</button>`,
    flags: {[MODULE_ID]: {bystanderProposal: {messageId: message.id, check, bystanders}}}});
}

async function reassign(proposal, button) {
  if (!game.user.isGM) return;
  const message = game.messages.get(proposal.messageId);
  const attack = message?.flags?.[MODULE_ID]?.attack;
  if (!attack || attack.bystandersApplied || signature(message) !== proposal.check || proposal.bystanders.some(shot => !shot.from)) {
    ui.notifications.warn("The attack card changed. Use the latest bystander result.");
    return;
  }
  const source = fromUuid(attack.sourceTokenUuid);
  const replacements = proposal.bystanders.flatMap(choice => {
    const token = fromUuid(choice.uuid);
    return source && token?.parent === source.parent ? [{...choice, band: measuredRangeBand(source, token, attack.ranges)}] : [];
  });
  const targets = replaceBystanderShots(attack, attackDice(message.significantRoll), replacements);
  if (!targets.some(target => target.accidentalHits?.length)) return;
  const options = {[`flags.${MODULE_ID}.attack.targets`]: targets, [`flags.${MODULE_ID}.attack.bystandersApplied`]: true,
    "flags.swade.targets": targets.map(({uuid, name}) => ({uuid, name}))};
  const called = calledShotFor(message);
  if (called && !targets.some(target => target.uuid === called.tokenUuid)) options["flags.swade-better-called-shots.-=shot"] = null;
  if (await message.update(options)) button.disabled = true;
}

export function registerBystanders() {
  game.settings.register(MODULE_ID, setting, {name: "Trademark weapons prevent Innocent Bystanders",
    scope: "world", config: true, type: Boolean, default: false});
}

export function installBystanders() {
  Hooks.on("createChatMessage", message => void notifyBystanders(message).catch(report));
  Hooks.on("updateChatMessage", (message, changes) => {
    if (changes.rolls) void notifyBystanders(message).catch(report);
  });
  Hooks.on("deleteChatMessage", message => pending.delete(message.id));
  Hooks.on("renderChatMessageHTML", (message, html) => {
    const proposal = game.user.isGM && message.flags?.[MODULE_ID]?.bystanderProposal;
    const button = html.querySelector("[data-apply-bystanders]");
    if (proposal && button) button.addEventListener("click", () => void reassign(proposal, button).catch(report));
    else button?.remove();
  });
}
