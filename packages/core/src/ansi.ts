/**
 * ANSI escape stripping.
 *
 * Terminal output is full of colour codes and, with shell integration enabled,
 * of OSC 633 sequences carrying the command line and exit code. Every parser
 * would otherwise have to re-strip them, and a stray `[0m` inside a message
 * changes the fingerprint for no semantic reason.
 *
 * OSC sequences are removed first: they can *contain* something that looks like
 * a CSI sequence, so stripping CSI first would leave the OSC wrapper behind as
 * garbage text in the middle of an error message.
 */

/* eslint-disable no-control-regex */

/** OSC: ESC ] … terminated by BEL or ST (ESC \). */
const OSC_RE = /\][\s\S]*?(?:|\\)/g;

/** CSI: ESC [ params intermediates final. Covers SGR colours, cursor moves. */
const CSI_RE = /\[[0-9;?]*[ -/]*[@-~]/g;

/** Two-character escapes: ESC followed by a single final byte. */
const SINGLE_ESC_RE = /[@-Z\\-_]/g;

/** Carriage returns used for progress-bar redraws, which duplicate lines. */
const PROGRESS_CR_RE = /\r(?!\n)/g;

export function stripAnsi(input: string): string {
  return input
    .replace(OSC_RE, '')
    .replace(CSI_RE, '')
    .replace(SINGLE_ESC_RE, '')
    .replace(PROGRESS_CR_RE, '\n');
}
