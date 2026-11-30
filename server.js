import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { configureFoundry, foundryReviewer } from './foundry.js';
import { limits, localFindings, readBrief, ReviewError, rubric, scenario, workloads } from './review.js';

const assets = new Map([
  ['/', ['index.html', 'text/html; charset=utf-8']],
  ['/app.js', ['app.js', 'text/javascript; charset=utf-8']],
  ['/styles.css', ['styles.css', 'text/css; charset=utf-8']],
  ['/icon.svg', ['icon.svg', 'image/svg+xml']],
]);
const order = ['high', 'medium', 'low', 'question'];
const maxBytes = 64 * 1024;
const microsoftTenant = '72f988bf-86f1-41af-91ab-2d7cd011db47';
const guid = '[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}';
const principalPattern = new RegExp(`^${guid}/${guid}$`, 'i');
const headers = {
  'cache-control': 'no-store',
  'content-security-policy': "default-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'self'; form-action 'self'",
  // App Service Authentication checks the referrer on signed-in browser POSTs.
  'referrer-policy': 'same-origin',
  'x-content-type-options': 'nosniff',
};

function send(res, status, contentType, body) {
  res.writeHead(status, { ...headers, 'content-type': contentType });
  res.end(body);
}

function json(res, status, body) {
  send(res, status, 'application/json; charset=utf-8', JSON.stringify(body));
}

function requireAppServiceUser(encoded, sandboxPrincipal) {
  const signInRequired = () => new ReviewError(401, 'Sign in through Azure App Service Authentication to use this workspace.');
  if (typeof encoded !== 'string') throw signInRequired();
  let identity;
  try {
    identity = JSON.parse(Buffer.from(encoded, 'base64').toString('utf8'));
  } catch {
    throw signInRequired();
  }
  if (identity?.auth_typ !== 'aad' || !Array.isArray(identity.claims)) throw signInRequired();

  const claim = (...types) => identity.claims.find((entry) =>
    types.includes(entry?.typ) && typeof entry.val === 'string')?.val;
  const tenant = claim('tid', 'http://schemas.microsoft.com/identity/claims/tenantid')?.toLowerCase();
  const user = claim('oid', 'http://schemas.microsoft.com/identity/claims/objectidentifier')?.toLowerCase();
  if (!principalPattern.test(`${tenant}/${user}`)) throw signInRequired();
  if (`${tenant}/${user}` === sandboxPrincipal) return;

  // The domain narrows access only after Entra confirms corporate tenant membership.
  const upn = claim('upn', 'http://schemas.xmlsoap.org/ws/2005/05/identity/claims/upn');
  if (tenant === microsoftTenant && claim('acct') === '0' && /^[^@\s]+@microsoft\.com$/i.test(upn ?? '')) return;
  throw new ReviewError(403, 'Use your @microsoft.com work account or the authorized sandbox account.');
}

async function readJson(req) {
  if (req.headers['content-type']?.split(';')[0].trim().toLowerCase() !== 'application/json') {
    throw new ReviewError(415, 'Send the brief as JSON.');
  }
  const chunks = [];
  let bytes = 0;
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    bytes += chunk.length;
    if (bytes > maxBytes) {
      req.resume();
      throw new ReviewError(413, 'The review brief is too large.');
    }
    chunks.push(chunk);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw new ReviewError(400, 'The review brief is not valid JSON.');
  }
}

export function createApp({ mode = 'local', deployment = null, review, appService = false, sandboxPrincipal = '' } = {}) {
  if (appService && !principalPattern.test(sandboxPrincipal)) {
    throw new Error('Set REVIEW_SANDBOX_PRINCIPAL to <sandbox-tenant-id>/<authorized-user-object-id>.');
  }
  const allowedSandboxPrincipal = sandboxPrincipal.toLowerCase();
  const config = {
    mode, deployment, rubric: rubric.map(({ id, label, source }) =>
      mode === 'local' ? { id, label, source } : { id, label }),
    limits, workloads, scenario,
  };
  return createServer(async (req, res) => {
    const path = req.url.split('?')[0];
    try {
      if (appService && (assets.has(path) || path.startsWith('/api/'))) {
        requireAppServiceUser(req.headers['x-ms-client-principal'], allowedSandboxPrincipal);
      }
      if (!appService && !/^(?:127\.0\.0\.1|localhost)(?::\d+)?$/.test(req.headers.host ?? '')) {
        throw new ReviewError(403, 'Use the local app address.');
      }
      if (req.method === 'GET' && assets.has(path)) {
        const [file, type] = assets.get(path);
        return send(res, 200, type, await readFile(new URL(`./public/${file}`, import.meta.url)));
      }
      if (req.method === 'GET' && path === '/api/config') return json(res, 200, config);
      if (req.method === 'POST' && path === '/api/review') {
        const brief = readBrief(await readJson(req));
        const start = performance.now();
        const { findings, usage, sources } = mode === 'foundry'
          ? await review(brief)
          : { findings: localFindings(brief), usage: null };
        findings.sort((a, b) => order.indexOf(a.severity) - order.indexOf(b.severity));
        return json(res, 200, {
          id: randomUUID(), mode, deployment, findings, usage, sources,
          latencyMs: Math.round(performance.now() - start),
        });
      }
      throw new ReviewError(404, 'This route does not exist.');
    } catch (error) {
      if (error instanceof ReviewError) {
        if (error.status >= 500) console.error(error.message);
        return json(res, error.status, { error: error.message });
      }
      console.error('Unexpected review workspace error.');
      return json(res, 500, { error: 'The workspace could not complete the request. Try again.' });
    }
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const mode = process.env.REVIEW_MODE ?? 'local';
    if (mode !== 'local' && mode !== 'foundry') throw new Error('REVIEW_MODE must be local or foundry.');
    const appService = Boolean(process.env.WEBSITE_SITE_NAME);
    const foundry = mode === 'foundry' ? configureFoundry(process.env, appService) : null;
    const port = Number(process.env.PORT ?? 3000);
    const host = appService ? '0.0.0.0' : '127.0.0.1';
    createApp({
      mode, appService, deployment: foundry?.deployment, review: foundry && foundryReviewer(foundry),
      sandboxPrincipal: process.env.REVIEW_SANDBOX_PRINCIPAL,
    }).on('error', (error) => {
      console.error(`Cannot start the workspace: ${error.code ?? 'server error'}.`);
      process.exitCode = 1;
    }).listen(port, host, () => console.log(`Architecture Review Agent (${mode}): http://${host}:${port}`));
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
