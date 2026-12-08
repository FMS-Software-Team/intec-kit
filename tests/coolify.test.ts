import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  COOLIFY_EVENT_MAX, CoolifyApiError, connectionView, consumeCoolifyEvents, coolifyConnectionPath,
  envFingerprint, httpCoolifyAdapter, loadCoolifyConnection, loadCoolifyEvents, loadTestAccount,
  maskToken, parseCoolifyConfig, parseCoolifyWebhook, previewBaseUrl, previewHost, recordCoolifyEvent,
  resolveTestAccountFile, saveCoolifyConnection, tokenExpiringSoon, webhookTokenMatches,
} from '../src/coolify.js';
import { startFakeCoolify, type FakeCoolify } from './helpers/fake-coolify.js';

let home: string;

beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'intec-coolify-'));
});

afterEach(() => {
  fs.rmSync(home, { recursive: true, force: true });
});

const BLOCK = {
  appUuid: 'app-123',
  previewHostTemplate: 'intectest.pr{{pr_id}}.tms-web.example.test',
  testAccountFile: '~/.config/intec/test-accounts/tms-web.json',
  testBackend: 'tms',
};

describe('coolify project config', () => {
  it('fills every documented default', () => {
    const config = parseCoolifyConfig(BLOCK, 'sessions[0].coolify');
    expect(config).toEqual({
      appUuid: 'app-123',
      maxTestRounds: 3,
      previewTimeoutMin: 40,
      fallbackPollMin: 5,
      basePath: '',
      healthPath: '/',
      httpsPort: 443,
      previewHostTemplate: 'intectest.pr{{pr_id}}.tms-web.example.test',
      testAccountFile: '~/.config/intec/test-accounts/tms-web.json',
      testBackend: 'tms',
      forbiddenAreas: [],
      base: 'main',
    });
  });

  it('derives healthPath from basePath and normalises a trailing slash', () => {
    const config = parseCoolifyConfig({ ...BLOCK, basePath: '/tms/' }, 'coolify');
    expect(config.basePath).toBe('/tms');
    expect(config.healthPath).toBe('/tms');
    expect(parseCoolifyConfig({ ...BLOCK, basePath: '/tms', healthPath: '/tms/health' }, 'coolify').healthPath)
      .toBe('/tms/health');
  });

  it('rejects a base path without a leading slash, a bad tenant label, and a missing app uuid', () => {
    expect(() => parseCoolifyConfig({ ...BLOCK, basePath: 'tms' }, 'coolify')).toThrow(/must start with/);
    expect(() => parseCoolifyConfig({ ...BLOCK, tenantHostPrefix: 'Not_A_Label' }, 'coolify')).toThrow(/DNS label/);
    expect(() => parseCoolifyConfig({ ...BLOCK, appUuid: '' }, 'coolify')).toThrow(/appUuid/);
    expect(() => parseCoolifyConfig({ ...BLOCK, testBackend: '' }, 'coolify')).toThrow(/testBackend/);
  });

  it('requires a host template or a tenant prefix so a URL can be built', () => {
    const { previewHostTemplate: _drop, ...rest } = BLOCK;
    expect(() => parseCoolifyConfig(rest, 'coolify')).toThrow(/previewHostTemplate or tenantHostPrefix/);
    expect(parseCoolifyConfig({ ...rest, tenantHostPrefix: 'intectest' }, 'coolify').tenantHostPrefix).toBe('intectest');
  });

  it('builds the snapshot preview URL and host', () => {
    const config = parseCoolifyConfig({
      ...BLOCK,
      previewHostTemplate: 'intectest.pr{{pr_id}}.tms-web.192.168.1.75.sslip.io',
      httpsPort: 9443,
      basePath: '/tms',
    }, 'coolify');
    const host = previewHost(config, 210);
    expect(host).toBe('intectest.pr210.tms-web.192.168.1.75.sslip.io');
    expect(previewBaseUrl(host as string, config)).toBe('https://intectest.pr210.tms-web.192.168.1.75.sslip.io:9443/tms');
    expect(previewBaseUrl('intectest.pr210.example.test', { httpsPort: 443, basePath: '' }))
      .toBe('https://intectest.pr210.example.test');
  });
});

