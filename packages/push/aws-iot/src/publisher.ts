/**
 * Signals through AWS IoT Core's HTTPS data plane.
 *
 * `awsIotSignalAdapter` wakes a device by publishing `{"type":"sync"}` to its
 * signal topic, `{topicPrefix}/devices/{deviceId}/signals`, with the IoT
 * data-plane `Publish` call. There is no broker connection to hold, so it
 * runs as well on Lambda as on a long-running server. As with every signal,
 * the command itself stays pending until the device fetches it over HTTP.
 *
 * Devices listen with a signal ticket from core's `issueSignalTicket`; the
 * IoT custom authorizer from `@openmdm/push-aws-iot/authorizer` checks it.
 *
 * @example
 * ```typescript
 * import { createMDM } from '@openmdm/core';
 * import { awsIotSignalAdapter, awsIotSignalUrl } from '@openmdm/push-aws-iot';
 *
 * const endpoint = 'abc123-ats.iot.us-east-1.amazonaws.com';
 * const mdm = createMDM({
 *   database,
 *   push: awsIotSignalAdapter({ endpoint }),
 *   signals: {
 *     secret: process.env.SIGNAL_TICKET_SECRET,
 *     url: awsIotSignalUrl({ endpoint, authorizerName: 'openmdm-signals' }),
 *   },
 * });
 * ```
 */

import type {
  Logger,
  PushAdapter,
  PushBatchResult,
  PushConfig,
  PushMessage,
  PushResult,
} from '@openmdm/core';
import { createConsoleLogger, deviceSignalTopic, isTopicSafeId } from '@openmdm/core';

/** The payload of every signal; the same bytes `@openmdm/push-mqtt` publishes. */
export const SIGNAL_PAYLOAD = '{"type":"sync"}';

/** The slice of the AWS SDK's `IoTDataPlaneClient` the adapter uses. */
export interface IotPublisher {
  send(command: { input: unknown }, options?: { abortSignal?: AbortSignal }): Promise<unknown>;
}

export interface AwsIotSignalAdapterOptions {
  /**
   * The account's IoT data endpoint, without scheme:
   * `aws iot describe-endpoint --endpoint-type iot:Data-ATS`.
   */
  endpoint: string;

  /** AWS region. Read from `endpoint` when it is a standard IoT hostname. */
  region?: string;

  /**
   * Topic prefix (default `openmdm`), the same as `signals.topicPrefix` in
   * `createMDM`. Use one per stage: an account has one IoT endpoint per region.
   */
  topicPrefix?: string;

  /** QoS of the publish (default 1). */
  qos?: 0 | 1;

  /**
   * How long one publish may take (default 1500ms). A signal only makes a
   * sync happen sooner, so a slow IoT must not hold up the command.
   */
  timeoutMs?: number;

  /**
   * The client to publish with. Defaults to an `IoTDataPlaneClient` from
   * `@aws-sdk/client-iot-data-plane` for `endpoint`, with the default
   * credential chain (on Lambda, the function's role, which needs
   * `iot:Publish` on the signal topics).
   */
  client?: IotPublisher;

  /** The broker URL reported to devices at enrollment. Left out when not set. */
  deviceUrl?: string;

  /** Structured logger. Defaults to the console-backed logger from core. */
  logger?: Logger;
}

/** The region in a standard IoT data endpoint (`…-ats.iot.<region>.amazonaws.com`). */
export function regionFromEndpoint(endpoint: string): string | undefined {
  return /\.iot\.([a-z0-9-]+)\.amazonaws\.com(\.cn)?$/.exec(endpoint)?.[1];
}

/**
 * The URL devices connect to: MQTT over WebSocket on `endpoint`, naming the
 * custom authorizer. Pass it as `signals.url` to `createMDM`.
 */
export function awsIotSignalUrl(options: { endpoint: string; authorizerName: string }): string {
  if (!options.authorizerName) throw new Error('authorizerName must not be empty');
  return `wss://${options.endpoint}/mqtt?x-amz-customauthorizer-name=${encodeURIComponent(options.authorizerName)}`;
}

