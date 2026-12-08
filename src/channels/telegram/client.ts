// Telegram Bot API client.
//
// Thin wrapper over https://api.telegram.org/bot<TOKEN>/METHOD for the one call this
// text-only channel needs: sendMessage.
//
// TELEGRAM-SPECIFIC: auth is the bot token IN THE URL PATH (no Authorization header),
// so any code that logs or throws a request URL would leak it. Error messages here are
// built from the METHOD NAME and Telegram's own `description`, never the URL.

const TELEGRAM_API_BASE = 'https://api.telegram.org';

/** Telegram's hard cap for sendMessage `text`, counted AFTER entities parsing. */
export const TELEGRAM_MAX_TEXT_LENGTH = 4096;

// Telegram throttles at ~1 message/second per chat; a burst can draw HTTP 429 with
// `parameters.retry_after` (seconds). Honor it a couple of times, but never sleep
// longer than the cap: this runs in fire-and-forget processing, yet an agent reply
// shouldn't hang for minutes on a pathological retry_after.
const RATE_LIMIT_MAX_RETRIES = 2;
const RATE_LIMIT_DEFAULT_WAIT_S = 1;
const RATE_LIMIT_MAX_WAIT_S = 30;

/** Telegram's error envelope: `{ok:false, error_code, description, parameters?}`. */
interface TelegramErrorBody {
  ok?: boolean;
  error_code?: number;
  description?: string;
  parameters?: { retry_after?: number; migrate_to_chat_id?: number };
}

export interface TelegramClientOptions {
  /** Injectable delay, so tests exercise the 429 retry loop without real waiting. */
  sleep?: (ms: number) => Promise<void>;
}

/** Thrown for any non-ok Bot API response; carries the status so callers can branch. */
export class TelegramApiError extends Error {
  constructor(
    readonly method: string,
    readonly status: number,
    readonly description: string,
  ) {
    super(`Telegram API ${method} failed: ${status} ${description}`);
    this.name = 'TelegramApiError';
  }
}

export class TelegramClient {
  private readonly sleep: (ms: number) => Promise<void>;

  constructor(
    private readonly botToken: string,
    options: TelegramClientOptions = {},
  ) {
    this.sleep = options.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  }

  /**
   * Send one plain-text message. `text` must already be within the 4096-character
   * limit — splitting is the adapter's job (see splitTelegramText), since a long reply
   * becomes several sends.
   *
   * Deliberately sends NO `parse_mode`: agent text is arbitrary, and a single
   * unescaped character under MarkdownV2/HTML fails the whole send with a 400. Link
   * previews are turned off so an agent pasting a URL doesn't expand into a card.
   */
  async sendMessage(chatId: string, text: string): Promise<void> {
    await this.call('sendMessage', {
      chat_id: chatId,
      text,
      link_preview_options: { is_disabled: true },
    });
  }

  private async call(method: string, payload: Record<string, unknown>): Promise<void> {
    for (let attempt = 0; ; attempt++) {
      const res = await fetch(`${TELEGRAM_API_BASE}/bot${this.botToken}/${method}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      if (res.ok) return;

      const body = (await res.json().catch(() => ({}))) as TelegramErrorBody;
      if (res.status === 429 && attempt < RATE_LIMIT_MAX_RETRIES) {
        const waitS = Math.min(body.parameters?.retry_after ?? RATE_LIMIT_DEFAULT_WAIT_S, RATE_LIMIT_MAX_WAIT_S);
        await this.sleep(waitS * 1000);
        continue;
      }
      // 403 here usually means the customer blocked the bot: not retryable, and the
      // description says so ("bot was blocked by the user"). Surfacing it is enough.
      throw new TelegramApiError(method, res.status, body.description ?? res.statusText);
    }
  }
}

/**
 * Split `text` into chunks of at most `limit` UTF-16 code units, preferring to break
 * at a paragraph, then line, then space boundary so replies stay readable.
 *
 * Telegram counts length after entities parsing; with no parse_mode that is just the
 * string length, and JS `.length` is already UTF-16 units. A hard split never lands
 * inside a surrogate pair (it would corrupt an emoji into two invalid halves).
 * Chunks are trimmed of the separator they were split on; blank chunks are dropped
 * because sendMessage rejects empty text.
 */
export function splitTelegramText(text: string, limit = TELEGRAM_MAX_TEXT_LENGTH): string[] {
  const chunks: string[] = [];
  let rest = text;

  while (rest.length > limit) {
    const window = rest.slice(0, limit);
    // Break at the last separator in the back half of the window; a break too early
    // would make needlessly many tiny messages.
    const floor = Math.floor(limit / 2);
    // Strongest separator first: a paragraph break beats a later space.
    let cut = limit; // no usable separator: hard split
    for (const sep of ['\n\n', '\n', ' ']) {
      const at = window.lastIndexOf(sep);
      if (at >= floor) {
        cut = at;
        break;
      }
    }

    // Don't cut between a high and low surrogate.
    if (cut === limit && isHighSurrogate(rest.charCodeAt(cut - 1))) cut -= 1;

    chunks.push(rest.slice(0, cut));
    rest = rest.slice(cut).replace(/^[ \t]*\n?[ \t]*/, '');
  }
  chunks.push(rest);

  return chunks.map((c) => c.trim()).filter((c) => c.length > 0);
}

function isHighSurrogate(code: number): boolean {
  return code >= 0xd800 && code <= 0xdbff;
}
