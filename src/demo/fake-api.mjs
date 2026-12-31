// A pretend business-directory API on 127.0.0.1. All of its data is invented: the websites use the
// reserved .example domain and the phone numbers the fictional 555-01xx range. It misbehaves on
// purpose so the demo can show recovery.
import { createServer } from 'node:http';

export const DEMO_TOKEN = 'demo-token-not-a-secret';

const WORDS = {
  bakery: ['Fournil', 'Boulangerie', 'Levain', 'La Miche', 'Maison', 'Pain Doré', 'Crumb', 'Ovenlight'],
  florist: ['Pivoine', 'Fleuriste', 'Wildstem', 'La Serre', 'Petal', 'Verdure', 'Bloomery', 'Jardin'],
  bookstore: ['Librairie', 'Marginalia', 'Paper Lantern', 'Le Signet', 'Dog-Ear', 'Folio', 'Inkwell', 'Quire'],
  'bike shop': ['Vélo', 'Spoke', 'Cycles', 'La Chaîne', 'Pedal', 'Freewheel', 'Atelier Roue', 'Derailleur']
};
const PLACES = ['du Parc', 'Saint-Denis', 'Laurier', 'des Érables', 'Northside', 'Harbour', 'Cardinal', 'Mile End',
  'Rosemont', 'Market', 'Old Port', 'Riverside', 'Sunnyside', 'Cedar', 'Aurora', 'Belvédère'];
const STREETS = ['rue Ontario', 'Main Street', 'avenue Laurier', 'Queen Street', 'rue Saint-Jean', 'King Street', 'boulevard Saint-Laurent'];
const TAGS = ['delivery', 'wholesale', 'open late', 'wheelchair access', 'online orders', 'bilingual'];

