import { parseAutoSaleRtWorkbook, processAutoSalePrices } from "@/lib/auto-sale-report";

export const AUTO_SALE_GMAIL_DEFAULT_QUERY = 'newer_than:7d has:attachment filename:xlsx {subject:Pricing subject:RT subject:ราคา} -subject:"Delay 7 Days"';

function requiredEnv(name: string) {
  const value = process.env[name];
  if (!value) throw new Error(`Missing environment variable: ${name}`);
  return value;
}

async function accessToken() {
  const refreshToken = process.env.AUTO_SALE_GMAIL_REFRESH_TOKEN || requiredEnv("GMAIL_REFRESH_TOKEN");
  const response = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ client_id: requiredEnv("GMAIL_CLIENT_ID"), client_secret: requiredEnv("GMAIL_CLIENT_SECRET"), refresh_token: refreshToken, grant_type: "refresh_token" }),
    cache: "no-store",
    signal: AbortSignal.timeout(10_000)
  });
  const data = await response.json() as { access_token?: string; error?: string };
  if (!response.ok) throw new Error(`gmail_token_${data.error || response.status}`);
  if (!data.access_token) throw new Error("Gmail token response missing access_token");
  return data.access_token;
}

async function gmail<T>(path: string, token: string, init: RequestInit = {}) {
  const user = process.env.GMAIL_USER_EMAIL || "me";
  const response = await fetch(`https://gmail.googleapis.com/gmail/v1/users/${encodeURIComponent(user)}${path}`, {
    ...init,
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json", ...(init.headers || {}) },
    cache: "no-store",
    signal: AbortSignal.timeout(15_000)
  });
  if (!response.ok) throw new Error(`Gmail API failed: ${response.status}`);
  return response.status === 204 ? undefined as T : await response.json() as T;
}

function header(message: any, name: string) {
  return String(message.payload?.headers?.find((item: any) => String(item.name).toLowerCase() === name.toLowerCase())?.value || "");
}

function parts(input: any[] = [], output: any[] = []) {
  for (const part of input) {
    if (part.filename && (part.body?.attachmentId || part.body?.data)) output.push(part);
    if (part.parts) parts(part.parts, output);
  }
  return output;
}

function decode(data: string) {
  const value = data.replace(/-/g, "+").replace(/_/g, "/");
  return Buffer.from(value + "=".repeat((4 - value.length % 4) % 4), "base64");
}

export async function processLatestAutoSaleGmail() {
  const token = await accessToken();
  const query = process.env.AUTO_SALE_REPORT_GMAIL_QUERY || AUTO_SALE_GMAIL_DEFAULT_QUERY;
  const list = await gmail<{ messages?: Array<{ id: string }> }>(`/messages?q=${encodeURIComponent(query)}&maxResults=20`, token);
  for (const summary of list.messages || []) {
    const message = await gmail<any>(`/messages/${encodeURIComponent(summary.id)}?format=full`, token);
    const sender = header(message, "From").toLowerCase();
    const subject = header(message, "Subject");
    const allowedSender = String(process.env.REALTIME_BOOKING_V2_GMAIL_SENDER_WHITELIST || process.env.REALTIME_BOOKING_GMAIL_SENDER_DOMAIN || "sirinada.p@tgh.co.th").toLowerCase().split(/[|,\n]/).some((value) => value.trim() && sender.includes(value.trim()));
    if (!allowedSender || !/(pricing|rt|ราคา)/i.test(subject)) continue;
    const receivedMs = Number(message.internalDate || Date.now());
    for (const part of parts(message.payload?.parts || [])) {
      if (!/\.(xlsx|xls)$/i.test(String(part.filename || ""))) continue;
      const payload = part.body?.data ? { data: part.body.data } : await gmail<{ data?: string }>(`/messages/${encodeURIComponent(message.id)}/attachments/${encodeURIComponent(part.body.attachmentId)}`, token);
      const downloadedMs = Date.now();
      const rows = parseAutoSaleRtWorkbook(decode(String(payload.data || "")));
      const parsedMs = Date.now();
      const outcome = await processAutoSalePrices({ rows, messageId: message.id, attachment: part.filename, emailReceivedMs: receivedMs, fileDownloadedMs: downloadedMs, parsedMs });
      return { ok: true, messageId: message.id, filename: part.filename, rowCount: rows.length, outcome };
    }
  }
  return { ok: true, skipped: "no_matching_rt_attachment" };
}

export async function startAutoSaleGmailWatch() {
  const token = await accessToken();
  const topicName = requiredEnv("AUTO_SALE_PUBSUB_TOPIC");
  return gmail<{ historyId: string; expiration: string }>("/watch", token, { method: "POST", body: JSON.stringify({ topicName, labelIds: ["INBOX"] }) });
}
