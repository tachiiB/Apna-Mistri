import { Router } from 'express';

export function createMapsRouter(): Router {
  const router = Router();

  // Free OpenStreetMap Nominatim address search (BACKEND(maps))
  router.get('/search', async (req, res) => {
    const q = String(req.query.q || '').trim();
    if (!q) {
      res.json([]);
      return;
    }
    try {
      const url = `https://nominatim.openstreetmap.org/search?format=json&limit=5&countrycodes=pk&accept-language=en&q=${encodeURIComponent(q)}`;
      const resp = await fetch(url, { headers: { 'User-Agent': 'ApnaMistriApp/1.0', 'Accept-Language': 'en' }, signal: AbortSignal.timeout(5000) });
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
      // Honest empty result; never present invented places as search results.
      res.json([]);
    }
  });

  // Free OpenStreetMap reverse geocode for a moved map pin (English/Latin script)
  router.get('/reverse', async (req, res) => {
    const lat = Number(req.query.lat);
    const lon = Number(req.query.lon);
    if (Number.isNaN(lat) || Number.isNaN(lon) || lat < -90 || lat > 90 || lon < -180 || lon > 180) {
      res.status(400).json({ error: 'Valid lat and lon are required' });
      return;
    }
    try {
      const url = `https://nominatim.openstreetmap.org/reverse?format=json&addressdetails=1&accept-language=en&lat=${lat}&lon=${lon}`;
      const resp = await fetch(url, { headers: { 'User-Agent': 'ApnaMistriApp/1.0', 'Accept-Language': 'en' }, signal: AbortSignal.timeout(5000) });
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