function random(seed) {
  let state = 2166136261;
  for (const c of seed) state = Math.imul(state ^ c.codePointAt(0), 16777619) >>> 0;
  return () => {
    state = (state + 0x6D2B79F5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), state | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const slug = text => text.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');

// Awkward but realistic values: the ones that break spreadsheets.
const SPECIALS = {
  'toronto|bakery': [1, '=HYPERLINK("https://claim.example","Claim this listing")'],
  'ottawa|bookstore': [2, 'Livres, "Rares" & Co'],
  'halifax|bakery': [0, '@TheDailyRise']
};

export function businesses(city, category) {
  const words = WORDS[category];
  const next = random(`${slug(city)}|${category}`);
  const pick = list => list[Math.floor(next() * list.length)];
  const count = 11 + Math.floor(next() * 14);
  const used = new Set();
  const list = Array.from({ length: count }, (_, i) => {
    let name = `${pick(words)} ${pick(PLACES)}`;
    while (used.has(name)) name = `${pick(words)} ${pick(PLACES)}`;
    used.add(name);
    const website = `https://${slug(name)}.example`;
    const special = SPECIALS[`${slug(city)}|${category}`];
    if (special && special[0] === i) name = special[1];
    const digits = String(100 + Math.floor(next() * 100)).padStart(4, '0');
    return {
      id: `${slug(city)}-${slug(category)}-${String(i + 1).padStart(3, '0')}`,
      name,
      category,
      contact: { phone: `555-${digits}`, website },
      address: `${10 + Math.floor(next() * 4200)} ${pick(STREETS)}, ${city}`,
      rating: Math.round((3.4 + next() * 1.6) * 10) / 10,
      reviews: 4 + Math.floor(next() * 640),
      tags: [...new Set([pick(TAGS), pick(TAGS)])]
    };
  });
  return list;
}

function orders(status) {
  const next = random(`orders|${status}`);
  const count = status === 'paid' ? 47 : status === 'refunded' ? 12 : 23;
  return Array.from({ length: count }, (_, i) => ({
    id: `ord_${status}_${String(i + 1).padStart(4, '0')}`,
    status,
    total: Math.round((12 + next() * 480) * 100) / 100,
    currency: 'CAD',
    customer: { name: `Demo customer ${i + 1}`, email: `customer${i + 1}@shop.example` },
    lines: 1 + Math.floor(next() * 6),
    placed_at: new Date(Date.UTC(2026, 9, 1) + Math.floor(next() * 80) * 86400000).toISOString().slice(0, 10)
  }));
}

export async function startFakeApi() {
  const attempts = new Map();
  const datasets = new Map();
  const seen = scope => { const n = (attempts.get(scope) ?? 0) + 1; attempts.set(scope, n); return n; };

  const server = createServer((request, response) => {
    const url = new URL(request.url, 'http://127.0.0.1');
    const run = String(request.headers['x-demo-run'] ?? 'shared');
    const send = (status, body, headers = {}) => {
      response.writeHead(status, { 'Content-Type': 'application/json', ...headers });
      response.end(JSON.stringify(body));
    };
    if (request.method !== 'GET') return send(405, { error: 'read only' });

    if (url.pathname === '/v1/orders') {
      if (request.headers.authorization !== `Bearer ${DEMO_TOKEN}`) return send(401, { error: 'bad token' });
      const status = url.searchParams.get('status');
      if (!['paid', 'refunded', 'pending'].includes(status)) return send(422, { error: 'unknown status' });
      const all = orders(status);
      const start = Number(Buffer.from(url.searchParams.get('cursor') ?? '', 'base64url').toString() || 0);
      const limit = Math.min(Number(url.searchParams.get('limit')) || 10, 10);
      if (!Number.isSafeInteger(start) || start < 0) return send(400, { error: 'bad cursor' });
      if (status === 'paid' && start === 20 && seen(`${run}|orders-limit`) === 1) return send(429, { error: 'slow down' }, { 'Retry-After': '1' });
      return send(200, {
        data: all.slice(start, start + limit),
        total: all.length,
        next_cursor: start + limit < all.length ? Buffer.from(String(start + limit)).toString('base64url') : null
      });
    }

    if (url.pathname !== '/v1/places') return send(404, { error: 'unknown endpoint' });
    const city = url.searchParams.get('city') ?? '';
    const category = url.searchParams.get('category') ?? '';
    const page = Number(url.searchParams.get('page') || 1);
    const perPage = Math.min(Number(url.searchParams.get('per_page')) || 8, 8);
    if (!Number.isSafeInteger(page) || page < 1) return send(400, { error: 'bad page' });
    if (slug(city) === 'atlantis') return send(404, { error: 'no such city' });
    if (!Object.hasOwn(WORDS, category) || !city) return send(422, { error: 'unknown category' });

    const place = `${slug(city)}|${category}`;
    const scope = `${run}|${place}`;
    const fault = `${scope}|${page}`;
    // 1. A rate limit that asks for one second.
    if (place === 'montreal|bakery' && page === 2 && seen(fault) === 1) return send(429, { error: 'slow down' }, { 'Retry-After': '1' });
    // 2. A server that hiccups twice, then answers.
    if (place === 'quebec-city|florist' && page === 1 && seen(fault) <= 2) return send(503, { error: 'unavailable' });
    // 3. An outage longer than the retries: the row fails and a later retry recovers it.
    if (place === 'toronto|bike shop' && page === 2 && seen(fault) <= 4) return send(500, { error: 'boom' });

    let all = datasets.get(scope);
    if (!all) datasets.set(scope, all = businesses(city, category));
    // 4. A new listing appears at the top while pages are being read, so one row slips past.
    if (place === 'vancouver|bookstore' && page === 2 && seen(`${scope}|insert`) === 1) {
      all.unshift({ ...all[0], id: `${slug(city)}-bookstore-new`, name: 'Just Listed Books', contact: { phone: '555-0142', website: 'https://just-listed-books.example' } });
    }
    send(200, {
      results: all.slice((page - 1) * perPage, page * perPage),
      total: all.length,
      page,
      per_page: perPage
    });
  });

  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  server.unref();
  return {
    origin: `http://127.0.0.1:${server.address().port}`,
    token: DEMO_TOKEN,
    close: () => new Promise(resolve => { server.closeAllConnections(); server.close(resolve); })
  };
}
