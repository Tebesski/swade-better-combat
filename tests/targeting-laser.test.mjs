import test from "node:test";
import assert from "node:assert/strict";
import {activeLaser, createLaserCollision, installTargetingLaserSync, laserColor, laserIntersection} from "../scripts/targeting-laser.mjs";

test("a laser stops at the front of a rectangular or polygonal token", () => {
  const start = {x: 0, y: 4}, end = {x: 10, y: 4};
  assert.equal(laserIntersection(start, end, {x: 2, y: 2, width: 3, height: 5}), 0.2);
  const hex = {points: [3, 4, 4, 2, 6, 2, 7, 4, 6, 6, 4, 6]};
  assert.equal(laserIntersection(start, end, hex), 0.3);
  assert.equal(laserIntersection(start, {x: 2, y: 4}, hex), Infinity);
  assert.equal(laserIntersection({x: 0, y: 1}, {x: 10, y: 1}, hex), Infinity);
});

test("circular tokens clip against their arc, including when the beam begins inside", () => {
  const circle = {x: 5, y: 5, radius: 2, contains: (x, y) => Math.hypot(x - 5, y - 5) < 2};
  assert.equal(laserIntersection({x: 0, y: 5}, {x: 10, y: 5}, circle), 0.3);
  assert.equal(laserIntersection({x: 0, y: 3}, {x: 10, y: 3}, circle), 0.5);
  assert.equal(laserIntersection({x: 5, y: 5}, {x: 10, y: 5}, circle), 0);
  assert.equal(laserIntersection({x: 0, y: 2}, {x: 10, y: 2}, circle), Infinity);
});

test("laser colours use six-digit hex with a visible default", () => {
  assert.equal(laserColor("#ABCDEF"), "#abcdef");
  assert.equal(laserColor("none"), "#ff3949");
  assert.equal(laserColor(["#abcdef"]), "#ff3949");
});

test("stationary laser animation reuses its collision until geometry or vision changes", () => {
  const hooks = new Map();
  globalThis.Hooks = {once() {}, on(name, callback) {
    if (!hooks.has(name)) hooks.set(name, []);
    hooks.get(name).push(callback);
  }};
  globalThis.PIXI = {Rectangle: class {}};
  let queries = 0;
  const wall = {coords: [5, -2, 5, 2], edge: {sight: 1}};
  globalThis.canvas = {tokens: {quadtree: {getObjects() { queries++; return []; }}}, walls: {placeables: [wall]},
    visibility: {tokenVision: false}};
  installTargetingLaserSync();
  const collide = createLaserCollision({document: {elevation: 0}});
  const origin = {x: 0, y: 0}, cursor = {x: 10, y: 0};
  for (let index = 0; index < 60; index++) assert.equal(collide(origin, cursor).point.x, 5);
  assert.equal(queries, 1);
  wall.isOpen = true;
  hooks.get("refreshWall")[0]();
  assert.equal(collide(origin, cursor).point.x, 10);
  hooks.get("sightRefresh")[0]();
  collide(origin, cursor);
  collide(origin, {x: 12, y: 0});
  assert.equal(queries, 4);
});

test("laser sights follow the acting weapon, switched-on gear, or equipped armor", () => {
  globalThis.CONFIG = {SWADE: {CONST: {EQUIP_STATE: {CARRIED: 1}}}};
  const actor = {items: []};
  const item = (id, type, flags, system = {}) => ({id, type, actor, system, getFlag: (_scope, key) => flags[key]});
  const weapon = item("gun", "weapon", {});
  const armor = item("armor", "armor", {}, {equipStatus: 3});
  const red = {enabled: true, color: "#ff3949"};
  const green = {enabled: true, color: "#46ffb0"};
  const blue = {enabled: true, color: "#68baff"};
  const weaponFlags = {mountedTo: weapon.id, attachment: {toggleable: true, laser: red}};
  const gearFlags = {gearToggleState: {id: "on"}, gearToggle: {enabled: true, laser: green}};
  actor.items = [weapon, armor,
    item("scope", "swade-better-combat.attachment", weaponFlags),
    item("light", "gear", gearFlags, {quantity: 1}),
    item("armor-laser", "swade-better-combat.attachment", {mountedTo: armor.id, attachment: {toggleable: true, laser: blue}})];
  assert.equal(activeLaser(actor, weapon), red);
  weaponFlags.attachmentOff = true;
  assert.equal(activeLaser(actor, weapon), green);
  delete gearFlags.gearToggleState;
  assert.equal(activeLaser(actor, weapon), blue);
  armor.system.equipStatus = 1;
  assert.equal(activeLaser(actor, weapon), null);
});
