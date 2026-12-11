/**
 * The AWS IoT custom authorizer for device signal tickets.
 *
 * A device connects over MQTT on WebSocket with the ticket from
 * `GET /agent/signals/ticket` as its password. This Lambda handler checks the
 * ticket's signature and expiry and grants subscribe and receive on exactly
 * the ticket's topics: never publish, and never a wildcard. A ticket that
 * names a client ID (core 0.14 and later) allows connecting only with it. It needs no
 * database and no VPC, only the secret the server signs tickets with.
 *
 * @example
 * ```typescript
 * // authorizer.ts, deployed as the IoT custom authorizer's function
 * // (signing disabled: the ticket is the credential).
 * import { createSignalAuthorizer } from '@openmdm/push-aws-iot/authorizer';
 *
 * export const handler = createSignalAuthorizer({
 *   secret: process.env.SIGNAL_TICKET_SECRET ?? '',
 * });
 * ```
 */

import { createHash } from 'node:crypto';
import { createConsoleLogger, type Logger, verifySignalTicket } from '@openmdm/core';

/** The parts of the IoT custom authorizer event this handler reads. */
export interface IotAuthorizerEvent {
  protocolData?: {
    mqtt?: {
      username?: string;
      /** Base64 of the MQTT password. */
      password?: string;
      clientId?: string;
    };
  };
}

/** The parts of the Lambda context this handler reads. */
export interface IotAuthorizerContext {
  invokedFunctionArn?: string;
}

export interface IotPolicyDocument {
  Version: '2012-10-17';
  Statement: { Action: string; Effect: 'Allow'; Resource: string | string[] }[];
}

export interface IotAuthorizerResponse {
  isAuthenticated: boolean;
  principalId: string;
  disconnectAfterInSeconds: number;
  refreshAfterInSeconds: number;
  /**
   * Each a policy document serialized as JSON, as IoT documents it. (IoT has
   * been seen to take objects too; strings are the documented form.)
   */
  policyDocuments: string[];
}

export interface SignalAuthorizerOptions {
  /** The secret tickets are signed with: `signals.secret` in `createMDM`. */
  secret: string;

  /**
   * How often IoT runs the check again on an open connection (default 300,
   * the minimum IoT allows). A check after the ticket expired disconnects.
   */
  refreshAfterInSeconds?: number;

  /**
   * Where the policy's ARNs point. Read from the function's own ARN when not
   * set, which is right whenever the authorizer runs in the IoT account and
   * region.
   */
  partition?: string;
  region?: string;
  accountId?: string;

  /**
   * Refuse tickets that name no client ID (default false). Tickets from
   * core before 0.14 have none and connect with any client ID; turn this on
   * once those are gone (they live at most `signals.ttlSeconds`).
   */
  requireClientId?: boolean;

  /** Structured logger. Defaults to the console-backed logger from core. */
  logger?: Logger;

  /** The current time in seconds, for tests. */
  now?: () => number;
}

/** IoT's bounds for `disconnectAfterInSeconds` and `refreshAfterInSeconds`. */
const MIN_SECONDS = 300;
const MAX_SECONDS = 86_400;

/** IoT rejects a policy document longer than this. */
export const POLICY_DOCUMENT_MAX = 2048;

const clamp = (value: number) => Math.min(MAX_SECONDS, Math.max(MIN_SECONDS, Math.floor(value)));

/**
 * An IoT principal for a ticket subject. IoT allows only `[a-zA-Z0-9]{1,128}`
 * and device IDs often carry `-` or `_`. The readable part keeps the
 * principal recognisable in logs; the hash keeps `a-b` and `ab` apart.
 */
export function iotPrincipal(subject: string): string {
  const readable = subject.replace(/[^a-zA-Z0-9]/g, '').slice(0, 100);
  const hash = createHash('sha256').update(subject).digest('hex').slice(0, 16);
  return `${readable}x${hash}`;
}

/**
 * The subscribe-only policy for these topics, with ARNs in this account and
 * region. With a client ID, connecting is allowed under that ID only.
 */
