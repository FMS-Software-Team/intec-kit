import http from 'node:http';
import type { AddressInfo } from 'node:net';

/**
 * A real HTTP server that answers the subset of the Coolify v4 API the queue uses, and records
 * every request so a test can prove the adapter never mutates an application or its env vars.
 */

export interface FakeDeployment {
  uuid: string;
  status: 'queued' | 'in_progress' | 'finished' | 'failed' | 'cancelled-by-user';
  commit: string;
  pullRequestId: number;
  deploymentUrl: string;
  appUuid: string;
}

export interface RecordedRequest {
  method: string;
  path: string;
  body: string;
  authorization: string;
}

export interface FakePreview {
  pullRequestId: number;
  deploymentUuid: string;
  commit: string;
}

export interface FakeCoolifyOptions {
  appUuid?: string;
  token?: string;
  version?: string;
  /** Status the freshly created deployment reports; tests flip it with `setStatus`. */
  initialStatus?: FakeDeployment['status'];
}

export interface FakeCoolify {
  url: string;
  appUuid: string;
  token: string;
  requests: RecordedRequest[];
  deployments: Map<string, FakeDeployment>;
  previews: Map<number, FakePreview>;
  nextDeploymentStatus: FakeDeployment['status'] | null;
  createFailures: number[];
  deploymentsGetFailures: number[];
  setStatus(uuid: string, status: FakeDeployment['status']): void;
  lastPreviewBody(): Record<string, unknown> | null;
  close(): Promise<void>;
}

function reply(res: http.ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(body));
}

export async function startFakeCoolify(options: FakeCoolifyOptions = {}): Promise<FakeCoolify> {
  const appUuid = options.appUuid ?? 'app-ik25';
  const token = options.token ?? 'fake-coolify-token';
  const requests: RecordedRequest[] = [];
  const deployments = new Map<string, FakeDeployment>();
  const previews = new Map<number, FakePreview>();
  const state = {
    nextDeploymentStatus: (options.initialStatus ?? 'queued') as FakeDeployment['status'] | null,
    nextId: 1,
  };
  const createFailures: number[] = [];
  const deploymentsGetFailures: number[] = [];
  let lastPreviewBody: Record<string, unknown> | null = null;

  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      const body = Buffer.concat(chunks).toString('utf-8');
      const url = new URL(req.url ?? '/', 'http://fake');
      requests.push({ method: req.method ?? 'GET', path: url.pathname, body, authorization: String(req.headers.authorization ?? '') });
      if (String(req.headers.authorization ?? '') !== `Bearer ${token}`) {
        reply(res, 401, { message: 'Unauthenticated.' });
        return;
      }
      const parts = url.pathname.split('/').filter(Boolean);

      if (req.method === 'GET' && url.pathname === '/api/v1/version') {
        reply(res, 200, { version: options.version ?? '4.7.10' });
        return;
      }

      // POST /api/v1/applications/:uuid/previews
      if (req.method === 'POST' && parts[2] === 'applications' && parts[4] === 'previews' && parts.length === 5) {
        if (parts[3] !== appUuid) {
          reply(res, 404, { message: 'Application not found.' });
          return;
        }
        const parsed = body ? (JSON.parse(body) as Record<string, unknown>) : {};
        lastPreviewBody = parsed;
        if (createFailures.length) {
          const failure = createFailures.shift() as number;
          reply(res, failure, { message: 'injected failure' });
          return;
        }
        const pullRequestId = Number(parsed.pull_request_id);
        const commit = String(parsed.commit ?? '');
        const uuid = `dep-${state.nextId++}`;
        deployments.set(uuid, {
          uuid, status: state.nextDeploymentStatus ?? 'queued', commit, pullRequestId, appUuid,
          deploymentUrl: `http://fake-coolify.test/deployments/${uuid}`,
        });
        previews.set(pullRequestId, { pullRequestId, deploymentUuid: uuid, commit });
        reply(res, 201, {
          deployment_uuid: uuid,
          preview_url: `http://fake-preview.pr${pullRequestId}.test`,
        });
        return;
      }

      // GET /api/v1/deployments/:uuid
      if (req.method === 'GET' && parts[2] === 'deployments' && parts.length === 4) {
        if (deploymentsGetFailures.length) {
          const failure = deploymentsGetFailures.shift() as number;
          reply(res, failure, { message: 'injected failure' });
          return;
        }
        const deployment = deployments.get(parts[3]);
        if (!deployment) {
          reply(res, 404, { message: 'Deployment not found.' });
          return;
        }
        reply(res, 200, {
          status: deployment.status,
          commit: deployment.commit,
          pull_request_id: deployment.pullRequestId,
          deployment_url: deployment.deploymentUrl,
          application_uuid: deployment.appUuid,
        });
        return;
      }

      // POST /api/v1/deployments/:uuid/cancel
      if (req.method === 'POST' && parts[2] === 'deployments' && parts[4] === 'cancel') {
        const deployment = deployments.get(parts[3]);
        if (deployment) deployment.status = 'cancelled-by-user';
        reply(res, 200, { message: 'cancelled' });
        return;
      }

      // GET|DELETE /api/v1/applications/:uuid/previews/:pr
      if (parts[2] === 'applications' && parts[4] === 'previews' && parts.length === 6) {
        const pr = Number(parts[5]);
        if (parts[3] !== appUuid) {
          reply(res, 404, { message: 'Application not found.' });
          return;
        }
        const preview = previews.get(pr);
        if (req.method === 'DELETE') {
          if (!preview) {
            reply(res, 404, { message: 'Preview not found.' });
            return;
          }
          previews.delete(pr);
          deployments.delete(preview.deploymentUuid);
          reply(res, 200, { message: 'deletion request queued' });
          return;
        }
        if (req.method === 'GET') {
          if (!preview) {
            reply(res, 404, { message: 'Preview not found.' });
            return;
          }
          reply(res, 200, preview);
          return;
        }
      }

      reply(res, 404, { message: `no fake route for ${req.method} ${url.pathname}` });
    });
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;

  return {
    url: `http://127.0.0.1:${port}`,
    appUuid,
    token,
    requests,
    deployments,
    previews,
    get nextDeploymentStatus() { return state.nextDeploymentStatus; },
    set nextDeploymentStatus(value) { state.nextDeploymentStatus = value; },
    createFailures,
    deploymentsGetFailures,
    setStatus(uuid, status) {
      const deployment = deployments.get(uuid);
      if (deployment) deployment.status = status;
    },
    lastPreviewBody: () => lastPreviewBody,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}
