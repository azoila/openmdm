/**
 * Passing push adapters to createMDM, and joining several.
 *
 * `push` used to take only a provider config, from which createMDM built an
 * adapter that logged each send and reported success. The documented
 * `push: fcmPushAdapter(...)` did not type-check and sent nothing at
 * runtime, so consumers overwrote `mdm.push.send` after creation instead.
 */

import { describe, expect, it, vi } from 'vitest';
import { generateEnrollmentSignature } from '../../client/src/index';
import { combinePushAdapters, createMDM, createSilentLogger } from '../src/index';
import type { EnrollmentRequest, PushAdapter, PushResult } from '../src/types';
import { createMockDatabaseAdapter } from './helpers/mock-database';

function recordingAdapter(result: PushResult = { success: true, messageId: 'm-1' }) {
  return {
    send: vi.fn(async () => result),
    sendBatch: vi.fn(async (ids: string[]) => ({
      successCount: result.success ? ids.length : 0,
      failureCount: result.success ? 0 : ids.length,
      results: ids.map((deviceId) => ({ deviceId, result })),
    })),
  } satisfies PushAdapter;
}

const SECRET = 'push-secret';

async function buildWith(push?: PushAdapter | PushAdapter[]) {
  const database = createMockDatabaseAdapter();
  const mdm = createMDM({
    database,
    logger: createSilentLogger(),
    ...(push && { push }),
    enrollment: { deviceSecret: SECRET, autoEnroll: true },
    auth: { deviceTokenSecret: 'push-jwt-secret' },
  });
  const device = await mdm.devices.create({
    enrollmentId: 'push-device',
    model: 'Test',
    manufacturer: 'Test',
    osVersion: '7.1.1',
  });
  return { mdm, database, device };
}

async function enroll(mdm: Awaited<ReturnType<typeof buildWith>>['mdm']) {
  const data = {
    model: 'Test',
    manufacturer: 'Test',
    osVersion: '7.1.1',
    androidId: 'android-push-1',
    method: 'app-only',
    timestamp: new Date().toISOString(),
  } as const;
  const signature = await generateEnrollmentSignature(
    data as unknown as Parameters<typeof generateEnrollmentSignature>[0],
    data.timestamp,
    SECRET,
  );
  return mdm.enroll({ ...data, signature } as EnrollmentRequest);
}

