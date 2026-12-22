import type { BitMatrix } from 'qrcode';

export const QUIET_ZONE = 4;

export function isRemoteTerminal(): boolean {
  const env = process.env;
  return !!(env.SSH_TTY || env.SSH_CLIENT || env.SSH_CONNECTION || env.MOSH_IP);
}

function hasKittyGraphics(): boolean {
  const env = process.env;
  return !!(env.KITTY_WINDOW_ID || env.WEZTERM_EXECUTABLE || env.WEZTERM_VERSION ||
    /kitty|ghostty|wezterm/i.test(env.TERM ?? '') || /^(kitty|ghostty|wezterm)$/i.test(env.TERM_PROGRAM ?? ''));
}

export type DetectedAgent = 'codex' | 'claude-code' | 'gemini' | 'opencode' | 'cursor' | 'antigravity';

export function detectedAgent(): DetectedAgent | undefined {
  const env = process.env;
  if (env.CODEX_THREAD_ID || env.CODEX_CI === '1') return 'codex';
  if (env.CLAUDECODE === '1' || env.CLAUDE_CODE_ENTRYPOINT) return 'claude-code';
  if (env.GEMINI_CLI === '1') return 'gemini';
  if (env.OPENCODE === '1') return 'opencode';
  if (env.CURSOR_AGENT === '1') return 'cursor';
  if (env.ANTIGRAVITY_AGENT === '1') return 'antigravity';
  return undefined;
}

/** The tool PTY cannot acknowledge a chat preview. Prefer standard text
 * unless the local client advertises graphics or a desktop display. */
export function preferTextQr(): boolean {
  const env = process.env;
  const mode = env.SWITCHBOT_QR_MODE?.trim().toLowerCase();
  if (mode === 'text') return true;
  if (mode === 'image' || hasKittyGraphics()) return false;
  if (process.platform === 'win32') return true;
  return !env.TERM || env.TERM === 'dumb' || !(env.DISPLAY || env.WAYLAND_DISPLAY) ||
    !!(env.WT_SESSION || env.WSL_DISTRO_NAME || env.WSL_INTEROP ||
      /^WindowsTerminal$/i.test(env.TERM_PROGRAM ?? ''));
}

/** Unicode 16 block octants (U+1CD00..U+1CDE5) require both a font with
 * Unicode 16 glyphs and Unicode 16 width tables. Default to universal half
 * blocks; opt in explicitly with SWITCHBOT_QR_COMPACT=1 on a capable terminal. */
export function useCompactQr(): boolean {
  const env = process.env;
  if (env.SWITCHBOT_QR_COMPACT !== '1' || isRemoteTerminal() || hasKittyGraphics()) return false;
  // Agents can set TERM=dumb for the tool, not the terminal showing the reply.
  if (!detectedAgent() && env.TERM === 'dumb') return false;
  return !(env.TMUX || env.TMUX_PANE || env.STY || env.ZELLIJ || env.ZELLIJ_SESSION_NAME ||
    /^(tmux|screen)(-|$)/i.test(env.TERM ?? '') ||
    (env.TERM_PROGRAM && !/^WindowsTerminal$/i.test(env.TERM_PROGRAM)));
}

// Unicode 16 BLOCK OCTANT-1..8: bits run left-to-right, top-to-bottom.
// U+1CD00..U+1CDE5 follow mask order, skipping shapes encoded elsewhere.
function octantCells(): string[] {
  const reused: Record<number, number> = {
    0x00: 0x20, 0x01: 0x1cea8, 0x02: 0x1ceab, 0x03: 0x1fb82, 0x05: 0x2598,
    0x0a: 0x259d, 0x0f: 0x2580, 0x14: 0x1fbe6, 0x28: 0x1fbe7, 0x3f: 0x1fb85,
    0x40: 0x1cea3, 0x50: 0x2596, 0x55: 0x258c, 0x5a: 0x259e, 0x5f: 0x259b,
    0x80: 0x1cea0, 0xa0: 0x2597, 0xa5: 0x259a, 0xaa: 0x2590, 0xaf: 0x259c,
    0xc0: 0x2582, 0xf0: 0x2584, 0xf5: 0x2599, 0xfa: 0x259f, 0xfc: 0x2586, 0xff: 0x2588,
  };
  let next = 0x1cd00;
  return Array.from({ length: 256 }, (_, mask) => String.fromCodePoint(reused[mask] ?? next++));
}

/** In chat use the foreground for light modules so trimming preserves the quiet zone. */
export function renderQrText(modules: BitMatrix, mode: 'terminal' | 'chat', compact = false): string {
  const terminal = mode === 'terminal';
  const cells = compact ? octantCells() : [' ', '▀', '▄', '█'];
  const width = compact ? 2 : 1;
  const height = width * 2;
  const dark = (row: number, col: number) =>
    row >= 0 && row < modules.size && col >= 0 && col < modules.size && modules.get(row, col) !== 0;
  const end = modules.size + QUIET_ZONE;
  let text = '';
  for (let row = -QUIET_ZONE; row < end; row += height) {
    if (terminal) text += '\x1b[30;47m';
    for (let col = -QUIET_ZONE; col < end; col += width) {
      let mask = 0;
      for (let y = 0; y < height; y++) {
        if (dark(row + y, col)) mask |= 1 << (y * width);
        if (compact && dark(row + y, col + 1)) mask |= 2 << (y * width);
      }
      text += cells[terminal ? mask : cells.length - 1 - mask];
    }
    if (terminal) text += '\x1b[0m';
    if (terminal || row + height < end) text += '\n';
  }
  return text;
}
