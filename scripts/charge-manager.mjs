import {MODULE_ID, report} from "./shared.mjs";
import {canManageCharge, chargeSupply, compatibleSupplies, discardablePack, equipmentData, isCombatSupply, loadedChargeInfo,
  powerState, servicePack, supplyFits, withInventory} from "./equipment.mjs";
import {legacyPoweredActions, poweredActionAvailability} from "./powered-actions.mjs";
import {openPoweredActionDescription, showSupplyMechanics, supplyDescription, supplySummary} from "./supply-view.mjs";
import {chassisConfig, chassisMod} from "./chassis.mjs";

const {ApplicationV2, HandlebarsApplicationMixin, DialogV2} = foundry.applications.api;
const windows = new WeakMap();
const escape = value => foundry.utils.escapeHTML(String(value ?? ""));

function chargeChoices(item) {
  return compatibleSupplies(item, "pack").map(source => ({source, ...chargeSupply(source, {host: item, includeApplications: false})}))
    .filter(entry => entry.usable);
}

export async function openPack(item) {
  if (!canManageCharge(item)) return false;
  const {pack, needsReplacement} = equipmentData(item);
  const choices = chargeChoices(item);
  if (!choices.length) {
    ui.notifications.warn("No compatible charges are available in this actor’s inventory.");
    return false;
  }
  const replacingSpent = discardablePack(pack, item) || needsReplacement;
  const action = pack ? "Switch charge" : replacingSpent ? "Replace charge" : "Load charge";
  const id = await DialogV2.wait({
    window: {title: item.name + " · " + action}, classes: ["standard-form", "better-combat-ammo-window", "better-combat-supply-window"], position: {width: 410},
    content: `<div class="better-combat-load-picker"><select name="source" aria-label="Charge">
      ${choices.map(({source, charge, profile, quantity}) =>
        `<option value="${escape(source.id)}">${escape(source.name)}${profile.capacity ? ` · ${charge}/${profile.capacity}` : ""} · ${quantity} available</option>`).join("")}
      </select><button type="button" data-charge-details>Details</button></div>
      ${replacingSpent ? '<p class="hint">Installing a replacement takes one action.</p>' : ""}`,
    render: (_event, app) => {
      const select = app.element.querySelector('[name="source"]');
      app.element.querySelector("[data-charge-details]").addEventListener("click", () => {
        const {source, profile} = choices.find(choice => choice.source.id === select.value);
        void showSupplyMechanics({name: source.name, img: source.img, uuid: source.uuid, profile}, true).catch(report);
      });
    },
    buttons: [{action: "load", label: action, default: true, callback: (_event, button) => new FormData(button.form).get("source")},
      {action: "cancel", label: game.i18n.localize("Cancel"), callback: () => false}], rejectClose: false
  });
  if (!id) return false;
  return installSelectedPack(item, id, pack?.id ?? null, replacingSpent);
}

async function installSelectedPack(item, id, packId, replacingSpent) {
  const installed = await servicePack(item, packId ? "replace" : "install", id, packId);
  if (installed === false) ui.notifications.warn("The loaded charge or reserve changed. Review the updated charges.");
  if (installed && replacingSpent) {
    await ChatMessage.create({speaker: ChatMessage.getSpeaker({actor: item.actor}),
      content: `<p>Replaced the charge in <strong>${escape(item.name)}</strong> (one action).</p>`},
    {messageMode: game.settings.get("core", "messageMode")});
  }
  return installed;
}

