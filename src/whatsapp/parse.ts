/**
 * Normalises Meta's webhook envelope into a flat list of things we care about.
 * The wire format nests four levels deep and mixes messages with delivery
 * statuses; everything downstream works off these two types instead.
 */

export interface InboundMessage {
  wamid: string;
  waId: string;
  phone: string;
  profileName?: string;
  timestamp: Date;
  type: 'text' | 'image' | 'document' | 'audio' | 'video' | 'interactive' | 'location' | 'other';
  text?: string;
  /**
   * The option id carried by a tapped button or list row.
   *
   * This is the id we set when we sent the message, so it identifies the answer
   * exactly — no language, spelling or interpretation is involved. A tap is the
   * one input the bot never has to work out the meaning of.
   */
  replyId?: string;
  media?: {
    id: string;
    mimeType: string;
    filename?: string;
    caption?: string;
    sha256?: string;
  };
  /**
   * A shared location pin. Staff send one to complete an attendance command.
   *
   * `name` and `address` are what tell a *current location* apart from a place
   * the sender chose. WhatsApp attaches them when the pin came from the
   * nearby-places list or from a point picked on the map; a plain "Send your
   * current location" carries coordinates and nothing else. It is the only
   * signal there is — the payload has no "this is really where they are" flag —
   * so it is kept rather than dropped. See `attendance-workflow.ts`.
   */
  location?: { latitude: number; longitude: number; name?: string; address?: string };
  /** Meta's own message type, e.g. `unsupported` for a live location. */
  rawType?: string;
  /** Present when the candidate replied to a specific earlier message. */
  contextWamid?: string;
  /**
   * Which of the agency's numbers this arrived on, as Meta identifies it.
   *
   * The business has more than one, and they do not run the same flow — see
   * `conversation/lines.ts`. It is read off the envelope rather than inferred,
   * because it is the only thing in the payload that says which number the
   * candidate actually wrote to.
   */
  phoneNumberId?: string;
  /**
   * The same number as people see it, digits only with the country code
   * (`919967926889`), from the envelope's `display_phone_number`. Lets a line
   * be named by its phone number before anyone has looked up its Meta id
   * (`whatsapp/redirect.ts`).
   */
  displayPhoneNumber?: string;
  /** Present only for a message received through Meta's Groups API. */
  groupId?: string;
}

export interface InboundStatus {
  wamid: string;
  waId: string;
  status: 'sent' | 'delivered' | 'read' | 'failed';
  timestamp: Date;
  errorTitle?: string;
  /** Meta's numeric error code on a failed status, e.g. 131049. */
  errorCode?: number;
}

/** Something staff sent from the WhatsApp Business app on the line's phone. */
export interface StaffEcho {
  wamid: string;
  /** Who it was sent to. */
  waId: string;
  timestamp: Date;
  phoneNumberId?: string;
}

export interface ParsedWebhook {
  messages: InboundMessage[];
  staffEchoes: StaffEcho[];
  statuses: InboundStatus[];
}

type AnyRecord = Record<string, any>;

/** Copies from the phone that say nothing to the candidate. */
const NOT_A_REPLY = new Set(['reaction', 'revoke', 'edit', 'unsupported', 'system']);

const MEDIA_TYPES = new Set(['image', 'document', 'audio', 'video', 'sticker']);

/** Meta's error code as a number; Meta sends a number, but a numeric string is accepted too. */
function errorCode(raw: unknown): number | undefined {
  if (typeof raw === 'number' && Number.isFinite(raw)) return raw;
  if (typeof raw === 'string' && /^\d+$/.test(raw)) return Number(raw);
  return undefined;
}

