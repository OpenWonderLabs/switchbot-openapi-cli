import type { LocalScanStatus } from './scan-session.js';
import { escapeHtml } from './utils.js';

const headings: Record<LocalScanStatus['state'], string> = {
  waiting_scan: 'Scan to sign in',
  waiting_app: 'Check your phone',
  awaiting_confirmation: 'Allow OpenAPI access?',
  connecting: 'Connecting…',
  connected: 'Sign-in complete',
  saved_unsynced: 'Credentials saved · Action required',
  verification_required: 'Credential state requires verification',
  expired: 'Code expired',
  cancelled: 'Sign-in cancelled',
  failed: 'Sign-in failed',
  changed: 'Account changed',
};

// Only the local page reads progress. The browser never receives the polling token or OAuth codes.
export function renderScanPage(
  status: LocalScanStatus, route: string, png: string, nonce: string,
  configPath?: string, verificationUrl?: string, displayOnly = false,
): string {
  const { state, profile, expiresAt } = status;
  const browserApproval = state === 'awaiting_confirmation' && status.approvalMethod === 'browser';
  const message = displayOnly && state === 'awaiting_confirmation'
    ? 'Return to your assistant to confirm saving credentials.' : browserApproval ? 'Browser sign-in received. Confirm here to save your credentials.' : status.message;
  const destination = configPath ? `Config file: <bdi>${escapeHtml(configPath)}</bdi>` : `Profile: <b>${escapeHtml(profile!)}</b>`;
  const active = state === 'waiting_scan' || state === 'waiting_app' || state === 'awaiting_confirmation';
  const watching = active || state === 'connecting';
  return `<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1"><title>SwitchBot · Private sign-in</title>
<style nonce="${nonce}">
*{box-sizing:border-box}body{margin:0;min-height:100vh;display:grid;place-items:center;padding:20px;background:#f4f6fa;color:#172236;font:16px/1.5 system-ui,sans-serif}
main{width:min(100%,430px);padding:30px clamp(18px,5vw,36px);text-align:center;background:white;border:1px solid #e1e6ed;border-radius:22px;box-shadow:0 14px 48px #1722360c}
header,footer{font-size:14px;color:#526176}strong{color:#ce1d32;font-size:19px;letter-spacing:-.6px}h1{font-size:26px;line-height:1.2;margin:24px 0 12px}p{margin:10px 0;overflow-wrap:anywhere}
img{display:block;width:min(100%,260px);height:auto;margin:18px auto 10px;border:1px solid #dbe1ea;border-radius:14px}
small{display:block;color:#526176;font-variant-numeric:tabular-nums;margin:12px 0}footer{border-top:1px solid #e1e6ed;margin-top:20px;padding-top:14px;overflow-wrap:anywhere}
button,a{display:block;text-decoration:none;font:inherit;font-weight:600;width:100%;cursor:pointer;border:0;border-radius:10px;padding:12px;background:#ce1d32;color:white;margin-top:10px}button:hover,a:hover{background:#aa1224}button.secondary{color:#344459;background:#eef2f7}button.secondary:hover{background:#dce5ef}
</style></head><body><main>
<header><strong>SwitchBot</strong> · Private sign-in</header>
<h1>${headings[state]}</h1><p role="status">${escapeHtml(message)}</p>
<section>
${state === 'waiting_scan' ? `<img src="${png}" alt="SwitchBot sign-in QR code" width="300" height="300">
${verificationUrl ? `<a id="browser-login" href="${escapeHtml(verificationUrl)}" target="_blank" rel="noopener noreferrer" referrerpolicy="no-referrer">Sign in on the SwitchBot website</a>
<small>Opens a new tab. ${displayOnly ? 'Return to your assistant' : 'Return here'} to confirm. Never share the QR code, sign-in link or page address.</small>`
    : '<small>Browser sign-in is unavailable. Scan the QR code instead. Never share this code or the page address.</small>'}` : ''}
${!displayOnly && state === 'awaiting_confirmation' ? `<p>Only continue if you ${browserApproval ? 'signed in on the SwitchBot website' : 'scanned this code'} yourself. This will replace any credentials at the destination below.</p>` : ''}
<p>${destination}</p>
${active ? `<small id="expiry">Expires at ${expiresAt}</small>` : ''}
${!displayOnly && state === 'awaiting_confirmation' ? `<form action="${route}/confirm" method="post"><button>Authorize SwitchBot OpenAPI access</button></form>` : ''}
${!displayOnly && active ? `<form action="${route}/cancel" method="post"><button class="secondary">Cancel</button></form>` : ''}
${state === 'connected' ? '<p>Return to your terminal or assistant. You can close this page.</p>' : ''}
</section>
<footer>Service: SwitchBot</footer>
</main>${watching ? `<noscript><meta http-equiv="refresh" content="2"></noscript>
<script nonce="${nonce}">
const expiry = document.getElementById('expiry');
const title = document.querySelector('h1');
const detail = document.querySelector('[role=status]');
const section = document.querySelector('section');
let submitted = false;
document.addEventListener('submit', event => {
  if (submitted) { event.preventDefault(); return; }
  submitted = true;
  section.hidden = true;
  title.textContent = event.target.action.endsWith('/confirm') ? 'Verifying access…' : 'Cancelling…';
  detail.textContent = 'Wait for the result before closing this page.';
});
async function update() {
  if (submitted) return;
  if (expiry) {
    const seconds = Math.ceil((${Date.parse(expiresAt)} - Date.now()) / 1000);
    if (seconds <= 0) {
      section.remove(); title.textContent = 'Code expired'; detail.textContent = 'Start a new login to get a fresh code.'; return;
    }
    expiry.textContent = 'Expires in ' + Math.floor(seconds / 60) + ':' + String(seconds % 60).padStart(2, '0');
  }
  try {
    const response = await fetch('${route}/status', {cache:'no-store'});
    const progress = await response.json();
    if (submitted) return;
    if (progress.state !== '${state}' || (progress.linkUnavailable && document.getElementById('browser-login'))) {
      location.replace('${route}'); return;
    }
    setTimeout(update, 1000);
  } catch {
    if (submitted) return;
    section.remove(); title.textContent = 'Session ended'; detail.textContent = 'Check your terminal or assistant for the result.';
  }
}
void update();
</script>` : ''}</body></html>`;
}
