// WxCC Tasks API client (channel-agnostic core).
//
// Wraps the three Custom Messaging endpoints the middleware calls:
//   Create Task:     POST {base}/v2/tasks
//   Append message:  POST {base}/v2/tasks/{taskId}/messages
//   End Task:        POST {base}/v2/tasks/{taskId}/end
// Base URL is region-specific (config.wxcc.apiBaseUrl).
//
// Wire contract: the GA ("enhanced") BYOC contract from Cisco's guide
// (developer.webex.com/webex-contact-center/docs/bring-your-own-custom-messaging-channel)
// — address-based origin/destination, and everything channel-related nested under
// `channelProperties` (channelType, channel, message{type, direction, aliasId, text,
// attachments[], timestampEpoch}). It REPLACES the beta shape (`channelParams`,
// `origin.id`, `fileUrl`, `mediaType`, `timestamp`); the two are not interchangeable
// and must never be sent together. See docs/wxcc-byoc-custom-messaging.md.
//
// Auth uses the WxccTokenManager. Because an access token can be revoked before its
// nominal expiry, every call refreshes-and-retries ONCE on a 401 (the reactive half
// of the token strategy; the token manager handles the proactive half).
//
// Reminder (CLAUDE.md): a 202 from Create Task / Task Messages only means "accepted
// for async processing" — real success is the task:new / task-message:appended
// subscription event, real failure is task:failed / task-message:append-failed. This
// client returns the taskId; lifecycle confirmation is a separate concern.

import type { WxccTokenManager } from './token-manager';
import type { NormalizedAttachment } from '../channel-adapter';

/**
 * One normalized message going into WxCC (inbound direction: Create Task / Task
 * Messages). `attachments` uses the SAME `NormalizedAttachment` shape core passes
 * around everywhere else (`{fileName, mimeType, fileUrl}`) — the mapping to WxCC's
 * wire field names (`url`, `timestampEpoch`, ...) happens once, inside
 * `toChannelProperties()` below.
 */
export interface WxccOutboundMessagePayload {
  aliasId: string;
  text: string;
  /** Message time as epoch MILLISECONDS (sent as `timestampEpoch`; seconds/ISO are rejected). */
  timestamp: number;
  /** Omit or leave empty for a text-only message. */
  attachments?: NormalizedAttachment[];
}

export interface CreateTaskParams {
  /** Middleware-managed customer identifier (origin.address). */
  originAddress: string;
  /** Optional customer display name (origin.name); falls back to originAddress. */
  originName?: string;
  /** Business address configured on the asset (destination.address). */
  destinationAddress: string;
  /** Custom Messaging channel name as configured in Control Hub. */
  channel: string;
  message: WxccOutboundMessagePayload;
}

/**
 * Builds the `channelProperties` object shared by Create Task and Task Messages.
 *
 * Message rules enforced here (all from the GA guide's "Create The Initial Inbound
 * Task" section — they apply to both endpoints):
 *   - `type` is `text` or `text-with-attachments`. Attachments require the latter;
 *     for plain `text` the `attachments` field must be OMITTED (even `[]` is rejected).
 *   - `text` is always sent as a string. For `text` it must contain non-whitespace;
 *     for `text-with-attachments` it may be `""` (WxCC then supplies the fallback
 *     "Here are your attachments") as long as at least one attachment is present.
 *   - `direction` is always lowercase `inbound` — these two APIs only accept customer
 *     messages; outbound replies come from flows/agents and arrive via webhook.
 *   - an empty message (no usable text AND no attachments) is refused locally, since
 *     WxCC would reject it with HTTP 400 / INVALID_CONTENT anyway.
 *
 * `channel` must be the same on Create Task and every later append for the task —
 * a mismatch is accepted (202) and then fails asynchronously as
 * `task-message:append-failed` / INVALID_CONTENT.
 */