describe('createMDM({ push: adapter })', () => {
  it('sends a command push through the adapter', async () => {
    const adapter = recordingAdapter();
    const { mdm, device } = await buildWith(adapter);

    const command = await mdm.commands.send({ deviceId: device.id, type: 'sync' });

    expect(adapter.send).toHaveBeenCalledWith(
      device.id,
      expect.objectContaining({ type: 'command.sync', priority: 'high' }),
    );
    expect(command.status).toBe('sent');
  });

  it('leaves the command pending when the adapter fails', async () => {
    const adapter = recordingAdapter({ success: false, error: 'unreachable' });
    const { mdm, device } = await buildWith(adapter);

    const command = await mdm.commands.send({ deviceId: device.id, type: 'sync' });
    const stored = await mdm.commands.get(command.id);

    expect(adapter.send).toHaveBeenCalledOnce();
    expect(stored?.status).toBe('pending');
  });

  it('exposes the adapter it sends through as mdm.push', async () => {
    const adapter = recordingAdapter();
    const { mdm } = await buildWith(adapter);

    await mdm.push.send('d-1', { type: 'sync' });

    expect(adapter.send).toHaveBeenCalledWith('d-1', { type: 'sync' });
  });

  it('sends through every adapter of a list', async () => {
    const fcm = recordingAdapter({ success: false, error: 'fcm down' });
    const mqtt = recordingAdapter();
    const { mdm, device } = await buildWith([fcm, mqtt]);

    const command = await mdm.commands.send({ deviceId: device.id, type: 'sync' });

    expect(fcm.send).toHaveBeenCalledOnce();
    expect(mqtt.send).toHaveBeenCalledOnce();
    expect(command.status).toBe('sent');
  });

  it("tells an enrolling device what the adapter's describe says", async () => {
    const adapter = {
      ...recordingAdapter(),
      describe: vi.fn((deviceId: string) => ({
        provider: 'mqtt' as const,
        mqttTopic: `fleet/devices/${deviceId}/signals`,
      })),
    };
    const { mdm } = await buildWith(adapter);

    const response = await enroll(mdm);

    expect(adapter.describe).toHaveBeenCalledWith(response.deviceId);
    expect(response.pushConfig).toEqual({
      provider: 'mqtt',
      mqttTopic: `fleet/devices/${response.deviceId}/signals`,
    });
  });

  it('tells an enrolling device to poll when the adapter does not describe itself', async () => {
    const { mdm } = await buildWith(recordingAdapter());

    const response = await enroll(mdm);

    expect(response.pushConfig.provider).toBe('polling');
    expect(response.pushConfig.pollingInterval).toBe(60);
  });

  it('stores tokens in the database, under the described provider, when the adapter keeps none', async () => {
    const adapter = { ...recordingAdapter(), describe: () => ({ provider: 'fcm' as const }) };
    const { mdm, database } = await buildWith(adapter);
    const upsert = vi.spyOn(database, 'upsertPushToken');
    const remove = vi.spyOn(database, 'deletePushToken');

    await mdm.push.registerToken?.('d-1', 'token-1');
    await mdm.push.unregisterToken?.('d-1');

    expect(upsert).toHaveBeenCalledWith({ deviceId: 'd-1', provider: 'fcm', token: 'token-1' });
    expect(remove).toHaveBeenCalledWith('d-1', 'fcm');
  });

  it('keeps no token for a device told to poll', async () => {
    const { mdm, database } = await buildWith(recordingAdapter());
    const upsert = vi.spyOn(database, 'upsertPushToken');

    await mdm.push.registerToken?.('d-1', 'token-1');

    expect(upsert).not.toHaveBeenCalled();
  });

  it("uses the adapter's own token storage when it has one", async () => {
    const adapter = {
      ...recordingAdapter(),
      registerToken: vi.fn(async () => {}),
      unregisterToken: vi.fn(async () => {}),
    };
    const { mdm, database } = await buildWith(adapter);
    const upsert = vi.spyOn(database, 'upsertPushToken');

    await mdm.push.registerToken?.('d-1', 'token-1');
    await mdm.push.unregisterToken?.('d-1');

    expect(adapter.registerToken).toHaveBeenCalledWith('d-1', 'token-1');
    expect(adapter.unregisterToken).toHaveBeenCalledWith('d-1');
    expect(upsert).not.toHaveBeenCalled();
  });

  // A signal adapter: describes MQTT, keeps no tokens, and says so with no-ops.
  const signalAdapter = () => ({
    ...recordingAdapter(),
    registerToken: vi.fn(async () => {}),
    unregisterToken: vi.fn(async () => {}),
    describe: () => ({ provider: 'mqtt' as const }),
  });

  it('stores the token for a list too, under the provider of the adapter enrollment describes', async () => {
    // The documented FCM + MQTT signals setup: FCM keeps no tokens of its own.
    const fcm = { ...recordingAdapter(), describe: () => ({ provider: 'fcm' as const }) };
    const signals = signalAdapter();
    const { mdm, database } = await buildWith([fcm, signals]);
    const upsert = vi.spyOn(database, 'upsertPushToken');
    const remove = vi.spyOn(database, 'deletePushToken');

    await mdm.push.registerToken?.('d-1', 'token-1');
    await mdm.push.unregisterToken?.('d-1');

    expect(upsert).toHaveBeenCalledOnce();
    expect(upsert).toHaveBeenCalledWith({ deviceId: 'd-1', provider: 'fcm', token: 'token-1' });
    expect(remove).toHaveBeenCalledOnce();
    expect(remove).toHaveBeenCalledWith('d-1', 'fcm');
    expect(signals.registerToken).toHaveBeenCalledWith('d-1', 'token-1');
  });

  it('in a list, the describing adapter that keeps its own tokens keeps them', async () => {
    const fcm = {
      ...recordingAdapter(),
      registerToken: vi.fn(async () => {}),
      unregisterToken: vi.fn(async () => {}),
      describe: () => ({ provider: 'fcm' as const }),
    };
    const { mdm, database } = await buildWith([fcm, signalAdapter()]);
    const upsert = vi.spyOn(database, 'upsertPushToken');

    await mdm.push.registerToken?.('d-1', 'token-1');

    expect(fcm.registerToken).toHaveBeenCalledWith('d-1', 'token-1');
    expect(upsert).not.toHaveBeenCalled();
  });

  it('in a list, only the first describing adapter stores the token', async () => {
    const first = { ...recordingAdapter(), describe: () => ({ provider: 'fcm' as const }) };
    const second = { ...recordingAdapter(), describe: () => ({ provider: 'mqtt' as const }) };
    const { mdm, database } = await buildWith([recordingAdapter(), first, second]);
    const upsert = vi.spyOn(database, 'upsertPushToken');

    await mdm.push.registerToken?.('d-1', 'token-1');

    expect(upsert).toHaveBeenCalledOnce();
    expect(upsert).toHaveBeenCalledWith({ deviceId: 'd-1', provider: 'fcm', token: 'token-1' });
  });

  it('in a list without a describing adapter, keeps no token (the device was told to poll)', async () => {
    const { mdm, database } = await buildWith([recordingAdapter(), recordingAdapter()]);
    const upsert = vi.spyOn(database, 'upsertPushToken');

    await mdm.push.registerToken?.('d-1', 'token-1');

    expect(upsert).not.toHaveBeenCalled();
  });

  it('passes topic and lifecycle calls through, and omits what the adapter lacks', async () => {
    const adapter = {
      ...recordingAdapter(),
      subscribe: vi.fn(async () => {}),
      disconnect: vi.fn(async () => {}),
    };
    const { mdm } = await buildWith(adapter);

    await mdm.push.subscribe?.('d-1', 'fleet');
    await mdm.push.disconnect?.();

    expect(adapter.subscribe).toHaveBeenCalledWith('d-1', 'fleet');
    expect(adapter.disconnect).toHaveBeenCalledOnce();
    expect(mdm.push.unsubscribe).toBeUndefined();
  });

  it('still takes a provider config, and reports it at enrollment', async () => {
    const mdm = createMDM({
      database: createMockDatabaseAdapter(),
      logger: createSilentLogger(),
      push: { provider: 'mqtt', mqttUrl: 'wss://broker.test', mqttTopicPrefix: 'fleet' },
      enrollment: { deviceSecret: SECRET, autoEnroll: true },
      auth: { deviceTokenSecret: 'push-jwt-secret' },
    });

    const response = await enroll(mdm);

    expect(response.pushConfig).toMatchObject({
      provider: 'mqtt',
      mqttUrl: 'wss://broker.test',
      mqttTopic: `fleet/${response.deviceId}`,
    });
  });
});

