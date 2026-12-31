const express = require('express');
const { STORED_ENDPOINT, REVIEWED_ENDPOINT } = require('../functions/aiJobHealth');

const DEFAULT_DAYS = 30;
const MAX_DAYS = 365;

// Every route here takes ?days=N and turns it into a date window. Clamp it once,
// here, to [1, MAX_DAYS]: a very large N makes an Invalid Date (toISOString()
// throws RangeError), and a negative N puts the window start in the future.
const parseDays = (raw) => {
  const n = parseInt(raw, 10);
  if (!Number.isFinite(n) || n < 1) return DEFAULT_DAYS;
  return Math.min(n, MAX_DAYS);
};

// NOTE: All routes in this file are protected by adminOnly(pool) middleware
// applied at mount time in server.js: app.use('/api/admin/costs', adminOnly(pool), ...)
module.exports = (pool) => {
  const router = express.Router();

  // GET /api/admin/costs/internal?days=30
  router.get('/internal', async (req, res) => {
    const days = parseDays(req.query.days);
    try {
      const result = await pool.query(
        `SELECT endpoint,
                DATE(created_at AT TIME ZONE 'UTC') AS day,
                COUNT(*)::int AS requests
         FROM ai_usage
         WHERE created_at >= NOW() - ($1 * INTERVAL '1 day')
           AND endpoint <> ALL($2::text[]) -- these record a job's result, not a call
         GROUP BY endpoint, day
         ORDER BY day DESC, endpoint`,
        [days, [STORED_ENDPOINT, REVIEWED_ENDPOINT]]
      );
      res.json({ rows: result.rows });
    } catch (err) {
      console.error('[adminCosts] internal error:', err);
      res.status(500).json({ error: 'Failed to query AI usage.' });
    }
  });

  // GET /api/admin/costs/openai?days=30
  router.get('/openai', async (req, res) => {
    if (!process.env.OPENAI_ORG_KEY) {
      return res.status(501).json({ error: 'not_configured' });
    }
    const days = parseDays(req.query.days);
    const endTime = Math.floor(Date.now() / 1000);
    const startTime = endTime - days * 24 * 60 * 60;
    try {
      const response = await fetch(
        `https://api.openai.com/v1/organization/costs?start_time=${startTime}&end_time=${endTime}&limit=180`,
        { headers: { 'Authorization': `Bearer ${process.env.OPENAI_ORG_KEY}` } }
      );
      if (!response.ok) {
        const text = await response.text();
        return res.status(response.status).json({ error: text });
      }
      const data = await response.json();
      res.json(data);
    } catch (err) {
      console.error('[adminCosts] openai error:', err);
      res.status(500).json({ error: 'Failed to fetch OpenAI costs.' });
    }
  });

  // GET /api/admin/costs/azure?days=30
  router.get('/azure', async (req, res) => {
    const { AZURE_SUBSCRIPTION_ID, AZURE_SP_CLIENT_ID, AZURE_SP_CLIENT_SECRET, AZURE_SP_TENANT_ID } = process.env;
    if (!AZURE_SUBSCRIPTION_ID || !AZURE_SP_CLIENT_ID || !AZURE_SP_CLIENT_SECRET || !AZURE_SP_TENANT_ID) {
      const missing = ['AZURE_SUBSCRIPTION_ID','AZURE_SP_CLIENT_ID','AZURE_SP_CLIENT_SECRET','AZURE_SP_TENANT_ID']
        .filter(k => !process.env[k]);
      console.warn('[adminCosts/azure] not_configured — missing env vars:', missing);
      return res.status(501).json({ error: 'not_configured' });
    }
    const days = parseDays(req.query.days);
    try {
      // Date math lives inside the try so any error returns 500.
      const now = new Date();
      const from = new Date(now - days * 24 * 60 * 60 * 1000).toISOString().split('T')[0];
      const to = now.toISOString().split('T')[0];

      // Step 1: Acquire AAD token via client credentials
      const tokenRes = await fetch(
        `https://login.microsoftonline.com/${AZURE_SP_TENANT_ID}/oauth2/v2.0/token`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
          body: new URLSearchParams({
            client_id: AZURE_SP_CLIENT_ID,
            client_secret: AZURE_SP_CLIENT_SECRET,
            grant_type: 'client_credentials',
            scope: 'https://management.azure.com/.default',
          }),
        }
      );
      const tokenData = await tokenRes.json();
      if (!tokenData.access_token) {
        return res.status(502).json({ error: 'Failed to acquire Azure token.', detail: tokenData.error_description });
      }

      // Step 2: Query Cost Management
      const costRes = await fetch(
        `https://management.azure.com/subscriptions/${AZURE_SUBSCRIPTION_ID}/providers/Microsoft.CostManagement/query?api-version=2023-11-01`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'Authorization': `Bearer ${tokenData.access_token}`,
          },
          body: JSON.stringify({
            type: 'ActualCost',
            timeframe: 'Custom',
            timePeriod: { from, to },
            dataset: {
              granularity: 'None',
              aggregation: { totalCost: { name: 'Cost', function: 'Sum' } },
              grouping: [{ type: 'Dimension', name: 'ServiceName' }],
            },
          }),
        }
      );
      const costData = await costRes.json();

      if (!costRes.ok) {
        return res.status(costRes.status).json({ error: costData.error?.message || 'Cost Management API error', code: costData.error?.code });
      }

      res.json(costData);
    } catch (err) {
      console.error('[adminCosts/azure] unexpected error:', err.message, err.stack);
      res.status(500).json({ error: 'Failed to fetch Azure costs.' });
    }
  });

  // GET /api/admin/costs/anthropic?days=30
  // Note: the Anthropic cost report API returns 7 days per page; cursor-based
  // pagination is broken (requires starting_at but also rejects next_page+starting_at),
  // so we advance starting_at manually using the decoded cursor date.
  router.get('/anthropic', async (req, res) => {
    if (!process.env.ANTHROPIC_ADMIN_KEY) {
      return res.status(501).json({ error: 'not_configured' });
    }
    const days = parseDays(req.query.days);
    try {
      // Date math lives inside the try — see the /azure handler for why.
      const now = new Date();
      const endingAt = now.toISOString();
      let startingAt = new Date(now - days * 24 * 60 * 60 * 1000).toISOString();

      let allData = [];
      let page = 0;

      while (startingAt < endingAt && page < 10) {
        page++;
        const params = new URLSearchParams({ starting_at: startingAt, ending_at: endingAt });
        params.append('group_by[]', 'description');

        const response = await fetch(
          `https://api.anthropic.com/v1/organizations/cost_report?${params}`,
          {
            headers: {
              'x-api-key': process.env.ANTHROPIC_ADMIN_KEY,
              'anthropic-version': '2023-06-01',
            },
          }
        );
        if (!response.ok) {
          const text = await response.text();
          console.error('[adminCosts/anthropic] error:', text);
          return res.status(response.status).json({ error: text });
        }
        const data = await response.json();
        allData = allData.concat(data.data || []);

        if (!data.has_more) break;
        // Advance to the next window using the cursor date (cursor encodes the next starting date)
        if (typeof data.next_page !== 'string') break;
        const decoded = Buffer.from(data.next_page.replace('page_', ''), 'base64').toString();
        if (!/^\d{4}-\d{2}-\d{2}T[\d:.]+Z$/.test(decoded)) break;
        startingAt = decoded;
      }

      res.json({ data: allData });
    } catch (err) {
      console.error('[adminCosts/anthropic] unexpected error:', err.message);
      res.status(500).json({ error: 'Failed to fetch Anthropic costs.' });
    }
  });

  return router;
};

// Exported for unit tests. The factory above is still the default export, so
// `require('./adminCosts')(pool)` is unchanged.
module.exports.parseDays = parseDays;
module.exports.DEFAULT_DAYS = DEFAULT_DAYS;
module.exports.MAX_DAYS = MAX_DAYS;
