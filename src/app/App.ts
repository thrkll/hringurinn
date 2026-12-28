/**
 * Application and game loop.
 *
 * Physics runs at a fixed timestep (config.physics.timestep); the vehicle is drawn at a pose
 * interpolated between the last two physics states, so motion is smooth at any frame rate.
 * Terrain streaming and rendering run once per frame.
 */
import * as THREE from 'three';
import { AudioEngine } from '../audio/AudioEngine.ts';
import { CameraRig } from '../camera/CameraRig.ts';
import { PhotoMode } from '../camera/PhotoMode.ts';
import { FreeCamera } from '../camera/FreeCamera.ts';
import { cars, config, type CarId } from '../config.ts';
import { GeoReference } from '../geo/GeoReference.ts';
import { gpuName, PerfMonitor } from '../perf/PerfMonitor.ts';
import { loadRapier, PhysicsWorld } from '../physics/PhysicsWorld.ts';
import { Environment } from '../render/Environment.ts';
import { createRoadMaterial, setRoadOrigin } from '../render/RoadMaterial.ts';
import { createFurnitureMaterial } from '../render/FurnitureMaterial.ts';
import { setDetailOrigin, setDetailStrength } from '../render/TerrainMaterial.ts';
import { loadManifest, TileIndex } from '../terrain/manifest.ts';
import { Buildings } from '../render/Buildings.ts';
import { StreetLights } from '../render/StreetLights.ts';
import { GroundMap } from '../render/GroundMap.ts';
import { CarEffects } from '../render/CarEffects.ts';
import { CarHealth } from '../vehicle/Damage.ts';
import { TreeSurvey } from '../render/TreeSurvey.ts';
import { GroundScatter } from '../render/GroundScatter.ts';
import { RoadNetwork } from '../terrain/RoadNetwork.ts';
import { BridgeColliders } from '../physics/BridgeColliders.ts';
import { RailColliders } from '../physics/RailColliders.ts';
import { TerrainManager } from '../terrain/TerrainManager.ts';
import { Hud } from '../ui/Hud.ts';
import type { Menu } from '../ui/Menu.ts';
import { AutoQuality, type SettingsStore } from '../ui/settings.ts';
import { SurfaceModel } from '../vehicle/Surfaces.ts';
import { WaterModel } from '../vehicle/Water.ts';
import { Minimap } from '../ui/Minimap.ts';
import { type Season, seasons, SkyController, type Weather, weathers } from '../render/SkyController.ts';
import { SunShadow } from '../render/SunShadow.ts';
import { choiceName, SEASON_CHOICES, TIME_CHOICES, WEATHER_CHOICES, type Choice } from '../ui/Menu.ts';
import { kmh, tr } from '../ui/i18n.ts';
import { PlaceGuide } from '../ui/PlaceGuide.ts';
import { VehiclePhysics, type DriveInput } from '../vehicle/VehiclePhysics.ts';
import { CAR_LAMP, CAR_SUN, VehicleView } from '../vehicle/VehicleView.ts';
import { Input, PAD } from './Input.ts';

type State = 'loading' | 'driving';

export class App {
  private readonly env: Environment;
  private readonly geo: GeoReference;
  private readonly terrain: TerrainManager;
  private readonly hud: Hud;
  private readonly input = new Input();
  private readonly perf = new PerfMonitor();
  private readonly chase: CameraRig;
  private readonly free: FreeCamera;
  private readonly photo = new PhotoMode();
  private view = new VehicleView();
  private readonly garage = new Map<CarId, VehicleView>();
  private physics: PhysicsWorld | null = null;
  private vehicle: VehiclePhysics | null = null;
  private state: State = 'loading';
  /** Shaders compiled before the first drive (warmShaders). */
  private warm: 'idle' | 'compiling' | 'done' = 'idle';
  private warmSince = 0;
  /** Materials of meshes that do not exist yet when driving starts (road ribbons). */
  private readonly warmMaterials: THREE.Material[] = [];
  private paused = false;
  private accumulator = 0;
  private last = 0;
  private readonly spawn: { x: number; z: number; heading: number };
  /** Where this session starts: the saved position (src/config.ts save) or the region's spawn. */
  private readonly start: { x: number; z: number; heading: number };
  private saveTimer = 0;
  /** The session started from a saved position. */
  private readonly resumed: boolean;
  private readonly drive: DriveInput = { throttle: 0, brake: 0, steer: 0, handbrake: false };
  // Interpolation state (previous and current physics poses).
  private readonly prevPos = new THREE.Vector3();
  private readonly currPos = new THREE.Vector3();
  private roarTimer = 0;
  private readonly prevRot = new THREE.Quaternion();
  private readonly currRot = new THREE.Quaternion();
  private readonly vehiclePos = new THREE.Vector3();
  /** Streaming focus: the camera moved ahead along the smoothed vehicle velocity (config.terrain.lookahead*). */
  private readonly focusAhead = new THREE.Vector3();
  private readonly lastVehiclePos = new THREE.Vector3();
  private readonly smoothVel = new THREE.Vector3();
  /** The cover over the view while the ground streams in (at start and after a jump). */
  private readonly fade = { el: document.getElementById('fade'), covering: true, until: 0 };
  // Driving surfaces: per-wheel surface index and the blended grip and rolling resistance.
  private readonly roads: RoadNetwork | null;
  private readonly scatter: GroundScatter;
  private readonly buildings: Buildings;
  private readonly rails: RailColliders | null;
  private readonly bridgeColliders: BridgeColliders | null;
  private readonly lights: StreetLights;
  private readonly ground: GroundMap;
  private readonly headFwd = new THREE.Vector3();
  private readonly placeSpot = { x: 0, z: 0 };
  private readonly pendingPlace = { active: false, x: 0, z: 0, heading: 0, roadId: -1, refY: Infinity };
  private readonly surfaces: SurfaceModel;
  private readonly wheelSurface = new Int32Array(4);
  private readonly audio = new AudioEngine();
  private readonly wheelGrip = new Float64Array(4).fill(1);
  private readonly wheelResist = new Float64Array(4);
  private readonly wheelPoint = { x: 0, y: 0, z: 0 };
  // Wheel spray and dust: effect kind per surface index (0 none, 2 light dust, 3 dark grit).
  private wheelKick = new Uint8Array(0);
  private readonly kickPoint = { x: 0, y: 0, z: 0 };
  private viewportKey = 0;
  private surfaceTimer = Infinity; // sample on the first step
  /** Share of the wheels on a road (scripts read it). */
  roadShare = 0;
  // Share of the wheels on a road drawn config.roads.lift above the terrain they touch, and the
  // eased height the car is drawn above its physics pose so its tyres sit on that road (not on
  // surfaces with their own heights and colliders, which are where they are drawn).
  private liftShare = 0;
  private drawLift = 0;
  // Last position on a road (scene x, z, heading): where a vehicle that sinks in the sea is put back.
  private readonly lastRoad = { x: 0, z: 0, heading: 0, valid: false };
  /** Car health from impacts, and its smoke/fire/explosion effects. */
  readonly health = new CarHealth();
  private readonly effects = new CarEffects();
  /** Engine bay in the car frame (where smoke comes from). */
  private readonly bay = new THREE.Vector3();
  private chassis = -1;
  private readonly onContact = (h1: number, h2: number, force: number): void => {
    if (this.vehicle && this.jumpGrace <= 0 && (h1 === this.chassis || h2 === this.chassis)) this.health.contact(force, config.physics.timestep, this.vehicle.massKg);
  };
  /** Seconds left without crash damage after a cheat jump. */
  private jumpGrace = 0;
  private underwater = 0;
  /** Time of day and weather. */
  private readonly sky: SkyController;
  /** Terrain sun shadows around the camera. */
  private readonly sunShadow: SunShadow;
  // Finding your way: place names, discoveries and the minimap.
  private readonly places: PlaceGuide;
  private readonly minimap: Minimap;
  // Water (src/vehicle/Water.ts): depth under the car, drowned engine, respawn.
  private readonly water: WaterModel;
  private waterDepth = 0;
  /** The sea's part of waterDepth (m). */
  private seaDepth = 0;
  private drownTime = 0;
  private drowned = -1;
  private waterWarned = false;
  /** The roll-it-back hint has been shown for this overturn. */
  private flipHinted = false;
  // Region edge in projected coordinates (west, south, east, north) and a reused velocity.
  private readonly bounds: number[];
  private readonly edgeVel = { x: 0, y: 0, z: 0 };
  private edgeWarned = false;
  private gpu = '';
  // Start and pause menu, settings (src/ui/). The pause menu freezes the simulation.
  private readonly menu: Menu;
  private readonly settings: SettingsStore;
  private readonly autoQuality = new AutoQuality();

