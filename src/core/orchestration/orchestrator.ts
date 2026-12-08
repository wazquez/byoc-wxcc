// Orchestrator — the channel-agnostic dispatch state machine.
//
// It ties the two directions together and is the reason core never needs to know
// which platform a message came from:
//   Inbound:  normalized message -> Create Task (first in a conversation) or
//             append (subsequent) -> record the correlation.
//   Outbound: WxCC outbound webhook -> find the task's conversation -> resolve the
//             owning adapter from the registry -> hand it the reply to deliver.
//
// It depends only on interfaces (CorrelationStore, the tasks client, and a
// getAdapter lookup) — never on a concrete channel — so adding a channel changes
// nothing here. Deterministic relay logic only; no AI/agent frameworks (CLAUDE.md).

import { randomUUID } from 'node:crypto';
import type { ChannelAdapter, NormalizedInboundMessage, NormalizedOutboundMessage } from '../channel-adapter';
import type { CorrelationStore } from '../state/store';
import type { WxccTasksClient } from '../wxcc/tasks-client';

/**
 * One attachment as WxCC's outbound webhook shapes it — NOT the same field names as
 * `NormalizedAttachment` (core's shape uses `fileUrl`; WxCC's wire shape uses `url`).
 * Kept as its own type so the mapping between the two is explicit at the one call
 * site that does it, rather than silently coercing field names. Per
 * docs/wxcc-byoc-custom-messaging.md, this `url` is short-lived/signed — fetch it
 * promptly, don't persist it.
 */
export interface WxccOutboundAttachment {
  url: string;
  fileName: string;
  /** Optional on the wire (the GA guide makes MIME optional) — may be absent. */
  mimeType?: string;
  /**
   * `true` when the org has attachment encryption enabled: `url` then points at
   * ENCRYPTED bytes that need the Webex Decryption SDK before they're usable. Not
   * implemented here (the demo org has it off) — see the skip in handleOutboundEvent.
   */
  encrypted?: boolean;
  /** `false` for an accepted attachment (dropped ones are reported in securityComplianceInfo instead). */
  dropped?: boolean;
  fileSize?: number;
}

/**
 * WxCC webhook body. Two delivery paths land on the same `/webhooks/wxcc` route
 * (see docs/wxcc-byoc-custom-messaging.md):
 *   - the asset-level webhook — outbound `task-message:appended` only, and
 *   - Subscriptions API webhooks — the task lifecycle + inbound task-message
 *     events (`task:new`, `task:failed`, `task-message:append-failed`, ...).
 * Subscriptions are provisioned out-of-band (currently by hand in Bruno); core
 * just consumes whatever arrives. Only the fields we read are typed here; the
 * lifecycle/failure fields below are log-only for now.
 */
export interface WxccOutboundEvent {
  type?: string;
  data?: {
    taskId?: string;
    /**
     * Direction of the TASK (uppercase, e.g. `INBOUND` — customer-created tasks stay
     * INBOUND even when carrying an agent reply). NOT the message direction: read
     * `channelProperties.message.direction` for that.
     */
    direction?: string;
    senderType?: 'system' | 'agent';
    senderId?: string;
    /**
     * GA message envelope (replaced the beta `channelParams` / `messageDirection`).
     * Outbound webhooks carry the content; INBOUND success notifications carry only
     * metadata (no text/attachments) and may omit this whole object, so every field
     * is optional.
     */
    channelProperties?: {
      channelType?: string;
      channel?: string;
      message?: {
        messageId?: string;
        aliasId?: string;
        /** Lowercase, per message: `inbound` (customer) or `outbound` (agent/flow). */
        direction?: 'inbound' | 'outbound';
        /** `text`, `text-with-attachments`, or `attachments` (attachment-only agent message). */
        type?: string;
        text?: string;
        /** ISO-8601 string — NOT a number. Use `timestampEpoch` for the numeric time. */
        timestamp?: string;
        /** Message time, epoch milliseconds. */
        timestampEpoch?: number;
        attachments?: WxccOutboundAttachment[];
      };
    };
    /** Present on `task:failed` / `task-message:append-failed` — the root-cause code. */
    reason?: string;
    /** Human-readable detail accompanying `reason` (e.g. the stale task id). */
    errorMessage?: string;
  };
}

export interface OrchestratorDeps {
  store: CorrelationStore;
  tasksClient: WxccTasksClient;
  /** Registry lookup — kept as a function so orchestration doesn't import the registry. */
  getAdapter: (channelId: string) => ChannelAdapter | undefined;
  /**
   * Resolves a channelId to the WxCC business address (Create Task's
   * `destination.address`) for that channel's own Custom Messaging asset. A
   * function, not a single value — per docs/wxcc-byoc-custom-messaging.md,
   * `destination.address` resolves to exactly one asset, which resolves to exactly
   * one entry point/flow, so each channel with its own routing needs its own
   * asset and therefore its own business address. Kept as a lookup (mirroring
   * `getAdapter` above) rather than a single string, which would silently
   * misroute every channel except whichever one it was set to.
   */
  getBusinessAddress: (channelId: string) => string;
  /** Injectable id generator (aliasId must be a UUID per the BYOC spec); defaults to randomUUID. */
  newAliasId?: () => string;
}

