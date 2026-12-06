import {MODULE_ID, report, wrapMethod} from "./shared.mjs";

const coreTable = "Compendium.swade-core-rules.swade-tables.RollTable.fRhZBtWUt3kKkbCd";
const handbookResults = {
  iXgW3OkyxXMDbdaM: "unmentionables", kRX0m97hCMUbTsUn: "arm", Z0RJ9sRyUMzBQtxb: "leg",
  nghMjlBPvPf9VUce: "broken guts", RssoJh63SStJVftF: "battered guts", LaY9WBRpJjRopCo9: "busted guts",
  i8U5MGAphZyeZES0: "hideous scar", "5flOWpchoyFSmAAb": "blinded", "3Ee1yqN1oGgiZuqq": "brain damage"
};
const dieLoss = {"broken guts": "agility", "battered guts": "vigor", "busted guts": "strength", "brain damage": "smarts"};
const woundIcon = name => `icons/skills/wounds/${name}.webp`;
const injuryIcons = {
  unmentionables: woundIcon("injury-body-pain-gray"),
  arm: woundIcon("injury-hand-blood-red"),
  leg: woundIcon("bone-broken-knee-beam"),
  "broken guts": "icons/commodities/biological/organ-intestines-red.webp",
  "battered guts": woundIcon("injury-pain-body-orange"),
  "busted guts": woundIcon("injury-stitched-flesh-red"),
  "hideous scar": woundIcon("injury-stapled-flesh-tan"),
  blinded: woundIcon("injury-eyes-blood-red"),
  "brain damage": woundIcon("anatomy-organ-brain-pink-red")
};
const betterEffects = "swade-better-effects";
const restrictionKey = "sbe.restrict";
const replaceQuery = `${MODULE_ID}.replaceInjury`;
const pendingReplacements = new Set();
const durations = {healed: "Until all Wounds heal", day: "24 hours or until all Wounds heal", permanent: "Permanent"};
const local = key => game.i18n.localize(`${MODULE_ID}.Injury.${key}`);
const armFlags = side => [side === "left" ? "off-hand" : "main-hand", "two-hands"];
const injuryFlag = effect => effect.flags?.[MODULE_ID]?.injury;
const livingInjuries = actor => actor.effects.filter(effect => effect.active && injuryFlag(effect));
const builtIn = effect => !effect.flags?.[betterEffects]?.templateUuid;
const hindrance = (actor, swid) => actor.items.find(item => item.type === "hindrance" && item.system.swid === swid);
const sumChanges = (effects, key) => effects.flatMap(effect => effect._source.system.changes)
  .filter(change => change.key === key && change.type === "add").reduce((sum, change) => sum + Number(change.value), 0);
const title = value => value.replace(/\b\w/g, letter => letter.toUpperCase());
const change = (key, value, type = "add", priority = null) => ({key, value: String(value), type, phase: "initial", priority});

export function injuryDuration(roll, protectedFromDeath) {
  if (roll.isCritfail && !protectedFromDeath) return "fatal";
  if (roll.isCritfail || roll.total < 4) return "permanent";
  return roll.total >= 8 ? "day" : "healed";
}

export async function automaticVigor(actor, flavor, options = {}) {
  let roll = await actor.rollAttribute("vigor", {...options, suppressChat: true});
  if (!roll) return null;
  // SWADE's suppressed trait path may append the first parsed modifier without
  // its binary operator. Rebuild the term list before evaluating the pool.
  const [pool, first, ...rest] = roll.terms;
  const {OperatorTerm, NumericTerm} = foundry.dice.terms;
  if (first && !(first instanceof OperatorTerm)) {
    const negative = first instanceof NumericTerm && first.number < 0;
    const modifier = negative ? new NumericTerm({number: Math.abs(first.number), options: first.options}) : first;
    roll = roll.constructor.fromTerms([pool, new OperatorTerm({operator: negative ? "-" : "+"}), modifier, ...rest], roll.options);
  }
  roll.setRerollable(false);
  roll.options ??= {};
  roll.options[MODULE_ID] = {...roll.options[MODULE_ID], automaticTrait: true};
  await roll.evaluate();
  await roll.toMessage({speaker: ChatMessage.getSpeaker({actor}), flavor: typeof flavor === "function" ? flavor(roll) : flavor},
    {messageMode: game.settings.get("core", "messageMode")});
  return roll;
}

