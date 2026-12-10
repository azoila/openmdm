/**
 * OpenMDM Hono Adapter
 *
 * HTTP routes adapter for Hono framework.
 *
 * @example
 * ```typescript
 * import { Hono } from 'hono';
 * import { createMDM } from '@openmdm/core';
 * import { honoAdapter } from '@openmdm/hono';
 *
 * const mdm = createMDM({ ... });
 * const app = new Hono<MDMEnv>();
 *
 * // Mount MDM routes
 * app.route('/mdm', honoAdapter(mdm));
 * ```
 */

import type {
  AuthenticationError,
  AuthorizationError,
  CommandFilter,
  CreateApplicationInput,
  CreateGroupInput,
  CreatePolicyInput,
  DeviceFilter,
  EnrollmentRequest,
  Heartbeat,
  MDMError,
  MDMInstance,
  SendCommandInput,
  UpdateApplicationInput,
  UpdateGroupInput,
  UpdatePolicyInput,
} from '@openmdm/core';
import type { Context, Env, MiddlewareHandler } from 'hono';
import { Hono } from 'hono';
import { HTTPException } from 'hono/http-exception';
import {
  agentOkResponse,
  agentReauth,
  agentRetry,
  agentUnenroll,
  isAgentV2,
} from './agent-envelope';
import { createRateLimiter, type RateLimitOptions } from './rate-limit';

// Re-export wire-protocol helpers so consumers can build custom
// agent endpoints without depending directly on @openmdm/core.
export {
  agentFailResponse,
  agentOkResponse,
  agentReauth,
  agentRetry,
  agentUnenroll,
  isAgentV2,
} from './agent-envelope';
export type { RateLimiter, RateLimitOptions } from './rate-limit';
export { createRateLimiter, defaultRateLimitKey } from './rate-limit';

/**
 * Context variables set by OpenMDM middlewares
 */
interface MDMVariables {
  deviceId?: string;
  user?: unknown;
}

/**
 * Hono environment type for OpenMDM routes
 */
type MDMEnv = {
  Variables: MDMVariables;
};

export interface HonoAdapterOptions {
  /**
   * Base path prefix for all routes (default: '')
   */
  basePath?: string;

  /**
   * Enable authentication middleware for admin routes.
   *
   * **Defaults to `true`.** Admin routes that return device lists,
   * accept policy writes, or queue commands should never be exposed
   * unauthenticated. The previous default of `false` was a footgun
   * — users following the quick start ended up with wide-open admin
   * routes in production.
   *
   * To enforce, you must also pass `mdm.config.auth` to `createMDM`
   * so the middleware has a `getUser(c)` implementation to call.
   * Without `config.auth`, the middleware is a no-op regardless of
   * this flag — and passing `enableAuth: false` explicitly is the
   * only way to silence the startup warning.
   *
   * Set this to `false` only when you are wrapping the adapter in
   * a parent router that already authenticates every request.
   */
  enableAuth?: boolean;

  /**
   * Custom error handler
   */
  onError?: (error: Error, c: Context) => Response | Promise<Response>;

  /**
   * Rate limiting for the unauthenticated enrollment routes
   * (`POST /agent/enroll`, `GET /agent/enroll/challenge`).
   *
   * **Enabled by default** at 60 requests per 60 seconds per client IP
   * (first `X-Forwarded-For` entry, falling back to `X-Real-Ip`). The
   * limiter is in-memory and per-process: with N replicas the effective
   * limit is up to N × max. Deployments that already rate-limit at the
   * reverse proxy can pass `false` to disable it.
   */
  rateLimit?: false | RateLimitOptions;

  /**
   * Routes to expose (default: all)
   */
  routes?: {
    enrollment?: boolean;
    devices?: boolean;
    policies?: boolean;
    applications?: boolean;
    groups?: boolean;
    commands?: boolean;
    events?: boolean;
  };
}

/**
 * Create a Hono router with OpenMDM API routes
 */
