/*
  WhatsApp gateway settings — shared by every WhatsApp provider, so the
  names don't change when ALERT_WHATSAPP_PROVIDER switches (chatflow,
  chatwave, …). Only one provider is active at a time.

  .env:
    ALERT_WHATSAPP_PROVIDER  which provider file sends (default: chatflow)
    WHATSAPP_API_URL         gateway base URL, e.g. http://localhost:5200
    WHATSAPP_API_KEY         the gateway's API key
    WHATSAPP_FROM            optional; our number (digits). Empty = the key's default

  The old CHATFLOW_URL / CHATFLOW_API_KEY / CHATFLOW_FROM are still read as a
  fallback, so a server whose .env was not updated keeps sending.
*/
const read = (name, legacy) => (process.env[name] || process.env[legacy] || "").trim();

export const whatsappApiUrl = () => read("WHATSAPP_API_URL", "CHATFLOW_URL").replace(/\/+$/, "");
export const whatsappApiKey = () => read("WHATSAPP_API_KEY", "CHATFLOW_API_KEY");

// Gateways match the number exactly, country code included — a bare
// 10-digit Indian number in .env gets its 91 here.
export const whatsappFrom = () => {
  const d = read("WHATSAPP_FROM", "CHATFLOW_FROM").replace(/\D/g, "");
  return d.length === 10 ? `91${d}` : d;
};

export const isWhatsappConfigured = () => Boolean(whatsappApiUrl() && whatsappApiKey());

export const WHATSAPP_NOT_CONFIGURED = "WhatsApp is not configured — set WHATSAPP_API_URL and WHATSAPP_API_KEY in .env";