function injuryKind(result) {
  if (handbookResults[result.id]) return handbookResults[result.id];
  const headline = [result.name, result.description?.replace(/<[^>]*>/g, " ")].map(text => String(text ?? "").trim().toLowerCase());
  return Object.values(handbookResults).find(kind => headline.some(text =>
    text === kind || text.startsWith(kind + ":") || text.startsWith(kind + " :")));
}

async function injuryEffect(actor, result, {kind, img}, {duration, expiresAt, location: arm, assignmentId, damageApplicationId}, replacing) {
  const linked = result.documentUuid ? await foundry.utils.fromUuid(result.documentUuid).catch(() => null) : null;
  const injury = {kind: kind ?? "custom", duration, expiresAt, assignmentId};
  if (damageApplicationId) injury.damageApplicationId = damageApplicationId;
  const effects = game.modules.get(betterEffects)?.api;
  if (linked?.type === "swade-better-effects.effect" && effects?.applyEffectTemplate) {
    const created = await effects.applyEffectTemplate(linked, actor);
    try {
      await actor.updateEmbeddedDocuments("ActiveEffect", created.map(effect => ({
        _id: effect.id, [`flags.${MODULE_ID}.injury`]: injury
      })));
    } catch (error) {
      await actor.deleteEmbeddedDocuments("ActiveEffect", created.map(effect => effect.id)).catch(report);
      throw error;
    }
    return created;
  }
  if (kind === "unmentionables" && duration !== "permanent") return [];
  const previous = livingInjuries(actor).filter(effect => !replacing.includes(effect.id));
  const changes = [];
  const conditions = [];
  const flags = ["injury"];
  let name = title(kind ?? (result.name || "Injury"));
  let description = result.description ?? "";
  if (Object.hasOwn(dieLoss, kind)) {
    const key = `system.attributes.${dieLoss[kind]}.die.sides`;
    changes.push(change(key, -2), change(key, 4, "upgrade", 100));
  } else if (kind === "hideous scar") {
    flags.push("ugly");
  } else if (kind === "arm") {
    const side = /^(?:arm[- ])?(left|right)(?:[- ]arms?)?$/i.exec(arm)?.[1].toLowerCase()
      ?? ((await new Roll("1d2").evaluate()).total === 1 ? "left" : "right");
    injury.side = side;
    name = `${title(side)} Arm Injury`;
    description = `The ${side} arm is unusable while this injury persists.`;
    flags.push("one-arm", `injury-arm-${side}`);
    if (effects) {
      const rollFlags = armFlags(side);
      const restriction = {...change(restrictionKey, ""), value: {traits: [], linkedAttributes: [], rollFlags}};
      changes.push(restriction);
      conditions.push({
        signature: JSON.stringify([restriction.key, restriction.type, String(restriction.value), restriction.phase, restriction.priority]),
        predicate: {op: "any", children: rollFlags.map(flag => ({op: "flag", source: "item", flag}))}
      });
    }
  } else if (kind === "blinded") {
    injury.blind = !!(hindrance(actor, "blind") || hindrance(actor, "one-eye") || previous.some(effect => injuryFlag(effect).kind === "blinded"));
    name = injury.blind ? "Blind (Injury)" : "One Eye (Injury)";
    flags.push(injury.blind ? "blind" : "one-eye");
  } else if (kind === "leg") {
    const existingSlow = hindrance(actor, "slow");
    const legCount = previous.filter(effect => injuryFlag(effect).kind === "leg").length;
    injury.major = !!existingSlow || legCount > 0;
    flags.push("slow", injury.major ? "slow-major" : "slow-minor");
    name = `Leg Injury (Slow, ${injury.major ? "Major" : "Minor"})`;
  }
  return actor.createEmbeddedDocuments("ActiveEffect", [{
    name, type: "base", img, origin: linked?.uuid ?? result.uuid,
    description: `<p><strong>${durations[duration]}</strong></p>${description}`,
    showIcon: CONST.ACTIVE_EFFECT_SHOW_ICON.ALWAYS, system: {changes}, flags: {
      [MODULE_ID]: {injury}, ...(effects ? {[betterEffects]: {tags: flags, conditions}} : {})
    }
  }]);
}

async function findInjuryTable(uuid = game.settings.get("swade", "injuryTable") || coreTable) {
  const table = await foundry.utils.fromUuid(uuid).catch(() => null);
  if (table?.documentName === "RollTable") return table;
  ui.notifications.warn("SWADE.DamageApplicator.NoInjuryTable", {localize: true});
  return null;
}