  static async start(canvas: HTMLCanvasElement, menu: Menu, settings: SettingsStore): Promise<App> {
    // Absolute URL: tile requests are made from a worker, which resolves relative URLs
    // against its own script location rather than the page.
    const baseUrl = new URL(`${config.terrainBaseUrl}${config.region}/`, document.baseURI).href;
    const rapier = loadRapier(); // in parallel with the manifest
    const manifest = await loadManifest(baseUrl);
    const app = new App(canvas, new TileIndex(manifest, baseUrl), menu, settings);
    app.coverGround(); // in the sky's colour until the ground near the car is drawn
    const initial = settings.values.car;
    const ready = Promise.all([rapier, app.view.load(initial)]).then(([R]) => {
      app.garage.set(initial, app.view);
      app.view.setPaint(app.paintColour(initial));
      app.view.setChristmas(settings.values.christmas);
      app.initPhysics(R);
    });
    ready.catch((err) => app.fatal(err));
    menu.onRoadReset = () => app.resetToRoad();
    menu.onPaint = (id) => app.garage.get(id)?.setPaint(app.paintColour(id));
    menu.onCar = async (id) => {
      await ready;
      await app.switchCar(id);
    };
    return app;
  }

  private constructor(canvas: HTMLCanvasElement, index: TileIndex, menu: Menu, settings: SettingsStore) {
    const m = index.manifest;
    this.env = new Environment(canvas);
    const saved = App.loadSave();
    this.geo = new GeoReference(m, saved ? { x: saved.x, y: saved.y } : undefined);
    const roadMaterial = m.roads ? createRoadMaterial(this.env.atmosphere, m.roads.classes, this.env.terrainMaterial.userData.detail, this.env.renderer) : null;
    const furnitureMaterial = m.roads ? createFurnitureMaterial(this.env.atmosphere) : null;
    this.terrain = new TerrainManager(index, this.geo, this.env.terrainMaterial, roadMaterial, furnitureMaterial, config.water.draw ? this.env.water.tiles : null, this.env.water.mist);
    this.warmMaterials.push(this.env.water.tiles, this.env.water.sea);
    if (roadMaterial) this.warmMaterials.push(roadMaterial);
    if (furnitureMaterial) this.warmMaterials.push(furnitureMaterial);
    this.env.scene.add(this.terrain.group);
    if (m.elevation.min <= m.seaLevel) this.env.addWater(m.seaLevel);
    this.hud = new Hud(m);
    const [w, s, e, n] = m.grid.boundsLonLat;
    this.sky = new SkyController(this.env, (w + e) / 2, (s + n) / 2);
    this.sunShadow = new SunShadow((x, z) => this.terrain.sampler.terrainAt(x, z));
    this.env.atmosphere.uniforms.uSunShadow.value = this.sunShadow.texture;
    this.env.atmosphere.uniforms.uShadowRect.value = this.sunShadow.rect;
    this.menu = menu;
    this.settings = settings;
    menu.setCredits(m);
    menu.onSettings = () => this.applySettings();
    menu.onDrive = () => {
      this.autoQuality.reset();
      if (!this.free.enabled) this.chase.input.requestLock(); // mouse look; the click is the user gesture
    };
    this.applySettings();
    // Pause when the tab is hidden (not with ?menu=0: the browser scripts must keep driving).
    document.addEventListener('visibilitychange', () => {
      if (document.hidden && config.ui.menu && !menu.isOpen && this.state === 'driving' && !this.photo.active) menu.open('pause');
    });
    // Scene → grid coordinates, for the road files and the land-cover grid.
    const offsetX = this.geo.projectedX(0) - m.grid.originX;
    const offsetZ = m.grid.originY - this.geo.projectedY(0);
    this.roads = m.roads ? new RoadNetwork(index, offsetX, offsetZ) : null;
    if (this.roads) {
      const roads = this.roads;
      this.terrain.sampler.surface = (x, z) => roads.surfaceHeight(x, z);
    }
    this.surfaces = new SurfaceModel(index, offsetX, offsetZ, this.roads, (key) => this.terrain.materials(key));
    this.places = new PlaceGuide(config.region, (gx, gz) => this.terrain.sampler.heightAt(gx - this.surfaces.offsetX, gz - this.surfaces.offsetZ));
    if (m.places) this.places.load(new URL(m.places.path, index.baseUrl).href).catch((err) => console.warn('Place names unavailable', err));
    this.places.onDiscover = () => this.audio.chime();
    menu.setPlaces(() => this.places.list());
    this.minimap = new Minimap(m.landcover?.materials ?? [], (x, z) => this.surfaces.materialAt(x, z), (x, z) => this.terrain.sampler.terrainAt(x, z), this.roads, this.places);
    this.minimap.setVisible(settings.values.showMap);
    this.minimap.onPick = (x, z) => this.jumpTo(x, z);
    this.water = new WaterModel((x, z) => this.terrain.sampler.heightAt(x, z), (x, z) => this.terrain.sampler.waterAt(x, z), m.seaLevel);
    this.bounds = m.grid.bounds;
    this.buildings = new Buildings(index, this.geo, this.terrain.sampler, this.env.atmosphere);
    this.env.scene.add(this.buildings.group);
    const survey = index.manifest.trees && config.rocks.trees.survey.on ? new TreeSurvey(index) : null;
    survey?.start(index.baseUrl);
    this.scatter = new GroundScatter(index, this.geo, this.terrain.sampler, this.surfaces, this.roads, this.env.atmosphere, this.buildings, survey);
    this.buildings.start(index.baseUrl);
    this.rails = this.roads && m.rails ? new RailColliders(index, this.geo, this.terrain.sampler, this.roads) : null;
    this.bridgeColliders = this.roads && m.roads?.bridges ? new BridgeColliders(this.roads) : null;
    this.env.scene.add(this.scatter.group);
    this.lights = new StreetLights(index, this.geo, this.terrain.sampler, this.roads, this.env.atmosphere);
    this.env.scene.add(this.lights.group);
    this.lights.start(index.baseUrl);
    this.ground = new GroundMap(index, this.geo, this.env.atmosphere, this.buildings);
    this.ground.start(index.baseUrl);
    const hl = config.lights.headlights;
    (this.env.atmosphere.uniforms.uHeadCone.value as THREE.Vector4).set(hl.inner, hl.outer, hl.range, hl.reach);
    this.audio.setSurfaceKeys(this.surfaces.keys);
    this.wheelKick = Uint8Array.from(this.surfaces.keys, (k) => config.effects.dust.includes(k) ? 2 : config.effects.grit.includes(k) ? 3 : 0);
    this.audio.onMessage = (text) => this.hud.notice(text, config.audio.radio.messageSeconds);
    this.hud.setStatus(tr('Loading terrain…', 'Hleð landslagi…'));

    const heightAt = (x: number, z: number) => this.terrain.sampler.heightAt(x, z);
    this.chase = new CameraRig(this.env.camera, canvas, heightAt);
    // Esc while the pointer is locked only releases the lock (the page gets no keydown): pause.
    this.chase.input.onLockLost = () => {
      if (config.ui.menu && !menu.isOpen && this.state === 'driving' && !this.photo.active && !this.free.enabled) menu.open('pause');
    };
    this.free = new FreeCamera(this.env.camera, canvas, heightAt);
    this.spawn = { x: this.geo.localX(m.spawn.x), z: this.geo.localZ(m.spawn.y), heading: (m.spawn.headingDeg * Math.PI) / 180 };
    this.resumed = !!saved;
    this.start = saved ? { x: this.geo.localX(saved.x), z: this.geo.localZ(saved.y), heading: saved.heading } : { ...this.spawn };
    // Floating origin: everything the app keeps in scene coordinates moves with the origin (the
    // terrain and physics register their own listeners).
    setDetailOrigin(this.env.terrainMaterial, this.geo.originX, this.geo.originY);
    if (roadMaterial) setRoadOrigin(roadMaterial, this.geo.originX, this.geo.originY);
    this.env.water.setOrigin(this.geo.originX, this.geo.originY);
    this.geo.onShift((dx, dz) => {
      for (const v of [this.prevPos, this.currPos, this.vehiclePos, this.env.camera.position]) {
        v.x -= dx;
        v.z -= dz;
      }
      this.view.root.position.copy(this.vehiclePos);
      this.free.shift(dx, dz);
      this.effects.shift(dx, dz);
      this.minimap.shift(dx, dz);
      this.sunShadow.shift(dx, dz);
      for (const o of [this.spawn, this.start, this.lastRoad, this.pendingPlace]) {
        o.x -= dx;
        o.z -= dz;
      }
      for (const o of [this.roads, this.surfaces]) {
        if (!o) continue;
        o.offsetX += dx;
        o.offsetZ += dz;
      }
      setDetailOrigin(this.env.terrainMaterial, this.geo.originX, this.geo.originY);
      if (roadMaterial) setRoadOrigin(roadMaterial, this.geo.originX, this.geo.originY);
      this.env.water.setOrigin(this.geo.originX, this.geo.originY);
    });

    // Overview position while the first tiles stream in.
    this.vehiclePos.set(this.start.x, m.spawn.elevation, this.start.z);
    this.env.camera.position.set(this.start.x, m.spawn.elevation + 400, this.start.z + 900);
    this.env.camera.lookAt(this.vehiclePos);
    this.view.root.visible = false;
    this.env.scene.add(this.view.root);
    this.env.scene.add(this.effects.group);

    document.title = `${m.title} · ${tr('Iceland Terrain Explorer', 'Landkönnuður Íslands')}`;
    (window as unknown as { app: App }).app = this; // handy for debugging and smoke tests
    requestAnimationFrame((t) => this.frame(t));
  }

