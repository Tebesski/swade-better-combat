import {t as sbsI18n} from "./i18n.mjs";
import {isSelfRange, includeSelfTarget} from "./self-targeting.mjs";
import {extendTargetingSchemas} from "./targeting-schema.mjs";
import {MODULE_ID, attackKind, isAttackWeapon, wrapMethod} from "./shared.mjs";
import {getActionKey, weaponMeleeReach, weaponRangeInput} from "./equipment.mjs";
import {isAttachmentToggle} from "./attachments.mjs";
import {isGearToggle} from "./gear-toggle.mjs";
import {attackPosition, parseReach, parseTargetRange, rangeBand, rangeValues, reachDistance} from "./targeting-range.mjs";
import {createTargetingLaser, installTargetingLaserSync} from "./targeting-laser.mjs";
import {suppressionMacroUuid} from "./suppression-library.mjs";
import {ALIGNMENTS, TARGET_ICONS as ICONS, renderCrosshairSettings, targetAlignment, targetingAppearance, updateCrosshairOutline} from "./targeting-appearance.mjs";

let session;
const usable = token => token?.actor && !token.destroyed && token.visible !== false && token.isVisible !== false
  && (!token.document.hidden || game.user.isGM);
const boarding = actor => game.modules.get("swade-better-vehicles")?.api?.boardingPerspective?.(actor);
const crosshairPath = icon => `modules/${MODULE_ID}/assets/${icon}`;

function preloadCrosshairs() {
  const get = key => game.settings.get(MODULE_ID, key);
  if (!get("advancedTargeting")) return;
  const alignments = get("targetingUseOne") ? ["neutral"] : Object.keys(ALIGNMENTS);
  const icons = new Set(alignments.map(alignment => targetingAppearance(get, alignment).icon));
  for (const icon of icons) {
    const image = new Image();
    image.fetchPriority = "low";
    image.src = crosshairPath(icon);
  }
}

function sourceToken(actor) {
  const vehicle = boarding(actor)?.vehicle.object;
  if (usable(vehicle)) return vehicle;
  const tokens = canvas.tokens.placeables.filter(token => usable(token) && (token.actor.uuid === actor?.uuid
    || (!actor?.isToken && token.document.actorId === actor?.id)));
  return tokens.find(token => token.controlled) ?? tokens.find(token => token.id === actor?.token?.id)
    ?? tokens.find(token => token === game.modules.get("swade-hud")?.api?.token) ?? tokens[0];
}

function actionRange(item, action, kind) {
  const extra = item?.system?.actions?.additional?.[action];
  if (isAttackWeapon(item)) {
    return weaponRangeInput(item, action, {includeAmmo: kind === "ranged"});
  }
  return extra?.range?.trim() || item?.system?.range || "";
}

function requestRange(actor, text) {
  if (!text) return null;
  const reach = parseReach(text, game.i18n.localize("SWADE.Reach"));
  if (reach !== null) return {reach};
  let increments = parseTargetRange(text);
  if (!increments && /[a-z]/i.test(text)) {
    const labels = Object.fromEntries(Object.entries(CONFIG.SWADE.attributes).map(([key, value]) => [key, game.i18n.localize(value.long)]));
    increments = parseTargetRange(text, rangeValues(actor, labels));
  }
  return increments && {increments};
}