export function parseWebhook(body: unknown): ParsedWebhook {
  const out: ParsedWebhook = { messages: [], staffEchoes: [], statuses: [] };
  const payload = body as AnyRecord;

  if (payload?.object !== 'whatsapp_business_account') return out;

  for (const entry of payload.entry ?? []) {
    for (const change of entry.changes ?? []) {
      if (change.field === 'smb_message_echoes') {
        const phoneNumberId = change.value?.metadata?.phone_number_id;
        for (const echo of change.value?.message_echoes ?? []) {
          const waId = String(echo?.to ?? '').replace(/\D/g, '');
          const at = Number(echo?.timestamp);
          if (!waId || !at || echo.group_id || NOT_A_REPLY.has(echo.type)) continue;
          out.staffEchoes.push({
            wamid: String(echo.id),
            waId,
            timestamp: new Date(at * 1000),
            ...(phoneNumberId ? { phoneNumberId: String(phoneNumberId) } : {}),
          });
        }
        continue;
      }
      if (change.field !== 'messages') continue;
      const value = change.value as AnyRecord;

      // Present on every real delivery; absent only from a hand-rolled payload.
      // `sendingNumberFor` treats absence as the main number, so a missing one
      // costs nothing.
      const phoneNumberId = value.metadata?.phone_number_id
        ? String(value.metadata.phone_number_id)
        : undefined;
      const displayPhoneNumber =
        String(value.metadata?.display_phone_number ?? '').replace(/\D/g, '') || undefined;

      const contacts = new Map<string, { name?: string }>();
      for (const contact of value.contacts ?? []) {
        contacts.set(contact.wa_id, { name: contact.profile?.name });
      }

      for (const msg of value.messages ?? []) {
        const waId = String(msg.from);
        const parsed: InboundMessage = {
          wamid: String(msg.id),
          waId,
          phone: waId,
          profileName: contacts.get(waId)?.name,
          timestamp: new Date(Number(msg.timestamp) * 1000),
          type: 'other',
          contextWamid: msg.context?.id,
          phoneNumberId,
          displayPhoneNumber,
          groupId: msg.group_id ? String(msg.group_id) : undefined,
          rawType: msg.type ? String(msg.type) : undefined,
        };

        if (msg.type === 'text') {
          parsed.type = 'text';
          parsed.text = msg.text?.body ?? '';
        } else if (msg.type === 'interactive') {
          parsed.type = 'interactive';
          const reply = msg.interactive?.button_reply ?? msg.interactive?.list_reply;
          // The id is what the flow acts on; the title is kept for the transcript
          // so a human reading it sees what the candidate saw.
          parsed.replyId = reply?.id ? String(reply.id) : undefined;
          parsed.text = reply?.title ?? '';
        } else if (msg.type === 'button') {
          // A quick reply on a template. The payload is what we set when the
          // template was created; the text is what the candidate saw.
          parsed.type = 'interactive';
          parsed.replyId = msg.button?.payload ? String(msg.button.payload) : undefined;
          parsed.text = msg.button?.text ?? '';
        } else if (msg.type === 'location') {
          const latitude = Number(msg.location?.latitude);
          const longitude = Number(msg.location?.longitude);
          if (Number.isFinite(latitude) && Number.isFinite(longitude)) {
            const name = msg.location?.name ? String(msg.location.name) : undefined;
            const address = msg.location?.address ? String(msg.location.address) : undefined;
            parsed.type = 'location';
            parsed.location = {
              latitude,
              longitude,
              ...(name ? { name } : {}),
              ...(address ? { address } : {}),
            };
          }
        } else if (MEDIA_TYPES.has(msg.type)) {
          const media = msg[msg.type] as AnyRecord;
          parsed.type = msg.type === 'sticker' ? 'other' : msg.type;
          parsed.media = {
            id: String(media.id),
            mimeType: String(media.mime_type ?? 'application/octet-stream'),
            filename: media.filename,
            caption: media.caption,
            sha256: media.sha256,
          };
          parsed.text = media.caption ?? undefined;
        }

        out.messages.push(parsed);
      }

      for (const status of value.statuses ?? []) {
        out.statuses.push({
          wamid: String(status.id),
          waId: String(status.recipient_id),
          status: status.status,
          timestamp: new Date(Number(status.timestamp) * 1000),
          errorTitle: status.errors?.[0]?.title,
          errorCode: errorCode(status.errors?.[0]?.code),
        });
      }
    }
  }

  return out;
}