export function signalPolicy(
  topics: string[],
  where: { partition: string; region: string; accountId: string },
  clientId?: string,
): IotPolicyDocument {
  const arn = `arn:${where.partition}:iot:${where.region}:${where.accountId}`;
  return {
    Version: '2012-10-17',
    Statement: [
      {
        Action: 'iot:Connect',
        Effect: 'Allow',
        Resource: clientId === undefined ? '*' : `${arn}:client/${clientId}`,
      },
      {
        Action: 'iot:Subscribe',
        Effect: 'Allow',
        Resource: topics.map((t) => `${arn}:topicfilter/${t}`),
      },
      { Action: 'iot:Receive', Effect: 'Allow', Resource: topics.map((t) => `${arn}:topic/${t}`) },
    ],
  };
}

const DENIED: IotAuthorizerResponse = {
  isAuthenticated: false,
  principalId: 'denied',
  disconnectAfterInSeconds: MIN_SECONDS,
  refreshAfterInSeconds: MIN_SECONDS,
  policyDocuments: [],
};

/** A topic a ticket may grant: no wildcards, no empty levels, no NUL. */
function isPlainTopic(topic: string): boolean {
  return (
    topic.length > 0 &&
    !/[+#]/.test(topic) &&
    !topic.includes('\u0000') &&
    !topic.startsWith('$') &&
    topic.split('/').every((level) => level.length > 0)
  );
}

export function createSignalAuthorizer(
  options: SignalAuthorizerOptions,
): (event: IotAuthorizerEvent, context?: IotAuthorizerContext) => Promise<IotAuthorizerResponse> {
  // Fail at cold start, not on each connection: an empty key would accept
  // tickets anyone can sign.
  if (!options.secret) throw new Error('createSignalAuthorizer needs a non-empty secret');
  const refreshAfterInSeconds = clamp(options.refreshAfterInSeconds ?? MIN_SECONDS);
  const now = options.now ?? (() => Math.floor(Date.now() / 1000));
  const log = (options.logger ?? createConsoleLogger()).child({ component: 'signal-authorizer' });

  return async (event, context) => {
    const deny = (reason: string, extra: Record<string, unknown> = {}) => {
      log.info(
        { reason, clientId: event.protocolData?.mqtt?.clientId, ...extra },
        'Signal connection denied',
      );
      return DENIED;
    };

    const password = event.protocolData?.mqtt?.password;
    if (!password) return deny('no ticket');
    const token = Buffer.from(password, 'base64').toString();

    const seconds = now();
    let ticket: ReturnType<typeof verifySignalTicket>;
    try {
      ticket = verifySignalTicket(token, options.secret, seconds);
    } catch (error) {
      return deny(error instanceof Error ? error.message : 'invalid ticket');
    }
    if (ticket.topics.length === 0 || !ticket.topics.every(isPlainTopic)) {
      return deny('ticket topics are not plain topics', { sub: ticket.sub });
    }
    if (ticket.cid === undefined) {
      if (options.requireClientId) return deny('ticket names no client ID', { sub: ticket.sub });
    } else if (event.protocolData?.mqtt?.clientId !== ticket.cid) {
      // Another device's ticket, or a client that ignored the grant's clientId.
      return deny('client ID does not match the ticket', { sub: ticket.sub });
    }

    const [, arnPartition, , arnRegion, arnAccount] = (context?.invokedFunctionArn ?? '').split(
      ':',
    );
    const where = {
      partition: options.partition ?? arnPartition ?? '',
      region: options.region ?? arnRegion ?? '',
      accountId: options.accountId ?? arnAccount ?? '',
    };
    if (!where.partition || !where.region || !where.accountId) {
      // A configuration error, not the device's: say so loudly.
      log.error({}, 'Signal authorizer cannot tell its partition, region and account');
      return DENIED;
    }

    const policy = signalPolicy(ticket.topics, where, ticket.cid);
    const document = JSON.stringify(policy);
    if (document.length > POLICY_DOCUMENT_MAX) {
      return deny('policy over the IoT size limit', {
        sub: ticket.sub,
        topics: ticket.topics.length,
      });
    }

    return {
      isAuthenticated: true,
      principalId: iotPrincipal(ticket.sub),
      // The connection ends with the ticket; the device fetches a new one.
      disconnectAfterInSeconds: clamp(ticket.exp - seconds),
      refreshAfterInSeconds,
      policyDocuments: [document],
    };
  };
}