function drawInjury(table) {
  // A player can still draw from a table they can read when its drawn state is GM-owned.
  const canDraw = table.pack || table.replacement || table.isOwner;
  return canDraw ? table.draw({displayChat: false}) : table.roll();
}

function injuryPresentation(result) {
  const kind = injuryKind(result);
  return {kind, name: result.name || (kind ? title(kind) : local("Label")),
    img: injuryIcons[kind] ?? (result.img || woundIcon("blood-drip-droplet-red"))};
}

async function applyInjuryResults(actor, table, {results, roll}, assignment, previous = []) {
  if (!results.length) return;
  const injuries = results.map(injuryPresentation);
  const flavor = game.i18n.format(roll ? `TABLE.DrawFlavor${results.length > 1 ? "Plural" : ""}` : `${MODULE_ID}.Injury.AssignedFrom`, {
    number: results.length, name: table.toAnchor().outerHTML
  });
  const effectIds = [];
  const current = {...assignment, assignmentId: foundry.utils.randomID()};
  const originals = previous.map(id => actor.effects.get(id)?.toObject()).filter(Boolean);
  let message;
  try {
    for (const [index, result] of results.entries()) {
      const effects = await injuryEffect(actor, result, injuries[index], current, previous);
      effectIds.push(...effects.map(effect => effect.id));
    }
    message = await table.toMessage(results, {roll, messageData: {flavor, speaker: ChatMessage.getSpeaker({actor}),
      flags: {[MODULE_ID]: {injuryResults: injuries.map(({name, img}) => ({name, img})),
        injuryAssignment: {...current, actorUuid: actor.uuid, tableUuid: table.uuid, effectIds}}}}});
    if (previous.length) {
      await actor.deleteEmbeddedDocuments("ActiveEffect", previous);
      if (previous.some(id => actor.effects.has(id))) throw new Error(local("ReplaceFailed"));
    }
    return message;
  } catch (error) {
    if (message) await message.delete().catch(report);
    if (effectIds.length) await actor.deleteEmbeddedDocuments("ActiveEffect", effectIds).catch(report);
    const missing = originals.filter(effect => !actor.effects.has(effect._id));
    if (missing.length) await actor.createEmbeddedDocuments("ActiveEffect", missing, {keepId: true}).catch(report);
    throw error;
  }
}

const injuryAssignment = (duration, location) => ({duration, location: location ?? null,
  expiresAt: duration === "day" ? game.time.worldTime + 86400 : null});

export async function rollInjury(actor, duration, location, damageApplicationId) {
  const prevent = actor.flags?.[MODULE_ID]?.recovery?.preventInjury;
  if (prevent === true || prevent === "true") return;
  const table = await findInjuryTable();
  if (table) return applyInjuryResults(actor, table, await drawInjury(table), {
    ...injuryAssignment(duration, location), ...(damageApplicationId ? {damageApplicationId} : {})
  });
}

async function injuryChoices(table, found = new Map(), visited = new Set()) {
  if (visited.has(table.uuid)) return found;
  visited.add(table.uuid);
  for (const result of table.results) {
    const uuid = result.documentUuid;
    const linked = uuid && foundry.utils.parseUuid(uuid)?.type === "RollTable" ? await findInjuryTable(uuid) : null;
    if (linked) await injuryChoices(linked, found, visited);
    else found.set(result.uuid, result);
  }
  return found;
}

async function chooseInjury(actor, table, fixedDuration) {
  const results = await injuryChoices(table);
  if (!results.size) return ui.notifications.warn(local("NoChoices"));
  const escape = foundry.utils.escapeHTML;
  const options = [...results].map(([uuid, result]) => `<option value="${escape(uuid)}">${escape(injuryPresentation(result).name)}</option>`).join("");
  const duration = fixedDuration ? "" : `<label class="form-group"><span>${local("Duration")}</span>
    <select name="duration">${Object.entries(durations).map(([key, name]) => `<option value="${key}">${name}</option>`).join("")}</select></label>`;
  const choice = await foundry.applications.api.DialogV2.prompt({
    window: {title: `${actor.name} · ${local("Assign")}`},
    content: `<label class="form-group"><span>${local("Label")}</span><select name="injury">${options}</select></label>
      <div class="better-combat-injury-preview" aria-live="polite"></div>${duration}`,
    render: (_event, dialog) => {
      const select = dialog.element.querySelector('[name="injury"]');
      const preview = dialog.element.querySelector(".better-combat-injury-preview");
      const update = async () => {
        const uuid = select.value;
        const result = results.get(uuid);
        const description = await foundry.applications.ux.TextEditor.implementation.enrichHTML(
          result?.description ?? "", {relativeTo: result, secrets: result?.isOwner}
        );
        if (select.value !== uuid) return;
        if (description.trim()) preview.innerHTML = description;
        else preview.textContent = local("NoDescription");
      };
      select.addEventListener("change", () => { void update().catch(report); });
      void update().catch(report);
    },
    ok: {label: local("Assign"), callback: (_event, button) => Object.fromEntries(new FormData(button.form))},
    rejectClose: false
  });
  if (choice && results.has(choice.injury)) return {result: results.get(choice.injury), duration: fixedDuration ?? choice.duration};
}

