import { describe, it, expect } from 'vitest';
import { CHANNEL_WEBHOOK_PATHS, WXCC_WEBHOOK_PATH, describeWebhooks } from '../src/webhook-paths';

describe('describeWebhooks (boot log lines)', () => {
  it('lists each enabled channel plus the WxCC outbound webhook, with full URLs when PUBLIC_BASE_URL is set', () => {
    const lines = describeWebhooks(['webex-messaging', 'teams'], 'https://svc.example.run.app');
    expect(lines).toHaveLength(3);
    expect(lines[0]).toContain('webex-messaging');
    expect(lines[0]).toContain('POST https://svc.example.run.app/webhooks/webex-messaging');
    expect(lines[1]).toContain('POST https://svc.example.run.app/webhooks/teams');
    expect(lines[2]).toContain('wxcc');
    expect(lines[2]).toContain('POST https://svc.example.run.app/webhooks/wxcc');
  });

  it('lists ONLY the enabled channels (a disabled channel has no webhook to register)', () => {
    const lines = describeWebhooks(['teams'], 'https://svc.example.run.app');
    expect(lines.join('\n')).not.toContain('webex-messaging');
    expect(lines.join('\n')).toContain('/webhooks/teams');
    expect(lines.join('\n')).toContain(WXCC_WEBHOOK_PATH);
  });

  it('falls back to bare paths when PUBLIC_BASE_URL is unset or blank', () => {
    expect(describeWebhooks(['teams'], '')[0]).toContain('POST /webhooks/teams');
    expect(describeWebhooks(['teams'], undefined)[0]).toContain('POST /webhooks/teams');
  });

  it('tolerates a trailing slash on PUBLIC_BASE_URL (no double slash)', () => {
    expect(describeWebhooks(['teams'], 'https://svc.example.run.app/')[0]).toContain(
      'POST https://svc.example.run.app/webhooks/teams',
    );
  });

  it('exposes one path per shipped channel (the Record is exhaustive over ChannelSlug at compile time)', () => {
    expect(CHANNEL_WEBHOOK_PATHS).toEqual({
      'webex-messaging': '/webhooks/webex-messaging',
      teams: '/webhooks/teams',
      telegram: '/webhooks/telegram',
    });
  });
});
