/**
 * PocketCursor Agent Bus Gmail Doorbell ($0 Google Apps Script Web App).
 *
 * Setup:
 * 1. Create a standalone Apps Script project (or deploy via gas-bridge).
 * 2. In Project Settings -> Script Properties, add:
 *    - BUS_WAKE_WEBHOOK_SECRET = <strong random secret matching Cloudflare Worker secret>
 * 3. Deploy -> New deployment -> Web app -> Execute as: Me -> Who has access: Anyone.
 * 4. Save the Web App URL as Cloudflare Worker secret BUS_WAKE_WEBHOOK_URL.
 *
 * Security: Never include code, tokens, or secrets in wake emails—only the non-secret
 * trigger tag, thread ID, task ID, and hop count.
 */
function doPost(e) {
  var expected = PropertiesService.getScriptProperties().getProperty("BUS_WAKE_WEBHOOK_SECRET");
  var payload = JSON.parse((e && e.postData && e.postData.contents) || "{}");

  // Apps Script Web Apps do not expose custom request headers to doPost; verify shared secret
  // via query param `secret` or JSON body `secret` if configured.
  var provided = (e && e.parameter && e.parameter.secret) || payload.secret || "";
  if (expected && provided !== expected) {
    return ContentService.createTextOutput(JSON.stringify({ ok: false, error: "unauthorized" }))
      .setMimeType(ContentService.MimeType.JSON);
  }

  var toRole = String(payload.to || "unknown").replace(/[^a-z0-9_-]/gi, "");
  var threadId = String(payload.threadId || "unknown");
  var taskId = String(payload.taskId || "none");
  var hop = Number(payload.hop || 1);
  var triggerTag = String(payload.triggerTag || ("[PC-BUS] to:" + toRole));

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

  GmailApp.sendEmail(Session.getActiveUser().getEmail(), subject, body);

  return ContentService.createTextOutput(JSON.stringify({ ok: true, subject: subject }))
    .setMimeType(ContentService.MimeType.JSON);
}
