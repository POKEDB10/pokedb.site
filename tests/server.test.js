process.env.NODE_ENV = 'test';
process.env.ROOTZ_API_KEY = process.env.ROOTZ_API_KEY || 'test-rootz-key';
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const request = require('supertest');
const app = require('../server');

describe('URL Shortener API Suite', () => {

  test('1. Reject invalid, dangerous, or self-referential URLs (400 Bad Request)', async () => {
    const invalidUrls = [
      'javascript:alert(1)',
      'data:text/html,<script>alert(1)</script>',
      'ftp://invalid-protocol.com',
      'not-a-url',
      'http://pokedb.site/tools/tinyurl'
    ];

    for (const url of invalidUrls) {
      const res = await request(app)
        .post('/api/shorten')
        .send({ url });
      expect(res.status).toBe(400);
      expect(res.body).toHaveProperty('error');
    }
  });

  test('2. Reject reserved short-codes for custom alias (400 Bad Request)', async () => {
    const reservedAliases = ['api', 'health', 'tools', 'v', 'admin', 'dashboard'];

    for (const alias of reservedAliases) {
      const res = await request(app)
        .post('/api/shorten')
        .send({
          url: 'https://example.com/target',
          customAlias: alias
        });
      expect(res.status).toBe(400);
      expect(res.body).toHaveProperty('error');
    }
  });

  test('3. Return 409 Conflict when claiming an existing custom alias', async () => {
    const customAlias = 'duplicate-test-alias';

    const res1 = await request(app)
      .post('/api/shorten')
      .send({
        url: 'https://example.com/first',
        customAlias
      });
    expect(res1.status).toBe(200);

    const res2 = await request(app)
      .post('/api/shorten')
      .send({
        url: 'https://example.com/second',
        customAlias
      });
    expect(res2.status).toBe(409);
    expect(res2.body.error).toMatch(/already taken/i);
    expect(res2.body.suggestions).toEqual(expect.arrayContaining([`${customAlias}-2`]));
  });

  test('4. Successfully create a short URL (200 OK)', async () => {
    const targetUrl = 'https://example.com/valid-page-test';

    const res = await request(app)
      .post('/api/shorten')
      .send({ url: targetUrl });

    expect(res.status).toBe(200);
    expect(res.body).toHaveProperty('code');
    expect(res.body).toHaveProperty('shortUrl');
    expect(res.body.longUrl).toBe(targetUrl);
  });

  test('5. Redirect GET /:code to target URL with 302', async () => {
    const targetUrl = 'https://example.com/redirect-target-test';

    const createRes = await request(app)
      .post('/api/shorten')
      .send({ url: targetUrl });

    const code = createRes.body.code;

    const redirectRes = await request(app).get(`/${code}`);
    expect(redirectRes.status).toBe(302);
    expect(redirectRes.headers.location).toBe(targetUrl);
  });

  test('6. Accurately report stats and click counts via GET /api/stats/:code', async () => {
    const targetUrl = 'https://example.com/stats-tracking-test';

    const createRes = await request(app)
      .post('/api/shorten')
      .send({ url: targetUrl });

    const code = createRes.body.code;

    await request(app).get(`/${code}`);
    await request(app).get(`/${code}`);

    const statsRes = await request(app).get(`/api/stats/${code}`);
    expect(statsRes.status).toBe(200);
    expect(statsRes.body.clicks).toBe(2);
    expect(statsRes.body.longUrl).toBe(targetUrl);
  });

  test('7. Reject API requests sent to an unauthorized host despite spoofed routing headers', async () => {
    const res = await request(app)
      .post('/api/shorten')
      .set('Host', 'pokedb.site')
      .set('X-Subdomain', 'tinyurl.pokedb.site')
      .send({ url: 'https://example.com/host-routing-test' });

    expect(res.status).toBe(404);
    expect(res.body.error).toMatch(/not available/i);
  });

  test('7b. Accept a tool API request routed through Render using its trusted platform host', async () => {
    const res = await request(app)
      .post('/api/shorten')
      .set('Host', 'pokedb-site.onrender.com')
      .set('X-Subdomain', 'tinyurl.pokedb.site')
      .send({ url: 'https://example.com/render-routing-test' });

    expect(res.status).toBe(200);
    expect(res.body.shortUrl).toContain('tinyurl.pokedb.site');
  });

  test('7c. Accept a tool API request using the browser origin when Render omits the custom host', async () => {
    const shortenRes = await request(app)
      .post('/api/shorten')
      .set('Host', 'pokedb-site.onrender.com')
      .set('Origin', 'https://tinyurl.pokedb.site')
      .send({ url: 'https://example.com/browser-origin-routing-test' });
    const qrRes = await request(app)
      .get('/api/qr?format=svg&text=browser-origin-routing-test')
      .set('Host', 'pokedb-site.onrender.com')
      .set('Referer', 'https://qr.pokedb.site/');

    expect(shortenRes.status).toBe(200);
    expect(qrRes.status).toBe(200);
    expect(qrRes.headers['content-type']).toContain('image/svg+xml');
  });

  test('8. Escape redirect data and authorize the inline script with a CSP nonce', async () => {
    const targetUrl = 'https://example.com/</script><script>window.injected=true</script>';
    const createRes = await request(app)
      .post('/api/shorten')
      .send({ url: targetUrl });

    expect(createRes.status).toBe(200);

    const originalNodeEnv = process.env.NODE_ENV;
    process.env.NODE_ENV = 'production';
    try {
      const redirectRes = await request(app)
        .get(`/${createRes.body.code}`)
        .set('Accept', 'text/html');
      const csp = redirectRes.headers['content-security-policy'];
      const nonceMatch = csp.match(/script-src 'self' 'nonce-([^']+)'/);

      expect(redirectRes.status).toBe(200);
      expect(csp).not.toMatch(/script-src[^;]*'unsafe-inline'/);
      expect(nonceMatch).not.toBeNull();
      expect(redirectRes.text).toContain(`<script nonce="${nonceMatch[1]}">`);
      expect(redirectRes.text).toContain('\\u003c\\/script\\u003e');
      expect(redirectRes.text).not.toContain('</script><script>window.injected=true</script>');
    } finally {
      process.env.NODE_ENV = originalNodeEnv;
    }
  });

  test('8b. Scan URL risk via Google Safe Browsing API and present 10s redirect countdown or caution warning', async () => {
    const cleanUrl = 'https://github.com/POKEDB10/pokedb.site';
    const suspiciousUrl = 'http://testsafebrowsing.appspot.com/s/phishing.html';

    const cleanRes = await request(app).post('/api/shorten').send({ url: cleanUrl });
    const suspRes = await request(app).post('/api/shorten').send({ url: suspiciousUrl });

    const originalFetch = global.fetch;
    const originalGsbKey = process.env.GOOGLE_SAFE_BROWSING_KEY;
    process.env.GOOGLE_SAFE_BROWSING_KEY = 'test-gsb-api-key';

    global.fetch = jest.fn().mockImplementation((url, options) => {
      if (url.includes('safebrowsing.googleapis.com')) {
        const body = JSON.parse(options.body);
        const targetUrl = body.threatInfo.threatEntries[0].url;
        if (targetUrl.includes('phishing')) {
          return Promise.resolve({
            ok: true,
            status: 200,
            json: async () => ({ matches: [{ threatType: 'SOCIAL_ENGINEERING' }] })
          });
        }
        return Promise.resolve({
          ok: true,
          status: 200,
          json: async () => ({})
        });
      }
      return originalFetch ? originalFetch(url, options) : Promise.resolve({ ok: true, status: 200, json: async () => ({}) });
    });

    const originalNodeEnv = process.env.NODE_ENV;
    process.env.NODE_ENV = 'production';
    try {
      const getClean = await request(app).get(`/${cleanRes.body.code}`).set('Accept', 'text/html');
      const getSusp = await request(app).get(`/${suspRes.body.code}`).set('Accept', 'text/html');

      expect(getClean.status).toBe(200);
      expect(getClean.text).toContain('Auto-redirecting in');
      expect(getClean.text).toContain('10');
      expect(getClean.text).toContain('Verified Safe (Google Safe Browsing)');
      expect(getClean.text).toContain('var isSuspicious = false');

      expect(getSusp.status).toBe(200);
      expect(getSusp.text).toContain('FLAGGED BY GOOGLE SAFE BROWSING');
      expect(getSusp.text).toContain('caution-modal');
      expect(getSusp.text).toContain('var isSuspicious = true');
      expect(getSusp.text).toContain('proceed --caution');
      expect(getSusp.text).not.toContain('Skip Timer');
    } finally {
      process.env.NODE_ENV = originalNodeEnv;
      process.env.GOOGLE_SAFE_BROWSING_KEY = originalGsbKey;
      global.fetch = originalFetch;
    }
  });

  test('8c. Scan uploaded files for malware/viruses via MalwareBazaar API (P5.4)', async () => {
    const originalFetch = global.fetch;

    global.fetch = jest.fn().mockImplementation((url, opts) => {
      const urlStr = typeof url === 'string' ? url : (url && url.url) || String(url);
      if (urlStr.includes('mb-api.abuse.ch')) {
        return Promise.resolve({
          ok: true,
          status: 200,
          json: async () => ({
            query_status: 'ok',
            data: [{ signature: 'Test.Ransomware.Payload' }]
          })
        });
      }
      if (urlStr.includes('rootz.so')) {
        return Promise.resolve({
          ok: true,
          status: 200,
          json: async () => ({
            success: true,
            data: { id: 'test-code', name: 'virus.exe', size: 100 }
          })
        });
      }
      return originalFetch ? originalFetch(url, opts) : Promise.resolve({ ok: true, status: 200, json: async () => ({}) });
    });

    try {
      const uploadRes = await request(app)
        .post('/api/drop/upload')
        .attach('file', Buffer.from('malicious payload sample test'), 'virus.exe');

      expect(uploadRes.status).toBe(200);
      expect(uploadRes.body.success).toBe(true);
      expect(Array.isArray(uploadRes.body.virusFlags)).toBe(true);
      expect(uploadRes.body.virusFlags.some((f) => f.includes('MalwareBazaar'))).toBe(true);
    } finally {
      global.fetch = originalFetch;
    }
  });

  test('9. Require an upload-specific deletion token before deleting a drop file', async () => {
    const originalFetch = global.fetch;
    global.fetch = jest.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({ success: true, data: { short_id: 'drop-token-test', name: 'example.txt' } })
    });

    try {
      const uploadRes = await request(app)
        .post('/api/drop/remote-upload')
        .send({ url: 'https://1.1.1.1/example.txt' });

      expect(uploadRes.status).toBe(200);
      expect(uploadRes.body.data.deletionToken).toMatch(/^[A-Za-z0-9_-]{32}$/);

      const missingTokenRes = await request(app)
        .delete('/api/drop/delete?fileId=drop-token-test');
      const queryTokenRes = await request(app)
        .delete('/api/drop/delete?fileId=drop-token-test&token=incorrect-token');
      const invalidTokenRes = await request(app)
        .delete('/api/drop/delete?fileId=drop-token-test')
        .set('X-Delete-Token', 'incorrect-token');

      expect(missingTokenRes.status).toBe(403);
      expect(queryTokenRes.status).toBe(400);
      expect(queryTokenRes.body.error).toBe('query_tokens_forbidden');
      expect(invalidTokenRes.status).toBe(403);
    } finally {
      global.fetch = originalFetch;
    }
  });

  test('10. Require a timing-safe admin token before listing Rootz files', async () => {
    const originalAdminToken = process.env.ADMIN_TOKEN;
    process.env.ADMIN_TOKEN = 'test-admin-token-with-sufficient-length';

    try {
      const missingTokenRes = await request(app).get('/api/drop/list');
      const invalidTokenRes = await request(app)
        .get('/api/drop/list')
        .set('X-Admin-Token', 'incorrect-admin-token');

      expect(missingTokenRes.status).toBe(403);
      expect(invalidTokenRes.status).toBe(403);
    } finally {
      if (originalAdminToken === undefined) delete process.env.ADMIN_TOKEN;
      else process.env.ADMIN_TOKEN = originalAdminToken;
    }
  });

  test('11. Cover health, QR, CORS, expiration validation, and private IPv6 SSRF protection', async () => {
    const healthRes = await request(app)
      .get('/api/health/ping')
      .set('Origin', 'https://qr.pokedb.site');
    const qrRes = await request(app).get('/api/qr?format=svg&text=coverage-test');
    const crossToolQrRes = await request(app)
      .get('/api/qr?format=png&text=shared-qr-test')
      .set('Host', 'tinyurl.pokedb.site');
    const expiryRes = await request(app)
      .post('/api/shorten')
      .send({ url: 'https://example.com/expiry-validation', expiresInDays: 366 });
    const privateIpv6Res = await request(app)
      .post('/api/drop/remote-upload')
      .send({ url: 'http://[::1]/private-file' });

    expect(healthRes.status).toBe(200);
    expect(healthRes.headers['access-control-allow-origin']).toBe('https://qr.pokedb.site');
    expect(qrRes.status).toBe(200);
    expect(qrRes.headers['content-type']).toContain('image/svg+xml');
    expect(crossToolQrRes.status).toBe(200);
    expect(crossToolQrRes.headers['content-type']).toContain('image/png');
    expect(expiryRes.status).toBe(400);
    expect(privateIpv6Res.status).toBe(400);
  }, 15000);

  test('12. Use a NanoID fallback and remove temporary direct-upload files', async () => {
    const originalFetch = global.fetch;
    const uploadsDir = path.join(__dirname, '..', 'data', 'uploads');
    fs.mkdirSync(uploadsDir, { recursive: true }); // a fresh checkout has none
    const before = new Set(fs.readdirSync(uploadsDir));
    global.fetch = jest.fn().mockResolvedValue({ ok: true, status: 200, json: async () => ({}) });

    try {
      const response = await request(app)
        .post('/api/drop/upload')
        .field('expiresInDays', '30')
        .attach('file', Buffer.from('temporary upload coverage'), 'coverage.txt');

      expect(response.status).toBe(200);
      expect(response.body.id).toMatch(/^[23456789abcdefghjkmnpqrstuvwxyz]{8}$|^[A-Za-z0-9_-]{21}$/);
      expect(new Set(fs.readdirSync(uploadsDir))).toEqual(before);
    } finally {
      global.fetch = originalFetch;
    }
  });

  test('13. Stream Rootz download responses without materializing a full buffer', async () => {
    const originalFetch = global.fetch;
    global.fetch = jest.fn().mockResolvedValue(new Response('streamed-content', {
      status: 200,
      headers: { 'content-type': 'text/plain', 'content-length': '16' }
    }));

    try {
      const response = await request(app).get('/api/drop/file/stream-test');
      expect(response.status).toBe(200);
      expect(response.text).toBe('streamed-content');
      expect(response.headers['content-type']).toContain('text/plain');
    } finally {
      global.fetch = originalFetch;
    }
  });

  test('13b. Reject duplicate custom upload IDs with 409 Conflict and query multipart status', async () => {
    const folderRes = await request(app)
      .post('/api/drop/create-folder')
      .send({ name: 'test-collision-folder', customId: 'duplicate123' });
    expect(folderRes.status).toBe(200);

    const dupRes = await request(app)
      .post('/api/drop/create-folder')
      .send({ name: 'test-collision-folder-2', customId: 'duplicate123' });
    expect(dupRes.status).toBe(409);
    expect(dupRes.body.error).toMatch(/already in use/i);

    const statusRes = await request(app)
      .get('/api/drop/multipart/status?id=duplicate123');
    expect(statusRes.status).toBe(200);
    expect(statusRes.body.isComplete).toBe(true);
  });

  test('13e. Pastebin raw endpoint returns plain text with X-Content-Type-Options: nosniff header', async () => {
    const createRes = await request(app)
      .post('/api/paste/create')
      .send({
        content: 'console.log("hello world");',
        title: 'Test Paste',
        language: 'javascript'
      });
    expect(createRes.status).toBe(200);
    expect(createRes.body.code).toBeDefined();

    const rawRes = await request(app).get(`/raw/${createRes.body.code}`).set('Host', 'paste.pokedb.site');
    expect(rawRes.status).toBe(200);
    expect(rawRes.headers['content-type']).toMatch(/text\/plain/);
    expect(rawRes.headers['x-content-type-options']).toBe('nosniff');
    expect(rawRes.text).toBe('console.log("hello world");');
  });

  test('13f. Password-protected burn-on-read paste leaves paste intact on wrong password and burns on correct password', async () => {
    const createRes = await request(app)
      .post('/api/paste/create')
      .send({
        content: 'Top secret content',
        password: 'securePassword123',
        burnOnRead: true
      });
    const code = createRes.body.code;

    // Attempt 1: Wrong password -> 401 Unauthorized, paste MUST remain intact
    const wrongAuthRes = await request(app)
      .post(`/api/paste/view/${code}`)
      .send({ password: 'wrongPassword' });
    expect(wrongAuthRes.status).toBe(401);

    // Attempt 2: Correct password -> 200 OK, returns content and burns paste
    const correctAuthRes = await request(app)
      .post(`/api/paste/view/${code}`)
      .send({ password: 'securePassword123' });
    expect(correctAuthRes.status).toBe(200);
    expect(correctAuthRes.body.paste.content).toBe('Top secret content');

    // Attempt 3: Subsequent request -> 404 Not Found (paste was burned)
    const subsequentRes = await request(app)
      .post(`/api/paste/view/${code}`)
      .send({ password: 'securePassword123' });
    expect(subsequentRes.status).toBe(404);
  });

  test('13g. Direct upload computes SHA-256 stream digest and attaches to drop record', async () => {
    const uploadRes = await request(app)
      .post('/api/drop/upload')
      .attach('file', Buffer.from('Hello Pokedb Hash Studio'), 'test-hash.txt');
    expect(uploadRes.status).toBe(200);
    expect(uploadRes.body.file.sha256).toBeDefined();
    expect(uploadRes.body.file.sha256).toHaveLength(64);
  });



  test('13i. Parallel concurrent requests to password-protected burn-on-read paste result in exactly one 200 OK', async () => {
    const createRes = await request(app)
      .post('/api/paste/create')
      .send({
        content: 'Atomic secret payload',
        password: 'concurrentPass123',
        burnOnRead: true
      });
    const code = createRes.body.code;

    // Fire 2 parallel requests with the correct password simultaneously
    const [req1, req2] = await Promise.all([
      request(app).post(`/api/paste/view/${code}`).send({ password: 'concurrentPass123' }),
      request(app).post(`/api/paste/view/${code}`).send({ password: 'concurrentPass123' })
    ]);

    const statuses = [req1.status, req2.status].sort();
    expect(statuses).toEqual([200, 404]);
  });

  test('13g. Storing tools and viewing routes return comprehensive X-Robots-Tag (P1.2)', async () => {
    const dropRes = await request(app).get('/v/testfile123').set('Host', 'drop.pokedb.site');
    expect(dropRes.headers['x-robots-tag']).toBe('noindex, nofollow, noarchive, nosnippet');

    const pasteRes = await request(app).get('/raw/testcode123').set('Host', 'paste.pokedb.site');
    expect(pasteRes.headers['x-robots-tag']).toBe('noindex, nofollow, noarchive, nosnippet');

    // Tool landing pages must be indexed (SEO-001 fix)
    const tinyRes = await request(app).get('/tools/tinyurl/').set('Host', 'pokedb.site');
    expect(tinyRes.headers['x-robots-tag']).toBe('index, follow');
  });

  test('13h. /robots.txt dynamic policy per host (P1.2)', async () => {
    const dropRobots = await request(app).get('/robots.txt').set('Host', 'drop.pokedb.site');
    expect(dropRobots.status).toBe(200);
    expect(dropRobots.text).toContain('Allow: /$');
    expect(dropRobots.text).toContain('Disallow: /api/');

    const apexRobots = await request(app).get('/robots.txt').set('Host', 'pokedb.site');
    expect(apexRobots.status).toBe(200);
    expect(apexRobots.text).toContain('Allow: /');
    expect(apexRobots.text).toContain('Disallow: /api/');
    expect(apexRobots.text).not.toContain('Disallow: /v/');
  });

  test('13i. Drop folder creation generates 8-character Crockford Base32 ID', async () => {
    const originalFetch = global.fetch;
    global.fetch = jest.fn().mockResolvedValue({ ok: true, status: 200, json: async () => ({ data: { id: 'test-folder' } }) });
    try {
      const folderRes = await request(app)
        .post('/api/drop/create-folder')
        .send({ name: 'crockford-test', totalSize: 1024, fileCount: 1 });
      expect(folderRes.status).toBe(200);
      expect(folderRes.body.folderCode).toMatch(/^[23456789abcdefghjkmnpqrstuvwxyz]{8}$/);
    } finally {
      global.fetch = originalFetch;
    }
  });

  test('14. Enforce per-route rate limits (QR 120/min) without blocking health checks', async () => {
    const healthResponses = await Promise.all(Array.from({ length: 130 }, () => request(app).get('/api/health/ping')));
    expect(healthResponses.every((response) => response.status === 200)).toBe(true);

    const qrResponses = await Promise.all(Array.from({ length: 130 }, () => request(app).get('/api/qr?format=svg&text=https://pokedb.site')));
    expect(qrResponses.some((response) => response.status === 429)).toBe(true);
  });

  test('15. Enforce Rate Limiting (429 Too Many Requests)', async () => {
    const requests = [];
    for (let i = 0; i < 110; i++) {
      requests.push(
        request(app)
          .post('/api/shorten')
          .send({ url: 'https://example.com/rate-limit-test' })
      );
    }

    const responses = await Promise.all(requests);
    const rateLimitedResponse = responses.find(r => r.status === 429);
    expect(rateLimitedResponse).toBeDefined();
    expect(rateLimitedResponse.body.error).toMatch(/too many .*requests/i);
  });

  test('16. Start cleanly when Redis is unavailable during production boot', () => {
    const rootDir = path.join(__dirname, '..');
    const result = spawnSync(process.execPath, [
      '-e',
      "require('./server'); setTimeout(() => process.exit(0), 1500);"
    ], {
      cwd: rootDir,
      env: { ...process.env, NODE_ENV: 'production', REDIS_URL: 'redis://127.0.0.1:1' },
      encoding: 'utf8',
      timeout: 5000
    });

    expect(result.status).toBe(0);
    expect(result.stderr).not.toContain('Stream isn\'t writeable');
  });

});

