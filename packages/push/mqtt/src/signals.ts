/**
 * Publish-only MQTT signals.
 *
 * `mqttSignalAdapter` wakes a device by publishing `{"type":"sync"}` to the
 * device's own signal topic, `{topicPrefix}/devices/{deviceId}/signals`, and
 * returns. It subscribes to nothing and waits for no device ack: the command
 * stays pending until the device fetches it over HTTP, exactly as with FCM.
 * The signal carries no command data, so a broker that is not fully trusted
 * sees only that a device was told to sync.
 *
 * The connection is opened when a send needs it and closed once it has been
 * idle for `idleTimeoutMs` (immediately, by default). That makes the adapter
 * usable from short-lived servers (Lambda, edge functions) as well as
 * long-running ones.
 *
 * @example
 * ```typescript
 * import { createMDM } from '@openmdm/core';
 * import { fcmPushAdapter } from '@openmdm/push-fcm';
 * import { mqttSignalAdapter } from '@openmdm/push-mqtt';
 *
 * const mdm = createMDM({
 *   database,
 *   push: [
 *     fcmPushAdapter({ ... }),
 *     mqttSignalAdapter({
 *       brokerUrl: 'mqtts://broker.internal:8883',
 *       username: 'mdm-server',
 *       password: process.env.MQTT_PASSWORD,
 *       // What devices are told to connect to. Never derived from brokerUrl.
 *       deviceUrl: 'wss://mqtt.example.com/mqtt',
 *     }),
 *   ],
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
import { createConsoleLogger } from '@openmdm/core';
import * as mqtt from 'mqtt';

export interface MQTTSignalAdapterOptions {
  /**
   * Broker URL the server publishes to: `mqtt://`, `mqtts://`, `ws://` or
   * `wss://`. Credentials belong in `username` / `password`.
   */
  brokerUrl: string;
  username?: string;
  password?: string;

  /** Client ID prefix (default `openmdm-signals`); a random suffix is added. */
  clientIdPrefix?: string;

  /**
   * Topic prefix (default `openmdm`). Signals go to
   * `{topicPrefix}/devices/{deviceId}/signals`.
   */
  topicPrefix?: string;

  /**
   * QoS of the publish (default 1). With 1 a send succeeds only once the
   * broker has acknowledged it; with 0, once it was written to the socket.
   */
  qos?: 0 | 1;

  /** MQTT protocol version (default 4, i.e. 3.1.1). */
  protocolVersion?: 4 | 5;

  /** How long to wait for the broker to accept the connection (default 10000ms). */
  connectTimeoutMs?: number;

  /**
   * How long to keep an unused connection open (default 0: close as soon as
   * the sends in flight finish). Raise it on a long-running server that
   * signals often.
   */
  idleTimeoutMs?: number;

  /**
   * The broker URL devices connect to, reported to them at enrollment. Left
   * out of enrollment when not set; `brokerUrl` is never reported, since it
   * may only resolve inside the server's network.
   */
  deviceUrl?: string;

  /** TLS options for `mqtts://` and `wss://`. */
  tls?: {
    ca?: string | Buffer | string[] | Buffer[];
    cert?: string | Buffer;
    key?: string | Buffer;
    rejectUnauthorized?: boolean;
  };

  /** Structured logger. Defaults to the console-backed logger from core. */
  logger?: Logger;
}

/** The payload of every signal. */
export const SIGNAL_PAYLOAD = '{"type":"sync"}';

/**
 * The topic a device's signals are published to. Throws for an ID that is
 * empty or holds a character MQTT gives meaning to in a topic (`/`, `+`, `#`)
 * or forbids (NUL): such an ID could address another device's topic.
 */
export function signalTopic(topicPrefix: string, deviceId: string): string {
  if (!isTopicSafe(deviceId)) {
    throw new Error(`Device ID cannot be used in an MQTT topic: ${JSON.stringify(deviceId)}`);
  }
  return `${topicPrefix}/devices/${deviceId}/signals`;
}

/**
 * A non-empty reason for a failure. A refused connection to a host with
 * several addresses (`localhost` → ::1 and 127.0.0.1) arrives as an
 * AggregateError whose own message is empty; its reasons are inside.
 */
function describeError(error: unknown): string {
  if (error instanceof AggregateError && error.errors.length > 0) {
    const reasons = error.errors.map(describeError).filter(Boolean);
    if (reasons.length > 0) return [...new Set(reasons)].join('; ');
  }
  if (error instanceof Error) {
    const code = (error as { code?: unknown }).code;
    return error.message || (typeof code === 'string' ? code : '') || error.name;
  }
  return String(error) || 'unknown error';
}

