import emailSmtpProvider from "./email.smtp.provider.js";
import whatsappChatflowProvider from "./whatsapp.chatflow.provider.js";
import inappInboxProvider from "./inapp.inbox.provider.js";
import { ALERT_CHANNEL } from "../../constants/stock.enums.js";

/*
  Which provider carries each channel.

  The engine only ever says "send this WhatsApp message"; this file decides
  who does it. Switching WhatsApp from chatflow to Meta Cloud API or a BSP
  (Gupshup, Interakt, AiSensy …) is: add `whatsapp.<name>.provider.js` with
  the same shape, register it below, set ALERT_WHATSAPP_PROVIDER=<name>.
  Rules, templates and the log are untouched. Every WhatsApp provider reads
  the same WHATSAPP_API_URL / WHATSAPP_API_KEY / WHATSAPP_FROM through
  whatsapp.config.js, so switching never renames .env keys.

  A provider exposes:
    name                          stored on each log row
    status()                      { configured, detail } — no network
    health()          optional    live check for the Channels tab
    send(message)                 → { providerMessageId, status, … }
                                  throws; err.permanent = don't retry
    fetchStatus(id)   optional    → { status, deliveredAt, readAt, error }
    listGroups()      optional    WhatsApp groups for the group picker
*/
const REGISTRY = {
  [ALERT_CHANNEL.EMAIL]: { smtp: emailSmtpProvider },
  [ALERT_CHANNEL.WHATSAPP]: { chatflow: whatsappChatflowProvider },
  [ALERT_CHANNEL.IN_APP]: { inbox: inappInboxProvider },
};

const DEFAULTS = {
  [ALERT_CHANNEL.EMAIL]: "smtp",
  [ALERT_CHANNEL.WHATSAPP]: "chatflow",
  [ALERT_CHANNEL.IN_APP]: "inbox",
};

const configuredName = (channel) =>
  (process.env[`ALERT_${channel}_PROVIDER`] || "").trim().toLowerCase() || DEFAULTS[channel];

/*
  A name in ALERT_<CHANNEL>_PROVIDER that isn't registered must only break
  that channel. It used to throw, which took down the whole Channels tab and
  any rule step that also sent an email. Now it is a stand-in provider under
  the typed name: shown as "not connected" on its own row, and every send
  fails permanently with the reason — other channels carry on.
*/
const unknownProvider = (channel, name, known) => {
  const detail = `"${name}" is not a known ${channel} provider (known: ${known.join(", ")}). Fix ALERT_${channel}_PROVIDER in .env and restart.`;
  const fail = () => {
    throw Object.assign(new Error(detail), { permanent: true });
  };
  return {
    name,
    unknown: true,
    status: () => ({ configured: false, connected: false, detail }),
    send: async () => fail(),
    listGroups: async () => fail(),
  };
};

/** The provider for a channel, or null when that channel has none. */
export const getAlertProvider = (channel) => {
  const byName = REGISTRY[channel];
  if (!byName) return null;
  const name = configuredName(channel);
  return byName[name] || unknownProvider(channel, name, Object.keys(byName));
};