describe('coolify connection file', () => {
  it('writes a 0600 file and masks both tokens from the dashboard view', () => {
    const file = saveCoolifyConnection(home, {
      url: 'http://192.168.1.75:8000/',
      apiToken: 'fake-api-token-1234',
      webhookToken: 'fake-hook-token-9876',
      tokenExpiresAt: '2030-01-01T00:00:00Z',
    });
    expect(coolifyConnectionPath(home)).toBe(file);
    expect(fs.statSync(file).mode & 0o777).toBe(0o600);
    const read = loadCoolifyConnection(home);
    expect(read.error).toBeNull();
    expect(read.connection?.url).toBe('http://192.168.1.75:8000');
    const view = connectionView(read);
    expect(view.configured).toBe(true);
    expect(view.apiTokenMasked).toBe('••••1234');
    expect(view.webhookTokenMasked).toBe('••••9876');
    expect(JSON.stringify(view)).not.toContain('fake-api-token');
    expect(JSON.stringify(view)).not.toContain('fake-hook-token');
  });

  it('reports an unreadable file instead of pretending Coolify is off', () => {
    fs.mkdirSync(path.dirname(coolifyConnectionPath(home)), { recursive: true });
    fs.writeFileSync(coolifyConnectionPath(home), '{not json');
    const read = loadCoolifyConnection(home);
    expect(read.connection).toBeNull();
    expect(read.error).toMatch(/coolify\.json/);
    expect(connectionView(read).configured).toBe(false);
  });

  it('warns 7 days before the token expires', () => {
    const now = Date.parse('2026-12-08T00:00:00Z');
    const soon = { version: 1 as const, url: 'http://x', apiToken: 't', updatedAt: '', tokenExpiresAt: '2026-12-12T00:00:00Z' };
    const later = { ...soon, tokenExpiresAt: '2027-01-12T00:00:00Z' };
    expect(tokenExpiringSoon(soon, now)).toBe(true);
    expect(tokenExpiringSoon(later, now)).toBe(false);
    expect(tokenExpiringSoon({ ...soon, tokenExpiresAt: null }, now)).toBe(false);
    expect(maskToken('abcd1234')).toBe('••••1234');
  });

  it('compares the webhook token in constant time and refuses an unset token', () => {
    expect(webhookTokenMatches('secret-token', 'secret-token')).toBe(true);
    expect(webhookTokenMatches('secret-token', 'secret-tokeN')).toBe(false);
    expect(webhookTokenMatches('secret-token', 'secret-toke')).toBe(false);
    expect(webhookTokenMatches(null, '')).toBe(false);
  });
});

describe('coolify webhook payload', () => {
  it('reads a v4 deployment event', () => {
    expect(parseCoolifyWebhook({
      event: 'deployment.status.changed',
      application_uuid: 'app-1',
      deployment_uuid: 'dep-1',
      status: 'finished',
      commit: 'abc123',
      pull_request_id: 210,
      deployment_url: 'http://coolify/deployments/dep-1',
    })).toEqual({
      applicationUuid: 'app-1',
      deploymentUuid: 'dep-1',
      status: 'finished',
      commit: 'abc123',
      pullRequestId: 210,
      deploymentUrl: 'http://coolify/deployments/dep-1',
    });
  });

  it('rejects a payload with no deployment uuid or an unknown status', () => {
    expect(() => parseCoolifyWebhook({ status: 'finished' })).toThrow(/deployment_uuid/);
    expect(() => parseCoolifyWebhook({ deployment_uuid: 'dep-1', status: 'wat' })).toThrow(/status/);
  });
});

describe('coolify event store', () => {
  it('drops a duplicate delivery of one deployment status', () => {
    const input = {
      applicationUuid: 'app-1', deploymentUuid: 'dep-1', pullRequestId: 210,
      status: 'finished' as const, commit: 'abc', deploymentUrl: null,
    };
    expect(recordCoolifyEvent(home, input)).toBe(true);
    expect(recordCoolifyEvent(home, input)).toBe(false);
    expect(loadCoolifyEvents(home).events).toHaveLength(1);
  });

  it('keeps a later status of the same deployment', () => {
    const base = { applicationUuid: 'app-1', deploymentUuid: 'dep-1', pullRequestId: 210, commit: 'abc', deploymentUrl: null };
    recordCoolifyEvent(home, { ...base, status: 'in_progress' });
    recordCoolifyEvent(home, { ...base, status: 'finished' });
    expect(loadCoolifyEvents(home).events.map((e) => e.status)).toEqual(['in_progress', 'finished']);
  });

  it('is bounded and forgets consumed keys', () => {
    for (let i = 0; i < COOLIFY_EVENT_MAX + 10; i++) {
      recordCoolifyEvent(home, {
        applicationUuid: 'app-1', deploymentUuid: `dep-${i}`, pullRequestId: 1,
        status: 'finished', commit: 'abc', deploymentUrl: null,
      });
    }
    expect(loadCoolifyEvents(home).events).toHaveLength(COOLIFY_EVENT_MAX);
    consumeCoolifyEvents(home, ['dep-0|finished']);
    expect(loadCoolifyEvents(home).events.some((e) => e.key === 'dep-0|finished')).toBe(false);
  });

  it('treats a corrupt store as empty so polling still decides', () => {
    fs.mkdirSync(path.dirname(path.join(home, '.config/intec/coolify-events.json')), { recursive: true });
    fs.writeFileSync(path.join(home, '.config/intec/coolify-events.json'), 'not json');
    expect(loadCoolifyEvents(home).events).toEqual([]);
  });
});

