/**
 * The adapter against the AWS emulator (github.com/aws/aws-emulator): the
 * real SDK publishes over HTTPS, and a plain MQTT client on the emulator's
 * broker hears it. Needs, besides the emulator running:
 *
 * - AWS_EMULATOR_IOT_ENDPOINT: the emulator's HTTPS endpoint, e.g. 127.0.0.1:9297
 * - AWS_EMULATOR_MQTT_URL: its broker (describe-endpoint), e.g. mqtt://127.0.0.1:9298
 * - the emulator's credentials and CA for the SDK and Node
 *   (AWS_SHARED_CREDENTIALS_FILE, AWS_CONFIG_FILE, NODE_EXTRA_CA_CERTS).
 */

import { randomUUID } from 'node:crypto';
import * as mqtt from 'mqtt';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { awsIotSignalAdapter, SIGNAL_PAYLOAD } from '../src/publisher';

const endpoint = process.env.AWS_EMULATOR_IOT_ENDPOINT;
const brokerUrl = process.env.AWS_EMULATOR_MQTT_URL;
const silent = { child: () => silent, debug() {}, info() {}, warn() {}, error() {} } as never;
const message = { type: 'command', payload: {} } as never;

describe.skipIf(!endpoint || !brokerUrl)('awsIotSignalAdapter on the AWS emulator', () => {
  const prefix = `t${randomUUID().slice(0, 8)}`;
  const received: { topic: string; payload: string }[] = [];
  let listener: mqtt.MqttClient;

  beforeAll(async () => {
    listener = await mqtt.connectAsync(brokerUrl as string, {
      clientId: `listener-${prefix}`,
      reconnectPeriod: 0,
    });
    await listener.subscribeAsync(`${prefix}/devices/+/signals`, { qos: 1 });
    listener.on('message', (topic, payload) =>
      received.push({ topic, payload: payload.toString() }),
    );
  });

  afterAll(async () => {
    await listener?.endAsync();
  });

  const waitFor = async (count: number) => {
    const deadline = Date.now() + 10_000;
    while (received.length < count && Date.now() < deadline)
      await new Promise((r) => setTimeout(r, 50));
  };

  it('delivers one signal per device through IoT Publish', async () => {
    const adapter = awsIotSignalAdapter({
      endpoint: endpoint as string,
      region: 'us-east-1',
      topicPrefix: prefix,
      logger: silent,
    });

    expect(await adapter.send('d-1', message)).toEqual({ success: true });
    const batch = await adapter.sendBatch(['d-2', 'd-3'], message);
    expect(batch.successCount).toBe(2);
    await waitFor(3);
    await adapter.disconnect();

    expect(received.map((r) => r.topic).sort()).toEqual([
      `${prefix}/devices/d-1/signals`,
      `${prefix}/devices/d-2/signals`,
      `${prefix}/devices/d-3/signals`,
    ]);
    expect(new Set(received.map((r) => r.payload))).toEqual(new Set([SIGNAL_PAYLOAD]));
  });

  it('reports a refused publish as a failed result', async () => {
    // A reserved topic: IoT refuses publishes to $aws/... from the data plane.
    const adapter = awsIotSignalAdapter({
      endpoint: endpoint as string,
      region: 'us-east-1',
      topicPrefix: '$aws/x',
      logger: silent,
    });

    const result = await adapter.send('d', message);
    await adapter.disconnect();

    expect(result.success).toBe(false);
  });
});
