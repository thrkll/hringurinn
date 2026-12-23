/**
 * Named places and landmarks (places.json from pipeline/build_places.py): which one the car is
 * at. Coordinates are grid metres (x east, z south from the grid origin). No Three.js or DOM APIs.
 */

export interface PlaceKind {
  name: string;
  /** Shown under the name ('' for none). */
  label: string;
  /** How near (metres) the car must be for the name to show. */
  radius: number;
  /** Counts towards the discovered list. */
  discover: boolean;
}

export interface PlacesFile {
  version: number;
  kinds: PlaceKind[];
  places: [number, string, number, number, number][];
}

export class PlaceSet {
  readonly kinds: PlaceKind[];
  readonly kind: Uint8Array;
  readonly names: string[];
  readonly x: Float64Array;
  readonly z: Float64Array;
  /** Tagged elevation in metres, -1 if unknown. */
  readonly ele: Float64Array;
  readonly count: number;
  /** Number of places that count towards the discovered list. */
  readonly discoverable: number;

  constructor(file: PlacesFile) {
    this.kinds = file.kinds;
    const n = (this.count = file.places.length);
    this.kind = new Uint8Array(n);
    this.names = [];
    this.x = new Float64Array(n);
    this.z = new Float64Array(n);
    this.ele = new Float64Array(n);
    let d = 0;
    file.places.forEach(([k, name, x, z, ele], i) => {
      this.kind[i] = k;
      this.names.push(name);
      this.x[i] = x;
      this.z[i] = z;
      this.ele[i] = ele;
      if (file.kinds[k]?.discover) d++;
    });
    this.discoverable = d;
  }

  /** Discovery key of place i (unique per region: name and kind). */
  key(i: number): string {
    return `${this.kinds[this.kind[i]].name}:${this.names[i]}`;
  }

  /**
   * The place the point is at: within its kind's radius, the nearest relative to that radius
   * (a waterfall 100 m away beats a town centre 600 m away). -1 if none.
   */
  at(gx: number, gz: number): number {
    let best = -1;
    let bestShare = 1;
    for (let i = 0; i < this.count; i++) {
      const r = this.kinds[this.kind[i]].radius;
      const dx = this.x[i] - gx;
      const dz = this.z[i] - gz;
      if (Math.abs(dx) > r || Math.abs(dz) > r) continue;
      const share = Math.hypot(dx, dz) / r;
      if (share < bestShare) {
        bestShare = share;
        best = i;
      }
    }
    return best;
  }
}
