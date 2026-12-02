import test from "node:test";
import assert from "node:assert/strict";
import {aimCredit, aimTransition} from "../scripts/aim.mjs";

test("Aim becomes ready on the actor's next turn and expires at its end", () => {
  const turn = (round, combatantId) => ({round, combatantId});
  const state = {combatantId: "aiming", phase: "aiming", round: 1};
  assert.equal(aimTransition(state, turn(1, "aiming"), turn(1, "aiming")), null);
  assert.equal(aimTransition(state, turn(1, "aiming"), turn(1, "foe")), "waiting");
  state.phase = "waiting";
  assert.equal(aimTransition(state, turn(1, "foe"), turn(2, "another-foe")), null);
  assert.equal(aimTransition(state, turn(2, "another-foe"), turn(2, "aiming")), "ready");
  state.phase = "ready";
  assert.equal(aimTransition(state, turn(2, "aiming"), turn(2, "foe")), "remove");
  state.phase = "aiming";
  assert.equal(aimTransition(state, turn(1, "aiming"), turn(2, "aiming")), "ready");
  assert.equal(aimTransition(state, turn(1, null), turn(2, "aiming")), "ready");
});

test("Aim counts only active Range, Cover, Called Shot, Scale, and Speed penalties", () => {
  globalThis.CONFIG = {SWADE: {rollModifiers: {
    range: {modifiers: {medium: {label: "SWADE.Range.Medium"}}},
    cover: {modifiers: {light: {label: "SWADE.Cover.Light"}}}
  }}};
  globalThis.game = {i18n: {format: () => "Called Shot", localize: key => ({
    "SWADE.Range.Medium": "Translated Range",
    "SWADE.Cover.Light": "Translated Cover",
    "SWADE.ScaleDifference": "Translated Scale"
  })[key] ?? key}};
  const penalties = [
    {label: "Translated Range", value: -2}, {label: "Translated Cover", value: -2},
    {label: "Cover from a region", value: -2, flags: ["heavy-cover-penalty"]},
    {label: "Called Shot (Head)", value: -2}, {label: "Translated Scale", value: -2},
    {label: "Speed", value: -2}, {label: "Light Cover", value: -2}
  ];
  for (const penalty of penalties) assert.equal(aimCredit("penalties", [penalty]), 2, penalty.label);
  assert.equal(aimCredit("penalties", penalties), 4);
  assert.equal(aimCredit("penalties", [{label: "Range", value: -2, ignore: true}, {label: "Fatigue", value: -2},
    {label: "Speed", value: 2}, {label: "Aim", value: -2, aim: true}]), 0);
  assert.equal(aimCredit("bonus", []), 2);
});
