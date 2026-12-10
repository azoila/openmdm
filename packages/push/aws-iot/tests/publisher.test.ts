import { PublishCommand } from '@aws-sdk/client-iot-data-plane';
import { describe, expect, it, vi } from 'vitest';
import {
  awsIotSignalAdapter,
  awsIotSignalUrl,
  type IotPublisher,
  regionFromEndpoint,
  SIGNAL_PAYLOAD,
} from '../src/publisher';

const endpoint = 'abc123-ats.iot.us-east-1.amazonaws.com';
const silent = { child: () => silent, debug() {}, info() {}, warn() {}, error() {} } as never;
const message = { type: 'command', payload: {} } as never;

type Sent = {
  command: { input: { topic: string; qos: number; payload: Uint8Array } };
  signal?: AbortSignal;
};

function fakeClient(
  behaviour: (topic: string, signal?: AbortSignal) => Promise<unknown> = async () => ({}),
) {
  const sent: Sent[] = [];
  const client: IotPublisher = {
    send: vi.fn(async (command, options) => {
      sent.push({ command: command as Sent['command'], signal: options?.abortSignal });
      return behaviour((command as Sent['command']).input.topic, options?.abortSignal);
    }),
  };
  return { client, sent };
}

describe('awsIotSignalAdapter', () => {
  it('publishes the sync signal to the device topic as an SDK PublishCommand', async () => {
    const { client, sent } = fakeClient();
    const adapter = awsIotSignalAdapter({ endpoint, client, logger: silent });

    const result = await adapter.send('device-1', message);

    expect(result).toEqual({ success: true });
    expect(sent).toHaveLength(1);
    expect(sent[0]?.command).toBeInstanceOf(PublishCommand);
    expect(sent[0]?.command.input.topic).toBe('openmdm/devices/device-1/signals');
    expect(sent[0]?.command.input.qos).toBe(1);
    expect(new TextDecoder().decode(sent[0]?.command.input.payload)).toBe(SIGNAL_PAYLOAD);
    expect(sent[0]?.signal).toBeInstanceOf(AbortSignal);
  });

  it('uses the topic prefix and QoS it is given', async () => {
    const { client, sent } = fakeClient();
    await awsIotSignalAdapter({
      endpoint,
      client,
      topicPrefix: 'acme/prod',
      qos: 0,
      logger: silent,
    }).send('d', message);

    expect(sent[0]?.command.input).toMatchObject({ topic: 'acme/prod/devices/d/signals', qos: 0 });
  });

  it('reports a failed or slow publish as a failed result, without throwing', async () => {
    const failing = fakeClient(async () => {
      throw Object.assign(new Error('Not authorized'), { name: 'ForbiddenException' });
    });
    expect(
      await awsIotSignalAdapter({ endpoint, client: failing.client, logger: silent }).send(
        'd',
        message,
      ),
    ).toEqual({
      success: false,
      error: 'ForbiddenException: Not authorized',
    });

    const hanging = fakeClient(
      (_topic, signal) =>
        new Promise((_, reject) => signal?.addEventListener('abort', () => reject(signal.reason))),
    );
    const started = Date.now();
    const slow = await awsIotSignalAdapter({
      endpoint,
      client: hanging.client,
      timeoutMs: 50,
      logger: silent,
    }).send('d', message);
    expect(slow.success).toBe(false);
    expect(slow.error).toMatch(/TimeoutError/);
    expect(Date.now() - started).toBeLessThan(1_000);
  });

  it('refuses a device ID that would address another topic, without publishing', async () => {
    const { client, sent } = fakeClient();
    const adapter = awsIotSignalAdapter({ endpoint, client, logger: silent });

    for (const id of ['', 'a/b', '+', '#', 'a\u0000b']) {
      expect((await adapter.send(id, message)).success).toBe(false);
    }
    expect(sent).toHaveLength(0);
  });

  it('counts a batch per device', async () => {
    const { client } = fakeClient(async (topic) => {
      if (topic.includes('/bad/')) throw new Error('nope');
      return {};
    });
    const batch = await awsIotSignalAdapter({ endpoint, client, logger: silent }).sendBatch(
      ['a', 'bad', 'b', 'x/y'],
      message,
    );

    expect(batch.successCount).toBe(2);
    expect(batch.failureCount).toBe(2);
    expect(batch.results.map((r) => [r.deviceId, r.result.success])).toEqual([
      ['a', true],
      ['bad', false],
      ['b', true],
      ['x/y', false],
    ]);
  });

  it('describes the device topic, and the device URL only when set', () => {
    const { client } = fakeClient();
    expect(awsIotSignalAdapter({ endpoint, client, logger: silent }).describe?.('d')).toEqual({
      provider: 'mqtt',
      mqttTopic: 'openmdm/devices/d/signals',
    });
    expect(
      awsIotSignalAdapter({
        endpoint,
        client,
        deviceUrl: 'wss://x/mqtt',
        logger: silent,
      }).describe?.('d'),
    ).toMatchObject({ mqttUrl: 'wss://x/mqtt' });
  });

  it('leaves a client it was given open', async () => {
    const client = { ...fakeClient().client, destroy: vi.fn() };
    await awsIotSignalAdapter({ endpoint, client, logger: silent }).disconnect();

    expect(client.destroy).not.toHaveBeenCalled();
  });

  it('refuses an endpoint with a scheme, or none at all', () => {
    expect(() => awsIotSignalAdapter({ endpoint: `https://${endpoint}` })).toThrow(/hostname/);
    expect(() => awsIotSignalAdapter({ endpoint: '' })).toThrow(/endpoint/);
  });
});

describe('helpers', () => {
  it('reads the region from a standard endpoint only', () => {
    expect(regionFromEndpoint(endpoint)).toBe('us-east-1');
    expect(regionFromEndpoint('abc-ats.iot.cn-north-1.amazonaws.com.cn')).toBe('cn-north-1');
    expect(regionFromEndpoint('127.0.0.1:9297')).toBeUndefined();
  });

  it('builds the device URL with the authorizer name', () => {
    expect(awsIotSignalUrl({ endpoint, authorizerName: 'openmdm signals' })).toBe(
      `wss://${endpoint}/mqtt?x-amz-customauthorizer-name=openmdm%20signals`,
    );
    expect(() => awsIotSignalUrl({ endpoint, authorizerName: '' })).toThrow();
  });
});