describe('coolify REST adapter', () => {
  let server: FakeCoolify;

  beforeEach(async () => {
    server = await startFakeCoolify();
  });

  afterEach(async () => {
    await server.close();
  });

  const connection = () => ({
    version: 1 as const, url: server.url, apiToken: server.token, updatedAt: new Date().toISOString(),
  });

  it('creates a preview at the exact head SHA and reads the deployment', async () => {
    const adapter = httpCoolifyAdapter(connection());
    const created = await adapter.createPreview('app-ik25', { pullRequestId: 210, commit: 'deadbeef' });
    expect(created.deploymentUuid).toBe('dep-1');
    expect(server.lastPreviewBody()).toMatchObject({
      pull_request_id: 210, git_type: 'github', commit: 'deadbeef', deploy: true,
    });
    const deployment = await adapter.getDeployment(created.deploymentUuid);
    expect(deployment).toMatchObject({ status: 'queued', commit: 'deadbeef', pullRequestId: 210 });
    expect((await adapter.version())).toBe('4.7.10');
  });

  it('cancels a deployment and deletes a preview idempotently', async () => {
    const adapter = httpCoolifyAdapter(connection());
    const created = await adapter.createPreview('app-ik25', { pullRequestId: 211, commit: 'c1' });
    await adapter.cancelDeployment(created.deploymentUuid);
    expect(server.deployments.get(created.deploymentUuid)?.status).toBe('cancelled-by-user');
    expect(await adapter.deletePreview('app-ik25', 211)).toBe('deleted');
    expect(await adapter.deletePreview('app-ik25', 211)).toBe('missing');
  });

  it('separates an auth failure from a network failure', async () => {
    const wrong = httpCoolifyAdapter({ ...connection(), apiToken: 'nope' });
    await expect(wrong.version()).rejects.toMatchObject({ kind: 'auth', status: 401 });
    const offline = httpCoolifyAdapter({ ...connection(), url: 'http://127.0.0.1:1' });
    const error = await offline.version().catch((e: unknown) => e);
    expect(error).toBeInstanceOf(CoolifyApiError);
    expect((error as CoolifyApiError).kind).toBe('network');
  });

  it('never touches env vars or mutates an application during the queue flow', async () => {
    const adapter = httpCoolifyAdapter(connection());
    const created = await adapter.createPreview('app-ik25', { pullRequestId: 212, commit: 'c2' });
    await adapter.getDeployment(created.deploymentUuid);
    await adapter.deletePreview('app-ik25', 212);
    expect(server.requests.some((r) => r.method === 'PATCH')).toBe(false);
    expect(server.requests.some((r) => /\/envs(\/|$)/.test(r.path))).toBe(false);
    expect(server.requests.some((r) => r.method === 'POST' && /\/applications\/[^/]+$/.test(r.path))).toBe(false);
  });
});

describe('test account and env fingerprint', () => {
  it('reads the one credential file and never stores values anywhere else', () => {
    const file = path.join(home, 'account.json');
    fs.writeFileSync(file, JSON.stringify({ username: 'qa-user', password: 'fake-pass' }));
    expect(resolveTestAccountFile('~/account.json', home)).toBe(file);
    expect(loadTestAccount(file)).toEqual({ account: { username: 'qa-user', password: 'fake-pass' }, error: null });
    expect(loadTestAccount(path.join(home, 'missing.json')).error).toMatch(/không thấy/);
    fs.writeFileSync(file, JSON.stringify({ username: 'qa-user' }));
    expect(loadTestAccount(file).error).toMatch(/password/);
  });

  it('fingerprints env names and values without exposing either', () => {
    const a = envFingerprint({ QA_BASE_URL: 'https://x/tms', QA_USERNAME: 'qa' });
    const b = envFingerprint({ QA_BASE_URL: 'https://x/tms', QA_USERNAME: 'qa' });
    const c = envFingerprint({ QA_BASE_URL: 'https://x/tms', QA_USERNAME: 'other' });
    expect(a).toBe(b);
    expect(a).not.toBe(c);
    expect(a).toMatch(/^[0-9a-f]{16}$/);
    expect(a).not.toContain('qa');
  });
});
