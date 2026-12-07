const test = require('node:test');
const assert = require('node:assert/strict');

const { PviumSdk } = require('../dist/index.js');

function createMockSdk(responseBody) {
  const requests = [];
  const sdk = PviumSdk.init({
    baseUrl: 'http://localhost:4005/v1',
    apiKey: 'pk_test_dummy',
    fetchFn: async (url, init) => {
      requests.push({ url, init });
      return new Response(JSON.stringify(responseBody), {
        status: responseBody.meta?.statusCode || 200,
        headers: { 'content-type': 'application/json' },
      });
    },
  });
  return { sdk, requests };
}

const COMMITMENT = '0x' + 'ab'.repeat(32);

test('newConstraint posts the identity, policy and salt to /p2id/constraints', async () => {
  const { sdk, requests } = createMockSdk({
    meta: { statusCode: 201, success: true },
    data: { commitment: COMMITMENT, status: 'active', signing: { evm: [], solana: [] } },
  });

  const result = await sdk.p2id.newConstraint({
    identityType: 'email',
    identityValue: 'ada@example.com',
    policy: { identity: { residenceCountry: 'NG' }, backgroundCheck: true, taxForms: ['w8ben'] },
    salt: '0x' + '11'.repeat(32),
  });

  assert.equal(result.data.commitment, COMMITMENT);
  assert.equal(requests.length, 1);
  assert.equal(requests[0].url, 'http://localhost:4005/v1/p2id/constraints');
  assert.equal(requests[0].init.method, 'POST');
  assert.equal(requests[0].init.headers['x-api-key'], 'pk_test_dummy');
  assert.deepEqual(JSON.parse(requests[0].init.body), {
    identityType: 'email',
    identityValue: 'ada@example.com',
    policy: { identity: { residenceCountry: 'NG' }, backgroundCheck: true, taxForms: ['w8ben'] },
    salt: '0x' + '11'.repeat(32),
  });
});

test('listConstraints passes paging as query parameters', async () => {
  const { sdk, requests } = createMockSdk({
    meta: { statusCode: 200, success: true },
    data: { rows: [], count: 0 },
  });

  const result = await sdk.p2id.listConstraints({ page: 2, perPage: 50 });

  assert.deepEqual(result.data, { rows: [], count: 0 });
  assert.equal(requests[0].init.method, 'GET');
  const url = new URL(requests[0].url);
  assert.equal(url.pathname, '/v1/p2id/constraints');
  assert.equal(url.searchParams.get('page'), '2');
  assert.equal(url.searchParams.get('perPage'), '50');
});

test('getConstraint fetches one commitment', async () => {
  const { sdk, requests } = createMockSdk({
    meta: { statusCode: 200, success: true },
    data: { commitment: COMMITMENT, status: 'satisfied', requirements: { identity: { status: 'passed' } } },
  });

  const result = await sdk.p2id.getConstraint(COMMITMENT);

  assert.equal(result.data.status, 'satisfied');
  assert.equal(requests[0].init.method, 'GET');
  assert.equal(requests[0].url, `http://localhost:4005/v1/p2id/constraints/${COMMITMENT}`);
});