export class Orchestrator {
  private readonly newAliasId: () => string;

  constructor(private readonly deps: OrchestratorDeps) {
    this.newAliasId = deps.newAliasId ?? randomUUID;
  }

  /**
   * Inbound entry point (matches InboundMessageHandler). First message in a
   * conversation creates a task; subsequent ones append to it. Correlation is keyed
   * by (channelId, externalConversationId) so re-entry finds the same task.
   */
  handleInboundMessage = async (
    channelId: string,
    message: NormalizedInboundMessage,
  ): Promise<void> => {
    const { store, tasksClient, getBusinessAddress } = this.deps;
    const aliasId = this.newAliasId();
    const payload = {
      aliasId,
      text: message.text,
      timestamp: message.timestamp,
      // Already re-hosted by the adapter (see FileRelay, src/core/files/relay.ts) —
      // by the time a NormalizedInboundMessage reaches core, every fileUrl is one
      // WxCC can fetch unauthenticated. Core just forwards the array as-is.
      attachments: message.attachments,
    };

    const existing = await store.findByConversation(channelId, message.externalConversationId);
    if (!existing) {
      console.log(
        `[inbound] ${channelId} conv=${message.externalConversationId} from=${message.senderId} — new conversation, creating WxCC task`,
      );
      const taskId = await tasksClient.createTask({
        originAddress: message.senderId,
        // Only meaningful on create — WxCC's Append Message has no origin/name
        // field, so senderName is simply unused on the append path below.
        originName: message.senderName,
        destinationAddress: getBusinessAddress(channelId),
        // channelId doubles as the WxCC `channel` field — every ChannelAdapter's
        // channelId is already required to equal its Control Hub channel name
        // (see channel-adapter.ts), so there's no separate value to look up here.
        channel: channelId,
        message: payload,
      });
      await store.save({
        taskId,
        channelId,
        externalConversationId: message.externalConversationId,
        recentAliasIds: [aliasId],
      });
      console.log(`[inbound] task ${taskId} create requested (alias ${aliasId}) — awaiting task:new to confirm`);
    } else {
      console.log(
        `[inbound] ${channelId} conv=${message.externalConversationId} — existing task ${existing.taskId}, appending message (alias ${aliasId})`,
      );
      // `channel` must match the one used at Create Task (the GA Task Messages body
      // requires it) — it's the same channelId we created the task with.
      await tasksClient.appendMessage(existing.taskId, channelId, payload);
      await store.recordAlias(existing.taskId, aliasId);
    }
  };

