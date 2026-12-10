/**
 * mqttSignalAdapter against a real broker, as a device would see it.
 *
 *   MQTT_TEST_BROKER_URL=mqtt://127.0.0.1:1883 pnpm test:broker
 *   MQTT_TEST_BROKER_URL=ws://127.0.0.1:9001 pnpm test:broker
 *
 * `tests/mosquitto.conf` configures a broker that serves both.
 */

import { randomUUID } from 'node:crypto';
import { createSilentLogger } from '@openmdm/core';
import * as mqtt from 'mqtt';
import { afterEach, describe, expect, it } from 'vitest';
import { mqttSignalAdapter, SIGNAL_PAYLOAD } from '../src/index';

const brokerUrl = process.env.MQTT_TEST_BROKER_URL;
const logger = createSilentLogger();
const sync = { type: 'command.sync' };

interface Received {
  topic: string;
  payload: string;
  retain: boolean;
}

const devices: mqtt.MqttClient[] = [];

/** A device-side subscriber, collecting what arrives on `filter`. */
async function subscriber(filter: string) {
  const url = brokerUrl as string;
  const client = await mqtt.connectAsync(url, { clientId: `device-${randomUUID()}`, clean: true });
  devices.push(client);
  const received: Received[] = [];
  client.on('message', (topic, payload, packet) => {
    received.push({ topic, payload: payload.toString(), retain: packet.retain });
  });
  await client.subscribeAsync(filter, { qos: 1 });
  return received;
}

async function until(check: () => boolean, timeoutMs = 5_000) {
  const deadline = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > deadline) throw new Error('timed out waiting for the broker');
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

afterEach(async () => {
  await Promise.all(devices.splice(0).map((client) => client.endAsync()));
});

describe.skipIf(!brokerUrl)(`mqttSignalAdapter round trip (${brokerUrl ?? 'no broker'})`, () => {
  it('delivers {type:sync} to the subscribed device, not retained', async () => {
    const prefix = `t-${randomUUID()}`;
    const received = await subscriber(`${prefix}/devices/dev-a/signals`);
    const adapter = mqttSignalAdapter({
      brokerUrl: brokerUrl as string,
      topicPrefix: prefix,
      logger,
    });

    const result = await adapter.send('dev-a', sync);
    await until(() => received.length === 1);

    expect(result.success).toBe(true);
    expect(received).toEqual([
      { topic: `${prefix}/devices/dev-a/signals`, payload: SIGNAL_PAYLOAD, retain: false },
    ]);
  });

  it("reaches only the addressed device's topic", async () => {
    const prefix = `t-${randomUUID()}`;
    const a = await subscriber(`${prefix}/devices/dev-a/signals`);
    const b = await subscriber(`${prefix}/devices/dev-b/signals`);
    const adapter = mqttSignalAdapter({
      brokerUrl: brokerUrl as string,
      topicPrefix: prefix,
      logger,
    });

    await adapter.send('dev-a', sync);
    await until(() => a.length === 1);
    // A second signal to dev-b, so b's empty inbox is not just a slow broker.
    await adapter.send('dev-b', sync);
    await until(() => b.length === 1);

    expect(a.map((m) => m.topic)).toEqual([`${prefix}/devices/dev-a/signals`]);
    expect(b.map((m) => m.topic)).toEqual([`${prefix}/devices/dev-b/signals`]);
  });

  it('delivers a batch over one connection, then closes it', async () => {
    const prefix = `t-${randomUUID()}`;
    const received = await subscriber(`${prefix}/devices/+/signals`);
    const adapter = mqttSignalAdapter({
      brokerUrl: brokerUrl as string,
      topicPrefix: prefix,
      logger,
    });

    const batch = await adapter.sendBatch(['d-1', 'd-2', 'd-3'], sync);
    await until(() => received.length === 3);

    expect(batch).toMatchObject({ successCount: 3, failureCount: 0 });
    expect(received.map((m) => m.topic).sort()).toEqual(
      ['d-1', 'd-2', 'd-3'].map((id) => `${prefix}/devices/${id}/signals`),
    );
  });

  it('keeps a warm connection with idleTimeoutMs and releases it on disconnect', async () => {
    const prefix = `t-${randomUUID()}`;
    const received = await subscriber(`${prefix}/devices/+/signals`);
    const adapter = mqttSignalAdapter({
      brokerUrl: brokerUrl as string,
      topicPrefix: prefix,
      idleTimeoutMs: 60_000,
      logger,
    });

    await adapter.send('d-1', sync);
    await adapter.send('d-2', sync);
    await until(() => received.length === 2);
    await adapter.disconnect?.();

    expect(received).toHaveLength(2);
  });

  it('fails a send, without throwing, when the broker cannot be reached', async () => {
    const unreachable = new URL(brokerUrl as string);
    unreachable.port = '1';
    const adapter = mqttSignalAdapter({
      brokerUrl: unreachable.toString(),
      connectTimeoutMs: 2_000,
      logger,
    });

    const result = await adapter.send('d-1', sync);

    expect(result.success).toBe(false);
    expect(result.error).toBeTruthy();
  });
});
