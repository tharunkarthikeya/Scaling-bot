/**
 * The CRM's staff call report, as a PDF on one administrator's WhatsApp.
 *
 * The CRM works out the figures, draws the page and decides who it is for
 * (Yoosuf). This end looks up that person's number, uploads the PDF to
 * WhatsApp and sends it in an approved template, because an administrator
 * never messages this number and so has no open 24-hour window.
 *
 * Like the other staff notices (`notify.ts`) it never throws: the answer says
 * whether the report went and, if not, why. The CRM keeps the report and
 * decides about trying again.
 */
import { config } from '../config.js';
import { fetchStaffContact } from '../crm/client.js';
import { rememberStaffContact } from '../db/models.js';
import { logger } from '../logger.js';
import { sendCallReportTemplate } from '../whatsapp/client.js';
import { parameter, staffPhoneToE164, type StaffNotifyOutcome } from './notify.js';

export interface CallReportFacts {
  /** Internal CRM id of the one person it is for. */
  recipient_id: string;
  /** "15 Dec 2026", or "10 Dec 2026 to 16 Dec 2026". */
  period: string;
  calls: string;
  picked: string;
  missed: string;
  talked_later: string;
  talk_time: string;
  filename: string;
  pdf: Buffer;
}

/**
 * The template's body parameters. This array is the contract with Meta.
 *
 * `staff_call_report` (UTILITY, English) is a DOCUMENT header and then exactly
 * this body, seven values:
 *
 *     Hello {{1}},
 *
 *     Here is the staff call report for {{2}}.
 *
 *     Total calls: {{3}}
 *     Picked: {{4}}
 *     Missed: {{5}}
 *     Talked later: {{6}}
 *     Talk time: {{7}}
 *
 *     The attached PDF has every staff member on one page.
 */
export function callReportParameters(name: string | null | undefined, facts: CallReportFacts): string[] {
  return [
    parameter(name, 'Admin'),
    parameter(facts.period),
    parameter(facts.calls),
    parameter(facts.picked),
    parameter(facts.missed),
    parameter(facts.talked_later),
    parameter(facts.talk_time),
  ];
}

export async function sendCallReport(facts: CallReportFacts): Promise<StaffNotifyOutcome> {
  if (!config.WHATSAPP_CALL_REPORT_TEMPLATE) {
    return { sent: false, reason: 'call_report_template_not_configured' };
  }

  const person = await fetchStaffContact(facts.recipient_id);
  if (!person) return { sent: false, reason: 'staff_not_found' };
  if (person.active === false) return { sent: false, reason: 'staff_inactive' };
  const to = staffPhoneToE164(person.phone);
  if (!to) return { sent: false, reason: 'staff_has_no_usable_phone' };

  // Before the send, so a reply to the report is never taken for a new candidate.
  try {
    await rememberStaffContact({
      staffId: person.id,
      waId: to,
      name: person.name,
      role: person.role,
      active: person.active,
    });
  } catch (err) {
    logger.warn({ err, staffId: person.id }, 'could not remember staff contact for inbound suppression');
  }

  try {
    const result = await sendCallReportTemplate(to, callReportParameters(person.name, facts), {
      data: facts.pdf,
      filename: facts.filename,
    });
    logger.info(
      { staffId: person.id, period: facts.period, shadowed: result.shadowed },
      'sent the staff call report',
    );
    return { sent: true, wamid: result.wamid, shadowed: result.shadowed };
  } catch (err) {
    logger.warn({ err, staffId: person.id, period: facts.period }, 'could not send the staff call report');
    return { sent: false, reason: 'send_failed' };
  }
}
