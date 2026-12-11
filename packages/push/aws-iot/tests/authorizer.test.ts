import { signSignalTicket } from '@openmdm/core';
import { describe, expect, it, vi } from 'vitest';
import {
  createSignalAuthorizer,
  type IotAuthorizerResponse,
  iotPrincipal,
  POLICY_DOCUMENT_MAX,
} from '../src/authorizer';

const secret = 'golden-secret';
const topic = 'openmdm/devices/device-1/signals';
const exp = 1765400000;
/** core's signal-ticket reference token: the same ticket, secret and expiry. */
const reference =
  'eyJzdWIiOiJkZXZpY2UtMSIsInRvcGljcyI6WyJvcGVubWRtL2RldmljZXMvZGV2aWNlLTEvc2lnbmFscyJdLCJleHAiOjE3NjU0MDAwMDB9.u-1EeU_l9lYIkXT3DYuAc2i8YrIqjf9JladHgubzQzM';

const context = {
  invokedFunctionArn: 'arn:aws:lambda:us-east-1:123456789012:function:signals-auth',
};
const silent = { child: () => silent, debug() {}, info() {}, warn() {}, error() {} } as never;

const event = (token: string | undefined, clientId = 'openmdm-agent-1') => ({
  protocolData: {
    mqtt: {
      username: '',
      clientId,
      ...(token !== undefined && { password: Buffer.from(token).toString('base64') }),
    },
  },
});

const authorizer = (now = exp - 600, extra = {}) =>
  createSignalAuthorizer({ secret, now: () => now, logger: silent, ...extra });

const expectDenied = (response: IotAuthorizerResponse) => {
  expect(response.isAuthenticated).toBe(false);
  expect(response.policyDocuments).toEqual([]);
};