async function replaceInjury({messageId, resultUuid}, {user = game.user} = {}) {
  if (!user.isGM || !game.user.isGM || pendingReplacements.has(messageId)) return;
  pendingReplacements.add(messageId);
  try {
    const message = game.messages.get(messageId);
    const assignment = message?.getFlag(MODULE_ID, "injuryAssignment");
    if (!assignment || message.getFlag(MODULE_ID, "injuryReplaced")) return;
    const actor = await foundry.utils.fromUuid(assignment.actorUuid);
    if (actor?.documentName !== "Actor" || !actor.testUserPermission(message.author, "OWNER")) return;
    const effects = assignment.effectIds.map(id => actor.effects.get(id)).filter(effect =>
      effect && injuryFlag(effect)?.assignmentId === assignment.assignmentId);
    if (assignment.effectIds.length && !effects.some(effect => effect.active)
      || assignment.expiresAt !== null && assignment.expiresAt <= game.time.worldTime) {
      return ui.notifications.warn(local("NoLongerActive"));
    }
    const table = await findInjuryTable(assignment.tableUuid);
    if (!table) return;
    const result = resultUuid ? (await injuryChoices(table)).get(resultUuid) : null;
    if (resultUuid && !result) return ui.notifications.warn(local("NoChoices"));
    const replaced = await applyInjuryResults(actor, table, result ? {results: [result]} : await drawInjury(table), assignment,
      effects.map(effect => effect.id));
    if (replaced) await message.setFlag(MODULE_ID, "injuryReplaced", replaced.uuid);
  } finally {
    pendingReplacements.delete(messageId);
  }
}

function injuryControls(message, table) {
  const assignment = message.getFlag(MODULE_ID, "injuryAssignment");
  if (!game.user.isGM || !assignment || message.getFlag(MODULE_ID, "injuryReplaced")) return;
  const doc = table.ownerDocument;
  const controls = doc.createElement("div");
  controls.className = "better-combat-injury-actions";
  const addButton = (key, choose) => {
    const button = doc.createElement("button");
    button.type = "button";
    button.textContent = local(key);
    button.addEventListener("click", async () => {
      if ([...controls.children].some(element => element.disabled)) return;
      for (const element of controls.children) element.disabled = true;
      try {
        let resultUuid;
        if (choose) {
          const actor = await foundry.utils.fromUuid(assignment.actorUuid);
          const source = await findInjuryTable(assignment.tableUuid);
          if (!actor || !source) return;
          const choice = await chooseInjury(actor, source, assignment.duration);
          if (!choice) return;
          resultUuid = choice.result.uuid;
        }
        const request = {messageId: message.id, resultUuid};
        const gm = game.users.activeGM;
        if (gm && gm.id !== game.user.id) await gm.query(replaceQuery, request);
        else await replaceInjury(request);
      } catch (error) { report(error); }
      finally { for (const element of controls.children) element.disabled = false; }
    });
    controls.append(button);
  };
  addButton("Choose", true);
  addButton("Reroll", false);
  table.append(controls);
}

