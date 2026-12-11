/**
 * Signal tickets: the format, the checks an authorizer relies on, and who
 * `issueSignalTicket` gives one to.
 */

import { createHmac } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  createMDM,
  createSilentLogger,
  DeviceNotFoundError,
  deviceSignalClientId,
  deviceSignalTopic,
  isClientIdSafe,
  isTopicSafeId,
  type SignalTicket,
  signSignalTicket,
  verifySignalTicket,
} from '../src/index';
import type { DeviceStatus, SignalsConfig } from '../src/types';
import { createMockDatabaseAdapter } from './helpers/mock-database';

const SECRET = 'golden-secret';
const NOW = 1_765_000_000;
const ticket: SignalTicket = {
  sub: 'device-1',
  topics: ['openmdm/devices/device-1/signals'],
  exp: 1_765_400_000,
};

/**
 * The same ticket signed by another implementation of this format (an
 * existing IoT authorizer verifies these). If this changes, every authorizer
 * in the field stops accepting tickets.
 */
const REFERENCE =
  'eyJzdWIiOiJkZXZpY2UtMSIsInRvcGljcyI6WyJvcGVubWRtL2RldmljZXMvZGV2aWNlLTEvc2lnbmFscyJdLCJleHAiOjE3NjU0MDAwMDB9.u-1EeU_l9lYIkXT3DYuAc2i8YrIqjf9JladHgubzQzM';

const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url');

describe('signal ticket format', () => {
  it('signs to the reference token, and verifies it back', () => {
    expect(signSignalTicket(ticket, SECRET)).toBe(REFERENCE);
    expect(verifySignalTicket(REFERENCE, SECRET, NOW)).toEqual(ticket);
  });

  it('refuses a ticket signed with another secret', () => {
    expect(() => verifySignalTicket(REFERENCE, 'other-secret', NOW)).toThrow('bad signature');
  });

  it('refuses a ticket whose topics were changed after signing', () => {
    const [, mac] = REFERENCE.split('.');
    const widened = encode({ ...ticket, topics: ['openmdm/devices/+/signals'] });
    expect(() => verifySignalTicket(`${widened}.${mac}`, SECRET, NOW)).toThrow('bad signature');
  });

  it('refuses a ticket from its expiry second on', () => {
    expect(verifySignalTicket(REFERENCE, SECRET, ticket.exp - 1)).toEqual(ticket);
    expect(() => verifySignalTicket(REFERENCE, SECRET, ticket.exp)).toThrow('expired ticket');
  });

  it.each([
    ['no signature', REFERENCE.split('.')[0] as string],
    ['an extra part', `${REFERENCE}.x`],
    ['an empty string', ''],
  ])('refuses a token with %s', (_case, token) => {
    expect(() => verifySignalTicket(token, SECRET, NOW)).toThrow('malformed ticket');
  });

  it.each([
    ['not JSON', Buffer.from('not json').toString('base64url')],
    ['no sub', encode({ topics: [], exp: NOW + 60 })],
    ['topics not a list', encode({ sub: 'd', topics: 'all', exp: NOW + 60 })],
    ['a topic not a string', encode({ sub: 'd', topics: [1], exp: NOW + 60 })],
    ['exp not a number', encode({ sub: 'd', topics: [], exp: 'never' })],
  ])('refuses a correctly signed body with %s', (_case, body) => {
    // Signed with the real secret, so only the body's shape is wrong.
    const token = `${body}.${resign(body)}`;
    expect(() => verifySignalTicket(token, SECRET, NOW)).toThrow('malformed ticket');
  });

  it('refuses to sign or verify with an empty secret', () => {
    expect(() => signSignalTicket(ticket, '')).toThrow(/non-empty secret/);
    expect(() => verifySignalTicket(REFERENCE, '', NOW)).toThrow(/non-empty secret/);
  });
});

/** The MAC the format specifies, computed independently of the module. */
function resign(body: string): string {
  return createHmac('sha256', SECRET).update(body).digest('base64url');
}

describe('deviceSignalTopic', () => {
  it('builds {prefix}/devices/{id}/signals', () => {
    expect(deviceSignalTopic('fleet', 'd-1')).toBe('fleet/devices/d-1/signals');
  });

  it.each(['', 'a/b', '+', '#', 'x\u0000y'])('refuses the ID %j', (id) => {
    expect(isTopicSafeId(id)).toBe(false);
    expect(() => deviceSignalTopic('fleet', id)).toThrow(/MQTT topic/);
  });
});

