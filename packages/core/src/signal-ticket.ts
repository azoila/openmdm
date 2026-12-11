/**
 * Signal tickets: what a device shows a broker to subscribe to its own
 * signal topic.
 *
 * The server decides which topics a device may hear and signs that list. The
 * broker's authorizer then only checks the signature and the expiry, so it
 * needs no database. A ticket grants subscribe, never publish: devices only
 * listen.
 *
 * Format: `base64url(JSON {sub, topics, exp, cid?}) + "." + base64url(HMAC-SHA256)`
 * over the first part, with `exp` in Unix seconds. Keep this module free of
 * anything but `node:crypto`: an authorizer function imports it alone.
 */

import { createHmac, timingSafeEqual } from 'node:crypto';

export interface SignalTicket {
  /** Who the ticket is for: the device ID. */
  sub: string;
  /** Exact topic names the holder may subscribe to. */
  topics: string[];
  /** Expiry, Unix seconds. */
  exp: number;
  /**
   * The MQTT client ID the holder must connect with. Tickets signed before
   * client IDs existed have none, and an authorizer may then allow any.
   */
  cid?: string;
}

/** A ticket lives as long as the connection it opens. */
export const SIGNAL_TICKET_TTL_SECONDS = 3600;

const b64url = (buf: Buffer) => buf.toString('base64url');

function mac(body: string, secret: string): string {
  return b64url(createHmac('sha256', secret).update(body).digest());
}

export function signSignalTicket(ticket: SignalTicket, secret: string): string {
  if (!secret) throw new Error('A signal ticket needs a non-empty secret');
  const body = b64url(Buffer.from(JSON.stringify(ticket)));
  return `${body}.${mac(body, secret)}`;
}

/** Throws on a malformed, wrongly signed or expired ticket. */
export function verifySignalTicket(
  token: string,
  secret: string,
  nowSeconds: number = Math.floor(Date.now() / 1000),
): SignalTicket {
  // Fail closed: an empty key would accept tickets anyone can sign.
  if (!secret) throw new Error('A signal ticket needs a non-empty secret');
  const [body, given, extra] = token.split('.');
  if (!body || !given || extra !== undefined) throw new Error('malformed ticket');
  const expected = Buffer.from(mac(body, secret));
  const presented = Buffer.from(given);
  if (expected.length !== presented.length || !timingSafeEqual(expected, presented)) {
    throw new Error('bad signature');
  }
  let ticket: SignalTicket;
  try {
    ticket = JSON.parse(Buffer.from(body, 'base64url').toString()) as SignalTicket;
  } catch {
    throw new Error('malformed ticket');
  }
  if (
    typeof ticket?.sub !== 'string' ||
    !Array.isArray(ticket.topics) ||
    !ticket.topics.every((topic) => typeof topic === 'string') ||
    typeof ticket.exp !== 'number' ||
    (ticket.cid !== undefined && (typeof ticket.cid !== 'string' || !isClientIdSafe(ticket.cid)))
  ) {
    throw new Error('malformed ticket');
  }
  if (ticket.exp <= nowSeconds) throw new Error('expired ticket');
  return ticket;
}

/**
 * Whether an ID can stand as one level of an MQTT topic: not empty, and no
 * `/`, `+` or `#` (topic structure) or NUL (forbidden).
 */
export function isTopicSafeId(id: string): boolean {
  return id.length > 0 && !/[/+#]/.test(id) && !id.includes('\u0000');
}

/**
 * The topic a device's signals go to: `{topicPrefix}/devices/{deviceId}/signals`.
 * Throws for an ID that could address another topic.
 */
export function deviceSignalTopic(topicPrefix: string, deviceId: string): string {
  if (!isTopicSafeId(deviceId)) {
    throw new Error(`Device ID cannot be used in an MQTT topic: ${JSON.stringify(deviceId)}`);
  }
  return `${topicPrefix}/devices/${deviceId}/signals`;
}

/**
 * Whether a string can be an MQTT client ID that is also safe inside an IoT
 * policy resource: 1 to 128 of `[A-Za-z0-9_.:-]`, so no `*` or `?` wildcards
 * and no leading `$`.
 */
export function isClientIdSafe(clientId: string): boolean {
  return /^[A-Za-z0-9_.:-]{1,128}$/.test(clientId);
}

/**
 * The stable MQTT client ID of a device's signal connection:
 * `{topicPrefix with / as -}-{deviceId}`: prefix `acme/prod` and device
 * `dev1` give `acme-prod-dev1`. One ID per device, so
 * the broker drops a device's stale session when it reconnects, and the
 * prefix keeps two deployments in one IoT account apart. Throws for a device
 * ID that cannot form a safe client ID.
 */
export function deviceSignalClientId(topicPrefix: string, deviceId: string): string {
  const clientId = `${topicPrefix.replace(/\//g, '-')}-${deviceId}`;
  if (!isClientIdSafe(clientId)) {
    throw new Error(`Device ID cannot form an MQTT client ID: ${JSON.stringify(deviceId)}`);
  }
  return clientId;
}
