import test from "node:test";
import assert from "node:assert/strict";
import {activeLaser, createLaserCollision, createTargetingLaser, installTargetingLaserSync, laserColor, laserIntersection} from "../scripts/targeting-laser.mjs";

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

test("a stationary laser reuses its collision until geometry or vision changes", () => {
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

test("laser visibility tests stop at the nearest visible wall even when candidates arrive out of order", () => {
  let checks = 0;
  const walls = [15, 5, 10].map(x => ({coords: [x, -2, x, 2], edge: {sight: 1}}));
  globalThis.PIXI = {Rectangle: class {}};
  globalThis.canvas = {tokens: {placeables: []}, walls: {placeables: walls},
    visibility: {tokenVision: true, testVisibility(point) { checks++; return point.x > 6; }}};
  const collide = createLaserCollision({document: {elevation: 0}});
  assert.equal(collide({x: 0, y: 0}, {x: 20, y: 0}).point.x, 10);
  assert.equal(checks, 3);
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

test("static beams schedule only on changes and share keepalives without reading layout", t => {
  const keys = ["document", "window", "canvas", "game", "CONFIG", "PIXI", "Hooks", "performance",
    "requestAnimationFrame", "cancelAnimationFrame", "setTimeout", "clearTimeout"];
  const previous = Object.fromEntries(keys.map(key => [key, globalThis[key]]));
  t.after(() => Object.assign(globalThis, previous));
  const matrix = {a: 1, b: 0, c: 0, d: 1, tx: 0, ty: 0};
  const reads = {bounds: 0, project: 0, unproject: 0, transform: 0, paint: 0, sent: 0};
  let tint;
  const ctx = {setTransform() {}, clearRect() { reads.paint++; }, createLinearGradient: () => ({addColorStop() {}}), fillRect() {}};
  let overlays = 0;
  const board = {after() { overlays++; }, getBoundingClientRect() { reads.bounds++; return {x: 0, y: 0, width: 300, height: 200}; }};
  const callbacks = new Map();
  const timers = new Map(), hooks = new Map(), windowEvents = new Map();
  let sequence = 0, clock = 0;
  Object.assign(globalThis, {
    document: {createElement: () => ({dataset: {}, style: {set transform(_value) { reads.transform++; }},
      setAttribute() {}, getContext: () => ctx, remove() {}})},
    window: {devicePixelRatio: 1, addEventListener: (key, callback) => windowEvents.set(key, callback)},
    Hooks: {once() {}, on: (key, callback) => hooks.set(key, callback)},
    performance: {now: () => clock},
    requestAnimationFrame(callback) { callbacks.set(++sequence, callback); return sequence; },
    cancelAnimationFrame(id) { callbacks.delete(id); },
    setTimeout(callback, delay) { timers.set(++sequence, {callback, due: clock + delay}); return sequence; },
    clearTimeout(id) { timers.delete(id); },
    canvas: {stage: {worldTransform: matrix}, tokens: {placeables: []},
      clientCoordinatesFromCanvas(point) { reads.project++; return {x: point.x * matrix.a + matrix.tx, y: point.y}; },
      canvasCoordinatesFromClient(point) { reads.unproject++; return {x: (point.x - matrix.tx) / matrix.a, y: point.y}; }},
    game: {user: {id: "gm"}, modules: new Map([["swade-better-effects", {api: {activeVisorTint: () => tint}}]]),
      socket: {emit() { reads.sent++; }}},
    CONFIG: {SWADE: {CONST: {EQUIP_STATE: {CARRIED: 1}}}},
    PIXI: {Rectangle: class {
      constructor(x, y, width, height) { Object.assign(this, {x, y, width, height}); }
      contains(x, y) { return x >= this.x && x <= this.x + this.width && y >= this.y && y <= this.y + this.height; }
    }}
  });
  installTargetingLaserSync();
  const gear = {type: "gear", system: {quantity: 1}, getFlag: (_scope, key) => ({
    gearToggle: {enabled: true, laser: {enabled: true, color: "#ff0000"}}, gearToggleState: {id: "on"}
  })[key]};
  const source = {actor: {items: [gear]}, document: {parent: {id: "scene"}}, center: {x: 20, y: 20}};
  const beams = ["one", "two"].map(id => createTargetingLaser({...source, id}, undefined, board));
  const pointer = {clientX: 180, clientY: 20};
  const inactive = createTargetingLaser({...source, id: "inactive", actor: {items: []}}, undefined, board);
  inactive.point(pointer);
  assert.equal(overlays, 0);
  const draw = now => {
    clock = now;
    for (const [id, {callback, due}] of [...timers]) if (due <= now && timers.delete(id)) callback();
    const active = [...callbacks.values()];
    callbacks.clear();
    for (const callback of active) callback(now);
  };
  for (const beam of beams) beam.point(pointer);
  assert.equal(overlays, 2);
  for (let index = 0; index < 60; index++) draw(40 * index);
  assert.deepEqual(reads, {bounds: 1, project: 4, unproject: 2, transform: 2, paint: 2, sent: 4});
  assert.equal(callbacks.size, 0);
  matrix.tx = 10;
  hooks.get("canvasPan")();
  draw(2400);
  assert.deepEqual(reads, {bounds: 2, project: 8, unproject: 4, transform: 4, paint: 4, sent: 6});
  beams[0].point({clientX: 190, clientY: 20});
  draw(2440);
  draw(2480);
  assert.equal(reads.paint, 5);
  assert.equal(reads.sent, 7); // The final pointer update is sent even if it stops within the send interval.
  window.devicePixelRatio = 2;
  windowEvents.get("resize")();
  draw(2520);
  assert.equal(reads.paint, 7);
  tint = "green";
  hooks.get("initializeVisionMode")();
  draw(2560);
  assert.equal(reads.paint, 9);
  for (const beam of beams) beam.destroy();
  inactive.destroy();
  assert.equal(callbacks.size, 0);
  assert.equal(timers.size, 0);
});
