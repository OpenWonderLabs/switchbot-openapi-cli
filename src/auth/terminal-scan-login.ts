import { createInterface } from 'node:readline';
import QRCode from 'qrcode';
import { OAUTH_CALLBACK_PORT } from './constants.js';
import { attachScanOAuth } from './scan-oauth.js';
import { qrLoginHint } from './login-launcher.js';
import { createScanSession, type LocalScanLogin, type LocalScanStatus, type ScanLoginOptions, type ScanSession } from './scan-session.js';

const ENTER_SCREEN = '\x1b[?1049h';
const CLEAR_SCREEN = '\x1b[2J\x1b[H';
const LEAVE_SCREEN = '\x1b[0m\x1b[?1049l';
const QUIET_ZONE = 4;

function countdown(deadline: number): string {
  const seconds = Math.max(0, Math.ceil((deadline - Date.now()) / 1000));
  const minutes = String(Math.floor(seconds / 60)).padStart(2, '0');
  return `Expires in ${minutes}:${String(seconds % 60).padStart(2, '0')}`;
}

function loginLink(url: string): string {
  // Identical OSC 8 target and visible text: copying also works without hyperlink support.
  return `\x1b[4m\x1b]8;;${url}\x1b\\${url}\x1b]8;;\x1b\\\x1b[0m`;
}

function terminalQr(content: string, extraRows: number) {
  const { columns, rows } = process.stderr;
  const fits = (width: number) => (!columns || columns > width) && (!rows || rows >= Math.ceil(width / 2) + extraRows);
  let { modules } = QRCode.create(content);
  // Prefer the normal error correction level, but allow a smaller standard symbol
  // if wrapping the complete URL would otherwise scroll the QR off screen.
  if (!fits(modules.size + 2 * QUIET_ZONE)) modules = QRCode.create(content, { errorCorrectionLevel: 'L' }).modules;
  const width = modules.size + 2 * QUIET_ZONE;
  const height = Math.ceil(width / 2);
  if (!fits(width)) {
    throw new Error(`The terminal is too small for this QR code. Resize to at least ${width + 1} columns by ${height + extraRows} rows. ${qrLoginHint('browser')}`);
  }
  const dark = (row: number, col: number) =>
    row >= 0 && row < modules.size && col >= 0 && col < modules.size && modules.get(row, col) !== 0;
  const cells = [' ', '▄', '▀', '█'];
  let text = '';
  for (let row = -QUIET_ZONE; row < modules.size + QUIET_ZONE; row += 2) {
    text += '\x1b[30;47m';
    for (let col = -QUIET_ZONE; col < modules.size + QUIET_ZONE; col++) {
      text += cells[(dark(row, col) ? 2 : 0) + (dark(row + 1, col) ? 1 : 0)];
    }
    text += '\x1b[0m\n';
  }
  return { text, height };
}

export interface TerminalLoginTarget extends ScanLoginOptions {
  replacing: boolean;
}

type ProfileSelector = (name: string) => Promise<TerminalLoginTarget>;
export type TerminalProfileChoice = 'config' | 'profile' | 'confirm' | ProfileSelector;
const CHOICE_MS = 10_000;
const TIMED_OUT = Symbol('timed out');
const PROFILE_PREFIX = 'profile ';

async function askForConsent(
  scan: ScanSession, { profile, replacing, configPath, credentialNotice }: TerminalLoginTarget, deadline: number, canChoose = false,
): Promise<string | typeof TIMED_OUT | undefined> {
  const prompt = createInterface({ input: process.stdin, output: process.stderr, terminal: true });
  prompt.on('SIGINT', scan.close);
  prompt.once('close', scan.close);
  const until = Date.now() + CHOICE_MS;
  let timed = (replacing || canChoose) && until < deadline;
  const status = () => {
    if (!timed) return countdown(deadline);
    const seconds = Math.max(0, Math.ceil((until - Date.now()) / 1000));
    return replacing ? `Cancelling in ${seconds}s` : `Selecting ${profile} in ${seconds}s`;
  };
  const question = replacing
    ? 'Replace existing credentials and authorize OpenAPI? [Y/n] (Enter = YES): '
    : canChoose
      ? 'Press Enter to authorize OpenAPI access, or type a profile name: '
      : 'Press Enter to authorize OpenAPI access: ';
  const destination = configPath ? 'File (--config)' : `Profile: ${profile}`;
  process.stderr.write(`${CLEAR_SCREEN}${status()}  ·  Ctrl+C to cancel\nSign-in confirmed.\n${destination}\n`);
  if (credentialNotice) process.stderr.write(`${credentialNotice}\n`);
  if (replacing && canChoose) {
    process.stderr.write(`To choose another profile, type "${PROFILE_PREFIX}<name>" (e.g. "${PROFILE_PREFIX}work").\n`);
  }
  const ticker = setInterval(() => {
    process.stderr.write(`\x1b7\x1b[H\x1b[2K${status()}  ·  Ctrl+C to cancel\x1b8`);
  }, 1_000);
  let timeout: NodeJS.Timeout | undefined;
  try {
    const answer = new Promise<string | typeof TIMED_OUT>((resolve) => {
      prompt.question(question, value => {
        // Only a bare Enter accepts the default. Validate typed names exactly as supplied.
        resolve(replacing && timed && Date.now() >= until ? TIMED_OUT : value);
      });
      if (timed) timeout = setTimeout(() => {
        // Never discard a partially typed name and apply the user's Enter to a different profile.
        if (!replacing && prompt.line.length > 0) timed = false;
        else resolve(TIMED_OUT);
      }, CHOICE_MS);
    });
    return await Promise.race([answer, scan.wait().then(() => undefined)]);
  } finally {
    clearInterval(ticker);
    clearTimeout(timeout);
    prompt.off('close', scan.close);
    prompt.close();
  }
}