  /**
   * WxCC event entry point. Called by the `/webhooks/wxcc` route AFTER signature
   * verification, for BOTH delivery paths that share it: the asset-level webhook
   * (outbound `task-message:appended`) and the hand-created Subscriptions
   * (task lifecycle + inbound task-message events).
   *
   * Behaviour today:
   *   - `task:ended` clears the correlation;
   *   - outbound `task-message:appended` is relayed to the owning adapter;
   *   - every other event type is log-only (see the switch below).
   * All WxCC-side log lines use the `[wxcc]` prefix and lead with `task <id>`.
   */
  handleOutboundEvent = async (event: WxccOutboundEvent): Promise<void> => {
    const { store, getAdapter } = this.deps;

    const taskRef = event.data?.taskId ?? '(no taskId)';

    // Task lifecycle: clean up correlation when the task ends so the next message
    // from the same customer creates a fresh task instead of appending to a dead one.
    if (event.type === 'task:ended') {
      if (event.data?.taskId) {
        console.log(`[wxcc] task ${taskRef} task:ended — clearing correlation (next message starts a fresh task)`);
        await store.delete(event.data.taskId);
      }
      return;
    }

    // Subscription-delivered lifecycle/failure events. Log-only for now: the
    // subscriptions are created by hand (Bruno), and we want them visible as they
    // arrive without changing correlation/state behaviour yet. `task:failed` and
    // `task-message:append-failed` are the ones that will likely earn real
    // handling next (per docs/wxcc-byoc-custom-messaging.md "Error Handling And
    // Recovery" — e.g. CONVERSATION_ALREADY_OPEN -> clear the stale correlation).
    switch (event.type) {
      case 'task:new':
        console.log(`[wxcc] task ${taskRef} task:new — create-task confirmed by WxCC`);
        return;
      case 'task:failed':
        console.warn(
          `[wxcc] task ${taskRef} task:failed — reason=${event.data?.reason} ` +
            `detail=${JSON.stringify(event.data?.errorMessage)} (log-only, not acted on)`,
        );
        return;
      case 'task-message:append-failed':
        console.warn(
          `[wxcc] task ${taskRef} task-message:append-failed — reason=${event.data?.reason} ` +
            `detail=${JSON.stringify(event.data?.errorMessage)} (log-only, inbound message was dropped by WxCC)`,
        );
        return;
      case 'task:connect':
        console.log(`[wxcc] task ${taskRef} task:connect — routing to an agent`);
        return;
      case 'task:connected':
        console.log(`[wxcc] task ${taskRef} task:connected — agent joined`);
        return;
    }

    if (event.type !== 'task-message:appended') {
      console.log(`[wxcc] task ${taskRef} ${event.type} — no handler, ignoring`);
      return;
    }
    // `task-message:appended` arrives from two sources on this one route: the
    // Subscriptions API delivers the INBOUND echo (our own customer message,
    // already handled on the inbound path), the asset webhook delivers the
    // OUTBOUND agent/flow reply. Only the latter gets relayed back to the channel.
    //
    // Which one it is lives in `channelProperties.message.direction` (lowercase,
    // per MESSAGE). Do NOT use `data.direction`: that's the TASK's direction and is
    // INBOUND for agent replies on customer-created tasks too.
    const data = event.data;
    const m = data?.channelProperties?.message;
    if (!data || !m?.direction) {
      // No message envelope. Two very different causes, so tell them apart:
      //  - pre-GA payload (`messageDirection` / `channelParams`): the platform is
      //    still sending the beta shape, and every agent reply would be dropped.
      //    This is the silent-failure mode of the GA migration — make it loud.
      //  - an inbound success ack that simply carries no message metadata (the GA
      //    guide says channelProperties may be absent): nothing to relay, not an error.
      const legacy = data as { messageDirection?: unknown; channelParams?: unknown } | undefined;
      if (legacy?.messageDirection !== undefined || legacy?.channelParams !== undefined) {
        console.warn(
          `[wxcc] task ${taskRef} task-message:appended is in the pre-GA (legacy) shape ` +
            '(channelParams/messageDirection, no channelProperties.message.direction) — NOT relaying. ' +
            'This middleware speaks the GA BYOC contract; check that the org is on the enhanced BYOC release.',
        );
      } else {
        console.log(
          `[wxcc] task ${taskRef} task-message:appended — no channelProperties.message (ack without message metadata), nothing to relay`,
        );
      }
      return;
    }
    if (m.direction !== 'outbound') {
      console.log(
        `[wxcc] task ${taskRef} task-message:appended INBOUND ` +
          `(alias ${m.aliasId}) — echo of customer message, ack only`,
      );
      return;
    }

    const taskId = data.taskId;
    if (!taskId) return;

    const record = await store.findByTaskId(taskId);
    if (!record) {
      console.warn(
        `[wxcc] task ${taskId} task-message:appended OUTBOUND — no correlation for this task, dropping reply`,
      );
      return;
    }
    const adapter = getAdapter(record.channelId);
    if (!adapter) {
      console.warn(
        `[wxcc] task ${taskId} — no adapter registered for channel "${record.channelId}", dropping reply`,
      );
      return;
    }

    // Field-name mapping happens HERE, once: WxCC's wire shape uses `url`, core's
    // NormalizedAttachment uses `fileUrl` (see WxccOutboundAttachment's comment).
    // `url` is a short-lived signed URL per the spec — the adapter must fetch it
    // (via FileRelay.fetch) before delivering, not persist it.
    const attachments: NormalizedOutboundMessage['attachments'] = [];
    for (const a of m.attachments ?? []) {
      if (a.dropped) continue; // rejected by a scan; reported in securityComplianceInfo, not deliverable
      if (a.encrypted) {
        // The URL points at ciphertext. Relaying it would hand the customer a corrupt
        // file, so skip it loudly instead. Needs the Webex Decryption SDK to support.
        console.warn(
          `[wxcc] task ${taskId} outbound attachment "${a.fileName}" is encrypted — skipping ` +
            '(Webex Decryption SDK not implemented; disable attachment encryption in the org to relay files)',
        );
        continue;
      }
      attachments.push({
        fileName: a.fileName,
        // MIME is optional on the wire; the adapter still needs *a* type to upload with.
        mimeType: a.mimeType ?? 'application/octet-stream',
        fileUrl: a.url,
      });
    }

    const text = m.text ?? '';
    if (text.trim() === '' && attachments.length === 0) {
      console.warn(
        `[wxcc] task ${taskId} task-message:appended OUTBOUND had nothing deliverable ` +
          '(no text, and every attachment was dropped/encrypted) — not relaying',
      );
      return;
    }

    const outbound: NormalizedOutboundMessage = {
      text,
      attachments,
      // `timestampEpoch` (epoch ms, number). The sibling `timestamp` is an ISO string.
      timestamp: m.timestampEpoch ?? 0,
      senderType: data.senderType,
      senderId: data.senderId,
    };
    console.log(
      `[wxcc] task ${taskId} task-message:appended OUTBOUND from ${data.senderType ?? 'unknown'} ` +
        `— delivering to ${record.channelId} conv=${record.externalConversationId}`,
    );
    await adapter.sendOutboundMessage(record.externalConversationId, outbound);
  };
}