  /** Ids of the selectable cars (for browser test scripts). */
  get carIds(): string[] {
    return Object.keys(cars);
  }

  /** For scripted checks (scripts/check-cars.mjs). */
  carInfo(id: string): { name: string; wheelRadius: number } {
    return cars[id as CarId];
  }

  /** The saved paint colour for a car, or null for its original paint. */
  private paintColour(id: CarId): number | null {
    const p = config.carPaints.find((c) => c.id === this.settings.values.paints[id]);
    return p && p.colour >= 0 ? p.colour : null;
  }

  private async switchCar(id: CarId): Promise<void> {
    let next = this.garage.get(id);
    if (!next) {
      next = new VehicleView();
      await next.load(id);
      next.setPaint(this.paintColour(id));
      next.setChristmas(this.settings.values.christmas);
      this.garage.set(id, next);
    }
    if (next === this.view) return;
    next.root.position.copy(this.view.root.position);
    next.root.quaternion.copy(this.view.root.quaternion);
    next.root.visible = this.view.root.visible;
    this.vehicle!.fitCar(cars[id]);
    this.setBay(id);
    this.repair();
    next.updateWheels(this.vehicle!);
    this.env.scene.remove(this.view.root);
    this.env.scene.add(next.root);
    this.view = next;
    this.settings.set('car', id);
  }

  private initPhysics(R: Awaited<ReturnType<typeof loadRapier>>): void {
    this.physics = new PhysicsWorld(R, this.terrain.index, this.geo, (key) => this.terrain.heights(key));
    this.physics.surfaces = (info) => this.terrain.surfaceCollider(info);
    this.vehicle = new VehiclePhysics(R, this.physics.world);
    this.scatter.setPhysics(R, this.physics.world);
    this.buildings.setPhysics(R, this.physics.world);
    this.rails?.setPhysics(R, this.physics.world);
    this.bridgeColliders?.setPhysics(R, this.physics.world);
    this.vehicle.fitCar(cars[this.settings.values.car]);
    this.setBay(this.settings.values.car);
    this.chassis = this.vehicle.chassisHandle;
    this.physics.onContactForce = this.onContact;
  }

  /** Smoke comes from the engine bay; the electric car's battery is under the floor. */
  private setBay(id: CarId): void {
    const car = cars[id];
    if (car.motor === 'electric') this.bay.set(0, -0.1, 0);
    else this.bay.set(0, 0.25, car.wheelFrontZ * 0.85);
  }

  /** Full health, clean car, no smoke (respawn, car switch). */
  private repair(): void {
    this.health.reset();
    this.view.setCharred(false);
    this.effects.clear();
    this.hud.setHealth(100);
  }

  /** The headlight cone in the shaders (Atmosphere.nightLight): from the front of the car, tilted down. */
  private updateHeadlights(): void {
    const u = this.env.atmosphere.uniforms;
    const colour = u.uHeadColour.value as THREE.Vector3;
    const h = config.lights.headlights;
    const lights = u.uLights.value as number;
    if (lights > 0) this.lights.lightAt(this.vehiclePos.x, this.vehiclePos.y + 0.8, this.vehiclePos.z, CAR_LAMP.value).multiplyScalar(lights);
    else CAR_LAMP.value.set(0, 0, 0);
    if (this.state !== 'driving' || !this.vehicle || this.health.stage === 'exploded' || this.drowned >= 0) {
      colour.set(0, 0, 0);
      return;
    }
    const f = this.headFwd.set(0, 0, 1).applyQuaternion(this.view.root.quaternion);
    (u.uHeadPos.value as THREE.Vector3).copy(this.view.root.position).addScaledVector(f, this.vehicle.spec.halfExtents[2]).y += 0.7;
    const c = Math.cos(h.tilt), sn = Math.sin(h.tilt);
    (u.uHeadDir.value as THREE.Vector3).set(f.x * c, f.y * c - sn, f.z * c).normalize();
    colour.set(h.colour[0], h.colour[1], h.colour[2]).multiplyScalar(h.intensity);
  }

  /** Before each physics step: small trees in the car's way snap and take some of its speed. */
  private breakTrees(step: number): void {
    const v = this.vehicle!;
    const c = this.currPos, p = this.prevPos;
    const vx = (c.x - p.x) / step, vz = (c.z - p.z) / step;
    const [hw, , hl] = v.spec.halfExtents;
    const k = this.scatter.breakTrees(c.x, c.y, c.z, vx, vz, v.heading, hw, hl, v.massKg, step);
    if (k >= 1) return;
    const lv = v.body.linvel(); // rare: a tree just snapped
    v.body.setLinvel({ x: lv.x * k, y: lv.y, z: lv.z * k }, true);
    this.audio.snap(this.scatter.lastFelledKg / 60);
  }

  /** After each physics step: damage, the explosion and the respawn. */
  private updateDamage(step: number): void {
    const v = this.vehicle!;
    const before = this.health.stage;
    const health = this.health.health;
    const speed = Math.hypot(this.currPos.x - this.prevPos.x, this.currPos.y - this.prevPos.y, this.currPos.z - this.prevPos.z) / step;
    const respawn = this.health.step(step, v.massKg, speed);
    if (this.health.health < health) {
      this.audio.bang(Math.min(1, this.health.lastDamage / 40));
      if (this.health.stage !== before && this.health.stage !== 'exploded') {
        const text = { ok: '', lightSmoke: tr('The car is damaged', 'Bíllinn er skemmdur'), heavySmoke: tr('The car is badly damaged', 'Bíllinn er illa skemmdur'), fire: tr('The car is on fire! Get out of trouble', 'Það logar í bílnum! Komdu þér burt'), exploded: '' }[this.health.stage];
        if (text) this.hud.notice(text, 2.5);
      }
    }
    if (before !== 'exploded' && this.health.stage === 'exploded') {
      this.effects.explode(this.currPos.x, this.currPos.y, this.currPos.z);
      this.audio.bang(1, true);
      this.view.setCharred(true);
      const m = v.massKg;
      v.body.applyImpulse({ x: 0, y: m * 6, z: 0 }, true);
      v.body.applyTorqueImpulse({ x: m * 1.5, y: 0, z: m * 0.8 }, true);
      this.hud.notice(tr('The car exploded', 'Bíllinn sprakk'), 3);
    }
    if (respawn) {
      this.repair();
      this.resetToRoad();
      this.hud.notice(tr('A new car, on the nearest road', 'Nýr bíll, á næsta vegi'), 2.5);
    }
  }

  private fatal(err: unknown): void {
    console.error(err);
    this.hud.setStatus(`${tr('Error', 'Villa')}: ${err instanceof Error ? err.message : String(err)}`);
  }

  // ---- loop ------------------------------------------------------------------------------

