import assert from 'node:assert/strict';
import { once } from 'node:events';
import test from 'node:test';
import { configureFoundry, foundryReviewer } from '../foundry.js';
import { lookupLearn } from '../learn.js';
import { readBrief, scenario } from '../review.js';
import { createApp } from '../server.js';

const endpoint = 'https://sandbox.services.ai.azure.com/openai/v1/responses';
const identitySource = {
  id: 'identity-1',
  category: 'identity',
  title: 'Search roles',
  url: 'https://learn.microsoft.com/azure/search/search-security-rbac#assign-built-in-roles',
  excerpt: 'Use Search Index Data Reader for queries that only need read access to an index.',
};
const lookup = async () => [identitySource];

test('the local app runs the example and asks questions when details are missing', async (t) => {
  const server = createApp().listen(0, '127.0.0.1');
  t.after(() => new Promise((resolve) => server.close(resolve)));
  await once(server, 'listening');
  const base = `http://127.0.0.1:${server.address().port}`;
  const page = await fetch(base);
  assert.match(await page.text(), /Azure AI architecture review/);
  const config = await (await fetch(`${base}/api/config`)).json();
  const categories = config.rubric.map(({ id }) => id);
  const submit = (body) => fetch(`${base}/api/review`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
  });

  const demo = await submit({ ...config.scenario, categories });
  assert.equal(demo.status, 200);
  const report = await demo.json();
  assert.equal(report.mode, 'local');
  assert.equal(report.usage, null);
  assert.equal(report.findings.length, 5);
  assert.ok(report.findings.every((item) =>
    item.action && item.evidence && config.scenario.architecture.includes(item.evidence) &&
    item.source.url.startsWith('https://learn.microsoft.com/')));

  const partial = await submit({
    ...config.scenario, architecture: 'The application runs on App Service.', categories: ['reliability'],
  });
  const { findings } = await partial.json();
  assert.equal(findings.length, 1);
  assert.equal(findings[0].severity, 'question');
  assert.equal(findings[0].evidence, null);
  assert.match(findings[0].question, /throttles/);

  const invalid = await submit({ ...config.scenario, categories: [] });
  assert.equal(invalid.status, 400);
  assert.match((await invalid.json()).error, /review categories/);
});

test('hosted routes admit only the sandbox owner or Microsoft work members', async (t) => {
  const sandbox = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
  const owner = 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb';
  const microsoft = '72f988bf-86f1-41af-91ab-2d7cd011db47';
  const colleague = 'cccccccc-cccc-cccc-cccc-cccccccccccc';
  const server = createApp({ appService: true, sandboxPrincipal: `${sandbox}/${owner}` }).listen(0, '127.0.0.1');
  t.after(() => new Promise((resolve) => server.close(resolve)));
  await once(server, 'listening');
  const base = `http://127.0.0.1:${server.address().port}`;
  const identity = (tenant, user, upn, acct) => Buffer.from(JSON.stringify({
    auth_typ: 'aad',
    claims: Object.entries({
      'http://schemas.microsoft.com/identity/claims/tenantid': tenant,
      'http://schemas.microsoft.com/identity/claims/objectidentifier': user,
      'http://schemas.xmlsoap.org/ws/2005/05/identity/claims/upn': upn,
      acct,
    }).map(([typ, val]) => ({ typ, val })),
  })).toString('base64');

  for (const [label, principal, status] of [
    ['signed out', null, 401],
    ['malformed principal', Buffer.from('{"auth_typ":"aad","claims":[null]}').toString('base64'), 401],
    ['sandbox owner', identity(sandbox, owner), 200],
    ['sandbox peer with matching suffix', identity(sandbox, colleague, 'staff@microsoft.com', '0'), 403],
    ['Microsoft work member', identity(microsoft, colleague, 'staff@microsoft.com', '0'), 200],
    ['Microsoft tenant guest', identity(microsoft, colleague, 'staff@microsoft.com', '1'), 403],
    ['Microsoft account without membership claim', identity(microsoft, colleague, 'staff@microsoft.com'), 403],
    ['Microsoft member with another domain', identity(microsoft, colleague, 'staff@example.com', '0'), 403],
  ]) {
    for (const path of ['/', '/api/config']) {
      const response = await fetch(base + path, { headers: principal ? { 'x-ms-client-principal': principal } : {} });
      assert.equal(response.status, status, `${label} at ${path}`);
      await response.text();
    }
  }
});

