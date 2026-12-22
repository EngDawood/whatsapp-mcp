// The daily health check's verdicts, on plain inputs.
import { healthAlert, STALE_MS } from '../src/whatsapp/health.ts';

let failed = 0;
const check = (name: string, ok: boolean, detail?: unknown) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${ok ? '' : ' -> ' + JSON.stringify(detail)}`); if (!ok) failed++; };

const NOW = 1_800_000_000_000, H = 3600_000;
check('a recent good pull is fine', healthAlert({ paired: true, lastPull: NOW - 2 * H, lastFail: null }, NOW) === null);
check('an old failure followed by a good pull is fine', healthAlert({ paired: true, lastPull: NOW - H, lastFail: { reason: 'max_time', at: NOW - 5 * H } }, NOW) === null);
const unlinked = healthAlert({ paired: false, lastPull: NOW - H, lastFail: null }, NOW);
check('no phone linked is said', Boolean(unlinked?.title.includes('not linked')), unlinked);
const dead = healthAlert({ paired: true, lastPull: NOW - 30 * H, lastFail: { reason: 'no_backlog_signal', at: NOW - H } }, NOW);
check('a link that delivers nothing says to relink', Boolean(dead?.title.includes('no_backlog_signal') && dead.body.includes('Unlink and scan again') && dead.body.includes('30 hours')), dead);
const other = healthAlert({ paired: true, lastPull: NOW - 3 * H, lastFail: { reason: 'closed_405', at: NOW - H } }, NOW);
check('any failure after the last good pull is reported, even within a day', Boolean(other?.title.includes('closed_405')), other);
const quiet = healthAlert({ paired: true, lastPull: NOW - STALE_MS - H, lastFail: null }, NOW);
check('a day with no pull and no failure is flagged, and says it may be nothing', Boolean(quiet?.body.includes('may only mean')), quiet);
check('never pulled is flagged', Boolean(healthAlert({ paired: true, lastPull: 0, lastFail: null }, NOW)?.body.includes('no successful pull yet')));
const und = healthAlert({ paired: true, lastPull: NOW - H, lastFail: null, undecrypted: { n: 12, at: NOW - H } }, NOW);
check('messages that would not decrypt are reported', Boolean(und?.body.includes('12 messages') && und.body.includes('Unlink and scan again')), und);

console.log(failed ? `\n${failed} FAILED` : '\nall passed');
process.exit(failed ? 1 : 0);