async function buildWith(signals?: SignalsConfig, status: DeviceStatus = 'enrolled') {
  const database = createMockDatabaseAdapter();
  const mdm = createMDM({
    database,
    logger: createSilentLogger(),
    enrollment: { deviceSecret: 'enroll-secret', autoEnroll: true },
    ...(signals && { signals }),
  });
  const device = await mdm.devices.create({
    enrollmentId: 'signal-device',
    model: 'Test',
    manufacturer: 'Test',
    osVersion: '7.1.1',
  });
  await database.updateDevice(device.id, { status });
  return { mdm, device };
}

const signals: SignalsConfig = {
  secret: SECRET,
  url: 'wss://iot.example.com/mqtt?x-amz-customauthorizer-name=signals',
};

describe('deviceSignalClientId', () => {
  it('is the prefix with / as -, then the device ID', () => {
    expect(deviceSignalClientId('acme/prod', 'dev_1-A')).toBe('acme-prod-dev_1-A');
    expect(deviceSignalClientId('openmdm', 'x')).toBe('openmdm-x');
  });

  it('throws for an ID that could widen a policy or break the client ID', () => {
    for (const id of ['a*', 'a?', 'a b', 'a/b', 'x'.repeat(200)]) {
      expect(() => deviceSignalClientId('openmdm', id)).toThrow();
    }
  });
});

describe('verifySignalTicket client ID', () => {
  it('rejects a signed ticket whose client ID is not safe', () => {
    const bad = signSignalTicket({ ...ticket, cid: 'a*' }, SECRET);
    expect(() => verifySignalTicket(bad, SECRET, NOW)).toThrow('malformed ticket');
    expect(isClientIdSafe('ok-1_a.b:c')).toBe(true);
  });
});

describe('issueSignalTicket', () => {
  it('is null while the signal channel is off', async () => {
    const { mdm, device } = await buildWith(undefined);
    await expect(mdm.issueSignalTicket(device.id)).resolves.toBeNull();
  });

  it('grants the device its own topic, for the configured lifetime, verifiable by the authorizer', async () => {
    const { mdm, device } = await buildWith({ ...signals, topicPrefix: 'fleet', ttlSeconds: 600 });
    const now = new Date(NOW * 1000);

    const grant = await mdm.issueSignalTicket(device.id, now);

    const topics = [`fleet/devices/${device.id}/signals`];
    const clientId = `fleet-${device.id}`;
    expect(grant).toEqual({
      url: signals.url,
      token: expect.any(String),
      topics,
      clientId,
      expiresAt: new Date((NOW + 600) * 1000).toISOString(),
    });
    expect(verifySignalTicket(grant?.token ?? '', SECRET, NOW)).toEqual({
      sub: device.id,
      topics,
      exp: NOW + 600,
      cid: clientId,
    });
  });

  it('defaults to the openmdm prefix and a one-hour ticket', async () => {
    const { mdm, device } = await buildWith(signals);

    const grant = await mdm.issueSignalTicket(device.id, new Date(NOW * 1000));

    expect(grant?.topics).toEqual([`openmdm/devices/${device.id}/signals`]);
    expect(grant?.expiresAt).toBe(new Date((NOW + 3600) * 1000).toISOString());
  });

  it.each(['pending', 'enrolled', 'unenrolling'] as const)('grants a %s device', async (status) => {
    const { mdm, device } = await buildWith(signals, status);
    await expect(mdm.issueSignalTicket(device.id)).resolves.not.toBeNull();
  });

  it.each(['blocked', 'unenrolled'] as const)('grants nothing to a %s device', async (status) => {
    const { mdm, device } = await buildWith(signals, status);
    await expect(mdm.issueSignalTicket(device.id)).resolves.toBeNull();
  });

  it('throws DeviceNotFoundError for an unknown device', async () => {
    const { mdm } = await buildWith(signals);
    await expect(mdm.issueSignalTicket('no-such-device')).rejects.toBeInstanceOf(
      DeviceNotFoundError,
    );
  });

  it('refuses at startup a signal config without a secret or URL', () => {
    const base = {
      database: createMockDatabaseAdapter(),
      logger: createSilentLogger(),
      enrollment: { deviceSecret: 'enroll-secret', autoEnroll: true },
    };
    expect(() => createMDM({ ...base, signals: { ...signals, secret: '' } })).toThrow(
      'signals.secret must not be empty',
    );
    expect(() => createMDM({ ...base, signals: { ...signals, url: '' } })).toThrow(
      'signals.url must not be empty',
    );
  });
});