  private frame(now: number): void {
    requestAnimationFrame((t) => this.frame(t));
    const dt = this.last ? Math.min((now - this.last) / 1000, 0.1) : 1 / 60;
    this.last = now;
    if (this.jumpGrace > 0) this.jumpGrace -= dt;
    this.perf.frame(dt);
    this.perf.beginCpu();
    this.input.pollGamepad();
    this.handleKeys();
    // Floating origin: re-centre on the vehicle (or the free camera) when it is far from the origin.
    const focus = this.state === 'driving' && !this.free.enabled ? this.currPos : this.env.camera.position;
    this.geo.recentre(focus.x, focus.z, config.terrain.recentreDistance, config.terrain.recentreStep);

    if (this.physics && this.vehicle) this.updateVehicle(dt);
    this.audio.setPaused(this.menu.mode === 'pause'); // vehicle sound stops, the radio ducks
    this.roarTimer -= dt;
    if (this.roarTimer <= 0 && this.terrain) {
      this.roarTimer = 0.25;
      const at = this.state === 'driving' && !this.free.enabled ? this.currPos : this.env.camera.position;
      this.audio.setFalls(this.terrain.fallLoudness(at.x, at.z));
    }
    this.audio.update(dt, this.state === 'driving' && !this.paused && this.menu.mode !== 'pause' ? this.vehicle : null, this.drive, this.wheelSurface);

    if (this.free.enabled) this.free.update();
    else if (this.state === 'driving') this.chase.update(dt, this.vehiclePos, this.view.root.quaternion, this.vehicle!.heading, this.vehicle!.forwardSpeed, this.drive.steer);

    const focusAhead = this.updateFocus(dt);
    this.terrain.update(dt, focusAhead);
    this.scatter.update(dt, focusAhead, this.state === 'driving' ? this.vehiclePos : null);
    this.buildings.update(dt, focusAhead, this.state === 'driving' ? this.vehiclePos : null);
    if (this.state === 'driving') this.rails?.update(this.vehiclePos.x, this.vehiclePos.z);
    const cam = this.env.camera;
    this.ground.update(dt, cam.position, this.env.renderer);
    this.lights.update(dt, cam.position, this.env.renderer, this.env.renderer.domElement.height / (2 * Math.tan((cam.fov * Math.PI) / 360)));
    this.updateHeadlights();
    this.updateFade(now);
    this.env.render();
    this.photo.afterRender(this.env.renderer.domElement); // same frame as the render
    this.perf.afterRender(this.env.renderer);
    this.updateAutoQuality(dt);
    this.updateHud(dt);
    this.updateMap(dt);
    this.sky.update(dt, this.env.camera, this.env.renderer.domElement.height);
    this.sunShadow.setSun(this.sky.sunDir);
    this.sunShadow.update(dt, this.env.camera.position.x, this.env.camera.position.z);
    CAR_SUN.value = this.sunShadow.shadowAt(this.vehiclePos.x, this.vehiclePos.z);
    this.input.endFrame();
    this.perf.endCpu();
  }

  /**
   * Compiles every shader the first seconds of driving need while the loading status still shows,
   * in parallel where the browser supports it (KHR_parallel_shader_compile). Otherwise the hidden
   * car compiles on the first driving frame and the road ribbons a moment later: a 100–200 ms
   * stall each. The first physics step is taken here too. Returns true when done.
   */
  private warmShaders(): boolean {
    if (this.warm === 'done') return true;
    if (this.warm === 'compiling' && performance.now() - this.warmSince > config.render.warmTimeoutMs) {
      this.warm = 'done'; // never keep the player waiting on it (a lost context, a driver quirk)
      return true;
    }
    if (this.warm === 'idle') {
      this.warm = 'compiling';
      this.warmSince = performance.now();
      const { scene, camera, renderer } = this.env;
      // Stand-ins for meshes not built yet. Hidden: compile() covers hidden objects, and drawing
      // one would wait for its shader.
      const standIns = new THREE.Group();
      standIns.visible = false;
      const g = new THREE.BufferGeometry();
      g.setAttribute('position', new THREE.BufferAttribute(new Float32Array(9), 3));
      g.setAttribute('normal', new THREE.BufferAttribute(new Float32Array(9), 3));
      for (const m of this.warmMaterials) standIns.add(new THREE.Mesh(g, m));
      scene.add(standIns);
      const done = () => {
        // Draw the compiled objects once into one pixel: a program's first draw also finishes
        // linking it in the driver (~50 ms in Edge with ANGLE/D3D11).
        const root = this.view.root, shown = root.visible;
        const culled: THREE.Object3D[] = [];
        const uncull = (o: THREE.Object3D) => {
          if (o.frustumCulled) { o.frustumCulled = false; culled.push(o); }
        };
        root.traverse(uncull);
        standIns.traverse(uncull);
        root.visible = standIns.visible = true;
        try {
          renderer.setScissorTest(true);
          renderer.setScissor(0, 0, 1, 1);
          renderer.render(scene, camera);
        } finally {
          renderer.setScissorTest(false);
          root.visible = shown;
          for (const o of culled) o.frustumCulled = true;
          scene.remove(standIns);
          g.dispose();
          this.warm = 'done';
        }
      };
      renderer.compileAsync(scene, camera).then(done, done);
      // The first physics step compiles Rapier's WebAssembly on demand (~80 ms in Edge): take it
      // here as well, with the car where it will start (placeVehicle places it again).
      const ground = this.terrain.sampler.heightAt(this.start.x, this.start.z) ?? 0;
      this.vehicle!.placeAt(this.start.x, ground + config.vehicle.spawnHeightAboveGround, this.start.z, this.start.heading);
      this.vehicle!.update(this.drive, config.physics.timestep);
      this.physics!.step();
    }
    return false;
  }

  /** Covers the view (haze colour) until the ground around the car has loaded: start, jumps. */
  coverGround(): void {
    const f = this.fade;
    if (!f.el) return;
    f.el.style.background = `#${(this.env.scene.background as THREE.Color).getHexString(THREE.SRGBColorSpace)}`;
    f.el.style.transition = 'none';
    f.el.classList.remove('clear');
    void f.el.offsetWidth; // apply at once, then fade out with the transition
    f.el.style.transition = '';
    f.covering = true;
    f.until = 0;
  }

  /** Fades the cover out once no terrain is loading near the car (at most 4 s after driving starts). */
  private updateFade(now: number): void {
    const f = this.fade;
    if (!f.covering || this.state !== 'driving' || this.paused) return;
    if (!f.until) f.until = now + 4000;
    const s = this.terrain.stats(); // allocates, but only for these few seconds
    if ((s.loading === 0 && s.queued === 0) || now > f.until) {
      f.el?.classList.add('clear');
      f.covering = false;
    }
  }

  /** The camera, moved ahead along the car's smoothed velocity when driving fast. */
  private updateFocus(dt: number): THREE.Vector3 {
    const cam = this.env.camera.position;
    const out = this.focusAhead.copy(cam);
    if (this.state !== 'driving' || this.free.enabled || dt <= 0) {
      this.smoothVel.set(0, 0, 0);
      return out;
    }
    const p = this.vehiclePos;
    const dx = p.x - this.lastVehiclePos.x, dz = p.z - this.lastVehiclePos.z;
    this.lastVehiclePos.copy(p);
    if (dx * dx + dz * dz > 50 * 50) { // teleport or re-centred origin
      this.smoothVel.set(0, 0, 0);
      return out;
    }
    const k = Math.min(1, dt * 2); // about half a second of smoothing
    this.smoothVel.x += (dx / dt - this.smoothVel.x) * k;
    this.smoothVel.z += (dz / dt - this.smoothVel.z) * k;
    const t = config.terrain;
    const len = Math.hypot(this.smoothVel.x, this.smoothVel.z) * t.lookaheadSeconds;
    if (len > 1) {
      const s = Math.min(len, t.lookaheadMax) / len * t.lookaheadSeconds;
      out.x += this.smoothVel.x * s;
      out.z += this.smoothVel.z * s;
    }
    return out;
  }

