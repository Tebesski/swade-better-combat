import {MODULE_ID} from "./shared.mjs";
import {installAdvancedTargeting, registerAdvancedTargeting, withAdvancedTargeting} from "./advanced-targeting.mjs";
import {installAttacks, attackOutcome, attackSource, copyAttackSource, damageProfiles, renderAttack, rollAdjustment, rollAttackDamage, spendStationResources, weaponDamageFormula} from "./attacks.mjs";
import {applyWounds, calculateDamage, canApplyDamage, damageTargets, installDamage, resolveMessageDamage} from "./damage.mjs";
import {damageBreakdown} from "./damage-breakdown.mjs";
import {maneuverDamageModifiers, registerManeuvers} from "./maneuvers.mjs";
import {ammoChoices, bonusDamageFormula, canManageCharge, damageOptions, installEquipment, isAmmunitionSupply, loadedAmmoInfo, loadedChargeInfo, reloadAmmo, servicePack, supplyFits, unloadAmmo, weaponRangeInput} from "./equipment.mjs";
import {canManageAmmo} from "./ammunition-manager.mjs";
import {manageEquipment, openReload, renderEquipment} from "./equipment-ui.mjs";
import {openChargeManager, openPack} from "./charge-manager.mjs";
import {openSupplyView} from "./supply-view.mjs";
import {installIllumination, registerIllumination} from "./illumination.mjs";
import {installTurnActions, registerTurnActions} from "./turn-actions.mjs";
import {installIncapacitation} from "./incapacitation.mjs";
import {installAmmunitionInventory, registerAmmunition} from "./ammunition-sheet.mjs";
import {ammunitionNote, renderAmmunitionNote} from "./ammunition-notes.mjs";
import {registerAttachmentType} from "./attachment-sheet.mjs";
import {attachmentFlags, installAttachmentPreparation, mountParent} from "./attachments.mjs";
import {editAttachmentEffect, installAttachmentEffectGuards} from "./attachment-effects.mjs";
import {registerAttachmentEffectLinks} from "./attachment-effect-links.mjs";
import {registerWeaponSounds} from "./weapon-sfx.mjs";
import {installLegacyCombat} from "./legacy-combat.mjs";
import {armorDefenseFor, installArmorCharges, spendArmorForDamage, waitForHitArmor} from "./armor-charges.mjs";
import {canRecoverShaken, installStunCharge, runStunChargeMacro, stunAfterDamage} from "./stun-charge.mjs";
import {registerBreachingSledgeMigration} from "./breaching-sledge.mjs";
import {installReactions, registerReactions} from "./reactions.mjs";
import {installPoweredOutcomes, poweredAfterDamage} from "./powered-outcomes.mjs";
import {installGearToggles} from "./gear-toggle.mjs";
import {aim, installAim} from "./aim.mjs";
import {aimActionId} from "./aim-library.mjs";
import {installSuppression, suppressionCosts, suppressiveFire, supportsSuppression} from "./suppressive-fire.mjs";
import {suppressionActionId} from "./suppression-library.mjs";
import {installEncounterSelection} from "./encounter-selection.mjs";
import {installBookGear} from "./book-gear.mjs";
import {registerCompendiumFolders} from "./compendium-folders.mjs";

Hooks.once("init", () => {
  registerAdvancedTargeting();
  registerIllumination();
  registerWeaponSounds();
  registerAmmunition();
  registerAttachmentType();
  registerReactions();
  registerTurnActions();
  registerCompendiumFolders();
});

Hooks.once("setup", () => {
  const nativeMacro = game.swade.rollItemMacro.bind(game.swade);
  Hooks.once("ready", () => installLegacyCombat(nativeMacro).catch(error => {
    console.error(`${MODULE_ID} | SWADE Tools compatibility`, error);
    ui.notifications.warn("Better Combat could not redirect SWADE Tools combat rolls.");
  }));
  registerManeuvers();
  installAmmunitionInventory();
  installAttachmentPreparation();
  installAttachmentEffectGuards();
  registerAttachmentEffectLinks();
  installEquipment(openReload);
  installGearToggles();
  installIllumination();
  installAttacks(openReload);
  installReactions();
  installAdvancedTargeting();
  installDamage();
  installArmorCharges();
  installPoweredOutcomes();
  installIncapacitation();
  installStunCharge();
  registerBreachingSledgeMigration();
  installTurnActions();
  installAim();
  installSuppression();
  installEncounterSelection();
  installBookGear();
  Hooks.on("renderApplicationV2", renderEquipment);
  Hooks.on("renderChatMessageHTML", renderAttack);
  Hooks.on("renderChatMessageHTML", renderAmmunitionNote);
  Hooks.on("swadeBetterEffectsAutomaticFlags", (item, flags) => flags.push(...attachmentFlags(item)));
  game.modules.get(MODULE_ID).api = Object.freeze({withAdvancedTargeting, copyAttackSource, attackOutcome, attackSource,
    rollAdjustment, rollAttackDamage, spendStationResources, maneuverDamageModifiers, damageProfiles, damageOptions, weaponDamageFormula, bonusDamageFormula, calculateDamage, damageTargets,
    resolveMessageDamage, damageBreakdown, ammunitionNote, canApplyDamage, applyWounds, canManageAmmo, isAmmunitionSupply,
    loadedAmmoInfo, ammoChoices, supplyFits, openReload, reloadAmmo, unloadAmmo, openPack, servicePack, mountParent, loadedChargeInfo, canManageCharge, openChargeManager, openSupplyView,
    manageEquipment, editAttachmentEffect, aim, suppressionCosts, suppressiveFire, supportsSuppression, weaponRangeInput,
    async libraryActions() {
      const pack = game.packs.get(MODULE_ID + ".actions");
      if (!pack?.visible) return [];
      return (await Promise.all([aimActionId, suppressionActionId].map(id => pack.getDocument(id)))).filter(Boolean);
    },
    armorDefenseFor, spendArmorForDamage, waitForHitArmor, canRecoverShaken, runStunChargeMacro, stunAfterDamage, poweredAfterDamage});
});