function describeError(error: unknown): string {
  if (error instanceof Error)
    return error.name === 'Error' ? error.message : `${error.name}: ${error.message}`;
  return String(error) || 'unknown error';
}

export function awsIotSignalAdapter(options: AwsIotSignalAdapterOptions): PushAdapter {
  if (!options.endpoint) throw new Error('endpoint must not be empty');
  if (/^[a-z]+:\/\//i.test(options.endpoint)) {
    throw new Error('endpoint is a hostname, without https:// or wss://');
  }
  const topicPrefix = options.topicPrefix ?? 'openmdm';
  const qos = options.qos ?? 1;
  const timeoutMs = options.timeoutMs ?? 1_500;
  const log = (options.logger ?? createConsoleLogger()).child({ component: 'push-aws-iot' });
  const payload = new TextEncoder().encode(SIGNAL_PAYLOAD);

  type Sdk = typeof import('@aws-sdk/client-iot-data-plane');
  let sdk: Promise<Sdk | null> | null = null;
  const loadSdk = (): Promise<Sdk | null> => {
    sdk ??= import('@aws-sdk/client-iot-data-plane').catch(() => null);
    return sdk;
  };

  let owned: IotPublisher | null = null;
  const publisher = async (): Promise<IotPublisher> => {
    if (options.client) return options.client;
    if (owned) return owned;
    const loaded = await loadSdk();
    if (!loaded) {
      throw new Error(
        'awsIotSignalAdapter needs @aws-sdk/client-iot-data-plane installed, or a client passed in',
      );
    }
    const region = options.region ?? regionFromEndpoint(options.endpoint);
    owned ??= new loaded.IoTDataPlaneClient({
      endpoint: `https://${options.endpoint}`,
      ...(region && { region }),
    }) as unknown as IotPublisher;
    return owned;
  };

  /** A `PublishCommand` when the SDK is installed; the bare input for a client of your own. */
  const command = async (topic: string) => {
    const input = { topic, qos, payload };
    const loaded = await loadSdk();
    return loaded ? new loaded.PublishCommand(input) : { input };
  };

  const signal = async (deviceId: string): Promise<PushResult> => {
    if (!isTopicSafeId(deviceId)) {
      return { success: false, error: 'Device ID cannot be used in an MQTT topic' };
    }
    try {
      const target = await publisher();
      await target.send(await command(deviceSignalTopic(topicPrefix, deviceId)), {
        abortSignal: AbortSignal.timeout(timeoutMs),
      });
      return { success: true };
    } catch (error) {
      const message = describeError(error);
      log.warn({ deviceId, err: message }, 'AWS IoT signal publish failed');
      return { success: false, error: message };
    }
  };

  return {
    send(deviceId: string, _message: PushMessage): Promise<PushResult> {
      return signal(deviceId);
    },

    async sendBatch(deviceIds: string[], _message: PushMessage): Promise<PushBatchResult> {
      const results = await Promise.all(deviceIds.map(signal));
      const successCount = results.filter((result) => result.success).length;
      return {
        successCount,
        failureCount: results.length - successCount,
        results: deviceIds.map((deviceId, index) => ({
          deviceId,
          result: results[index] ?? { success: false, error: 'no result' },
        })),
      };
    },

    // Signals are addressed by device ID; there is no push token to keep.
    async registerToken(): Promise<void> {},
    async unregisterToken(): Promise<void> {},

    // Only a client the adapter made is closed; one passed in belongs to the caller.
    async disconnect(): Promise<void> {
      (owned as { destroy?: () => void } | null)?.destroy?.();
      owned = null;
    },

    describe(deviceId: string): PushConfig {
      return {
        provider: 'mqtt',
        mqttTopic: deviceSignalTopic(topicPrefix, deviceId),
        ...(options.deviceUrl && { mqttUrl: options.deviceUrl }),
      };
    },
  };
}
