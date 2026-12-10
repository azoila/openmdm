/**
 * mqttSignalAdapter against a fake MQTT client: what it publishes, when it
 * connects and disconnects, and how failures come back. The real-broker
 * round trip is in `signals.broker.test.ts`.
 */

import { createSilentLogger } from '@openmdm/core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

interface FakeClient {
  connected: boolean;
  publishes: Array<{ topic: string; payload: string; opts: Record<string, unknown> }>;
  ended: boolean;
  failPublish?: string;
  publishAsync: (topic: string, payload: string, opts: Record<string, unknown>) => Promise<unknown>;
  endAsync: () => Promise<void>;
  on: (event: string, handler: (...args: unknown[]) => void) => FakeClient;
}

const broker = vi.hoisted(() => ({
  clients: [] as FakeClient[],
  connectOptions: [] as Array<Record<string, unknown>>,
  connectUrls: [] as string[],
  failConnect: undefined as string | undefined,
  /** Resolves connects only when released, to observe concurrent sends. */
  gate: undefined as Promise<void> | undefined,
}));

vi.mock('mqtt', () => ({
  connectAsync: vi.fn(async (url: string, opts: Record<string, unknown>) => {
    broker.connectUrls.push(url);
    broker.connectOptions.push(opts);
    if (broker.gate) await broker.gate;
    if (broker.failConnect) throw new Error(broker.failConnect);
    const client: FakeClient = {
      connected: true,
      publishes: [],
      ended: false,
      async publishAsync(topic, payload, publishOpts) {
        if (client.failPublish) throw new Error(client.failPublish);
        client.publishes.push({ topic, payload, opts: publishOpts });
        return { messageId: client.publishes.length };
      },
      async endAsync() {
        client.ended = true;
        client.connected = false;
      },
      on() {
        return client;
      },
    };
    broker.clients.push(client);
    return client;
  }),
}));

const { mqttSignalAdapter, signalTopic, SIGNAL_PAYLOAD } = await import('../src/index');

const logger = createSilentLogger();
const sync = { type: 'command.reboot', payload: { commandId: 'c-1', secret: 'never on the wire' } };

beforeEach(() => {
  broker.clients = [];
  broker.connectOptions = [];
  broker.connectUrls = [];
  broker.failConnect = undefined;
  broker.gate = undefined;
});

afterEach(() => {
  vi.useRealTimers();
});

const allPublishes = () => broker.clients.flatMap((client) => client.publishes);