export function registerAdvancedTargeting() {
  const targetingChanged = () => {
    session?.cancel();
    preloadCrosshairs();
  };
  const register = (key, options) => {
    const legacy = "swade-better-setting";
    game.settings.register(legacy, key, {...options, config: false, onChange: undefined});
    const previous = game.settings.get(legacy, key);
    game.settings.register(MODULE_ID, key, {...options, default: previous});
  };
  register("advancedTargeting", {
    name: sbsI18n("swade-better-combat.UI.Advancedtargeting_e1a25a0d3a"), hint: sbsI18n("swade-better-combat.UI.Choosetargetsbeforeitemrollsconsumable_100eebe280"),
    scope: "user", config: true, type: Boolean, default: false,
    onChange: targetingChanged
  });
  register("targetingIcon", {
    name: sbsI18n("swade-better-combat.UI.Crosshair_8b3214b0ce"), scope: "user", config: true, type: String,
    default: "ic_system_target_01.svg", choices: ICONS, onChange: targetingChanged
  });
  register("targetingUseOne", {
    name: sbsI18n("swade-better-combat.UI.Useonecrosshairforall_1b48381f6a"), scope: "user", config: true, type: Boolean, default: true,
    onChange: targetingChanged
  });
  register("targetingAnimation", {
    name: sbsI18n("swade-better-combat.UI.Animatecrosshaironhover_25c6e182b8"), scope: "user", config: true, type: Boolean, default: true,
    onChange: () => session?.cancel()
  });
  for (const [alignment, {color}] of Object.entries(ALIGNMENTS)) {
    register("targetingIcon-" + alignment, {
      name: sbsI18n("swade-better-combat.UI.Crosshair_8b3214b0ce"), scope: "user", config: true, type: String, choices: ICONS,
      default: "ic_system_target_01.svg", onChange: targetingChanged
    });
    register("targetingOutline-" + alignment, {
      name: sbsI18n("swade-better-combat.UI.Outline_eabbf3abaf"), scope: "user", config: true, type: Boolean, default: true, onChange: () => session?.cancel()
    });
    register("targetingColor-" + alignment, {
      name: sbsI18n("swade-better-combat.UI.Outlinecolor_375b9bf724"), scope: "user", config: true, type: String, default: color, onChange: () => session?.cancel()
    });
  }
  Hooks.on("renderSettingsConfig", (_app, html) => {
    const root = html instanceof HTMLElement ? html : html?.[0];
    if (root) renderCrosshairSettings(root, MODULE_ID);
  });

  // Keep item data in the system schema so ranges survive compendium copies and exports.
  extendTargetingSchemas(CONFIG.Item.dataModels, foundry.data.fields.StringField);
}

function addRangeField(root, name, value, disabled) {
  if (root.querySelector(`[name="${CSS.escape(name)}"]`)) return;
  const doc = root.ownerDocument;
  const row = doc.createElement("label");
  row.className = "form-group sbs-item-range";
  const caption = doc.createElement("span");
  caption.textContent = sbsI18n("swade-better-combat.UI.Range_5de74a81b1");
  const fields = doc.createElement("span");
  fields.className = "form-fields";
  const input = doc.createElement("input");
  Object.assign(input, {type: "text", name, value: value ?? "", placeholder: sbsI18n("swade-better-combat.UI.61218orspi_b0147236f6"), disabled});
  fields.append(input);
  row.append(caption, fields);
  const additional = root.querySelector(".additional-stats-header");
  if (additional) additional.before(row);
  else root.append(row);
}

export function withAdvancedTargeting({actor, item, action = "formula", skill, traitAction = false, skip = false, origin}, execute) {
  if (skip || isAttachmentToggle(action) || isGearToggle(item, action) || !globalThis.canvas?.ready || !actor?.isOwner) return execute();
  const weapon = isAttackWeapon(item);
  if (weapon && !String(item.system.range ?? "").trim()) return execute();
  if (item?.system.actions?.additional?.[action]?.uuid === suppressionMacroUuid) return execute();
  const originToken = origin?.parent === canvas.scene && origin.actor === item?.actor && usable(origin.object)
    ? origin.object : null;
  const kind = weapon ? attackKind(item, skill, action) : null;
  const text = actionRange(item, action, kind);
  if (item && action !== "damage" && isSelfRange(text, game.i18n.localize("SWADE.Range.Self"))) {
    const self = boarding(actor)?.crew.object ?? originToken ?? sourceToken(actor);
    includeSelfTarget(self, game.user.targets, ids => canvas.tokens.setTargets(ids, {mode: "replace"}));
    return execute();
  }
  if (!game.settings.get(MODULE_ID, "advancedTargeting")
    || game.user.targets.size) return execute();
  const reach = kind === "melee" ? weaponMeleeReach(item, action) : null;
  const range = reach !== null ? {reach} : kind === "melee" ? null : requestRange(actor, text);
  const rangeText = String(text).trim().toLocaleLowerCase();
  const touch = rangeText === "touch" || rangeText === game.i18n.localize("SWADE.Range.Touch").trim().toLocaleLowerCase();
  if (!range && !touch && !traitAction && !weapon) return execute();
  const source = originToken ?? sourceToken(actor);
  if (!source) return execute();
  session?.cancel();
  const authorized = () => actor.isOwner &&
    (source.actor.isOwner || boarding(actor)?.vehicle === source.document || source === originToken);
  return selectTargets(source, range ?? (touch ? {reach: 0} : null), item, authorized).then(selected => selected ? execute() : null);
}