  private updateVehicle(dt: number): void {
    const physics = this.physics!;
    const vehicle = this.vehicle!;
    const step = config.physics.timestep;

    if (this.state === 'loading') {
      // Wait until the colliders around the start point exist, then drop the vehicle in.
      physics.updateColliders(this.start.x, this.start.z);
      this.terrain.setRequiredTiles(physics.requiredTiles);
      const ground = this.terrain.sampler.heightAt(this.start.x, this.start.z);
      this.roads?.update(this.start.x, this.start.z); // the rocks keep off roads, so the spot needs them
      const roadsReady = !this.roads || this.roads.loadedAt(this.start.x, this.start.z);
      if (ground === null || !roadsReady || !physics.groundReady(this.start.x, this.start.z) || this.terrain.stats().displayed === 0) return;
      if (!this.warmShaders()) return;
      // A first drive starts on the nearest road, along it (a saved position is kept as it was).
      let startRoad = -1;
      if (!this.resumed && this.roads?.nearest(this.start.x, this.start.z, config.vehicle.spawnRoadRadius)) {
        const r = this.roads;
        startRoad = r.roadId;
        const turn = Math.abs(((this.start.heading - r.nearHeading + 3 * Math.PI) % (2 * Math.PI)) - Math.PI);
        this.start.heading = r.nearHeading + (turn > Math.PI / 2 ? Math.PI : 0);
        this.start.x = r.nearX + this.laneOffset(r.roadClass) * Math.cos(this.start.heading);
        this.start.z = r.nearZ + this.laneOffset(r.roadClass) * Math.sin(this.start.heading);
        this.spawn.x = this.start.x;
        this.spawn.z = this.start.z;
        this.spawn.heading = this.start.heading;
        if (!physics.groundReady(this.start.x, this.start.z)) return; // colliders follow next frame
      }
      this.placeVehicle(this.start.x, this.start.z, this.start.heading, startRoad);
      this.state = 'driving';
      this.view.root.visible = true;
      this.hud.setStatus(null);
      this.hud.show();
      return;
    }

    const p = vehicle.body.translation();
    physics.updateColliders(p.x, p.z);
    this.bridgeColliders?.update(p.x, p.z);
    this.terrain.setRequiredTiles(physics.requiredTiles);

    // Pause the simulation if the ground under the vehicle has not streamed in yet.
    const ready = physics.groundReady(p.x, p.z);
    if (ready !== !this.paused) {
      this.paused = !ready;
      this.hud.setStatus(this.paused ? tr('Loading terrain…', 'Hleð landslagi…') : null);
    }
    if (ready && this.pendingPlace.active) {
      const q = this.pendingPlace;
      this.placeVehicle(q.x, q.z, q.heading, q.roadId, q.refY);
    }
    if (!this.paused && this.menu.mode !== 'pause') {
      if (this.menu.isOpen) {
        // Start menu: the car settles on the ground with the handbrake on.
        const d = this.drive;
        d.throttle = d.brake = d.steer = 0;
        d.handbrake = true;
      } else this.input.drive(this.drive);
      if (this.health.stage === 'exploded' || this.drowned >= 0) {
        const d = this.drive; // a burnt-out or drowned car does not drive
        d.throttle = d.brake = d.steer = 0;
        d.handbrake = true;
      }
      this.accumulator += dt;
      let steps = 0;
      while (this.accumulator >= step && steps < config.physics.maxSubSteps) {
        this.breakTrees(step);
        this.prevPos.copy(this.currPos);
        this.prevRot.copy(this.currRot);
        this.updateSurfaces(step);
        vehicle.update(this.drive, step);
        this.updateEdge(step);
        physics.step();
        this.readPose();
        this.updateDamage(step);
        this.updateWater(step);
        this.accumulator -= step;
        steps++;
      }
      if (steps === config.physics.maxSubSteps) this.accumulator = 0; // too slow: drop time rather than spiral
      this.recoverIfBelowGround();
      this.recoverFromSea(dt);
      // On its roof for a moment: say once how to roll it back.
      if (vehicle.overturned > 1 && !this.flipHinted) {
        this.flipHinted = true;
        this.hud.notice(tr('On its roof: ← → roll the car over, ↑ ↓ tip it (F puts it upright)', 'Á hvolfi: ← → velta bílnum, ↑ ↓ steypa honum (F réttir hann við)'), 4);
      } else if (vehicle.overturned === 0) this.flipHinted = false;
    }

    const alpha = this.accumulator / step;
    this.vehiclePos.lerpVectors(this.prevPos, this.currPos, alpha);
    this.view.root.position.copy(this.vehiclePos);
    const lift = this.roads && config.roads.maxLevel >= 0 ? this.liftShare * config.roads.lift : 0;
    this.drawLift += (lift - this.drawLift) * Math.min(1, dt * 8);
    this.view.root.position.y += this.drawLift;
    this.view.root.quaternion.slerpQuaternions(this.prevRot, this.currRot, alpha);
    this.view.updateWheels(vehicle);
    this.view.root.updateMatrixWorld();
    const vx = (this.currPos.x - this.prevPos.x) / step, vz = (this.currPos.z - this.prevPos.z) / step;
    this.effects.update(dt, this.health.stage, this.view.root.matrixWorld, this.bay, vx, vz);
    this.updateWheelEffects(dt, vx, vz);
    this.hud.setHealth(this.health.health);
  }

  /** Spray in water, dust on gravel, sand and lava, from each wheel on the ground. */
  private updateWheelEffects(dt: number, vx: number, vz: number): void {
    const vehicle = this.vehicle!;
    const fx = this.effects;
    const cam = this.env.camera;
    const h = this.env.renderer.domElement.height;
    const key = h * 1000 + cam.fov;
    if (key !== this.viewportKey) {
      this.viewportKey = key;
      fx.setViewport(h, cam.fov);
    }
    const speed = Math.hypot(vx, vz);
    const depth = this.waterDepth > config.water.minDepth ? this.waterDepth : 0;
    for (let i = 0; i < vehicle.wheelCount; i++) {
      const p = this.kickPoint;
      const kind = !vehicle.wheelContact(i, p) ? 0 : depth > 0 ? 1 : this.wheelKick[this.wheelSurface[i]] ?? 0;
      fx.wheel(i, dt, kind, p.x, p.y, p.z, speed, vx, vz, depth);
    }
    fx.updateWheels(dt);
  }

  /**
   * Looks up the surface under each wheel's contact point a few times per second and eases each
   * wheel's grip and rolling resistance towards it, so surface changes do not jolt the car.
   */
  private updateSurfaces(step: number): void {
    const vehicle = this.vehicle!;
    const cfg = config.surfaces;
    const s = this.surfaces;
    this.surfaceTimer += step;
    if (this.surfaceTimer >= cfg.updateInterval) {
      this.surfaceTimer = 0;
      this.roads?.update(this.currPos.x, this.currPos.z);
      let onRoad = 0, onTerrain = 0;
      for (let i = 0; i < vehicle.wheelCount; i++) {
        // In the air a wheel keeps its last surface.
        if (vehicle.wheelContact(i, this.wheelPoint)) {
          this.wheelSurface[i] = s.sample(this.wheelPoint.x, this.wheelPoint.z, this.wheelPoint.y);
          if (s.onRoad) {
            onRoad++;
            const g = this.terrain.sampler.terrainAt(this.wheelPoint.x, this.wheelPoint.z);
            if (g !== null && this.wheelPoint.y - g < 0.5 * config.roads.lift) onTerrain++;
          }
        }
      }
      this.roadShare = onRoad / vehicle.wheelCount;
      this.liftShare = onTerrain / vehicle.wheelCount;
      this.waterDepth = this.water.depthAt(this.currPos.x, this.currPos.z);
      this.seaDepth = this.water.lastSea;
      // On a bridge over the river the water is far below.
      if (this.waterDepth > 0 && this.roads) {
        const deck = this.roads.deckAt(this.currPos.x, this.currPos.z, 2, this.currPos.y);
        if (deck === deck && this.currPos.y > deck - 1.5) this.waterDepth = this.seaDepth = 0;
      }
      if (onRoad === vehicle.wheelCount) {
        this.lastRoad.x = this.currPos.x;
        this.lastRoad.z = this.currPos.z;
        this.lastRoad.heading = vehicle.heading;
        this.lastRoad.valid = true;
      }
    }
    const k = 1 - Math.exp(-step / cfg.blendTime);
    // Wading: resistance and lost grip grow with the depth relative to what the car can ford.
    const w = config.water;
    // With a snorkel the engine breathes, so the water only slows the car as if at wading depth.
    const snorkel = vehicle.spec.snorkelMm;
    const share = this.waterDepth > w.minDepth ? Math.min(snorkel ? 1 : 1.3, this.waterDepth / (vehicle.spec.wadingMm / 1000)) : 0;
    // The bow wave: drag grows with the square of the speed through the water.
    const v = vehicle.forwardSpeed / w.bowWaveSpeed;
    const extraResist = w.resistAtWading * share * (1 + v * v);
    const gripFactor = (1 - (1 - w.gripAtWading) * Math.min(1, share)) * this.sky.grip;
    for (let i = 0; i < vehicle.wheelCount; i++) {
      const surface = this.wheelSurface[i];
      this.wheelGrip[i] += (s.grip[surface] * gripFactor - this.wheelGrip[i]) * k;
      this.wheelResist[i] += (s.resist[surface] + extraResist - this.wheelResist[i]) * k;
      vehicle.setWheelSurface(i, this.wheelGrip[i], this.wheelResist[i], cfg.resistSpeed);
    }
  }

