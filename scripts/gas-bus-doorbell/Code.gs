/**
 * PocketCursor Agent Bus Gmail Doorbell ($0 Google Apps Script Web App).
 *
 * One-time setup in script.google.com:
 * 1. Click Run -> authorize() once to grant email send permission.
 * 2. Project Settings -> Script Properties -> add:
 *    - BUS_WAKE_WEBHOOK_SECRET = <strong random secret matching Cloudflare Worker secret>
 * 3. Deploy -> New deployment -> Web app -> Execute as: Me -> Who has access: Anyone.
 * 4. Save the Web App URL and secret as Cloudflare Worker secrets:
 *    - BUS_WAKE_WEBHOOK_URL
 *    - BUS_WAKE_WEBHOOK_SECRET
 *
 * Security: Never include code, tokens, or secrets in wake emails—only the non-secret
 * trigger tag, thread ID, task ID, and hop count.
 */

function authorize() {
  var email = Session.getEffectiveUser().getEmail() || Session.getActiveUser().getEmail();
  var quota = MailApp.getRemainingDailyQuota();
  Logger.log(
    "Authorized PocketCursor Bus Doorbell for " +
      email +
      " (daily email quota remaining: " +
      quota +
      ")",
  );
  return { ok: true, email: email, remainingDailyQuota: quota };
}

function doGet() {
  var configured = Boolean(
    PropertiesService.getScriptProperties().getProperty("BUS_WAKE_WEBHOOK_SECRET"),
  );
  return ContentService.createTextOutput(
    JSON.stringify({
      ok: true,
      service: "pocketcursor-bus-doorbell",
      secretConfigured: configured,
    }),
  ).setMimeType(ContentService.MimeType.JSON);
}

function doPost(e) {
  var expected = PropertiesService.getScriptProperties().getProperty("BUS_WAKE_WEBHOOK_SECRET");
  if (!expected) {
    return ContentService.createTextOutput(
      JSON.stringify({ ok: false, error: "webhook_secret_not_configured" }),
    ).setMimeType(ContentService.MimeType.JSON);
  }

  var payload = {};
  try {
    payload = JSON.parse((e && e.postData && e.postData.contents) || "{}");
  } catch (err) {
    return ContentService.createTextOutput(
      JSON.stringify({ ok: false, error: "invalid_json" }),
    ).setMimeType(ContentService.MimeType.JSON);
  }

  // Apps Script Web Apps do not expose custom request headers to doPost; verify shared secret
  // via query param `secret` or JSON body `secret`.
  var provided = (e && e.parameter && e.parameter.secret) || payload.secret || "";
  if (provided !== expected) {
    return ContentService.createTextOutput(
      JSON.stringify({ ok: false, error: "unauthorized" }),
    ).setMimeType(ContentService.MimeType.JSON);
  }

  var toRole = String(payload.to || "unknown").replace(/[^a-z0-9_-]/gi, "");
  var threadId = String(payload.threadId || "unknown").replace(/[^a-z0-9_-]/gi, "");
  var taskId = String(payload.taskId || "none").replace(/[^a-z0-9_-]/gi, "");
  var hop = Number(payload.hop || 1);
  if (!isFinite(hop) || hop < 1) {
    hop = 1;
  }
  var triggerTag = String(payload.triggerTag || ("[PC-BUS] to:" + toRole)).replace(/[\r\n]/g, " ");

  var subject = triggerTag + " thread:" + threadId + " hop:" + hop;
  var body = [
    "PocketCursor Agent Bus wake ping (no secrets included).",
    "Target role: " + toRole,
    "Thread ID: " + threadId,
    "Task ID: " + taskId,
    "Hop: " + hop,
    "",
    "Open PocketCursor MCP and call agent_claim_task / agent_read_thread for this thread.",
  ].join("\n");

  var recipient = Session.getEffectiveUser().getEmail() || Session.getActiveUser().getEmail();
  if (!recipient) {
    return ContentService.createTextOutput(
      JSON.stringify({ ok: false, error: "owner_email_unavailable" }),
    ).setMimeType(ContentService.MimeType.JSON);
  }

  try {
    MailApp.sendEmail(recipient, subject, body);
  } catch (sendErr) {
    return ContentService.createTextOutput(
      JSON.stringify({ ok: false, error: "mail_send_failed" }),
    ).setMimeType(ContentService.MimeType.JSON);
  }

  return ContentService.createTextOutput(
    JSON.stringify({ ok: true, subject: subject }),
  ).setMimeType(ContentService.MimeType.JSON);
}