function toChannelProperties(
  channel: string,
  message: WxccOutboundMessagePayload,
): {
  channelType: 'customMessaging';
  channel: string;
  message: {
    type: 'text' | 'text-with-attachments';
    direction: 'inbound';
    aliasId: string;
    text: string;
    attachments?: { fileName: string; mimeType: string; url: string }[];
    timestampEpoch: number;
  };
} {
  const attachments = message.attachments ?? [];
  const hasAttachments = attachments.length > 0;

  if (!hasAttachments && message.text.trim() === '') {
    throw new Error(
      `Refusing to send an empty message to WxCC (channel "${channel}", alias ${message.aliasId}): ` +
        'no text and no attachments. WxCC rejects this with INVALID_CONTENT.',
    );
  }

  return {
    channelType: 'customMessaging',
    channel,
    message: {
      type: hasAttachments ? 'text-with-attachments' : 'text',
      direction: 'inbound',
      aliasId: message.aliasId,
      text: message.text,
      ...(hasAttachments
        ? {
            // Core's NormalizedAttachment calls the field `fileUrl`; the WxCC wire
            // calls it `url`. `mimeType` is optional on the wire, but we always have one.
            attachments: attachments.map((a) => ({
              fileName: a.fileName,
              mimeType: a.mimeType,
              url: a.fileUrl,
            })),
          }
        : {}),
      timestampEpoch: message.timestamp,
    },
  };
}

export class WxccTasksClient {
  constructor(
    private readonly baseUrl: string,
    private readonly tokens: WxccTokenManager,
  ) {}

  /** Create the initial inbound task. Returns the WxCC taskId (response `data.id`). */
  async createTask(params: CreateTaskParams): Promise<string> {
    const body = {
      // GA contract: `origin`/`destination` are address objects (`address` + `type`),
      // not the beta `{id, type}`. `origin.type` is always `customerAddress`;
      // `origin.name` is optional but we send it so agents see a display name.
      origin: {
        address: params.originAddress,
        type: 'customerAddress',
        name: params.originName ?? params.originAddress,
      },
      destination: { address: params.destinationAddress, type: 'businessAddress' },
      channelProperties: toChannelProperties(params.channel, params.message),
    };
    const res = await this.request<{ data?: { id?: string } }>('POST', '/v2/tasks', body);
    const taskId = res?.data?.id;
    if (!taskId) throw new Error('Create Task response missing data.id');
    return taskId;
  }

  /**
   * Append a subsequent inbound message to an existing task. `channel` is required by
   * the GA contract and must match the one the task was created with. The body has no
   * origin/destination — the task ID in the URL identifies the conversation.
   */
  async appendMessage(
    taskId: string,
    channel: string,
    message: WxccOutboundMessagePayload,
  ): Promise<void> {
    const body = { channelProperties: toChannelProperties(channel, message) };
    await this.request('POST', `/v2/tasks/${encodeURIComponent(taskId)}/messages`, body);
  }

  /** End a task (used for CONVERSATION_ALREADY_OPEN recovery — only when confirmed stale). */
  async endTask(taskId: string): Promise<void> {
    await this.request('POST', `/v2/tasks/${encodeURIComponent(taskId)}/end`, {});
  }

  private async request<T = unknown>(method: string, path: string, body: unknown): Promise<T> {
    const send = async (token: string): Promise<Response> =>
      fetch(`${this.baseUrl}${path}`, {
        method,
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
          Accept: 'application/json',
        },
        body: JSON.stringify(body),
      });

    let res = await send(await this.tokens.getAccessToken());

    // Reactive refresh: a 401 means the token was rejected (e.g. revoked early).
    // Refresh once and retry; a second 401 is a real auth failure.
    if (res.status === 401) {
      const refreshed = await this.tokens.refresh();
      res = await send(refreshed.accessToken);
    }

    if (!res.ok) {
      const detail = await res.text().catch(() => '');
      throw new Error(`WxCC ${method} ${path} failed: ${res.status} ${detail}`);
    }
    const raw = await res.text();
    return (raw ? JSON.parse(raw) : undefined) as T;
  }
}