  private readPose(): void {
    const b = this.vehicle!.body;
    const t = b.translation();
    const r = b.rotation();
    this.currPos.set(t.x, t.y, t.z);
    this.currRot.set(r.x, r.y, r.z, r.w);
  }

  /**
   * The surface at scene (x, z): a bridge deck there (only road roadId's with roadId ≥ 0; the
   * deck or ground nearer refY when given, else the highest deck), else the terrain.
   */
  private groundHeight(x: number, z: number, refY = Infinity, roadId = -1): number | null {
    const ground = this.terrain.sampler.heightAt(x, z);
    const deck = this.roads ? this.roads.deckAt(x, z, 0.5, refY, roadId) : NaN;
    if (deck !== deck) return ground;
    if (refY === Infinity || ground === null) return deck;
    return Math.abs(deck - refY) < Math.abs(ground - refY) ? deck : ground;
  }

  /** Puts the car at scene (x, z): on road roadId's deck if it is on a bridge there (any deck
   *  with roadId −1; the level nearer refY when given), else on the ground. */
  private placeVehicle(x: number, z: number, heading: number, roadId = -1, refY = Infinity): void {
    // Never on top of a rock: the nearest clear spot (the car's half length plus a margin).
    const spot = this.placeSpot;
    const pending = this.pendingPlace;
    // Not until the roads there are in either: a bridge deck may be under the spot.
    pending.active = !this.scatter.clearSpot(x, z, config.rocks.placeClearance, spot) || (!!this.roads && !this.roads.loadedAt(x, z));
    if (pending.active) {
      // The ground is not loaded yet: place again once it is (see updateVehicle).
      pending.x = x;
      pending.z = z;
      pending.heading = heading;
      pending.roadId = roadId;
      pending.refY = refY;
      this.roads?.update(x, z);
    }
    this.bridgeColliders?.update(spot.x, spot.z, true);
    const ground = this.groundHeight(spot.x, spot.z, refY, roadId) ?? 0;
    this.vehicle!.placeAt(spot.x, ground + config.vehicle.spawnHeightAboveGround, spot.z, heading);
    this.waterDepth = this.seaDepth = 0;
    this.drownTime = 0;
    this.drowned = -1;
    this.readPose();
    this.prevPos.copy(this.currPos);
    this.prevRot.copy(this.currRot);
    this.accumulator = 0;
    this.chase.reset();
  }

  /** Safety net: if the chassis ever ends up below the terrain, put it back on top. */
  private recoverIfBelowGround(): void {
    const p = this.currPos;
    const ground = this.terrain.sampler.heightAt(p.x, p.z);
    if (ground !== null && p.y < ground - 3) {
      console.warn('Vehicle below terrain; recovering');
      this.placeVehicle(p.x, p.z, this.vehicle!.heading);
    }
  }

  /**
   * Deep water: deeper than the car's wading depth for a moment drowns the engine; a few seconds
   * later the car is put back on the nearest road. A warning comes first.
   */
  private updateWater(step: number): void {
    const w = config.water;
    const car = this.vehicle!.spec;
    if (this.drowned >= 0) {
      this.drowned += step;
      if (this.drowned >= w.respawnSeconds) {
        this.drowned = -1;
        this.drownTime = 0;
        this.waterDepth = this.seaDepth = 0;
        this.resetToRoad();
      }
      return;
    }
    // A snorkel keeps fresh water out of the engine; the sea drowns it above the intake.
    const limit = (car.snorkelMm ?? car.wadingMm) / 1000;
    const share = (car.snorkelMm ? this.seaDepth : this.waterDepth) / limit;
    this.drownTime = share > 1 ? this.drownTime + step : Math.max(0, this.drownTime - step);
    if (share > w.warnShare && !this.waterWarned) {
      this.waterWarned = true;
      const cm = Math.round(limit * 100);
      this.hud.notice(car.snorkelMm
        ? tr(`Deep sea: the ${car.name}'s snorkel breathes up to about ${cm} cm`, `Djúpur sjór: snorkill ${car.name} andar upp að um ${cm} cm`)
        : tr(`Deep water: the ${car.name} can wade about ${cm} cm`, `Djúpt vatn: ${car.name} kemst um ${cm} cm djúpt vað`), 2.5);
    } else if (share < w.warnShare * 0.5) this.waterWarned = false;
    if (this.drownTime >= w.stallSeconds) {
      this.drowned = 0;
      this.hud.notice(car.motor === 'electric' ? tr('Water reached the battery: the car is dead', 'Vatn komst í rafhlöðuna: bíllinn er dauður') : tr('The engine drowned', 'Vélin drukknaði'), w.respawnSeconds);
    }
  }

  /** Near the region's edge the car is slowed smoothly to a stop; it cannot leave the map. */
  private updateEdge(step: number): void {
    const e = config.edge;
    const b = this.bounds;
    const p = this.currPos;
    const geo = this.geo;
    // Distance inside each edge (scene +z is south).
    const west = p.x - geo.localX(b[0]);
    const east = geo.localX(b[2]) - p.x;
    const north = p.z - geo.localZ(b[3]);
    const south = geo.localZ(b[1]) - p.z;
    const inside = Math.min(west, east, north, south);
    if (inside > e.margin) {
      if (inside > e.margin * 1.5) this.edgeWarned = false;
      return;
    }
    if (!this.edgeWarned) {
      this.edgeWarned = true;
      this.hud.notice(tr('The edge of the map', 'Brún kortsins'), 2.5);
    }
    const body = this.vehicle!.body;
    const v = body.linvel();
    const vel = this.edgeVel;
    vel.x = v.x;
    vel.y = v.y;
    vel.z = v.z;
    // Only the outward part of the velocity is braked.
    if (vel.x < 0) vel.x *= this.edgeDamp(west, step);
    if (vel.x > 0) vel.x *= this.edgeDamp(east, step);
    if (vel.z < 0) vel.z *= this.edgeDamp(north, step);
    if (vel.z > 0) vel.z *= this.edgeDamp(south, step);
    // Past the stop line: a gentle push back inside.
    const push = 2;
    if (west < e.stopAt) vel.x = Math.max(vel.x, push);
    if (east < e.stopAt) vel.x = Math.min(vel.x, -push);
    if (north < e.stopAt) vel.z = Math.max(vel.z, push);
    if (south < e.stopAt) vel.z = Math.min(vel.z, -push);
    body.setLinvel(vel, true);
  }

  /** Velocity factor for one step at distance d inside an edge: 1 at the margin, strong braking at stopAt. */
  private edgeDamp(d: number, step: number): number {
    const e = config.edge;
    const t = Math.min(1, Math.max(0, (e.margin - d) / (e.margin - e.stopAt)));
    return Math.exp(-e.damping * step * t * t);
  }

  /** A vehicle that has sunk below sea level for a moment is put back on the last road it was on. */
  private recoverFromSea(dt: number): void {
    if (this.drowned >= 0 || this.drownTime > 0) return; // updateWater is dealing with it
    const seaLevel = this.terrain.index.manifest.seaLevel;
    const snorkel = this.vehicle!.spec.snorkelMm;
    this.underwater = this.currPos.y < seaLevel - (snorkel ? snorkel / 1000 : 1.2) ? this.underwater + dt : 0;
    if (this.underwater < config.physics.seaResetSeconds) return;
    this.underwater = 0;
    const r = this.lastRoad.valid ? this.lastRoad : this.spawn;
    this.placeVehicle(r.x, r.z, r.heading);
    this.hud.notice(tr('Back on the road', 'Aftur á veginum'));
  }

  /** Puts the car on the nearest road, facing along it (the way closest to its heading). */
  /** With cheats on and the large map open, the mouse is free for picking a place on it. */
  private updatePicking(): void {
    const on = this.settings.values.cheats && this.minimap.isLarge && this.minimap.shown;
    this.minimap.setPicking(on);
    if (on) this.chase.input.releaseLock();
  }