function confirmedTarget(scan: ScanSession, target: TerminalLoginTarget, answer: string | typeof TIMED_OUT | undefined) {
  if (answer === TIMED_OUT) {
    scan.fail('Confirmation timed out. Login cancelled; existing credentials were not changed.');
    return;
  }
  if (answer === '' || (answer !== undefined && /^y(es)?$/i.test(answer))) return target;
}

async function authorizeProfile(
  scan: ScanSession, target: TerminalLoginTarget, deadline: number, selectProfile?: ProfileSelector,
) {
  if (selectProfile) {
    let choice = await askForConsent(scan, target, deadline, true);
    if (choice === undefined) return;
    if (choice === '') return target;
    if (target.replacing) {
      // Bare replies are consent or refusal, never names (including y, YES, n and no).
      if (choice === TIMED_OUT || !choice.startsWith(PROFILE_PREFIX)) return confirmedTarget(scan, target, choice);
      choice = choice.slice(PROFILE_PREFIX.length);
    }
    // Selecting the default on timeout is not consent to exchange or save credentials.
    if (choice !== TIMED_OUT && choice !== target.profile) {
      // readline pauses stdin on close. Discard typeahead while looking up the new profile.
      process.stdin.resume();
      target = await selectProfile(choice);
      scan.selectTarget(target);
    }
    if (scan.status().state !== 'awaiting_confirmation') return;
  }

  return confirmedTarget(scan, target, await askForConsent(scan, target, deadline));
}

export async function runTerminalScanLogin(
  options: TerminalLoginTarget, choice: TerminalProfileChoice,
): Promise<LocalScanStatus> {
  const controller = new AbortController();
  let session: LocalScanLogin | undefined;
  let screen = false;
  let timer: NodeJS.Timeout | undefined;
  let draw: ((scanned: boolean) => void) | undefined;
  const cancel = () => {
    if (session) session.close();
    else controller.abort();
  };
  process.on('SIGINT', cancel);
  process.on('SIGTERM', cancel);
  try {
    const scan = await createScanSession({
      ...options,
      onScanChange(scanned) { draw?.(scanned); },
    }, controller);
    session = scan;
    const content = scan.takeQrContent();
    if (!content) return scan.wait();
    const deadline = Date.parse(scan.status().expiresAt);
    const columns = process.stderr.columns || 80;
    const controls = () => `${countdown(deadline)}  ·  ${columns < 38 ? 'Ctrl+C' : 'Ctrl+C to cancel'}`;
    let link: string | undefined;
    const url = await attachScanOAuth(scan, {
      returnTo: 'terminal',
      onUnavailable() {
        link = undefined;
        draw?.(scan.status().state === 'waiting_app');
      },
    });
    link = url && loginLink(url);
    const reason = url ? 'invalid callback' : `cannot bind port ${OAUTH_CALLBACK_PORT}`;
    const unavailable = `Link unavailable (${reason}). Continue with QR or press Ctrl+C to cancel. ${qrLoginHint('browser-retry')}`;

    const title = 'Scan with the SwitchBot App';
    const titleWidth = title.length + (link ? ' or open:'.length : 0);
    const separator = controls().length + titleWidth + 5 < columns ? '  ·  ' : '\n';
    const captionRows = separator === '\n' ? 1 + Math.ceil(titleWidth / columns) : 1;
    // Let the terminal soft-wrap the URL; hard line breaks would break copy/paste.
    const footerRows = Math.ceil(Math.max(url?.length ?? 0, unavailable.length) / columns);
    const automatic = choice === 'profile' || choice === 'config';
    const destination = choice === 'config' ? 'File (--config)' : `Profile: ${options.profile}`;
    const warning = options.credentialNotice ? `. ${options.credentialNotice}` : '';
    const notice = automatic
      ? `${destination}  ·  Sign-in will ${options.replacing ? 'replace' : 'save'} OpenAPI credentials automatically${warning}`
      : '';
    const noticeRows = Math.ceil(notice.length / columns);
    const qr = terminalQr(content, noticeRows + captionRows + footerRows);
    let clockRow = 1;
    draw = (scanned) => {
      clockRow = noticeRows + (scanned ? 1 : qr.height + 1);
      const body = scanned
        ? `${controls()}\nScanned. Confirm the sign-in in the SwitchBot App.`
        : `${qr.text}${controls()}${separator}${title}${link ? ' or open:' : ''}`;
      process.stderr.write(CLEAR_SCREEN + (notice ? `${notice}\n` : '') + body + '\n' + (link ?? unavailable));
    };
    screen = true;
    process.stderr.write(ENTER_SCREEN);
    draw(scan.status().state === 'waiting_app');
    // Restore the cursor after updating only the clock, even while the user types.
    timer = setInterval(() => process.stderr.write(`\x1b7\x1b[${clockRow};1H${countdown(deadline)}  \x1b8`), 1_000);

    // Discard any Enter pressed before a confirmation prompt is visible.
    if (!automatic) process.stdin.resume();
    if (!await scan.waitForApproval()) return scan.wait();
    draw = undefined;
    clearInterval(timer);
    const target = automatic
      ? options
      : await authorizeProfile(scan, options, deadline, choice === 'confirm' ? undefined : choice);
    if (!target) {
      scan.close();
      return scan.wait();
    }
    process.stderr.write(CLEAR_SCREEN + 'Verifying OpenAPI access…\n');
    return await scan.confirm();
  } finally {
    draw = undefined;
    clearInterval(timer);
    process.stdin.pause();
    cancel();
    process.off('SIGINT', cancel);
    process.off('SIGTERM', cancel);
    if (screen) process.stderr.write(LEAVE_SCREEN);
  }
}