function selectTargets(source, range, item, authorized) {
  return new Promise(resolve => {
    const scene = canvas.scene;
    const board = canvas.app.view;
    const laser = createTargetingLaser(source, item, board);
    const root = document.documentElement;
    const cursor = document.createElement("div");
    cursor.className = "sbs-targeting-cursor";
    cursor.hidden = true;
    const image = document.createElement("img");
    image.alt = "";
    const label = document.createElement("span");
    label.className = "sbs-targeting-range";
    cursor.append(label, image);
    cursor.setAttribute("aria-hidden", "true");
    document.body.append(cursor);
    const selection = new Set();
    const outlines = new Map();
    const controller = new AbortController();
    const {signal} = controller;
    const syncCrosshair = () => image.classList.toggle("is-ready", image.complete && image.naturalWidth > 0);
    image.addEventListener("load", syncCrosshair, {signal});
    image.addEventListener("error", syncCrosshair, {signal});
    let hover;
    let hoverStyle;
    let measurement;
    let lastPointer;
    let frame;
    let done = false;
    let batch = false;
    const appearance = token => targetingAppearance(key => game.settings.get(MODULE_ID, key), targetAlignment(token, source));
    const stop = event => { event.preventDefault(); event.stopImmediatePropagation(); };

    function outline(token) {
      if (outlines.has(token)) return;
      const style = appearance(token);
      if (!style.outline) return;
      const graphic = new PIXI.Graphics();
      graphic.eventMode = "none";
      graphic.lineStyle(2, Number.parseInt(style.color.slice(1), 16), 1);
      graphic.drawShape(token.shape ?? token.getShape());
      token.addChild(graphic);
      outlines.set(token, graphic);
    }
    function clearOutline(token) {
      const graphic = outlines.get(token);
      if (graphic && !graphic.destroyed) graphic.destroy();
      outlines.delete(token);
    }
    function finish(commit) {
      if (done) return;
      const valid = [...selection].filter(token => usable(token) && canvas.scene === scene && token.document.parent === scene);
      if (commit && !valid.length) return;
      done = true;
      controller.abort();
      cancelAnimationFrame(frame);
      laser?.destroy();
      cursor.remove();
      root.classList.remove("sbs-advanced-targeting");
      for (const token of outlines.keys()) clearOutline(token);
      session = undefined;
      Hooks.callAll("sbsAdvancedTargeting", false);
      if (commit && usable(source) && authorized()) {
        canvas.tokens.setTargets(valid.map(token => token.id), {mode: "replace"});
        resolve(valid);
      } else resolve(null);
    }
    const current = {cancel: () => finish(false), source, refreshLaser: () => laser?.refresh(), invalidate(document) {
      if (document?.documentName === "Token" && source.document !== document && hover?.document !== document &&
        attackPosition(source.document) !== document && attackPosition(hover?.document) !== document) return;
      hoverStyle = undefined;
      measurement = undefined;
      if (lastPointer && frame === undefined) frame = requestAnimationFrame(paint);
    }};
    session = current;
    Hooks.callAll("sbsAdvancedTargeting", true);
    root.classList.add("sbs-advanced-targeting");
    game.tooltip.deactivate();

    function paint() {
      frame = undefined;
      if (!lastPointer || done) return;
      const event = lastPointer;
      const onCanvas = document.elementFromPoint(event.clientX, event.clientY) === board;
      cursor.hidden = !onCanvas;
      laser?.point(onCanvas ? event : null);
      if (!onCanvas) return;
      const point = canvas.canvasCoordinatesFromClient({x: event.clientX, y: event.clientY});
      const candidates = canvas.tokens.quadtree?.getObjects(new PIXI.Rectangle(point.x, point.y, 0, 0)) ?? canvas.tokens.placeables;
      let next;
      for (const token of candidates) {
        if (next && (token.document.sort ?? 0) <= (next.document.sort ?? 0)) continue;
        if (token.shape?.contains(point.x - token.x, point.y - token.y) && usable(token)) next = token;
      }
      if (next !== hover) {
        if (hover && !selection.has(hover)) clearOutline(hover);
        hover = next;
        hoverStyle = undefined;
        measurement = undefined;
        if (hover) outline(hover);
      }
      cursor.style.left = `${event.clientX}px`;
      cursor.style.top = `${event.clientY}px`;
      if (!hoverStyle) {
        const style = hoverStyle = appearance(hover);
        const src = crosshairPath(style.icon);
        if (image.getAttribute("src") !== src) {
          image.src = src;
          syncCrosshair();
        }
        cursor.style.setProperty("--target-color", hover ? style.color : "#ddd");
        cursor.classList.toggle("has-target", !!hover);
        cursor.classList.toggle("has-outline", !!hover && style.outline);
        updateCrosshairOutline(image, !!hover && style.outline, style.color);
        cursor.classList.toggle("is-animated", !!hover && game.settings.get(MODULE_ID, "targetingAnimation"));
      }
      if (range && hover) {
        // PIXI positions can still change between document updates during movement.
        const origin = attackPosition(source.document).object ?? source;
        const destination = attackPosition(hover.document).object ?? hover;
        const position = [origin.x, origin.y, destination.x, destination.y];
        if (measurement?.every((value, index) => value === position[index])) return;
        measurement = position;
        const reach = range.reach !== undefined;
        const distance = reach ? Math.max(0, reachDistance(source.document, hover.document) - 1)
          : canvas.grid.measurePath([origin.center, destination.center]).distance;
        const displayDistance = Number.isFinite(distance) ? Number(distance.toFixed(1)) : "—";
        if (reach) {
          label.textContent = `${displayDistance}″ / ${range.reach}″ ${game.i18n.localize("SWADE.Reach")}`;
          label.dataset.band = distance <= range.reach ? "short" : "long";
        } else {
          label.textContent = `${displayDistance}″ (${range.increments.join("/")})`;
          label.dataset.band = rangeBand(distance, range.increments);
        }
      } else label.textContent = "";
    }
    function move(event) {
      lastPointer = event;
      if (frame === undefined) frame = requestAnimationFrame(paint);
    }
    document.addEventListener("pointermove", move, {capture: true, signal});
    document.addEventListener("pointerdown", event => {
      if (event.target !== board || event.button !== 0) return;
      // Targeting consumes this click before the HUD can handle it normally.
      game.modules.get("swade-hud")?.api?.dismissCanvasPanels?.();
      stop(event);
      lastPointer = event;
      cancelAnimationFrame(frame);
      paint();
      if (!hover) return;
      if (event.shiftKey) {
        batch = true;
        if (selection.has(hover)) selection.delete(hover);
        else { selection.add(hover); outline(hover); }
      } else {
        selection.add(hover);
        finish(true);
      }
    }, {capture: true, signal});
    document.addEventListener("keydown", event => {
      if (event.key === "Escape") { stop(event); finish(false); }
    }, {capture: true, signal});
    document.addEventListener("keyup", event => {
      if (event.key === "Shift" && batch) { stop(event); finish(true); }
    }, {capture: true, signal});
    window.addEventListener("blur", () => finish(false), {signal});
  });
}