function renderInjuryResults(message, html) {
  const injuries = message.getFlag(MODULE_ID, "injuryResults");
  if (!Array.isArray(injuries) || message.isContentVisible === false) return;
  const table = html.querySelector(".table-draw");
  if (!table) return;
  const doc = table.ownerDocument;
  for (const [index, row] of [...table.querySelectorAll(".table-results > li")].entries()) {
    const injury = injuries[index];
    const icon = row.querySelector(":scope > img");
    if (!injury || !icon || row.querySelector(".better-combat-injury-details")) continue;
    icon.src = injury.img;
    icon.alt = "";
    const content = doc.createElement("div");
    for (const node of [...row.childNodes]) if (node !== icon) content.append(node);
    content.querySelector(":scope > .name")?.remove();
    if (!content.textContent.trim() && !content.querySelector("img")) {
      const hint = doc.createElement("p");
      hint.textContent = game.i18n.localize(`${MODULE_ID}.Injury.NoDescription`);
      content.append(hint);
    }
    const button = doc.createElement("button");
    button.type = "button";
    button.className = "better-combat-injury-details";
    button.textContent = injury.name;
    button.addEventListener("click", () => {
      void foundry.applications.api.DialogV2.prompt({
        window: {title: injury.name},
        content, ok: {label: game.i18n.localize("Close")}, rejectClose: false
      }).catch(report);
    });
    row.append(button);
  }
  if (!table.querySelector(".better-combat-injury-actions")) injuryControls(message, table);
}

export async function expireInjuries(actor, healed = false) {
  const ids = actor.effects.filter(effect => {
    const injury = injuryFlag(effect);
    return injury && (healed && injury.duration !== "permanent" || injury.expiresAt != null && injury.expiresAt <= game.time.worldTime);
  }).map(effect => effect.id);
  if (ids.length) await actor.deleteEmbeddedDocuments("ActiveEffect", ids);
}

