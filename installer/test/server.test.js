import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from '../src/server.js';
import * as real from '../src/aws.js';

const fakeApi = (over = {}) => ({
  ...real,
  listProfiles: async () => ({ profiles: ['default'], regions: { default: 'us-east-1' }, envProfile: '', envCredentials: false, envRegion: '' }),
  whoAmI: async () => ({ account: '123456789012', arn: 'arn:aws:sts::123456789012:assumed-role/Admin/me', temporary: true }),
  preflight: async () => ({ ready: true, checks: [{ id: 'identity', label: 'AWS credentials', state: 'ok', detail: 'ok' }] }),
  launch: async (t, p) => ({ stackId: 'arn:stack', got: p }),
  status: async () => ({ exists: false }),
  removeBuilder: async () => ({ ok: true }),
  ...over,
});

async function start(api) {
  const app = createServer({ api, token: 'tok123' });
  const { port } = await app.listen(0);
  const call = (path, body, headers = {}) => fetch(`http://127.0.0.1:${port}${path}`, {
    method: body ? 'POST' : 'GET',
    headers: { 'Content-Type': 'application/json', 'X-MAT-Token': 'tok123', ...headers },
    body: body ? JSON.stringify(body) : undefined,
  });
  return { app, port, call };
}

test('serves the page and requires the token for the API', async () => {
  const { app, call } = await start(fakeApi());
  assert.equal((await call('/')).status, 200);
  assert.equal((await call('/api/profiles', null, { 'X-MAT-Token': 'nope' })).status, 403);
  assert.equal((await call('/api/profiles')).status, 200);
  await app.close();
});

test('rejects requests for another host name (DNS rebinding)', async () => {
  const { app, port } = await start(fakeApi());
  const http = await import('node:http');
  const code = await new Promise((r) => http.get({ host: '127.0.0.1', port, path: '/', headers: { Host: 'evil.example:' + port } }, (res) => r(res.statusCode)));
  assert.equal(code, 421);
  await app.close();
});

test('launch validates settings before touching AWS', async () => {
  let launched = false;
  const { app, call } = await start(fakeApi({ launch: async () => { launched = true; return {}; } }));
  const r = await call('/api/launch', { region: 'us-east-1', params: { AdminEmail: 'bad', BedrockModel: 'x' } });
  assert.equal(r.status, 400);
  assert.ok((await r.json()).fields.AdminEmail);
  assert.equal(launched, false);
  await app.close();
});

test('launch refuses when the account checks fail', async () => {
  const { app, call } = await start(fakeApi({ preflight: async () => ({ ready: false, checks: [{ state: 'fail' }] }) }));
  const r = await call('/api/launch', { region: 'us-east-1', params: { AdminEmail: 'a@b.co', BedrockModel: 'm', InstanceClass: 't4g', InstanceSize: 'large', DataStorage: 'ebs', EbsVolumeSize: '100', ChatAgent: 'strands' } });
  assert.equal(r.status, 409);
  await app.close();
});

test('validate enforces t4g sizes and optional fields', () => {
  const base = { AdminEmail: 'a@b.co', BedrockModel: 'm', InstanceClass: 't4g', InstanceSize: '4xlarge', DataStorage: 'ebs', EbsVolumeSize: '100', ChatAgent: 'strands' };
  assert.equal(real.validate(base).errors.InstanceSize, 't4g goes up to 2xlarge');
  assert.equal(real.validate({ ...base, InstanceSize: 'large' }).ok, true);
  assert.equal(real.validate({ ...base, InstanceSize: 'large', HostedZoneId: "Z1'; rm -rf" }).ok, false);
});

test('bad region and profile names are refused', () => {
  assert.throws(() => real.checkTarget({ region: 'nowhere' }));
  assert.throws(() => real.checkTarget({ region: 'us-east-1', profile: 'a b;c' }));
  assert.deepEqual(real.checkTarget({ region: 'eu-west-2', profile: 'dev' }), { profile: 'dev', region: 'eu-west-2' });
});

test('missing credentials give a clear message', async () => {
  const old = { ...process.env };
  process.env.AWS_CONFIG_FILE = '/nonexistent/config';
  process.env.AWS_SHARED_CREDENTIALS_FILE = '/nonexistent/creds';
  process.env.AWS_EC2_METADATA_DISABLED = 'true';
  delete process.env.AWS_ACCESS_KEY_ID; delete process.env.AWS_PROFILE;
  try {
    await real.whoAmI({ region: 'us-east-1', profile: 'ghost' });
    assert.fail('should not resolve');
  } catch (e) {
    const m = real.explain(e, 'ghost');
    assert.match(m, /credentials|sign-in|profile/i);
  } finally { Object.assign(process.env, old); }
});
