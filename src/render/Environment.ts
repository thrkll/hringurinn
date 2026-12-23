/**
 * Renderer, scene, lights, atmosphere (haze and sky) and sea plane. Deliberately simple: no
 * shadows, no post-processing passes, one shared Lambert material for all terrain
 * (TerrainMaterial.ts). Tone mapping is a renderer setting applied inside the material shaders,
 * so it costs no extra pass.
 */
import * as THREE from 'three';
import { config } from '../config.ts';
import { GpuTimer } from '../perf/PerfMonitor.ts';
import { Atmosphere } from './Atmosphere.ts';
import { createTerrainMaterial } from './TerrainMaterial.ts';

const TONE_MAPPING = {
  none: THREE.NoToneMapping,
  neutral: THREE.NeutralToneMapping,
  aces: THREE.ACESFilmicToneMapping,
  agx: THREE.AgXToneMapping,
} as const;

export class Environment {
  readonly renderer: THREE.WebGLRenderer;
  readonly scene = new THREE.Scene();
  readonly camera: THREE.PerspectiveCamera;
  readonly terrainMaterial: THREE.MeshLambertMaterial;
  readonly atmosphere = new Atmosphere();
  private water: THREE.Mesh | null = null;
  readonly gpuTimer: GpuTimer;

  readonly sun: THREE.DirectionalLight;
  readonly hemi: THREE.HemisphereLight;

  constructor(canvas: HTMLCanvasElement) {
    const r = config.render;
    this.renderer = new THREE.WebGLRenderer({ canvas, antialias: r.antialias, powerPreference: 'high-performance' });
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio, r.maxPixelRatio));
    this.renderer.setSize(window.innerWidth, window.innerHeight, false);
    this.renderer.toneMapping = TONE_MAPPING[r.toneMapping];
    this.renderer.toneMappingExposure = r.exposure;

    this.camera = new THREE.PerspectiveCamera(r.fov, window.innerWidth / window.innerHeight, r.near, r.renderDistance * 1.2);

    const h = r.atmosphere.haze;
    this.scene.background = new THREE.Color().setRGB(h[0], h[1], h[2], THREE.SRGBColorSpace);

    this.sun = new THREE.DirectionalLight(r.sunColor, r.sunIntensity);
    this.sun.position.set(...r.sunDirection);
    this.scene.add(this.sun); // the target stays at the origin: position is the direction (SkyController)
    this.hemi = new THREE.HemisphereLight(r.skyLightColor, r.groundLightColor, r.skyLightIntensity);
    this.scene.add(this.hemi);

    this.terrainMaterial = createTerrainMaterial(this.atmosphere, this.renderer);
    this.scene.add(this.atmosphere.sky);

    this.gpuTimer = new GpuTimer(this.renderer);
    window.addEventListener('resize', () => this.resize());
  }

  /** Adds a flat sea surface at `level` (only useful where terrain lies below sea level). */
  addWater(level: number): void {
    const size = config.render.renderDistance * 2.5;
    const geometry = new THREE.PlaneGeometry(size, size).rotateX(-Math.PI / 2);
    const material = new THREE.MeshLambertMaterial({ color: config.render.waterColor });
    this.atmosphere.applyTo(material);
    this.water = new THREE.Mesh(geometry, material);
    this.water.position.y = level;
    this.water.name = 'water';
    this.scene.add(this.water);
  }

  setRenderDistance(distance: number): void {
    this.atmosphere.setViewDistance(distance);
    this.camera.far = distance * 1.2;
    this.camera.updateProjectionMatrix();
    // The sea plane was sized for the view distance at start (see addWater).
    if (this.water) this.water.scale.setScalar((distance * 2.5) / (this.water.geometry as THREE.PlaneGeometry).parameters.width);
  }

  render(): void {
    // Sky dome and sea plane follow the camera horizontally.
    const p = this.camera.position;
    this.atmosphere.sky.position.copy(p);
    if (this.water) this.water.position.set(Math.round(p.x / 100) * 100, this.water.position.y, Math.round(p.z / 100) * 100);
    this.gpuTimer.begin();
    this.renderer.render(this.scene, this.camera);
    this.gpuTimer.end();
  }

  private resize(): void {
    this.camera.aspect = window.innerWidth / window.innerHeight;
    this.camera.updateProjectionMatrix();
    this.renderer.setSize(window.innerWidth, window.innerHeight, false);
  }
}
