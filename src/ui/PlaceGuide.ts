/**
 * Real place names shown briefly as the car arrives, and the discovered list (localStorage, per
 * region). Places come from places.json (src/terrain/places.ts); checked a few times a second.
 */
import { config } from '../config.ts';
import { PlaceSet, type PlacesFile } from '../terrain/places.ts';
import { placeKind, tr } from './i18n.ts';

export interface PlaceEntry {
  name: string;
  kind: string;
  found: boolean;
}

export class PlaceGuide {
  set: PlaceSet | null = null;
  private readonly region: string;
  private readonly found = new Set<string>();
  private readonly card: HTMLElement;
  private readonly title: HTMLElement;
  private readonly sub: HTMLElement;
  private readonly eleAt: (gx: number, gz: number) => number | null;
  private lastSeen = new Float64Array(0);
  private clock = 0;
  private checkTimer = 0;
  private showTimer = 0;
  private current = -1;
  /** Called when a place is discovered for the first time (name, found, total). */
  onDiscover: ((name: string, found: number, total: number) => void) | null = null;

  constructor(region: string, eleAt: (gx: number, gz: number) => number | null) {
    this.region = region;
    this.eleAt = eleAt;
    this.card = document.getElementById('place')!;
    this.title = this.card.querySelector('.place-name')!;
    this.sub = this.card.querySelector('.place-sub')!;
    try {
      const saved = JSON.parse(localStorage.getItem(config.places.storageKey) ?? '{}') as Record<string, string[]>;
      for (const k of saved[region] ?? []) this.found.add(k);
    } catch {
      // A broken entry starts the list again.
    }
  }

  async load(url: string): Promise<void> {
    const res = await fetch(url);
    if (!res.ok) throw new Error(`HTTP ${res.status} for ${url}`);
    this.set = new PlaceSet((await res.json()) as PlacesFile);
    this.lastSeen = new Float64Array(this.set.count).fill(-1e9);
  }

  get foundCount(): number {
    return this.found.size;
  }

  /** Discoverable places with their state, for the menu (allocates: not for per-frame use). */
  list(): PlaceEntry[] {
    const s = this.set;
    if (!s) return [];
    const out: PlaceEntry[] = [];
    for (let i = 0; i < s.count; i++) {
      const kind = s.kinds[s.kind[i]];
      if (kind.discover) out.push({ name: s.names[i], kind: kind.name, found: this.found.has(s.key(i)) });
    }
    return out;
  }

  /** Whether place i has been discovered (for the minimap). */
  isFound(i: number): boolean {
    return this.found.has(this.set!.key(i));
  }

  /** Car position in grid metres. */
  update(dt: number, gx: number, gz: number): void {
    const cfg = config.places;
    this.clock += dt;
    if (this.showTimer > 0 && (this.showTimer -= dt) <= 0) this.card.classList.remove('show');
    if ((this.checkTimer -= dt) > 0 || !this.set) return;
    this.checkTimer = cfg.checkInterval;
    const s = this.set;
    const i = s.at(gx, gz);
    if (i === this.current) {
      if (i >= 0) this.lastSeen[i] = this.clock;
      return;
    }
    this.current = i;
    if (i < 0) return;
    const away = this.clock - this.lastSeen[i];
    this.lastSeen[i] = this.clock;
    const kind = s.kinds[s.kind[i]];
    let discovered = false;
    if (kind.discover && !this.found.has(s.key(i))) {
      this.found.add(s.key(i));
      this.save();
      discovered = true;
    }
    if (away < cfg.repeatAfter && !discovered) return;
    let ele = s.ele[i];
    if (ele < 0 && (kind.name === 'peak' || kind.name === 'crater')) ele = Math.round(this.eleAt(s.x[i], s.z[i]) ?? -1);
    const parts = [placeKind(kind.name), ele >= 0 && kind.name !== 'lake' ? `${ele} m` : ''].filter(Boolean);
    if (discovered) parts.push(tr(`discovered ${this.countFound()} of ${s.discoverable}`, `fundið ${this.countFound()} af ${s.discoverable}`));
    this.title.textContent = s.names[i];
    this.sub.textContent = parts.join(' · ');
    this.card.classList.toggle('new', discovered);
    this.card.classList.add('show');
    this.showTimer = cfg.showSeconds;
    if (discovered) this.onDiscover?.(s.names[i], this.countFound(), s.discoverable);
  }

  /** Discovered places of this region that still exist in the data. */
  private countFound(): number {
    const s = this.set!;
    let n = 0;
    for (let i = 0; i < s.count; i++) if (s.kinds[s.kind[i]].discover && this.found.has(s.key(i))) n++;
    return n;
  }

  private save(): void {
    try {
      const all = JSON.parse(localStorage.getItem(config.places.storageKey) ?? '{}') as Record<string, string[]>;
      all[this.region] = [...this.found];
      localStorage.setItem(config.places.storageKey, JSON.stringify(all));
    } catch {
      // Storage full or blocked: the list lasts for this session only.
    }
  }
}