test('Learn searches for each workload using public terms and keeps official docs only', async () => {
  for (const [service, workload] of [['Azure AI Search', 'rag'], ['Azure AI Document Intelligence', 'documents']]) {
    const brief = readBrief({
      architecture: `Use ${service}. Internal design marker: confidential-project-name.`,
      requirements: 'Private requirement: confidential-workload-detail.',
      workload, categories: ['identity'],
    });
    const sources = await lookupLearn(brief, async (queries) => {
      assert.equal(queries.length, 1);
      assert.ok(queries[0].includes(service));
      assert.doesNotMatch(queries[0], /confidential|private requirement/i);
      return [[
        { title: 'Documentation', contentUrl: identitySource.url, content: identitySource.excerpt },
        { title: 'Community', contentUrl: 'https://learn.microsoft.com/answers/a/123', content: 'Not official docs.' },
        { title: 'Other site', contentUrl: 'https://example.invalid/azure/search/search-security-rbac', content: 'Not Learn.' },
      ]];
    });
    assert.deepEqual(sources.map(({ url, excerpt }) => ({ url, excerpt })), [
      { url: identitySource.url, excerpt: identitySource.excerpt },
    ]);
  }
});

test('Foundry receives retrieved guidance and returns a server-assigned citation and model usage', async () => {
  const brief = readBrief({ ...scenario, categories: ['identity'] });
  const config = configureFoundry({
    AZURE_OPENAI_ENDPOINT: endpoint,
    AZURE_OPENAI_DEPLOYMENT: 'review-deployment',
    FOUNDRY_INPUT_USD_PER_MILLION: '1',
    FOUNDRY_OUTPUT_USD_PER_MILLION: '2',
  }, true);
  const evaluate = foundryReviewer({
    ...config,
    getToken: async () => 'test-token',
    lookup,
    request: async (url, options) => {
      assert.equal(url, endpoint);
      assert.equal(options.headers.authorization, 'Bearer test-token');
      const request = JSON.parse(options.body);
      assert.equal(request.model, 'review-deployment');
      assert.equal(request.text.format.strict, true);
      assert.deepEqual(request.text.format.schema.properties.findings.items.properties.category.enum, ['identity']);
      assert.equal(request.store, false);
      assert.ok(!request.instructions.includes(brief.architecture));
      const input = JSON.parse(request.input);
      assert.equal(input.architecture, brief.architecture);
      assert.deepEqual(input.sources, [{ id: identitySource.id, category: 'identity', excerpt: identitySource.excerpt }]);
      return Response.json(modelResult('The application uses a shared admin key to query Search'));
    },
  });
  const report = await evaluate(brief);
  assert.deepEqual(report.findings[0].source, {
    title: identitySource.title, url: identitySource.url, guidance: identitySource.excerpt,
  });
  assert.deepEqual(report.sources, [{ title: identitySource.title, url: identitySource.url }]);
  assert.deepEqual(report.usage, { inputTokens: 100, outputTokens: 20, estimatedUsd: 0.00014 });
});

test('Foundry output with fabricated evidence or an unknown citation is rejected', async () => {
  for (const result of [
    modelResult('The model accepts anonymous requests.'),
    modelResult('The application uses a shared admin key to query Search', 'identity-99'),
  ]) {
    const evaluate = foundryReviewer({
      endpoint,
      deployment: 'review-deployment',
      getToken: async () => 'test-token',
      lookup,
      request: async () => Response.json(result),
    });
    await assert.rejects(evaluate(readBrief({ ...scenario, categories: ['identity'] })), {
      status: 502,
      message: /evidence or citation checks/,
    });
  }
});

test('Foundry refusals and incomplete outputs do not become reviews', async () => {
  const brief = readBrief({ ...scenario, categories: ['identity'] });
  const report = modelResult('The application uses a shared admin key to query Search');
  for (const [result, message] of [
    [{ ...report, status: 'incomplete', incomplete_details: { reason: 'max_output_tokens' } }, /incomplete review/],
    [{
      status: 'completed',
      output: [{ type: 'message', role: 'assistant', content: [{ type: 'refusal', refusal: 'Model refused.' }] }],
    }, /declined this brief/],
  ]) {
    const evaluate = foundryReviewer({
      endpoint,
      deployment: 'review-deployment',
      getToken: async () => 'test-token',
      lookup,
      request: async () => Response.json(result),
    });
    await assert.rejects(evaluate(brief), { status: 502, message });
  }
});

function modelResult(evidence, sourceId = identitySource.id) {
  return {
    status: 'completed',
    output: [{ type: 'reasoning', summary: [] }, {
      type: 'message',
      role: 'assistant',
      content: [{ type: 'output_text', text: JSON.stringify({ findings: [{
        category: 'identity',
        severity: 'high',
        finding: 'A read-only operation uses an admin key.',
        evidence,
        action: 'Use a managed identity scoped to Search Index Data Reader.',
        question: null,
        sourceId,
      }] }) }],
    }],
    usage: { input_tokens: 100, output_tokens: 20 },
  };
}
