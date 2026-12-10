import type { PushAdapter, PushBatchResult, PushMessage, PushResult } from './types';

/**
 * Joins several push adapters into one that sends through all of them, for a
 * device reachable by more than one transport (FCM and MQTT, say).
 *
 * A push is a wake-up, not the command itself: the command stays pending
 * until the device fetches it. So a send succeeds when ANY adapter delivered
 * it, and fails only when every adapter failed (with their errors joined).
 * Sends run concurrently; an adapter that throws counts as a failure of that
 * adapter, not of the whole send.
 *
 * Token, topic and lifecycle calls go to every adapter that implements them.
 * What enrollment tells the device comes from the first adapter with a
 * `describe`. Given as a list to `createMDM`, that adapter also stores the
 * device's push token in the database when it keeps none itself.
 */
export function combinePushAdapters(...adapters: PushAdapter[]): PushAdapter {
  const [first, ...rest] = adapters;
  if (!first) {
    throw new Error('combinePushAdapters needs at least one adapter');
  }
  if (rest.length === 0) return first;

  // Enrollment can name one transport to the device: the first that says.
  const describer = adapters.find((adapter) => adapter.describe);
  const describe = describer?.describe?.bind(describer);

  const sendAll = async (deviceId: string, message: PushMessage): Promise<PushResult> => {
    const results = await Promise.all(
      adapters.map(async (adapter): Promise<PushResult> => {
        try {
          return await adapter.send(deviceId, message);
        } catch (error) {
          return { success: false, error: error instanceof Error ? error.message : String(error) };
        }
      }),
    );
    const delivered = results.find((r) => r.success);
    if (delivered) return delivered;
    return {
      success: false,
      error: results.map((r) => r.error ?? 'failed').join('; '),
    };
  };

  const everyAdapter = async (call: (adapter: PushAdapter) => Promise<void> | undefined) => {
    await Promise.all(adapters.map((adapter) => call(adapter)));
  };

  return {
    send: sendAll,

    async sendBatch(deviceIds: string[], message: PushMessage): Promise<PushBatchResult> {
      const results = await Promise.all(
        deviceIds.map(async (deviceId) => ({ deviceId, result: await sendAll(deviceId, message) })),
      );
      const successCount = results.filter((r) => r.result.success).length;
      return { successCount, failureCount: results.length - successCount, results };
    },

    registerToken: (deviceId, token) => everyAdapter((a) => a.registerToken?.(deviceId, token)),
    unregisterToken: (deviceId) => everyAdapter((a) => a.unregisterToken?.(deviceId)),
    subscribe: (deviceId, topic) => everyAdapter((a) => a.subscribe?.(deviceId, topic)),
    unsubscribe: (deviceId, topic) => everyAdapter((a) => a.unsubscribe?.(deviceId, topic)),
    disconnect: () => everyAdapter((a) => a.disconnect?.()),
    ...(describe && { describe }),
  };
}
