export type GeoPoint = {
  id: string;
  latitude: number;
  longitude: number;
};

type KDNode<T extends GeoPoint> = {
  point: T;
  axis: 0 | 1;
  left: KDNode<T> | null;
  right: KDNode<T> | null;
};

export function haversineKm(lat1: number, lon1: number, lat2: number, lon2: number): number {
  const R = 6371;
  const toRad = (deg: number) => (deg * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1);
  const dLon = toRad(lon2 - lon1);
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLon / 2) ** 2;
  const c = 2 * Math.asin(Math.sqrt(a));
  return R * c;
}

export class GeoKDTree<T extends GeoPoint> {
  private root: KDNode<T> | null;

  constructor(points: T[]) {
    this.root = this.build([...points], 0);
  }

  private build(pts: T[], depth: number): KDNode<T> | null {
    if (pts.length === 0) return null;
    const axis: 0 | 1 = (depth % 2) as 0 | 1;
    pts.sort((a, b) => (axis === 0 ? a.latitude - b.latitude : a.longitude - b.longitude));
    const mid = Math.floor(pts.length / 2);
    return {
      point: pts[mid],
      axis,
      left: this.build(pts.slice(0, mid), depth + 1),
      right: this.build(pts.slice(mid + 1), depth + 1),
    };
  }

  kNearest(lat: number, lon: number, k: number): Array<{ point: T; distanceKm: number }> {
    const best: Array<{ point: T; distanceKm: number }> = [];

    const search = (node: KDNode<T> | null) => {
      if (!node) return;
      const dist = Math.round(haversineKm(lat, lon, node.point.latitude, node.point.longitude) * 10) / 10;
      best.push({ point: node.point, distanceKm: dist });
      best.sort((a, b) => a.distanceKm - b.distanceKm);
      if (best.length > k) best.pop();

      const diff = node.axis === 0 ? lat - node.point.latitude : lon - node.point.longitude;
      const near = diff < 0 ? node.left : node.right;
      const far = diff < 0 ? node.right : node.left;

      search(near);
      const kmPerDegree = node.axis === 0 ? 111 : 111 * Math.cos((lat * Math.PI) / 180);
      if (best.length < k || Math.abs(diff) * kmPerDegree < best[best.length - 1].distanceKm + 0.1) {
        search(far);
      }
    };

    search(this.root);
    return best;
  }
}