class ChargeManager extends HandlebarsApplicationMixin(ApplicationV2) {
  static DEFAULT_OPTIONS = {
    classes: ["better-combat-ammo-window", "better-combat-supply-window"], position: {width: 435}, window: {resizable: true},
    actions: {
      load() {
        const id = this.element.querySelector("[data-charge-choice]")?.value;
        const {packId, replacingSpent} = this;
        if (id) return this.perform(async () => {
          if (await installSelectedPack(this.item, id, packId, replacingSpent)) this.selectedCharge = undefined;
        });
      },
      unload() { return this.perform(() => servicePack(this.item, "remove", null, this.packId)); },
      recharge() { return this.perform(() => servicePack(this.item, "recharge", null, this.packId)); },
      details(event) {
        event.preventDefault();
        const info = loadedChargeInfo(this.item);
        if (info?.profile) return showSupplyMechanics(info, true).catch(report);
      },
      togglePower(_event, button) {
        const id = button.dataset.rule;
        const packId = this.packId;
        return this.perform(() => withInventory(this.item.actor, async () => {
          const data = equipmentData(this.item);
          if (!canManageCharge(this.item) || data.pack?.id !== packId) return;
          const {active} = powerState(this.item);
          const rule = poweredActionAvailability(this.item, data, active).find(entry => entry.id === id);
          if (!rule || rule.blocked) return;
          const actions = legacyPoweredActions(this.item, data).map(action =>
            action.id === id ? {...action, automatic: false, armed: !rule.armed} : action);
          await this.item.setFlag(MODULE_ID, "equipment.poweredActions", actions);
          this.changedRule = id;
        }));
      }
    }
  };
  static PARTS = {main: {template: `modules/${MODULE_ID}/templates/charge-manager.hbs`}};

  get title() { return this.item.name + " · Manage charges"; }

  async _prepareContext() {
    const data = equipmentData(this.item);
    const {pack, active, expiresAt} = powerState(this.item);
    this.packId = pack?.id ?? null;
    this.replacingSpent = discardablePack(pack, this.item) || data.needsReplacement;
    const info = loadedChargeInfo(this.item);
    this.reserveDeadlines = [];
    this.reserveIds = new Set();
    this.expiresAt = undefined;
    if (!info) return {};
    const rules = this.item.type === "gear" ? [] : poweredActionAvailability(this.item, data, active);
    const actions = rules.map(rule => ({
      ...rule, state: rule.blocked ? "blocked" : rule.armed ? "armed" : "idle",
      chargeLabel: rule.mode === "continuous" ? "Continuous" : `${rule.chargeCost} ${rule.chargeCost === 1 ? "Charge" : "Charges"}`,
      hint: rule.description?.trim() || "No description provided."
    }));
    const reserve = compatibleSupplies(this.item, "pack");
    this.reserveIds = new Set(reserve.map(source => source.id));
    const choices = reserve.flatMap(source => {
      const {charge, profile, quantity, usable, effectiveExpiry} = chargeSupply(source, {host: this.item, includeApplications: false});
      if (Number.isFinite(effectiveExpiry)) this.reserveDeadlines.push(effectiveExpiry);
      if (!usable) return [];
      return [{id: source.id, label: source.name + (profile.capacity ? ` · ${charge}/${profile.capacity} charges` : "")
        + (quantity > 1 ? ` · ×${quantity}` : ""),
        preview: supplySummary(profile, true)}];
    });
    const canSwitch = choices.length > 0;
    if (pack) choices.unshift({id: "", label: info.name, preview: ""});
    const selected = choices.find(choice => choice.id === this.selectedCharge) ?? choices[0];
    if (selected) selected.selected = true;
    const minutes = Math.ceil(info.timeLeft / 60);
    this.expiresAt = info.charging ? pack.readyAt : expiresAt;
    this.remainingMinutes = minutes;
    return {...info, actions, hasPack: !!pack, minutes, choices, preview: selected?.preview,
      canPick: choices.length > 1, canLoad: !!selected?.id, canSwitch,
      loadLabel: this.replacingSpent ? "Replace charge" : "Load charge",
      description: await supplyDescription(this.item, info.description),
      canRecharge: pack && !info.charging && !pack.burned && !pack.profile.expendable && pack.profile.capacity &&
        (chassisConfig(this.item) || info.status === "Expired" || pack.charge < pack.profile.capacity)};
  }

