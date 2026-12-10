/**
 * GET /agent/signals/ticket against a real MDM instance: a device trades its
 * device token for a ticket to its own signal topic, and nothing else.
 */

import {
  createMDM,
  createSilentLogger,
  type SignalsConfig,
  verifySignalTicket,
} from '@openmdm/core';
import { describe, expect, it } from 'vitest';
import { createMockDatabaseAdapter } from '../../../core/tests/helpers/mock-database';
import { honoAdapter } from '../src/index';

const V2 = { 'X-Openmdm-Protocol': '2' };
const SIGNALS: SignalsConfig = {
  secret: 'route-signal-secret',
  url: 'wss://iot.example.com/mqtt?x-amz-customauthorizer-name=signals',
  topicPrefix: 'fleet',
};

async function build(signals?: SignalsConfig) {
  const database = createMockDatabaseAdapter();
  const mdm = createMDM({
    database,
    logger: createSilentLogger(),
    enrollment: { deviceSecret: 'enroll-secret', autoEnroll: true },
    auth: { getUser: async () => null, deviceTokenSecret: 'route-token-secret' },
    ...(signals && { signals }),
  });
  const app = honoAdapter(mdm, { enableAuth: false, rateLimit: false });
  const device = await mdm.devices.create({
    enrollmentId: 'ticket-device',
    model: 'Test',
    manufacturer: 'Test',
    osVersion: '7.1.1',
  });
  await database.updateDevice(device.id, { status: 'enrolled' });
  const { token } = await mdm.issueDeviceToken(device.id);
  return { mdm, app, database, device, token };
}

const ask = (app: Awaited<ReturnType<typeof build>>['app'], token?: string, v2 = true) =>
  app.request('/agent/signals/ticket', {
    headers: {
      ...(v2 && V2),
      ...(token && { Authorization: `Bearer ${token}` }),
    },
  });

describe('GET /agent/signals/ticket', () => {
  it('gives the authenticated device a ticket for its own topic, not cached', async () => {
    const { app, device, token } = await build(SIGNALS);

    const res = await ask(app, token);
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(res.headers.get('Cache-Control')).toBe('no-store');
    expect(body).toMatchObject({
      ok: true,
      action: 'none',
      data: { ticket: { url: SIGNALS.url, topics: [`fleet/devices/${device.id}/signals`] } },
    });
    expect(verifySignalTicket(body.data.ticket.token, SIGNALS.secret)).toMatchObject({
      sub: device.id,
      topics: [`fleet/devices/${device.id}/signals`],
    });
  });

  it('answers a null ticket while the signal channel is off', async () => {
    const { app, token } = await build(undefined);

    const res = await ask(app, token);

    expect(await res.json()).toEqual({ ok: true, action: 'none', data: { ticket: null } });
  });

  it('answers a null ticket to a blocked device', async () => {
    const { app, database, device, token } = await build(SIGNALS);
    await database.updateDevice(device.id, { status: 'blocked' });

    const res = await ask(app, token);

    expect((await res.json()).data).toEqual({ ticket: null });
  });

  it('asks for reauth without a valid device token', async () => {
    const { app } = await build(SIGNALS);

    for (const token of [undefined, 'not-a-token']) {
      const res = await ask(app, token);
      expect(await res.json()).toMatchObject({ ok: false, action: 'reauth' });
    }
    expect((await ask(app, undefined, false)).status).toBe(401);
  });

  it('tells a device whose row is gone to unenroll', async () => {
    const { app, database, device, token } = await build(SIGNALS);
    await database.deleteDevice(device.id);

    const res = await ask(app, token);

    expect(await res.json()).toMatchObject({ ok: false, action: 'unenroll' });
  });

  it('serves the bare ticket to protocol v1 clients', async () => {
    const { app, device, token } = await build(SIGNALS);

    const res = await ask(app, token, false);
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body.ticket.topics).toEqual([`fleet/devices/${device.id}/signals`]);
  });
});