describe('combinePushAdapters', () => {
  it("succeeds when any adapter delivers, with that adapter's result", async () => {
    const down = recordingAdapter({ success: false, error: 'fcm down' });
    const up = recordingAdapter({ success: true, messageId: 'mqtt-1' });

    const result = await combinePushAdapters(down, up).send('d-1', { type: 'sync' });

    expect(result).toEqual({ success: true, messageId: 'mqtt-1' });
    expect(down.send).toHaveBeenCalledOnce();
    expect(up.send).toHaveBeenCalledOnce();
  });

  it('fails only when every adapter fails, joining their errors; a throw is a failure', async () => {
    const down = recordingAdapter({ success: false, error: 'fcm down' });
    const throwing: PushAdapter = {
      send: async () => {
        throw new Error('broker gone');
      },
      sendBatch: async () => ({ successCount: 0, failureCount: 0, results: [] }),
    };

    const result = await combinePushAdapters(down, throwing).send('d-1', { type: 'sync' });

    expect(result).toEqual({ success: false, error: 'fcm down; broker gone' });
  });

  it('counts a batch per device across adapters', async () => {
    let calls = 0;
    const flaky: PushAdapter = {
      send: async () => ({ success: calls++ === 0 }),
      sendBatch: async () => ({ successCount: 0, failureCount: 0, results: [] }),
    };
    const down = recordingAdapter({ success: false, error: 'down' });

    const batch = await combinePushAdapters(flaky, down).sendBatch(['d-1', 'd-2'], {
      type: 'sync',
    });

    expect(batch.successCount).toBe(1);
    expect(batch.failureCount).toBe(1);
    expect(batch.results.map((r) => r.result.success)).toEqual([true, false]);
  });

  it('fans token, topic and lifecycle calls out to the adapters that have them', async () => {
    const withAll = {
      ...recordingAdapter(),
      registerToken: vi.fn(async () => {}),
      subscribe: vi.fn(async () => {}),
      disconnect: vi.fn(async () => {}),
    };
    const bare = recordingAdapter();
    const combined = combinePushAdapters(withAll, bare);

    await combined.registerToken?.('d-1', 't');
    await combined.subscribe?.('d-1', 'fleet');
    await combined.disconnect?.();

    expect(withAll.registerToken).toHaveBeenCalledWith('d-1', 't');
    expect(withAll.subscribe).toHaveBeenCalledWith('d-1', 'fleet');
    expect(withAll.disconnect).toHaveBeenCalledOnce();
  });

  it('describes itself by the first adapter that can', () => {
    const silent = recordingAdapter();
    const fcm = { ...recordingAdapter(), describe: () => ({ provider: 'fcm' as const }) };
    const mqtt = { ...recordingAdapter(), describe: () => ({ provider: 'mqtt' as const }) };

    expect(combinePushAdapters(silent, fcm, mqtt).describe?.('d-1')).toEqual({ provider: 'fcm' });
    expect(combinePushAdapters(silent, recordingAdapter()).describe).toBeUndefined();
  });

  it('returns a single adapter as it is, and refuses none', () => {
    const only = recordingAdapter();
    expect(combinePushAdapters(only)).toBe(only);
    expect(() => combinePushAdapters()).toThrow(/at least one adapter/);
  });
});
