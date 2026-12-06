const express = require('express');
const { v4: uuid } = require('uuid');
const { getDb } = require('../db/schema');
const { authMiddleware } = require('../middleware/auth');
const router = express.Router();

const getSetting = (outlet_id, key) => {
  const row = getDb().prepare('SELECT value FROM settings WHERE outlet_id=? AND key=?').get(outlet_id, key);
  return row?.value || '';
};

// GET /api/coupons — list active coupons for outlet
router.get('/', authMiddleware, (req, res) => {
  const rows = getDb().prepare('SELECT * FROM coupons WHERE outlet_id=? AND is_active=1 ORDER BY synced_at DESC').all(req.user.outlet_id);
  const coupons = rows.map(r => ({ ...r, applicable_order_types: JSON.parse(r.applicable_order_types || '[]') }));
  res.json(coupons);
});

// POST /api/coupons/sync — pull coupons from SaaS cloud and store locally
router.post('/sync', authMiddleware, async (req, res) => {
  const outlet_id = req.user.outlet_id;
  const cloudUrl = getSetting(outlet_id, 'cloud_api_url');
  const cloudKey = getSetting(outlet_id, 'cloud_api_key');
  if (!cloudUrl || !cloudKey) return res.status(400).json({ error: 'Cloud API not configured in Settings' });

  let fetch;
  try { fetch = require('node-fetch'); } catch { fetch = global.fetch; }

  try {
    const resp = await fetch(`${cloudUrl}/api/offers/coupons`, {
      headers: { Authorization: `Bearer ${cloudKey}` },
    });
    if (!resp.ok) return res.status(502).json({ error: `Cloud returned ${resp.status}` });
    const coupons = await resp.json();

    const db = getDb();
    const upsert = db.prepare(`
      INSERT INTO coupons (id, outlet_id, code, name, discount_type, discount_value, min_order_value, max_discount,
        valid_from, valid_to, usage_limit, used_count, applicable_order_types, is_active, synced_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,datetime('now'))
      ON CONFLICT(outlet_id, code) DO UPDATE SET
        name=excluded.name, discount_type=excluded.discount_type, discount_value=excluded.discount_value,
        min_order_value=excluded.min_order_value, max_discount=excluded.max_discount,
        valid_from=excluded.valid_from, valid_to=excluded.valid_to, usage_limit=excluded.usage_limit,
        used_count=excluded.used_count, applicable_order_types=excluded.applicable_order_types,
        is_active=excluded.is_active, synced_at=datetime('now')
    `);

    db.transaction(() => {
      for (const c of coupons) {
        upsert.run(
          c.id, outlet_id, c.code, c.name || c.code,
          c.discount_type, c.discount_value,
          c.min_order_value || 0, c.max_discount || null,
          c.valid_from || null, c.valid_to || null,
          c.usage_limit || null, c.used_count || 0,
          JSON.stringify(c.applicable_order_types || ['dine-in', 'takeaway', 'delivery']),
          c.is_active ? 1 : 0
        );
      }
    })();

    res.json({ synced: coupons.length });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

module.exports = router;