describe('mqttSignalAdapter', () => {
  it("publishes only {type:sync} to the device's signal topic, QoS 1, not retained", async () => {
    const adapter = mqttSignalAdapter({ brokerUrl: 'mqtt://broker.test', logger });

    const result = await adapter.send('device-1', sync);

    expect(result).toEqual({ success: true, messageId: '1' });
    expect(allPublishes()).toEqual([
      {
        topic: 'openmdm/devices/device-1/signals',
        payload: SIGNAL_PAYLOAD,
        opts: { qos: 1, retain: false },
      },
    ]);
    expect(SIGNAL_PAYLOAD).toBe('{"type":"sync"}');
  });

  it('uses the configured prefix, QoS and credentials, and never reconnects on its own', async () => {
    const adapter = mqttSignalAdapter({
      brokerUrl: 'wss://broker.test/mqtt',
      username: 'server',
      password: 'pw',
      topicPrefix: 'fleet',
      qos: 0,
      logger,
    });

    await adapter.send('d-9', sync);

    expect(broker.connectUrls).toEqual(['wss://broker.test/mqtt']);
    expect(broker.connectOptions[0]).toMatchObject({
      username: 'server',
      password: 'pw',
      clean: true,
      reconnectPeriod: 0,
      protocolVersion: 4,
    });
    expect(allPublishes()[0]).toMatchObject({
      topic: 'fleet/devices/d-9/signals',
      opts: { qos: 0 },
    });
  });

  it('closes the connection after the send by default', async () => {
    const adapter = mqttSignalAdapter({ brokerUrl: 'mqtt://broker.test', logger });

    await adapter.send('d-1', sync);
    await adapter.send('d-2', sync);

    expect(broker.clients).toHaveLength(2);
    expect(broker.clients.every((client) => client.ended)).toBe(true);
  });

  it('shares one connection between concurrent sends', async () => {
    let open!: () => void;
    broker.gate = new Promise((resolve) => {
      open = resolve;
    });
    const adapter = mqttSignalAdapter({ brokerUrl: 'mqtt://broker.test', logger });

    const sends = Promise.all([adapter.send('d-1', sync), adapter.send('d-2', sync)]);
    open();
    const results = await sends;

    expect(results.every((result) => result.success)).toBe(true);
    expect(broker.clients).toHaveLength(1);
    expect(broker.clients[0]?.publishes.map((p) => p.topic)).toEqual([
      'openmdm/devices/d-1/signals',
      'openmdm/devices/d-2/signals',
    ]);
    expect(broker.clients[0]?.ended).toBe(true);
  });

  it('keeps an idle connection for idleTimeoutMs, reuses it, then closes it', async () => {
    vi.useFakeTimers();
    const adapter = mqttSignalAdapter({
      brokerUrl: 'mqtt://broker.test',
      idleTimeoutMs: 5_000,
      logger,
    });

    await adapter.send('d-1', sync);
    await vi.advanceTimersByTimeAsync(4_000);
    await adapter.send('d-2', sync);
    await vi.advanceTimersByTimeAsync(4_999);

    expect(broker.clients).toHaveLength(1);
    expect(broker.clients[0]?.ended).toBe(false);

    await vi.advanceTimersByTimeAsync(1);
    expect(broker.clients[0]?.ended).toBe(true);
  });

  it('reports a failed connection as a failed send, without throwing', async () => {
    broker.failConnect = 'connack timeout';
    const adapter = mqttSignalAdapter({ brokerUrl: 'mqtt://broker.test', logger });

    const result = await adapter.send('d-1', sync);
    const batch = await adapter.sendBatch(['d-1', 'd-2'], sync);

    expect(result).toEqual({ success: false, error: 'connack timeout' });
    expect(batch).toMatchObject({ successCount: 0, failureCount: 2 });
  });

  it('gives a reason when the connection fails with an empty-message AggregateError', async () => {
    const { connectAsync } = await import('mqtt');
    const refused = (address: string) =>
      Object.assign(new Error(`connect ECONNREFUSED ${address}`), { code: 'ECONNREFUSED' });
    vi.mocked(connectAsync).mockRejectedValueOnce(
      new AggregateError([refused('::1:1'), refused('127.0.0.1:1')], ''),
    );
    vi.mocked(connectAsync).mockRejectedValueOnce(
      Object.assign(new Error(''), { code: 'ETIMEDOUT' }),
    );
    const adapter = mqttSignalAdapter({ brokerUrl: 'mqtt://localhost:1', logger });

    const refusedResult = await adapter.send('d-1', sync);
    const timedOut = await adapter.send('d-1', sync);

    expect(refusedResult).toEqual({
      success: false,
      error: 'connect ECONNREFUSED ::1:1; connect ECONNREFUSED 127.0.0.1:1',
    });
    expect(timedOut).toEqual({ success: false, error: 'ETIMEDOUT' });
  });

  it('reports a refused publish as a failed send and still closes the connection', async () => {
    const adapter = mqttSignalAdapter({ brokerUrl: 'mqtt://broker.test', logger });
    const { connectAsync } = await import('mqtt');
    vi.mocked(connectAsync).mockImplementationOnce(async () => {
      const client: FakeClient = {
        connected: true,
        publishes: [],
        ended: false,
        failPublish: 'not authorized',
        publishAsync: async () => {
          throw new Error('not authorized');
        },
        endAsync: async () => {
          client.ended = true;
        },
        on: () => client,
      };
      broker.clients.push(client);
      return client as never;
    });

    const result = await adapter.send('d-1', sync);

    expect(result).toEqual({ success: false, error: 'not authorized' });
    expect(broker.clients[0]?.ended).toBe(true);
  });

  it('refuses a device ID that could address another topic, without connecting', async () => {
    const adapter = mqttSignalAdapter({ brokerUrl: 'mqtt://broker.test', logger });

    const results = await Promise.all(
      ['', 'a/b', '+', '#', 'x\u0000y'].map((deviceId) => adapter.send(deviceId, sync)),
    );

    expect(results.every((result) => !result.success)).toBe(true);
    expect(broker.connectUrls).toEqual([]);
    expect(() => signalTopic('openmdm', 'other/devices/victim')).toThrow(/MQTT topic/);
  });

  it('publishes a batch over one connection, failing only the unsafe IDs', async () => {
    const adapter = mqttSignalAdapter({ brokerUrl: 'mqtt://broker.test', logger });

    const batch = await adapter.sendBatch(['d-1', 'bad/id', 'd-2'], sync);

    expect(batch.successCount).toBe(2);
    expect(batch.failureCount).toBe(1);
    expect(batch.results.map((r) => [r.deviceId, r.result.success])).toEqual([
      ['d-1', true],
      ['bad/id', false],
      ['d-2', true],
    ]);
    expect(broker.clients).toHaveLength(1);
  });

  it('describes its topic, and reports deviceUrl but never brokerUrl', () => {
    const plain = mqttSignalAdapter({ brokerUrl: 'mqtt://user:pw@internal:1883', logger });
    const withUrl = mqttSignalAdapter({
      brokerUrl: 'mqtt://user:pw@internal:1883',
      deviceUrl: 'wss://mqtt.example.com/mqtt',
      topicPrefix: 'fleet',
      logger,
    });

    expect(plain.describe?.('d-1')).toEqual({
      provider: 'mqtt',
      mqttTopic: 'openmdm/devices/d-1/signals',
    });
    expect(withUrl.describe?.('d-1')).toEqual({
      provider: 'mqtt',
      mqttTopic: 'fleet/devices/d-1/signals',
      mqttUrl: 'wss://mqtt.example.com/mqtt',
    });
  });

  it('keeps no push token, so a combined FCM adapter owns them', async () => {
    const adapter = mqttSignalAdapter({ brokerUrl: 'mqtt://broker.test', logger });

    await expect(adapter.registerToken?.('d-1', 'fcm-token')).resolves.toBeUndefined();
    await expect(adapter.unregisterToken?.('d-1')).resolves.toBeUndefined();
    expect(broker.connectUrls).toEqual([]);
  });

  it('disconnect closes a kept connection and cancels its idle timer', async () => {
    vi.useFakeTimers();
    const adapter = mqttSignalAdapter({
      brokerUrl: 'mqtt://broker.test',
      idleTimeoutMs: 60_000,
      logger,
    });

    await adapter.send('d-1', sync);
    await adapter.disconnect?.();

    expect(broker.clients[0]?.ended).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });
});