export function installInjuryRules() {
  let nextExpiration = -Infinity;
  function noteExpiration(effect) {
    const expiresAt = effect.parent?.documentName === "Actor" && injuryFlag(effect)?.expiresAt;
    if (Number.isFinite(expiresAt)) nextExpiration = Math.min(nextExpiration, expiresAt);
  }
  Hooks.on("createActiveEffect", noteExpiration);
  Hooks.on("updateActiveEffect", noteExpiration);
  Hooks.on("canvasReady", () => { nextExpiration = -Infinity; });
  Hooks.on("createToken", token => {
    if (!token.actorLink && token.parent === globalThis.canvas?.scene) for (const effect of token.actor?.effects ?? []) noteExpiration(effect);
  });
  Hooks.on("createCombatant", combatant => {
    for (const effect of combatant.actor?.effects ?? []) noteExpiration(effect);
  });
  CONFIG.queries[replaceQuery] = replaceInjury;
  Hooks.on("renderChatMessageHTML", renderInjuryResults);
  Hooks.on("getHeaderControlsApplicationV2", (app, controls) => {
    const actor = app.document;
    if (!game.user.isGM || actor?.documentName !== "Actor" || !["character", "npc"].includes(actor.type)) return;
    controls.push({action: "betterCombatAssignInjury", label: local("Assign"), icon: "fa-solid fa-bandage", onClick: async () => {
      try {
        const table = await findInjuryTable();
        const choice = table && await chooseInjury(actor, table);
        if (choice) await applyInjuryResults(actor, table, {results: [choice.result]}, injuryAssignment(choice.duration));
      } catch (error) { report(error); }
    }});
  });
  Hooks.on("swadeActorPrepareDerivedData", actor => {
    const legs = livingInjuries(actor).filter(effect => builtIn(effect) && injuryFlag(effect).kind === "leg");
    if (!legs.length) return;
    const slow = hindrance(actor, "slow");
    const rank = slow ? (slow.system.major ? 2 : 1) : 0;
    const pace = actor.system.pace;
    const reduction = Math.min(2 - rank, legs.length);
    const paceDifference = reduction + sumChanges(legs, "system.pace");
    for (const mode of ["ground", "fly", "swim", "burrow"]) {
      if (actor.system._source.pace[mode] !== null && pace[mode] !== null) pace[mode] = Math.max(0, pace[mode] - paceDifference);
    }
    // Earlier injury effects stored these penalties on the effect itself.
    const running = pace.running;
    running.die -= sumChanges(legs, "system.pace.running.die");
    running.mod -= sumChanges(legs, "system.pace.running.mod");
    if (!slow) {
      if (running.die <= 4) running.mod -= 1;
      else running.die -= 2;
    }
  });

  function restrictedArm(actor, item, injuries) {
    if (!actor || !item || item.actor?.uuid !== actor.uuid) return false;
    const api = game.modules.get(betterEffects)?.api;
    const arms = (injuries ?? livingInjuries(actor)).filter(effect => {
      const {kind, side} = injuryFlag(effect);
      return kind === "arm" && side && (!api || !effect._source.system.changes.some(change => change.key === restrictionKey));
    });
    if (!arms.length) return false;
    const {OFF_HAND, MAIN_HAND, TWO_HANDS} = CONFIG.SWADE.CONST.EQUIP_STATE;
    const equipped = {[OFF_HAND]: "off-hand", [MAIN_HAND]: "main-hand", [TWO_HANDS]: "two-hands"};
    const flags = api?.getFlags(item) ?? [equipped[item.system.equipStatus], ...(item.flags?.[betterEffects]?.tags ?? [])];
    const injury = arms.find(effect => armFlags(injuryFlag(effect).side).some(flag => flags.includes(flag)));
    if (!injury) return false;
    ui.notifications.warn(game.i18n.format("swade-better-combat.injuryArmRestricted", {name: injury.name}));
    return true;
  }

  const apply = (actor, trait, roll, mods, options = {}) => {
    const living = livingInjuries(actor);
    if (!living.length) return;
    if (restrictedArm(actor, options.item, living)) return false;
    const active = living.filter(builtIn);
    const injuries = active.map(injuryFlag);
    if (!injuries.length) return;
    const skill = trait?.system?.swid || trait?.name?.toLowerCase();
    const item = options.item;
    const legCount = injuries.filter(injury => injury.kind === "leg").length;
    const slow = hindrance(actor, "slow");
    if (legCount && (legCount > 1 || slow) && !slow?.system.major) {
      const context = roll.options?.[betterEffects];
      const opposedSkill = context?.opposition?.trait?.name ?? context?.response?.trait?.name;
      const resisted = [...context?.opposed ?? [], ...options.effectFlags ?? []].includes("athletics");
      if (skill === "athletics" || opposedSkill?.toLowerCase() === "athletics" || resisted) mods.push({label: "Slow (Injury)", value: -2});
    }
    if (skill === "persuasion") {
      const scars = active.filter(effect => injuryFlag(effect).kind === "hideous scar");
      const ugly = hindrance(actor, "ugly");
      const penalty = scars.length && !ugly?.system.major ? (ugly ? -1 : -2) : 0;
      const value = penalty - sumChanges(scars, "@Skill{Persuasion}[system.die.modifier]");
      if (value) mods.push({label: "Ugly (Injury)", value});
    }
    const eyes = injuries.filter(injury => injury.kind === "blinded");
    const flags = [...options.effectFlags ?? [], ...roll.options?.[betterEffects]?.roll ?? []];
    if (!eyes.length || !(["fighting", "shooting", "notice"].includes(skill) || item?.type === "weapon" || flags.includes("vision"))) return;
    if (hindrance(actor, "blind")) return;
    if (eyes.length > 1 || hindrance(actor, "one-eye")) mods.push({label: "Blind (Injury)", value: -6});
    else if (globalThis.canvas?.ready) {
      const sources = actor.getActiveTokens();
      const source = sources.find(token => token.controlled) ?? sources[0];
      const target = game.user.targets.first();
      if (source && target && canvas.grid.measurePath([source.center, target.center]).distance > 5 * canvas.scene.grid.distance) {
        mods.push({label: "One Eye (Injury)", value: -2});
      }
    }
  };
  Hooks.on("swadePreRollSkill", apply);
  Hooks.on("swadePreRollAttribute", apply);
  wrapMethod(CONFIG.Item.documentClass.prototype, "rollDamage", function (original, ...args) {
    return restrictedArm(this.actor, this) ? null : original(...args);
  });
  Hooks.on("updateWorldTime", (time, delta, _options, userId) => {
    if (delta <= 0 || time < nextExpiration || (game.users.activeGM?.id ?? userId) !== game.user.id) return;
    nextExpiration = Infinity;
    const actors = [...game.actors, ...(globalThis.canvas?.tokens?.placeables ?? []).map(token => token.actor),
      ...[...game.combats].flatMap(combat => combat.combatants.map(combatant => combatant.actor))];
    for (const actor of new Set(actors)) {
      if (!actor?.isOwner) continue;
      let due = false;
      for (const effect of actor.effects) {
        const expiresAt = injuryFlag(effect)?.expiresAt;
        if (!Number.isFinite(expiresAt)) continue;
        if (expiresAt <= time) due = true;
        else nextExpiration = Math.min(nextExpiration, expiresAt);
      }
      if (due) void expireInjuries(actor).catch(error => {
        nextExpiration = Math.min(nextExpiration, time);
        report(error);
      });
    }
  });
}