export function installAdvancedTargeting() {
  installTargetingLaserSync();
  Hooks.once("ready", preloadCrosshairs);
  const actor = CONFIG.Actor.documentClass.prototype;
  for (const method of ["rollSkill", "rollAttribute"]) {
    wrapMethod(actor, method, function(original, trait, options = {}, ...args) {
      const action = getActionKey(options.item, options, null);
      const resistance = options.item?.system.actions?.additional?.[action]?.type === "resist";
      return withAdvancedTargeting({actor: this, item: options.item, action: action ?? undefined,
        skill: method === "rollSkill" ? args[0] ?? this.items.get(trait) : undefined,
        traitAction: options.effectFlags?.some(flag => ["support", "test"].includes(flag)),
        skip: options.suppressChat || options.sbsResistance || resistance || options.betterCombatSkipTargeting},
      () => original(trait, action ? {...options, sbsTargetingAction: action} : options, ...args));
    });
  }
  const item = CONFIG.Item.documentClass.prototype;
  wrapMethod(item, "rollDamage", function(original, options = {}) {
    const action = getActionKey(this, options, null);
    return withAdvancedTargeting({actor: this.actor, item: this, action: action ?? undefined, skip: options.suppressChat || !!options.sbeInlineTargetUuid
      || options.betterCombatSkipTargeting || !!options.betterCombatAttack}, () => original(action ? {...options, sbsTargetingAction: action} : options));
  });
  wrapMethod(item, "consume", function(original, ...args) {
    if (this.type !== "consumable") return original(...args);
    return withAdvancedTargeting({actor: this.actor, item: this, action: "consume"}, () => original(...args));
  });
  const helper = game.swade.itemChatCardHelper;
  for (const method of ["handleAction", "handleFormulaAction", "handleDamageAction", "handleAdditionalActions"]) {
    if (typeof helper[method] !== "function") continue;
    wrapMethod(helper, method, function(original, item, actor, action, ...args) {
      const key = method === "handleFormulaAction" ? "formula" : method === "handleDamageAction" ? "damage" : action;
      const extra = item.system.actions?.additional?.[key];
      const eligible = ["formula", "damage", "consume"].includes(key) || !!extra;
      return withAdvancedTargeting({actor, item, action: key, skip: !eligible},
        () => original(item, actor, action, ...args));
    });
  }
  wrapMethod(CONFIG.ChatMessage.dataModels.itemCard.prototype, "_handleButtonClick", function(original, event, button, html) {
    const item = this._item;
    const action = button.dataset.action;
    const extra = item?.system.actions?.additional?.[action];
    const eligible = ["formula", "damage", "consume"].includes(action) || !!extra;
    return withAdvancedTargeting({actor: item?.actor, item, action, skip: !eligible}, () => original(event, button, html));
  });
  Hooks.on("canvasTearDown", () => session?.cancel());
  for (const hook of ["createItem", "updateItem", "deleteItem"])
    Hooks.on(hook, item => { if (session && item.actor === session.source.actor) session.refreshLaser(); });
  Hooks.on("canvasPan", () => session?.invalidate());
  Hooks.on("deleteToken", token => {
    if (session?.source.document === token) session.cancel();
    else session?.invalidate(token);
  });
  for (const hook of ["updateToken", "createWall", "updateWall", "deleteWall", "updateScene"])
    Hooks.on(hook, document => { if (document === canvas.scene || document.parent === canvas.scene) session?.invalidate(document); });
  Hooks.on("renderApplicationV2", (app, root) => {
    const item = app.document;
    if (item?.documentName !== "Item") return;
    const sidebar = root.querySelector(".sheet-sidebar");
    if (sidebar && ["consumable", "action"].includes(item.type)) addRangeField(sidebar, "system.range", item.system.range, !app.isEditable);
    for (const action of root.querySelectorAll("details[data-action-id]")) {
      const id = action.dataset.actionId;
      const data = item.system.actions?.additional?.[id];
      const content = action.querySelector(".content");
      if (data && content && !data.resolved) addRangeField(content, `system.actions.additional.${id}.range`, data.range, !app.isEditable);
    }
  });
}