describe('createSignalAuthorizer', () => {
  it('grants subscribe and receive on exactly the ticket topics, never publish', async () => {
    const response = await authorizer()(event(reference), context);

    expect(response.isAuthenticated).toBe(true);
    // Serialized JSON, as IoT documents it; the AWS emulator refuses objects.
    expect(response.policyDocuments.every((doc) => typeof doc === 'string')).toBe(true);
    expect(response.policyDocuments.map((doc) => JSON.parse(doc))).toEqual([
      {
        Version: '2012-10-17',
        Statement: [
          { Action: 'iot:Connect', Effect: 'Allow', Resource: '*' },
          {
            Action: 'iot:Subscribe',
            Effect: 'Allow',
            Resource: [`arn:aws:iot:us-east-1:123456789012:topicfilter/${topic}`],
          },
          {
            Action: 'iot:Receive',
            Effect: 'Allow',
            Resource: [`arn:aws:iot:us-east-1:123456789012:topic/${topic}`],
          },
        ],
      },
    ]);
    const actions = response.policyDocuments.flatMap((doc) =>
      (JSON.parse(doc) as { Statement: { Action: string }[] }).Statement.map((s) => s.Action),
    );
    expect(actions).not.toContain('iot:Publish');
  });

  it('disconnects when the ticket expires, within the bounds IoT allows', async () => {
    expect((await authorizer(exp - 600)(event(reference), context)).disconnectAfterInSeconds).toBe(
      600,
    );
    // Under five minutes left: IoT's floor; the 300 s refresh then finds it expired.
    expect((await authorizer(exp - 10)(event(reference), context)).disconnectAfterInSeconds).toBe(
      300,
    );
    const longTicket = signSignalTicket({ sub: 'd', topics: [topic], exp: exp + 200_000 }, secret);
    expect((await authorizer(exp)(event(longTicket), context)).disconnectAfterInSeconds).toBe(
      86_400,
    );
    expect((await authorizer()(event(reference), context)).refreshAfterInSeconds).toBe(300);
  });

  it('refuses an expired, forged, malformed or missing ticket', async () => {
    expectDenied(await authorizer(exp)(event(reference), context));
    expectDenied(await authorizer()(event(reference.replace(/.$/, 'A')), context));
    expectDenied(
      await createSignalAuthorizer({ secret: 'other', now: () => exp - 600, logger: silent })(
        event(reference),
        context,
      ),
    );
    expectDenied(await authorizer()(event('not-a-ticket'), context));
    expectDenied(await authorizer()(event(''), context));
    expectDenied(await authorizer()(event(undefined), context));
    expectDenied(await authorizer()({}, context));
  });

  it('refuses a ticket that names a wildcard or system topic, even when signed', async () => {
    for (const topics of [
      ['openmdm/devices/+/signals'],
      ['openmdm/#'],
      ['$aws/things/x/shadow'],
      ['a//b'],
      [],
    ]) {
      const token = signSignalTicket({ sub: 'd', topics, exp }, secret);
      expectDenied(await authorizer()(event(token), context));
    }
  });

  it('refuses a policy IoT would reject for its size', async () => {
    const topics = Array.from({ length: 40 }, (_, i) => `openmdm/devices/device-${i}/signals`);
    const token = signSignalTicket({ sub: 'd', topics, exp }, secret);
    expect(JSON.stringify(topics).length * 2).toBeGreaterThan(POLICY_DOCUMENT_MAX);

    expectDenied(await authorizer()(event(token), context));
  });

  it('takes the ARN parts from options before the function ARN, and denies without either', async () => {
    const custom = authorizer(exp - 600, {
      partition: 'aws-cn',
      region: 'cn-north-1',
      accountId: '999',
    });
    const response = await custom(event(reference), context);
    expect(JSON.parse(response.policyDocuments[0] ?? '{}').Statement[1].Resource).toEqual([
      `arn:aws-cn:iot:cn-north-1:999:topicfilter/${topic}`,
    ]);

    const error = vi.fn();
    const logger = { child: () => logger, debug() {}, info() {}, warn() {}, error } as never;
    const blind = createSignalAuthorizer({ secret, now: () => exp - 600, logger });
    expectDenied(await blind(event(reference), {}));
    expect(error).toHaveBeenCalled();
  });

  it('never logs the ticket', async () => {
    const lines: unknown[] = [];
    const logger = {
      child: () => logger,
      debug: (...a: unknown[]) => lines.push(a),
      info: (...a: unknown[]) => lines.push(a),
      warn: (...a: unknown[]) => lines.push(a),
      error: (...a: unknown[]) => lines.push(a),
    } as never;
    await createSignalAuthorizer({ secret, now: () => exp, logger })(event(reference), context);

    expect(lines.length).toBeGreaterThan(0);
    expect(JSON.stringify(lines)).not.toContain(reference.split('.')[1]);
    expect(JSON.stringify(lines)).not.toContain(reference.split('.')[0]);
  });

  it('with a ticket that names a client ID, allows connecting under that ID only', async () => {
    const cid = 'openmdm-device-1';
    const token = signSignalTicket({ sub: 'device-1', topics: [topic], exp, cid }, secret);

    const granted = await authorizer()(event(token, cid), context);
    expect(granted.isAuthenticated).toBe(true);
    const connect = (
      JSON.parse(granted.policyDocuments[0] as string) as {
        Statement: { Action: string; Resource: string }[];
      }
    ).Statement.find((s) => s.Action === 'iot:Connect');
    expect(connect?.Resource).toBe(`arn:aws:iot:us-east-1:123456789012:client/${cid}`);

    // A random client ID (an agent that ignored the grant) or another device's.
    expectDenied(await authorizer()(event(token, 'openmdm-agent-1'), context));
    expectDenied(await authorizer()(event(token, 'openmdm-device-2'), context));
  });

  it('allows any client ID for a ticket without one, unless told to require it', async () => {
    expect((await authorizer()(event(reference, 'anything'), context)).isAuthenticated).toBe(true);
    expectDenied(await authorizer(exp - 600, { requireClientId: true })(event(reference), context));
  });

  it('refuses a signed ticket whose client ID could widen the policy', async () => {
    const token = signSignalTicket({ sub: 'device-1', topics: [topic], exp, cid: '*' }, secret);
    expectDenied(await authorizer()(event(token, '*'), context));
  });

  it('refuses to start without a secret', () => {
    expect(() => createSignalAuthorizer({ secret: '' })).toThrow(/non-empty secret/);
  });
});

describe('iotPrincipal', () => {
  it('is alphanumeric, at most 128 characters, and keeps distinct subjects apart', () => {
    for (const id of ['3FzPCPbtIaI33EDXHcGR-', 'a_b', '-', 'x'.repeat(300)]) {
      expect(iotPrincipal(id)).toMatch(/^[a-zA-Z0-9]{1,128}$/);
    }
    expect(iotPrincipal('a-b')).not.toBe(iotPrincipal('ab'));
    expect(iotPrincipal('device-1')).toMatch(/^device1x[0-9a-f]{16}$/);
  });
});