  /** Cheat: moves the car to scene (x, z), onto the nearest road within 300 m if there is one. */
  private jumpTo(x: number, z: number): void {
    if (!this.vehicle || this.state !== 'driving') return;
    let heading = this.vehicle.heading;
    const roads = this.roads;
    if (roads) roads.update(x, z);
    if (roads?.nearest(x, z, 300)) {
      heading = roads.nearHeading;
      const lane = this.laneOffset(roads.roadClass);
      x = roads.nearX + lane * Math.cos(heading);
      z = roads.nearZ + lane * Math.sin(heading);
    }
    this.minimap.setLarge(false);
    this.updatePicking();
    this.coverGround();
    this.placeVehicle(x, z, heading);
    this.repair();
  }

  resetToRoad(): void {
    if (!this.vehicle) return;
    const roads = this.roads;
    const p = this.currPos;
    for (const radius of roads ? config.vehicle.roadResetRadii : []) {
      if (!roads!.nearest(p.x, p.z, radius)) continue;
      let heading = roads!.nearHeading;
      const diff = Math.abs(((this.vehicle.heading - heading + 3 * Math.PI) % (2 * Math.PI)) - Math.PI);
      if (diff > Math.PI / 2) heading += Math.PI;
      // In the right-hand lane (right of heading h is (cos h, sin h) in scene axes).
      const lane = this.laneOffset(roads!.roadClass);
      this.placeVehicle(roads!.nearX + lane * Math.cos(heading), roads!.nearZ + lane * Math.sin(heading), heading, roads!.roadId);
      this.hud.notice(roads!.roadName ? `${tr('Back on the road', 'Aftur á veginum')}: ${roads!.roadName}` : tr('Back on the road', 'Aftur á veginum'));
      return;
    }
    const r = this.lastRoad.valid ? this.lastRoad : this.spawn;
    this.placeVehicle(r.x, r.z, r.heading);
    this.hud.notice(tr('Back on the road', 'Aftur á veginum'));
  }

  /** Distance from the centreline to the middle of the right-hand lane (metres). */
  private laneOffset(roadClass: number): number {
    const half = this.roads?.halfWidths[roadClass] ?? 0;
    return half >= config.vehicle.laneMinHalfWidth ? half / 2 : 0;
  }

  private toggleLowRange(): void {
    const v = this.vehicle;
    if (!v) return;
    if (!v.hasLowRange) this.hud.notice(tr(`The ${v.spec.name} has no low range`, `${v.spec.name} er ekki með lágt drif`));
    else if (!v.setLowRange(!v.lowRange)) this.hud.notice(tr(`Stop to change range (below ${config.vehicle.lowRangeSwitchKmh} km/h)`, `Stöðvaðu til að skipta um drif (undir ${config.vehicle.lowRangeSwitchKmh} ${kmh()})`));
    else this.hud.notice(v.lowRange ? tr('Low range on', 'Lágt drif á') : tr('Low range off', 'Lágt drif af'), 1.6);
  }

  private handleKeys(): void {
    const i = this.input;
    if (i.wasPressed('F3') || i.wasPressed('Backquote')) this.hud.toggleDev();
    if (i.wasPressed('F4')) this.env.terrainMaterial.wireframe = !this.env.terrainMaterial.wireframe;
    if (i.wasPressed('BracketLeft') || i.wasPressed('BracketRight')) {
      const d = this.terrain.renderDistance * (i.wasPressed('BracketLeft') ? 0.8 : 1.25);
      this.terrain.renderDistance = Math.min(60000, Math.max(2000, d));
      this.env.setRenderDistance(this.terrain.renderDistance);
    }
    if (i.wasPressed('KeyN')) this.audio.toggleMute();
    // Horn while H (or the left stick) is held, in a car that can still drive.
    this.audio.setHorn(this.state === 'driving' && !this.paused && !this.menu.isOpen && this.health.stage !== 'exploded' && this.drowned < 0
      && (i.isDown('KeyH') || i.padHeld(PAD.LS)));
    if (i.wasPressed('KeyR')) {
      if (i.isDown('ShiftLeft') || i.isDown('ShiftRight')) this.audio.radioOff();
      else this.audio.radioNext();
    }
    if (this.menuKeys()) {
      this.chase.input.releaseLock(); // the cursor is needed in the menu
      return; // driving keys do nothing while the menu is open
    }
    if (this.state !== 'driving') return;
    if (i.wasPressed('Backspace')) this.placeVehicle(this.spawn.x, this.spawn.z, this.spawn.heading);
    if (i.wasPressed('KeyB') || i.padPressed(PAD.BACK)) this.resetToRoad();
    if (i.wasPressed('KeyL') || i.padPressed(PAD.X)) this.toggleLowRange();
    if (i.wasPressed('KeyF') || i.padPressed(PAD.Y)) this.placeVehicle(this.currPos.x, this.currPos.z, this.vehicle!.heading, -1, this.currPos.y);
    if (i.wasPressed('KeyC')) {
      if (this.free.enabled) {
        this.free.disable();
        this.chase.reset();
        this.chase.input.requestLock();
      } else {
        this.chase.input.releaseLock(); // the free camera's map controls drag with the cursor
        this.free.enable(this.vehiclePos);
        this.chase.applyLens(true);
      }
      this.chase.input.enabled = !this.free.enabled;
    }
    // Driving cameras (V), photo mode (P; K or Enter saves a PNG).
    if (i.wasPressed('KeyT')) this.cycleWorld('timeOfDay', TIME_CHOICES);
    if (i.wasPressed('KeyY')) this.cycleWorld('weather', WEATHER_CHOICES);
    if (i.wasPressed('KeyU')) this.cycleWorld('season', SEASON_CHOICES);
    if (i.wasPressed('KeyM')) {
      // Small map, large map, off.
      if (this.settings.values.showMap && !this.minimap.isLarge) this.minimap.setLarge(true);
      else {
        this.minimap.setLarge(false);
        this.settings.set('showMap', !this.settings.values.showMap);
        this.minimap.setVisible(this.settings.values.showMap);
        this.menu.refresh();
      }
      this.updatePicking();
    }
    if ((i.wasPressed('AltLeft') || i.wasPressed('AltRight')) && this.settings.values.cheats && this.vehicle && this.state === 'driving' && !this.paused && !this.menu.isOpen) {
      this.vehicle.jump(config.cheats.jumpSpeed);
      this.jumpGrace = config.cheats.jumpGrace;
    }
    if (i.wasPressed('KeyV')) {
      if (this.free.enabled) {
        this.free.disable();
        this.chase.input.enabled = true;
        this.chase.input.requestLock();
      }
      this.hud.notice(this.chase.cycle());
    }
    if (i.wasPressed('KeyP')) this.chase.hold = this.photo.toggle();
    if (this.photo.active && (i.wasPressed('KeyK') || i.wasPressed('Enter') || i.wasPressed('NumpadEnter'))) this.photo.requestCapture();
  }

  /** Esc and gamepad Start open the pause menu; in the menu the gamepad navigates. Returns true while it is open. */
  private menuKeys(): boolean {
    const i = this.input;
    const menu = this.menu;
    // Ignore an Esc right after the menu opened: a browser that delivers the keydown which also
    // released the pointer lock (and so opened the pause menu) must not resume at once.
    const esc = i.wasPressed('Escape') && !(menu.isOpen && performance.now() - menu.openedAt < 300);
    const start = i.padPressed(PAD.START);
    if (!menu.isOpen) {
      if ((esc || start) && !this.photo.active) menu.open('pause');
      return menu.isOpen;
    }
    if (menu.atTitle && i.padPressed(PAD.RT)) {
      menu.startPressed(); // accelerating on the start menu starts driving (W and ↑ move in the menu)
      return false;
    }
    if (start) menu.startPressed();
    else if (esc || i.padPressed(PAD.B)) menu.back();
    else if (i.padPressed(PAD.A)) menu.activate();
    const v = i.padVertical();
    if (v) menu.move(v);
    const h = i.padHorizontal();
    if (h) menu.adjust(h);
    return true;
  }

  // ---- settings ----------------------------------------------------------------------------

  /** Applies the player settings without a reload (at start, from the menu and from Auto). */
  /** Christmas mode as last applied (null before the first time). */
  private christmas: boolean | null = null;

