import { Router } from 'express';

const LAHORE_FALLBACK = [
  { displayName: 'Gulberg III, Lahore', latitude: 31.512, longitude: 74.352 },
  { displayName: 'Baghbanpura, Lahore', latitude: 31.582, longitude: 74.379 },
  { displayName: 'Model Town, Lahore', latitude: 31.483, longitude: 74.326 },
  { displayName: 'Johar Town, Lahore', latitude: 31.469, longitude: 74.272 },
  { displayName: 'DHA Phase 5, Lahore', latitude: 31.467, longitude: 74.412 },
  { displayName: 'Raiwind, Lahore', latitude: 31.351, longitude: 74.221 },
];

export function createMapsRouter(): Router {
  const router = Router();

  // Free OpenStreetMap Nominatim address search (BACKEND(maps))
  router.get('/search', async (req, res) => {
    const q = String(req.query.q || '').trim();
    if (!q) {
      res.json(LAHORE_FALLBACK);
      return;
    }
    try {
      const url = `https://nominatim.openstreetmap.org/search?format=json&limit=5&countrycodes=pk&accept-language=en&q=${encodeURIComponent(q)}`;
      const resp = await fetch(url, { headers: { 'User-Agent': 'ApnaMistriApp/1.0', 'Accept-Language': 'en' } });
      if (!resp.ok) throw new Error('Nominatim error');
      const data = (await resp.json()) as Array<{ display_name: string; lat: string; lon: string }>;
      res.json(
        data.map((d) => ({
          displayName: d.display_name,
          latitude: Number(d.lat),
          longitude: Number(d.lon),
        })),
      );
    } catch {
      const filtered = LAHORE_FALLBACK.filter((p) => p.displayName.toLowerCase().includes(q.toLowerCase()));
      res.json(filtered.length ? filtered : LAHORE_FALLBACK);
    }
  });

  // Free OpenStreetMap reverse geocode for a moved map pin (English/Latin script)
  router.get('/reverse', async (req, res) => {
    const lat = Number(req.query.lat);
    const lon = Number(req.query.lon);
    if (Number.isNaN(lat) || Number.isNaN(lon)) {
      res.status(400).json({ error: 'Valid lat and lon are required' });
      return;
    }
    try {
      const url = `https://nominatim.openstreetmap.org/reverse?format=json&addressdetails=1&accept-language=en&lat=${lat}&lon=${lon}`;
      const resp = await fetch(url, { headers: { 'User-Agent': 'ApnaMistriApp/1.0', 'Accept-Language': 'en' } });
      if (!resp.ok) throw new Error('Nominatim reverse error');
      const data = (await resp.json()) as {
        display_name?: string;
        address?: {
          road?: string;
          neighbourhood?: string;
          suburb?: string;
          city_district?: string;
          city?: string;
        };
      };
      const a = data.address;
      const parts = a
        ? [a.road, a.neighbourhood || a.suburb, a.city_district, a.city].filter(Boolean)
        : [];
      const cleanAddress = parts.length >= 2 ? parts.join(', ') : data.display_name;
      res.json({ address: cleanAddress || `${lat.toFixed(4)}, ${lon.toFixed(4)}, Lahore` });
    } catch {
      res.json({ address: `Lahore (${lat.toFixed(4)}, ${lon.toFixed(4)})` });
    }
  });

  return router;
}