  async _onFirstRender(context, options) {
    await super._onFirstRender(context, options);
    const refresh = () => {
      if (!this.rendered || this.busy || this.refreshFrame != null) return;
      this.refreshFrame = requestAnimationFrame(() => {
        this.refreshFrame = null;
        if (this.rendered && !this.busy) {
          const focused = this.element.ownerDocument.activeElement;
          this.restoreChargeFocus = focused?.matches("[data-charge-choice]") && this.element.contains(focused);
          void this.render().catch(report);
        }
      });
    };
    this.hooks = ["createItem", "updateItem", "deleteItem"].map(event => [event, Hooks.on(event, item => {
      if (item.uuid === this.item.uuid && event === "deleteItem") return void this.close().catch(report);
      if (item.uuid === this.item.uuid || item.actor?.uuid === this.item.actor?.uuid
        && (chassisMod(item)?.battery || this.reserveIds.has(item.id) || supplyFits(this.item, item, "pack"))) refresh();
    })]);
    for (const event of ["createActiveEffect", "updateActiveEffect", "deleteActiveEffect"]) this.hooks.push([event, Hooks.on(event, effect => {
      const source = effect.parent;
      if (source?.actor?.uuid === this.item.actor?.uuid && isCombatSupply(source) && supplyFits(this.item, source, "pack")) refresh();
    })]);
    this.hooks.push(["updateWorldTime", Hooks.on("updateWorldTime", (time, delta) => {
      const crossed = deadline => (time >= deadline) !== (time - delta >= deadline);
      if (Number.isFinite(this.expiresAt) && crossed(this.expiresAt)
        || this.reserveDeadlines.some(crossed)) return refresh();
      if (!Number.isFinite(this.expiresAt) || !this.rendered) return;
      const minutes = Math.max(0, Math.ceil((this.expiresAt - time) / 60));
      if (minutes === this.remainingMinutes) return;
      this.remainingMinutes = minutes;
      const timer = this.element.querySelector("[data-charge-remaining]");
      if (timer) timer.textContent = minutes;
    })]);
  }

  async _onRender(context, options) {
    await super._onRender(context, options);
    this.element.querySelector(".better-combat-charge-actions")?.addEventListener("contextmenu", event => {
      const row = event.target.closest("[data-power-description]");
      if (!row) return;
      event.preventDefault();
      event.stopPropagation();
      void openPoweredActionDescription(this.item, row.dataset.powerDescription)?.catch(report);
    });
    const choice = this.element.querySelector("[data-charge-choice]");
    if (this.restoreChargeFocus) choice?.focus({preventScroll: true});
    this.restoreChargeFocus = false;
    choice?.addEventListener("change", () => {
      this.selectedCharge = choice.value;
      const preview = this.element.querySelector("[data-charge-preview]");
      preview.textContent = choice.selectedOptions[0]?.dataset.preview ?? "";
      preview.hidden = !preview.textContent;
      this.element.querySelector('[data-action="load"]').disabled = !choice.value;
    });
    const info = this.element.querySelector("a[data-action=details]");
    info?.addEventListener("keydown", event => {
      if (!["Enter", " "].includes(event.key)) return;
      event.preventDefault();
      event.stopPropagation();
      info.click();
    });
    if (this.changedRule) {
      this.element.querySelector(`[data-rule="${CSS.escape(this.changedRule)}"]:enabled`)?.focus({preventScroll: true});
      this.changedRule = null;
    }
  }

  async _onClose(options) {
    for (const [event, id] of this.hooks ?? []) Hooks.off(event, id);
    if (this.refreshFrame != null) cancelAnimationFrame(this.refreshFrame);
    this.refreshFrame = null;
    this.hooks = [];
    await super._onClose(options);
  }

  async perform(work) {
    if (this.busy || !canManageCharge(this.item)) return;
    this.busy = true;
    try { return await work(); }
    catch (error) { report(error); }
    finally {
      this.busy = false;
      if (this.rendered) await this.render();
    }
  }
}

export function openChargeManager(item) {
  if (!canManageCharge(item)) return;
  let app = windows.get(item);
  if (!app) {
    app = new ChargeManager();
    app.item = item;
    windows.set(item, app);
  }
  return app.render({force: true});
}