  private applySettings(): void {
    const v = this.settings.values;
    this.terrain.renderDistance = config.render.renderDistance = v.view;
    this.env.setRenderDistance(v.view);
    config.terrain.splitFactor = v.lod;
    config.render.maxPixelRatio = v.dpr;
    const dpr = Math.min(window.devicePixelRatio, v.dpr);
    if (this.env.renderer.getPixelRatio() !== dpr) this.env.renderer.setPixelRatio(dpr);
    config.roads.maxLevel = v.roadlod; // applies to tiles built from now on
    config.rocks.radius = v.rocks;
    config.rocks.trees.radius = v.trees;
    config.buildings.radius = v.buildings;
    this.scatter?.refresh();
    setDetailStrength(this.env.terrainMaterial, this.settings.detailStrength);
    this.settings.applyCameraAndSound(); // orbit inversion, mouse sensitivity, volumes (config)
    this.audio.applyVolumes();
    this.hud.units = v.units;
    document.body.classList.toggle('hud-off', !v.showHud);
    this.minimap?.setVisible(v.showMap); // undefined during the constructor's first call
    if (this.minimap) this.updatePicking();
    const time = config.sky.timeParam ?? v.timeOfDay;
    const weather = (config.sky.weatherParam ?? v.weather) as Weather;
    if (v.christmas !== this.christmas) {
      // Turning Christmas mode on brings winter (the season can still be changed afterwards).
      if (v.christmas && this.christmas !== null) {
        this.settings.set('season', 'winter');
        config.sky.seasonParam = null;
      }
      this.christmas = v.christmas;
      for (const view of this.garage.values()) view.setChristmas(v.christmas);
    }
    const season = (config.sky.seasonParam ?? v.season) as Season;
    this.sky.set(time === 'auto' ? 'auto' : Number(time), weathers.includes(weather) ? weather : 'clear', seasons.includes(season) ? season : 'summer');
    this.menu.refresh();
  }

  /** Auto quality: measures while driving and steps the preset level up or down. */
  private updateAutoQuality(dt: number): void {
    const s = this.settings;
    if (s.values.quality !== 'auto' || this.menu.isOpen || this.state !== 'driving' || this.paused || this.photo.active) return;
    const level = this.autoQuality.update(dt, this.env.gpuTimer.ms, s.values.autoLevel);
    if (!level) return;
    console.info(`Auto quality: ${s.values.autoLevel} → ${level}`);
    s.setAutoLevel(level);
    this.applySettings();
  }

  // ---- HUD ---------------------------------------------------------------------------------

  /** T and Y: the next time of day or weather, saved like any setting. */
  private cycleWorld(key: 'timeOfDay' | 'weather' | 'season', choices: Choice[]): void {
    const now = choices.findIndex(([v]) => v === this.settings.values[key]);
    const next = choices[(now + 1) % choices.length];
    const value = next[0];
    const label = choiceName(next);
    this.settings.set(key, value);
    config.sky.timeParam = null; // a choice made in the game beats the URL parameter from now on
    config.sky.weatherParam = null;
    config.sky.seasonParam = null;
    this.applySettings();
    this.hud.notice(`${key === 'weather' ? tr('Weather', 'Veður') : key === 'season' ? tr('Season', 'Árstíð') : tr('Time of day', 'Tími dags')}: ${label}`, 2);
  }

  /** The saved position for this region, if any (projected coordinates). */
  private static loadSave(): { x: number; y: number; heading: number } | null {
    if (!config.save.resume) return null;
    try {
      const all = JSON.parse(localStorage.getItem(config.save.storageKey) ?? '{}') as Record<string, { x: number; y: number; heading: number }>;
      const s = all[config.region];
      return s && Number.isFinite(s.x) && Number.isFinite(s.y) && Number.isFinite(s.heading) ? s : null;
    } catch {
      return null;
    }
  }

  /** Saves where the car is, if it is somewhere sensible to come back to (dry, not wrecked). */
  private savePosition(): void {
    if (this.paused || this.drowned >= 0 || this.waterDepth > 0 || this.health.stage === 'exploded' || this.health.stage === 'fire') return;
    const p = this.currPos;
    try {
      const all = JSON.parse(localStorage.getItem(config.save.storageKey) ?? '{}') as Record<string, unknown>;
      all[config.region] = { x: Math.round(this.geo.projectedX(p.x) * 10) / 10, y: Math.round(this.geo.projectedY(p.z) * 10) / 10, heading: Math.round(this.vehicle!.heading * 1000) / 1000 };
      localStorage.setItem(config.save.storageKey, JSON.stringify(all));
    } catch {
      // Storage blocked: nothing is saved.
    }
  }

  /** Place names, discoveries and the minimap (each throttles itself). */
  private updateMap(dt: number): void {
    if (this.state !== 'driving' || !this.vehicle) return;
    const p = this.vehiclePos;
    const gx = p.x + this.surfaces.offsetX;
    const gz = p.z + this.surfaces.offsetZ;
    this.places.update(dt, gx, gz);
    if ((this.saveTimer += dt) >= config.save.interval) {
      this.saveTimer = 0;
      this.savePosition();
    }
    if (!this.hud.devVisible && !this.menu.isOpen) this.minimap.update(dt, p.x, p.z, this.vehicle.heading, gx, gz);
  }

  private updateHud(dt: number): void {
    if (!this.hud.tick(dt)) return;
    const p = this.vehiclePos;
    if (this.menu.isOpen) {
      const m = this.terrain.index.manifest;
      this.menu.setNote(this.state !== 'driving' ? `${tr('Loading terrain…', 'Hleð landslagi…')} ${this.terrain.stats().displayed} ${tr('tiles', 'reitir')}` : this.menu.mode === 'title' ? `${m.title} · ${tr('ready', 'tilbúið')}` : m.title);
    }
    if (this.state === 'driving') {
      const [lon, lat] = this.geo.toLonLat(p.x, p.z);
      const s = this.surfaces;
      const surface = s.sample(p.x, p.z, p.y);
      this.hud.update({
        speedKmh: this.vehicle!.forwardSpeed * 3.6,
        elevation: this.groundHeight(p.x, p.z, p.y),
        lon,
        lat,
        road: s.onRoad ? s.roadName : null,
        surface: s.onRoad ? s.keys[surface] : this.materialName(s.material),
      });
    }
    if (this.hud.devVisible) this.hud.updateDev(this.devLines());
  }

  /** Land-cover material name for the HUD ('–' where unknown or unclassified). */
  private materialName(id: number): string {
    return id > 0 ? (this.terrain.index.manifest.landcover?.materials[id] ?? '–') : '–';
  }

  private devLines(): string[] {
    const s = this.terrain.stats();
    const pf = this.perf;
    const mb = (b: number) => `${(b / 1048576).toFixed(1)} MB`;
    const p = this.vehiclePos;
    this.terrain.sampler.heightAt(p.x, p.z);
    const lod = this.terrain.sampler.lastLevel;
    const res = this.terrain.index.manifest.grid.resolution;
    const levels = s.displayedPerLevel.map((n, l) => `L${l}:${n}`).join(' ');
    return [
      `FPS          ${pf.fps.toFixed(1)}`,
      `Frame time   ${pf.averageMs.toFixed(2)} ms (worst ${pf.worstMs.toFixed(1)})`,
      `CPU (main)   ${pf.cpuAverageMs.toFixed(2)} ms (worst ${pf.cpuWorstMs.toFixed(1)})`,
      `GPU          ${this.env.gpuTimer.ms === null ? (this.env.gpuTimer.supported ? '…' : 'n/a (no timer query)') : `${this.env.gpuTimer.ms.toFixed(2)} ms`}`,
      `Draw calls   ${pf.drawCalls}`,
      `Triangles    ${(pf.triangles / 1e6).toFixed(2)} M`,
      `Tiles drawn  ${s.displayed}  ${levels}`,
      `Meshes       ${s.meshes}  (~${mb(s.gpuBytes)} GPU)`,
      `Height cache ${s.cachedTiles} tiles  ${mb(s.cachedBytes)}`,
      `Streaming    ${s.loading} loading, ${s.queued} queued, ${mb(s.downloadedBytes)} downloaded${s.errors ? `, ${s.errors} errors` : ''}`,
      `Colliders    ${this.physics?.colliderCount ?? 0}${this.paused ? '  (paused: loading ground)' : ''}`,
      `LOD here     L${lod} (${lod >= 0 ? res * 2 ** lod : '–'} m samples)`,
      `View dist.   ${(this.terrain.renderDistance / 1000).toFixed(1)} km  ([ ] to change)`,
      `Pixel ratio  ${this.env.renderer.getPixelRatio().toFixed(2)}`,
      `GPU name     ${(this.gpu ||= gpuName(this.env.renderer)).slice(0, 48)}`,
      `${this.geo.crsName}  E ${this.geo.projectedX(p.x).toFixed(0)}  N ${this.geo.projectedY(p.z).toFixed(0)}`,
      this.audio.devLine(),
      `F4 wireframe · F flip upright`,
    ];
  }
}