export function honoAdapter(mdm: MDMInstance, options: HonoAdapterOptions = {}): Hono<MDMEnv> {
  const app = new Hono<MDMEnv>();

  const routes = {
    enrollment: true,
    devices: true,
    policies: true,
    applications: true,
    groups: true,
    commands: true,
    events: true,
    ...options.routes,
  };

  // Default to requiring admin auth on admin routes. This is a
  // deliberate footgun-prevention default — the previous default
  // was `false` and it shipped wide-open admin routes to anyone
  // following the quick start.
  const enableAuth = options.enableAuth ?? true;
  const adapterLog = mdm.logger.child({ component: 'hono' });

  // Warn at startup if the caller enabled auth but forgot to
  // configure `config.auth`. Without the latter, the middleware
  // still runs but has no user resolver, and every request passes
  // through as if authentication was disabled.
  if (enableAuth && !mdm.config.auth) {
    adapterLog.warn(
      { reason: 'auth-enabled-but-not-configured' },
      'honoAdapter has enableAuth: true but mdm.config.auth is missing. ' +
        'Admin routes will accept every request. Pass config.auth to ' +
        'createMDM, or set enableAuth: false explicitly if you wrap this ' +
        'adapter in a parent router that already authenticates.',
    );
  }
  if (!enableAuth) {
    adapterLog.warn(
      { reason: 'auth-explicitly-disabled' },
      'honoAdapter is mounted with enableAuth: false. Admin routes are ' +
        'unauthenticated. This is only safe when wrapped in a parent ' +
        'router that authenticates every request.',
    );
  }

  // Error handling middleware
  app.onError((error, c) => {
    if (options.onError) {
      return options.onError(error, c);
    }

    mdm.logger.child({ component: 'hono' }).error(
      {
        err: error instanceof Error ? error.message : String(error),
        stack: error instanceof Error ? error.stack : undefined,
        path: c.req.path,
        method: c.req.method,
      },
      'Unhandled error in hono adapter',
    );

    if (error instanceof HTTPException) {
      return c.json({ error: error.message }, error.status);
    }

    const mdmError = error as MDMError;
    if (mdmError.code && mdmError.statusCode) {
      return c.json(
        {
          error: mdmError.message,
          code: mdmError.code,
          details: mdmError.details,
        },
        mdmError.statusCode as any,
      );
    }

    return c.json({ error: 'Internal server error' }, 500);
  });

  // Device authentication middleware.
  //
  // Under protocol v2 (agent sends `X-Openmdm-Protocol: 2`), auth
  // failures become HTTP 200 envelopes carrying `action: "reauth"`,
  // so clients have a single, unambiguous handler for "your token
  // isn't working — refresh it, don't wipe yourself". Under v1, the
  // legacy 401 is preserved so old fleets keep working during
  // rollout.
  // A device may only report on its own commands. The same 404 for "not yours"
  // and "does not exist" avoids confirming that another device's id is real.
  const ownedCommandId = async (c: Context): Promise<string> => {
    const commandId = c.req.param('id') as string;
    const command = await mdm.commands.get(commandId);
    if (!command || command.deviceId !== c.get('deviceId')) {
      throw new HTTPException(404, { message: 'Command not found' });
    }
    return commandId;
  };

  const deviceAuth: MiddlewareHandler = async (c, next) => {
    const token = c.req.header('Authorization')?.replace('Bearer ', '');

    // A bare `X-Device-Id` header is NOT accepted as identity: device ids
    // are guessable/enumerable, so honoring the header alone would let
    // anyone read any device's commands and config. The verified token is
    // the only identity source.
    if (!token) {
      if (isAgentV2(c)) {
        c.res = agentReauth(c, 'Device authentication required');
        return;
      }
      throw new HTTPException(401, { message: 'Device authentication required' });
    }

    const result = await mdm.verifyDeviceToken(token);
    if (!result) {
      if (isAgentV2(c)) {
        c.res = agentReauth(c, 'Invalid or expired device token');
        return;
      }
      throw new HTTPException(401, { message: 'Invalid device token' });
    }
    c.set('deviceId', result.deviceId);

    await next();
  };

  // Admin authentication middleware
  const adminAuth: MiddlewareHandler = async (c, next) => {
    if (!mdm.config.auth) {
      await next();
      return;
    }

    const user = await mdm.config.auth.getUser(c);
    if (!user) {
      throw new HTTPException(401, { message: 'Authentication required' });
    }

    if (mdm.config.auth.isAdmin) {
      const isAdmin = await mdm.config.auth.isAdmin(user);
      if (!isAdmin) {
        throw new HTTPException(403, { message: 'Admin access required' });
      }
    }

    c.set('user', user);
    await next();
  };

  // ============================================
  // Health Endpoints
  // ============================================
  //
  // /healthz is a liveness probe: returns 200 iff the process is
  // alive and able to serve HTTP. It does NOT touch the database or
  // the push adapter — if those are degraded, the process is still
  // alive and should not be killed by the orchestrator.
  //
  // /readyz is a readiness probe: returns 200 iff the process can
  // actually do work, meaning the database round-trip succeeds. If
  // readyz fails, the orchestrator should stop routing traffic
  // here but should NOT restart the pod.
  //
  // The two endpoints are unauthenticated so load balancers and
  // k8s probes can hit them without credentials. They expose no
  // information an attacker could use beyond "server alive" /
  // "database reachable", which is standard for health probes.

  app.get('/healthz', (c) => {
    return c.json({ status: 'ok' }, 200);
  });

  app.get('/readyz', async (c) => {
    const checks: Record<string, { ok: boolean; error?: string }> = {};
    let overall = true;

    // Database check: cheap round-trip through the adapter. A listing
    // with limit=1 hits SELECT without a table scan and proves the
    // pool is live.
    try {
      await mdm.db.listDevices({ limit: 1, offset: 0 });
      checks.database = { ok: true };
    } catch (err) {
      checks.database = {
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      };
      overall = false;
    }

    // Push adapter check is best-effort. Most push adapters don't
    // expose a cheap probe (calling FCM on every readyz hit would
    // rate-limit us fast), so we only confirm the adapter is
    // present. A real health probe would come from the adapter
    // exposing its own `.health()` method — that is out of scope
    // for this PR and tracked as a follow-up.
    checks.push = { ok: Boolean(mdm.push) };
    if (!checks.push.ok) {
      overall = false;
    }

    return c.json({ status: overall ? 'ok' : 'degraded', checks }, overall ? 200 : 503);
  });

  // ============================================
  // Enrollment Routes (Device-facing)
  // ============================================

  if (routes.enrollment) {
    const enrollment = new Hono<MDMEnv>();

    // Rate limit the two unauthenticated entry points. Everything else
    // under /agent requires a valid device token, which is its own gate.
    if (options.rateLimit !== false) {
      const limiter = createRateLimiter(options.rateLimit);
      const enrollmentRateLimit: MiddlewareHandler = async (c, next) => {
        if (!limiter.allow(c)) {
          if (isAgentV2(c)) {
            c.res = agentRetry(c, 'Too many enrollment requests — retry later');
            return;
          }
          throw new HTTPException(429, { message: 'Too many enrollment requests' });
        }
        await next();
      };
      enrollment.use('/enroll', enrollmentRateLimit);
      enrollment.use('/enroll/challenge', enrollmentRateLimit);
    }

    // Issue a single-use enrollment challenge for the Phase 2b
    // device-pinned-key path. Unauthenticated by design — the
    // agent has no credentials yet at this point in the flow,
    // and the challenge is only useful when combined with a
    // valid ECDSA signature over the canonical enrollment message
    // that cannot be produced without the freshly-generated
    // private key inside the device's Keystore.
    //
    // The route 503s when the underlying adapter does not
    // implement challenge storage, rather than silently returning
    // a challenge the device will later fail to redeem.
    enrollment.get('/enroll/challenge', async (c) => {
      if (!mdm.db.createEnrollmentChallenge || !mdm.db.consumeEnrollmentChallenge) {
        throw new HTTPException(503, {
          message:
            'Enrollment challenges are not supported by this database adapter. ' +
            'Upgrade to an adapter that implements createEnrollmentChallenge ' +
            'and consumeEnrollmentChallenge, or use the HMAC enrollment path.',
        });
      }

      const ttlSeconds = mdm.config.enrollment?.pinnedKey?.challengeTtlSeconds ?? 300;
      const now = new Date();
      const expiresAt = new Date(now.getTime() + ttlSeconds * 1000);

      // 32 bytes of entropy base64-encoded → ~43 chars. Enough to
      // make collisions astronomically improbable and enough that
      // the server does not need to rate-limit this endpoint at
      // the application layer (though a reverse proxy should).
      const challengeBytes = new Uint8Array(32);
      crypto.getRandomValues(challengeBytes);
      const challenge = Buffer.from(challengeBytes).toString('base64');

      await mdm.db.createEnrollmentChallenge({
        challenge,
        expiresAt,
        consumedAt: null,
        createdAt: now,
      });

      return c.json({
        challenge,
        expiresAt: expiresAt.toISOString(),
        ttlSeconds,
      });
    });

    // Enroll device
    enrollment.post('/enroll', async (c) => {
      const body = await c.req.json<EnrollmentRequest>();

      // Validate required fields
      if (!body.model || !body.manufacturer || !body.osVersion) {
        throw new HTTPException(400, {
          message: 'Missing required fields: model, manufacturer, osVersion',
        });
      }

      if (!body.macAddress && !body.serialNumber && !body.imei && !body.androidId) {
        throw new HTTPException(400, {
          message: 'At least one device identifier required',
        });
      }

      const result = await mdm.enroll(body);

      // Add server URL from request if not configured
      if (!result.serverUrl) {
        const url = new URL(c.req.url);
        result.serverUrl = `${url.protocol}//${url.host}`;
      }

      // Legacy v1 clients expect 201 on successful enrollment; v2
      // clients see HTTP 200 with the envelope.
      return agentOkResponse(c, result, { legacyStatus: 201 });
    });

    // Device heartbeat
    enrollment.post('/heartbeat', deviceAuth, async (c) => {
      const deviceId = c.get('deviceId') as string;
      const body = await c.req.json<Omit<Heartbeat, 'deviceId'>>();

      await mdm.processHeartbeat(deviceId, {
        ...body,
        deviceId,
        timestamp: new Date(body.timestamp || Date.now()),
      });

      // Return pending commands for the device
      const pendingCommands = await mdm.commands.getPending(deviceId);

      // Get current policy if device has one
      const device = await mdm.devices.get(deviceId);
      let policyUpdate = null;
      if (device?.policyId) {
        policyUpdate = await mdm.policies.get(device.policyId);
      }

      // Desired state rides on every heartbeat until the device reports it has
      // applied that version. That is what makes it a fact the device cannot
      // miss — unlike a command, which is an event: miss it and the intent is
      // simply gone.
      return agentOkResponse(c, {
        success: true,
        pendingCommands: pendingCommands,
        policyUpdate: policyUpdate,
        desiredState: device?.desiredState ?? {},
        desiredStateVersion: device?.desiredStateVersion ?? 0,
      });
    });

    // Get device config/policy
    enrollment.get('/config', deviceAuth, async (c) => {
      const deviceId = c.get('deviceId') as string;
      const device = await mdm.devices.get(deviceId);

      if (!device) {
        // v2 clients should NOT interpret this as "wipe local state" —
        // that's what the whole envelope exists to prevent. We emit
        // `unenroll` here because this response only fires after the
        // token was already validated by deviceAuth; the device id
        // belongs to a row that genuinely no longer exists, which is
        // the narrow case where terminal action is correct.
        return agentUnenroll(c, 'Device not found');
      }

      let policy = null;
      if (device.policyId) {
        policy = await mdm.policies.get(device.policyId);
      } else {
        policy = await mdm.policies.getDefault();
      }

      return agentOkResponse(c, {
        device: {
          id: device.id,
          enrollmentId: device.enrollmentId,
          status: device.status,
        },
        policy,
      });
    });

    // Renew a device token. Deliberately NOT behind deviceAuth: the point
    // of this route is that a token expired while the device was offline
    // can still be exchanged within the renewal grace window. The
    // signature is still fully verified — only the expiry check is
    // relaxed — and issueDeviceToken refuses devices that are no longer
    // enrolled or pending, which makes unenroll/block the revocation
    // point for renewals.
    enrollment.post('/refresh-token', async (c) => {
      const bearer = c.req.header('Authorization')?.replace('Bearer ', '');
      let bodyToken: string | undefined;
      try {
        const body = await c.req.json<{ token?: string; refreshToken?: string }>();
        bodyToken = body.token ?? body.refreshToken;
      } catch {
        // Missing or non-JSON body is fine — the header is the primary carrier.
      }
      const token = bearer || bodyToken;

      if (!token) {
        return agentReauth(c, 'Device token required');
      }

      const graceSeconds = mdm.config.auth?.deviceTokenRenewalGraceSeconds ?? 30 * 24 * 60 * 60;
      const verified = await mdm.verifyDeviceToken(token, {
        ignoreExpirationWithinSeconds: graceSeconds,
      });
      if (!verified) {
        return agentReauth(c, 'Invalid or expired device token');
      }

      try {
        const renewed = await mdm.issueDeviceToken(verified.deviceId);
        return agentOkResponse(c, {
          token: renewed.token,
          expiresAt: renewed.expiresAt.toISOString(),
        });
      } catch {
        // The device row was deleted or blocked since this token was
        // issued — the narrow case where terminal action is correct.
        return agentUnenroll(c, 'Device is no longer eligible for token renewal');
      }
    });

    // Poll pending commands without submitting a full heartbeat. Push-woken
    // agents use this to fetch the command that triggered the wake.
    enrollment.get('/commands/pending', deviceAuth, async (c) => {
      const deviceId = c.get('deviceId') as string;
      const commands = await mdm.commands.getPending(deviceId);
      return agentOkResponse(c, { commands });
    });

    // Agent-reported events (app crashes, kiosk exit attempts, security
    // signals). The type column is free-form in storage; length-bound it
    // here so a misbehaving agent can't stuff arbitrary blobs into an
    // indexed column.
    enrollment.post('/events', deviceAuth, async (c) => {
      const deviceId = c.get('deviceId') as string;
      const body = await c.req.json<{ type?: string; payload?: Record<string, unknown> }>();

      if (!body.type || typeof body.type !== 'string' || body.type.length > 100) {
        throw new HTTPException(400, {
          message: 'Missing or invalid required field: type (string, max 100 chars)',
        });
      }

      const event = await mdm.db.createEvent({
        deviceId,
        type: body.type as Parameters<typeof mdm.db.createEvent>[0]['type'],
        payload: body.payload ?? {},
      });

      return agentOkResponse(c, { id: event.id, status: 'ok' });
    });

    // Register push token
    enrollment.post('/push-token', deviceAuth, async (c) => {
      const deviceId = c.get('deviceId') as string;
      const body = await c.req.json<{ provider: string; token: string }>();

      await mdm.db.upsertPushToken({
        deviceId,
        provider: body.provider as any,
        token: body.token,
      });

      return agentOkResponse(c, { status: 'ok' });
    });

    // Remove push token(s). Without a provider in the body, all of the
    // device's push tokens are removed.
    enrollment.delete('/push-token', deviceAuth, async (c) => {
      const deviceId = c.get('deviceId') as string;
      let provider: string | undefined;
      try {
        const body = await c.req.json<{ provider?: string }>();
        provider = body.provider;
      } catch {
        // Body is optional.
      }

      await mdm.db.deletePushToken(deviceId, provider);
      return agentOkResponse(c, { status: 'ok' });
    });

    // Signal ticket: what the device needs to subscribe to its own signal
    // topic. `ticket: null` means the channel is off or this device may not
    // listen; the device keeps relying on push and polling.
    enrollment.get('/signals/ticket', deviceAuth, async (c) => {
      const deviceId = c.get('deviceId') as string;
      let ticket: Awaited<ReturnType<MDMInstance['issueSignalTicket']>>;
      try {
        ticket = await mdm.issueSignalTicket(deviceId);
      } catch (error) {
        // Same narrow case as /config: the token was valid, but its device
        // row is gone.
        if ((error as MDMError).code === 'DEVICE_NOT_FOUND') {
          return agentUnenroll(c, 'Device not found');
        }
        throw error;
      }
      // The ticket is a credential until it expires: keep it out of caches.
      c.header('Cache-Control', 'no-store');
      return agentOkResponse(c, { ticket });
    });

    // Acknowledge command
    enrollment.post('/commands/:id/ack', deviceAuth, async (c) => {
      const commandId = await ownedCommandId(c);
      const command = await mdm.commands.acknowledge(commandId);
      return agentOkResponse(c, command);
    });

    // Complete command
    enrollment.post('/commands/:id/complete', deviceAuth, async (c) => {
      const commandId = await ownedCommandId(c);
      const body = await c.req.json<{ success: boolean; message?: string; data?: unknown }>();
      const command = await mdm.commands.complete(commandId, body);
      return agentOkResponse(c, command);
    });

    // Fail command
    enrollment.post('/commands/:id/fail', deviceAuth, async (c) => {
      const commandId = await ownedCommandId(c);
      const body = await c.req.json<{ error: string }>();
      const command = await mdm.commands.fail(commandId, body.error);
      return agentOkResponse(c, command);
    });

    app.route('/agent', enrollment);
  }

  // ============================================
  // Device Routes (Admin-facing)
  // ============================================

  if (routes.devices) {
    const devices = new Hono<MDMEnv>();

    if (enableAuth) {
      devices.use('/*', adminAuth);
    }

    // List devices
    devices.get('/', async (c) => {
      const filter: DeviceFilter = {
        status: c.req.query('status') as any,
        policyId: c.req.query('policyId'),
        groupId: c.req.query('groupId'),
        search: c.req.query('search'),
        limit: c.req.query('limit') ? parseInt(c.req.query('limit')!) : undefined,
        offset: c.req.query('offset') ? parseInt(c.req.query('offset')!) : undefined,
      };

      const result = await mdm.devices.list(filter);
      return c.json(result);
    });

    // Get device
    devices.get('/:id', async (c) => {
      const device = await mdm.devices.get(c.req.param('id'));
      if (!device) {
        throw new HTTPException(404, { message: 'Device not found' });
      }
      return c.json(device);
    });

    // Update device
    devices.patch('/:id', async (c) => {
      const body = await c.req.json();
      const device = await mdm.devices.update(c.req.param('id'), body);
      return c.json(device);
    });

    // Delete device
    devices.delete('/:id', async (c) => {
      await mdm.devices.delete(c.req.param('id'));
      return c.json({ status: 'ok' });
    });

    // Assign policy to device
    devices.post('/:id/policy', async (c) => {
      const { policyId } = await c.req.json<{ policyId: string | null }>();
      const device = await mdm.devices.assignPolicy(c.req.param('id'), policyId);
      return c.json(device);
    });

    // Get device groups
    devices.get('/:id/groups', async (c) => {
      const groups = await mdm.devices.getGroups(c.req.param('id'));
      return c.json({ groups });
    });

    // Add device to group
    devices.post('/:id/groups', async (c) => {
      const { groupId } = await c.req.json<{ groupId: string }>();
      await mdm.devices.addToGroup(c.req.param('id'), groupId);
      return c.json({ status: 'ok' });
    });

    // Remove device from group
    devices.delete('/:id/groups/:groupId', async (c) => {
      await mdm.devices.removeFromGroup(c.req.param('id'), c.req.param('groupId'));
      return c.json({ status: 'ok' });
    });

    // Send command to device
    devices.post('/:id/commands', async (c) => {
      const body = await c.req.json<Omit<SendCommandInput, 'deviceId'>>();
      const command = await mdm.devices.sendCommand(c.req.param('id'), body);
      return c.json(command, 201);
    });

    // Convenience: Sync device
    devices.post('/:id/sync', async (c) => {
      const command = await mdm.devices.sync(c.req.param('id'));
      return c.json(command, 201);
    });

    // Convenience: Reboot device
    devices.post('/:id/reboot', async (c) => {
      const command = await mdm.devices.reboot(c.req.param('id'));
      return c.json(command, 201);
    });

    // Convenience: Lock device
    devices.post('/:id/lock', async (c) => {
      const body = await c.req.json<{ message?: string }>().catch(() => ({ message: undefined }));
      const command = await mdm.devices.lock(c.req.param('id'), body.message);
      return c.json(command, 201);
    });

    // Convenience: Wipe device
    devices.post('/:id/wipe', async (c) => {
      const body = await c.req
        .json<{ preserveData?: boolean }>()
        .catch(() => ({ preserveData: undefined }));
      const command = await mdm.devices.wipe(c.req.param('id'), body.preserveData);
      return c.json(command, 201);
    });

    app.route('/devices', devices);
  }

  // ============================================
  // Policy Routes
  // ============================================

  if (routes.policies) {
    const policies = new Hono<MDMEnv>();

    if (enableAuth) {
      policies.use('/*', adminAuth);
    }

    // List policies
    policies.get('/', async (c) => {
      const result = await mdm.policies.list();
      return c.json({ policies: result });
    });

    // Get default policy
    policies.get('/default', async (c) => {
      const policy = await mdm.policies.getDefault();
      if (!policy) {
        throw new HTTPException(404, { message: 'No default policy set' });
      }
      return c.json(policy);
    });

    // Get policy
    policies.get('/:id', async (c) => {
      const policy = await mdm.policies.get(c.req.param('id'));
      if (!policy) {
        throw new HTTPException(404, { message: 'Policy not found' });
      }
      return c.json(policy);
    });

    // Create policy
    policies.post('/', async (c) => {
      const body = await c.req.json<CreatePolicyInput>();
      const policy = await mdm.policies.create(body);
      return c.json(policy, 201);
    });

    // Update policy
    policies.patch('/:id', async (c) => {
      const body = await c.req.json<UpdatePolicyInput>();
      const policy = await mdm.policies.update(c.req.param('id'), body);
      return c.json(policy);
    });

    // Delete policy
    policies.delete('/:id', async (c) => {
      await mdm.policies.delete(c.req.param('id'));
      return c.json({ status: 'ok' });
    });

    // Set default policy
    policies.post('/:id/default', async (c) => {
      const policy = await mdm.policies.setDefault(c.req.param('id'));
      return c.json(policy);
    });

    // Get devices with this policy
    policies.get('/:id/devices', async (c) => {
      const devices = await mdm.policies.getDevices(c.req.param('id'));
      return c.json({ devices });
    });

    app.route('/policies', policies);
  }

  // ============================================
  // Application Routes
  // ============================================

  if (routes.applications) {
    const applications = new Hono<MDMEnv>();

    if (enableAuth) {
      applications.use('/*', adminAuth);
    }

    // List applications
    applications.get('/', async (c) => {
      const activeOnly = c.req.query('active') === 'true';
      const result = await mdm.apps.list(activeOnly);
      return c.json({ applications: result });
    });

    // Get application by ID
    applications.get('/:id', async (c) => {
      const app = await mdm.apps.get(c.req.param('id'));
      if (!app) {
        throw new HTTPException(404, { message: 'Application not found' });
      }
      return c.json(app);
    });

    // Get application by package name
    applications.get('/package/:packageName', async (c) => {
      const version = c.req.query('version');
      const app = await mdm.apps.getByPackage(c.req.param('packageName'), version);
      if (!app) {
        throw new HTTPException(404, { message: 'Application not found' });
      }
      return c.json(app);
    });

    // Register application
    applications.post('/', async (c) => {
      const body = await c.req.json<CreateApplicationInput>();
      const app = await mdm.apps.register(body);
      return c.json(app, 201);
    });

    // Update application
    applications.patch('/:id', async (c) => {
      const body = await c.req.json<UpdateApplicationInput>();
      const app = await mdm.apps.update(c.req.param('id'), body);
      return c.json(app);
    });

    // Delete application
    applications.delete('/:id', async (c) => {
      await mdm.apps.delete(c.req.param('id'));
      return c.json({ status: 'ok' });
    });

    // Activate application
    applications.post('/:id/activate', async (c) => {
      const app = await mdm.apps.activate(c.req.param('id'));
      return c.json(app);
    });

    // Deactivate application
    applications.post('/:id/deactivate', async (c) => {
      const app = await mdm.apps.deactivate(c.req.param('id'));
      return c.json(app);
    });

    // Deploy application
    applications.post('/:packageName/deploy', async (c) => {
      const body = await c.req.json<{
        devices?: string[];
        policies?: string[];
        groups?: string[];
      }>();
      await mdm.apps.deploy(c.req.param('packageName'), body);
      return c.json({ status: 'ok', message: 'Deployment initiated' });
    });

    // Install app on device
    applications.post('/:packageName/install/:deviceId', async (c) => {
      const version = c.req.query('version');
      const command = await mdm.apps.installOnDevice(
        c.req.param('packageName'),
        c.req.param('deviceId'),
        version,
      );
      return c.json(command, 201);
    });

    // Uninstall app from device
    applications.post('/:packageName/uninstall/:deviceId', async (c) => {
      const command = await mdm.apps.uninstallFromDevice(
        c.req.param('packageName'),
        c.req.param('deviceId'),
      );
      return c.json(command, 201);
    });

    app.route('/applications', applications);
  }

  // ============================================
  // Group Routes
  // ============================================

  if (routes.groups) {
    const groups = new Hono<MDMEnv>();

    if (enableAuth) {
      groups.use('/*', adminAuth);
    }

    // List groups
    groups.get('/', async (c) => {
      const result = await mdm.groups.list();
      return c.json({ groups: result });
    });

    // Get group
    groups.get('/:id', async (c) => {
      const group = await mdm.groups.get(c.req.param('id'));
      if (!group) {
        throw new HTTPException(404, { message: 'Group not found' });
      }
      return c.json(group);
    });

    // Create group
    groups.post('/', async (c) => {
      const body = await c.req.json<CreateGroupInput>();
      const group = await mdm.groups.create(body);
      return c.json(group, 201);
    });

    // Update group
    groups.patch('/:id', async (c) => {
      const body = await c.req.json<UpdateGroupInput>();
      const group = await mdm.groups.update(c.req.param('id'), body);
      return c.json(group);
    });

    // Delete group
    groups.delete('/:id', async (c) => {
      await mdm.groups.delete(c.req.param('id'));
      return c.json({ status: 'ok' });
    });

    // Get devices in group
    groups.get('/:id/devices', async (c) => {
      const devices = await mdm.groups.getDevices(c.req.param('id'));
      return c.json({ devices });
    });

    // Add device to group
    groups.post('/:id/devices', async (c) => {
      const { deviceId } = await c.req.json<{ deviceId: string }>();
      await mdm.groups.addDevice(c.req.param('id'), deviceId);
      return c.json({ status: 'ok' });
    });

    // Remove device from group
    groups.delete('/:id/devices/:deviceId', async (c) => {
      await mdm.groups.removeDevice(c.req.param('id'), c.req.param('deviceId'));
      return c.json({ status: 'ok' });
    });

    // Get child groups
    groups.get('/:id/children', async (c) => {
      const children = await mdm.groups.getChildren(c.req.param('id'));
      return c.json({ groups: children });
    });

    app.route('/groups', groups);
  }

  // ============================================
  // Command Routes
  // ============================================

  if (routes.commands) {
    const commands = new Hono<MDMEnv>();

    if (enableAuth) {
      commands.use('/*', adminAuth);
    }

    // List commands
    commands.get('/', async (c) => {
      const filter: CommandFilter = {
        deviceId: c.req.query('deviceId'),
        status: c.req.query('status') as any,
        type: c.req.query('type') as any,
        limit: c.req.query('limit') ? parseInt(c.req.query('limit')!) : undefined,
        offset: c.req.query('offset') ? parseInt(c.req.query('offset')!) : undefined,
      };

      const result = await mdm.commands.list(filter);
      return c.json({ commands: result });
    });

    // Get command
    commands.get('/:id', async (c) => {
      const command = await mdm.commands.get(c.req.param('id'));
      if (!command) {
        throw new HTTPException(404, { message: 'Command not found' });
      }
      return c.json(command);
    });

    // Send command
    commands.post('/', async (c) => {
      const body = await c.req.json<SendCommandInput>();
      const command = await mdm.commands.send(body);
      return c.json(command, 201);
    });

    // Cancel command
    commands.post('/:id/cancel', async (c) => {
      const command = await mdm.commands.cancel(c.req.param('id'));
      return c.json(command);
    });

    app.route('/commands', commands);
  }

  // ============================================
  // Event Routes
  // ============================================

  if (routes.events) {
    const events = new Hono<MDMEnv>();

    if (enableAuth) {
      events.use('/*', adminAuth);
    }

    // List events
    events.get('/', async (c) => {
      const filter = {
        deviceId: c.req.query('deviceId'),
        type: c.req.query('type') as any,
        limit: c.req.query('limit') ? parseInt(c.req.query('limit')!) : undefined,
        offset: c.req.query('offset') ? parseInt(c.req.query('offset')!) : undefined,
      };

      const result = await mdm.db.listEvents(filter);
      return c.json({ events: result });
    });

    app.route('/events', events);
  }

  // ============================================
  // Health Check
  // ============================================

  app.get('/health', (c) => {
    return c.json({
      status: 'ok',
      version: '0.1.0',
      timestamp: new Date().toISOString(),
    });
  });

  return app;
}
