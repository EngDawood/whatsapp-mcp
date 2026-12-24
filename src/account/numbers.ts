/**
 * One owner, several WhatsApp numbers. Each number is its own Durable Object with its own messages, notes, drafts and
 * WhatsApp session, so nothing about one can leak into another. All are opened with the owner's one data key.
 *
 * Slot 1 is the main number: the object that has always been there, which also holds the list of numbers (Account.numbers).
 * Extra numbers are single-user only.
 */
import { accountStub, isSingleUser, unlockAccount, type AuthEnv, type Identity } from './auth.js';

/** Enough for a person's own numbers. A linked number costs nothing until something reads it. */
export const MAX_NUMBERS = 5;
export const maxNumbers = (env: AuthEnv) => (isSingleUser(env) ? MAX_NUMBERS : 1);

export interface WaNumber { slot: number; label: string }

/** Which number a page asked for (`?n=2`). Nothing given means the main one; anything malformed is null, never a guess. */
export function slotOf(url: URL): number | null {
  const n = url.searchParams.get('n');
  if (n === null || n === '') return 1;
  return /^[1-9]\d{0,2}$/.test(n) ? Number(n) : null;
}

const main = (env: AuthEnv, who: Identity) => unlockAccount(env, { ...who, slot: 1 });

/**
 * For a minute after a deploy an object can still run the code from before there were several numbers, which has no such
 * method. Such an account has one number. Any other failure is a failure: guessing "one number" could act on the wrong one.
 */
const before = <T>(fallback: T) => (e: any): T => { if (/does not implement/.test(String(e?.message))) return fallback; throw e; };

/** This account's numbers, main first. */
export async function numbersOf(env: AuthEnv, who: Identity): Promise<WaNumber[]> {
  return listOf(await main(env, who));
}
export const listOf = (account: { numbers(): WaNumber[] | Promise<WaNumber[]> }): Promise<WaNumber[]> =>
  Promise.resolve(account.numbers()).catch(before([{ slot: 1, label: 'Main' }]));
/** The slots alone, for work that has no key. */
export const slotsOf = (env: AuthEnv, userId: string): Promise<number[]> =>
  Promise.resolve(accountStub(env, userId).slots()).catch(before([1]));

/** Is any of the account's numbers linked? Needs no key. */
export async function anyLinked(env: AuthEnv, userId: string): Promise<boolean> {
  const slots = await slotsOf(env, userId);
  return (await Promise.all(slots.map((s) => accountStub(env, userId, s).isPaired()))).some(Boolean);
}

/** A new number, not linked yet. */
export async function addNumber(env: AuthEnv, who: Identity, label: string): Promise<{ slot: number } | { error: string }> {
  const { record } = await accountStub(env, who.userId).account();
  if (!record) return { error: 'No account yet.' };
  const m = await main(env, who);
  const slot = await m.addNumber(label, maxNumbers(env));
  if (!slot) return { error: `This server takes up to ${maxNumbers(env)} number${maxNumbers(env) === 1 ? '' : 's'}.` };
  try {
    await accountStub(env, who.userId, slot).createAccount(record, await m.timezone());
  } catch (e) {
    await m.dropNumber(slot); // no half-made number on the list
    throw e;
  }
  return { slot };
}

/** Unlink an extra number on WhatsApp's side and delete everything stored for it. The main number stays. */
export async function removeNumber(env: AuthEnv, who: Identity, slot: number): Promise<{ ok: true } | { error: string }> {
  const m = await main(env, who);
  if (slot === 1 || !(await m.numbers()).some((n) => n.slot === slot)) return { error: 'No such extra number. The first number can only be deleted with the whole account.' };
  try {
    await (await unlockAccount(env, { ...who, slot })).destroy();
  } catch (e: any) {
    // already erased by a removal that was cut short; anything else keeps it on the list, so it can be tried again
    if (!/no account/.test(String(e?.message))) throw e;
  }
  await m.dropNumber(slot);
  return { ok: true };
}

/** Delete the whole account, extra numbers first: the main one holds the list, so it goes last. */
export async function destroyAll(env: AuthEnv, who: Identity): Promise<void> {
  for (const n of await numbersOf(env, who)) {
    if (n.slot === 1) continue;
    const r = await removeNumber(env, who, n.slot);
    if ('error' in r) throw new Error(r.error);
  }
  await (await main(env, who)).destroy();
}