function isTopicSafe(deviceId: string): boolean {
  return deviceId.length > 0 && !/[/+#]/.test(deviceId) && !deviceId.includes('\u0000');
}

export function mqttSignalAdapter(options: MQTTSignalAdapterOptions): PushAdapter {
  const topicPrefix = options.topicPrefix ?? 'openmdm';
  const qos = options.qos ?? 1;
  const idleTimeoutMs = options.idleTimeoutMs ?? 0;
  const log = (options.logger ?? createConsoleLogger()).child({ component: 'push-mqtt-signals' });

  let client: mqtt.MqttClient | null = null;
  let connecting: Promise<mqtt.MqttClient> | null = null;
  let inFlight = 0;
  let idleTimer: ReturnType<typeof setTimeout> | null = null;

  const connect = async (): Promise<mqtt.MqttClient> => {
    const clientId = `${options.clientIdPrefix ?? 'openmdm-signals'}-${Math.random().toString(36).slice(2, 10)}`;
    const next = await mqtt.connectAsync(options.brokerUrl, {
      clientId,
      username: options.username,
      password: options.password,
      protocolVersion: options.protocolVersion ?? 4,
      clean: true,
      connectTimeout: options.connectTimeoutMs ?? 10_000,
      // A dropped connection is reopened by the next send, not in the background.
      reconnectPeriod: 0,
      ...(options.tls && {
        ca: options.tls.ca,
        cert: options.tls.cert,
        key: options.tls.key,
        rejectUnauthorized: options.tls.rejectUnauthorized ?? true,
      }),
    });
    next.on('error', (err) => log.warn({ err: err.message }, 'MQTT signal connection error'));
    next.on('close', () => {
      if (client === next) client = null;
    });
    return next;
  };

  const close = async (target: mqtt.MqttClient) => {
    if (client === target) client = null;
    await target.endAsync().catch((err: Error) => {
      log.warn({ err: err.message }, 'Closing the MQTT signal connection failed');
    });
  };

  /** A connected client for one unit of work; `release` it when done. */
  const acquire = async (): Promise<mqtt.MqttClient> => {
    inFlight += 1;
    if (idleTimer) {
      clearTimeout(idleTimer);
      idleTimer = null;
    }
    try {
      if (client?.connected) return client;
      connecting ??= connect().finally(() => {
        connecting = null;
      });
      client = await connecting;
      return client;
    } catch (error) {
      inFlight -= 1;
      throw error;
    }
  };

  const release = () => {
    inFlight -= 1;
    if (inFlight > 0 || !client) return;
    const idle = client;
    if (idleTimeoutMs <= 0) {
      void close(idle);
      return;
    }
    idleTimer = setTimeout(() => {
      idleTimer = null;
      if (inFlight === 0) void close(idle);
    }, idleTimeoutMs);
  };

  const publish = async (target: mqtt.MqttClient, deviceId: string): Promise<PushResult> => {
    try {
      const packet = await target.publishAsync(signalTopic(topicPrefix, deviceId), SIGNAL_PAYLOAD, {
        qos,
        retain: false,
      });
      return {
        success: true,
        ...(packet?.messageId !== undefined && { messageId: String(packet.messageId) }),
      };
    } catch (error) {
      const message = describeError(error);
      log.warn({ deviceId, err: message }, 'MQTT signal publish failed');
      return { success: false, error: message };
    }
  };

  /** Publish to each device over one connection; a failed connect fails them all. */
  const signal = async (deviceIds: string[]): Promise<PushResult[]> => {
    const results: PushResult[] = deviceIds.map((deviceId) =>
      isTopicSafe(deviceId)
        ? { success: true }
        : { success: false, error: 'Device ID cannot be used in an MQTT topic' },
    );
    const sendable = deviceIds.flatMap((deviceId, index) =>
      results[index]?.success ? [{ deviceId, index }] : [],
    );
    if (sendable.length === 0) return results;

    let target: mqtt.MqttClient;
    try {
      target = await acquire();
    } catch (error) {
      const message = describeError(error);
      log.warn({ err: message, devices: sendable.length }, 'MQTT signal connection failed');
      for (const { index } of sendable) results[index] = { success: false, error: message };
      return results;
    }
    try {
      await Promise.all(
        sendable.map(async ({ deviceId, index }) => {
          results[index] = await publish(target, deviceId);
        }),
      );
    } finally {
      release();
    }
    return results;
  };

  return {
    async send(deviceId: string, _message: PushMessage): Promise<PushResult> {
      const [result] = await signal([deviceId]);
      return result ?? { success: false, error: 'no result' };
    },

    async sendBatch(deviceIds: string[], _message: PushMessage): Promise<PushBatchResult> {
      const results = await signal(deviceIds);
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

    async disconnect(): Promise<void> {
      if (idleTimer) {
        clearTimeout(idleTimer);
        idleTimer = null;
      }
      const pending = connecting;
      if (pending) await pending.catch(() => undefined);
      if (client) await close(client);
    },

    describe(deviceId: string): PushConfig {
      return {
        provider: 'mqtt',
        mqttTopic: signalTopic(topicPrefix, deviceId),
        ...(options.deviceUrl && { mqttUrl: options.deviceUrl }),
      };
    },
  };
}
