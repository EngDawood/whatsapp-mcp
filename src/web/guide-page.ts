/**
 * How to add this server to each assistant: the /guide page, /guide.txt for an assistant helping someone, and the
 * short lines in llms.txt. The steps themselves are in connect-guides.ts. Not at /connect as upstream has it: that
 * path is the bearer-only MCP endpoint here (mcp/bearer.ts).
 */
import { connectText, guideHtml, guides, type ConnectApp } from './connect-guides.js';
import { esc, page } from './ui.js';

const connectApp = (origin: string, hosted: boolean): ConnectApp => ({
  name: 'WhatsApp',
  key: 'whatsapp',
  mcp: `${origin}/mcp`,
  ...(hosted
    ? { signIn: 'Sign in with Google, with the same account you use on this site.', signInShort: 'sign in with Google' }
    : { signIn: 'Sign in with the password you set for this server.', signInShort: 'sign in with your server password' }),
});

/** The last step for every app: the only reliable sign that it worked. */
const VERIFY = "To check that it worked, have the assistant call the link_status tool. If it can't find the tool, it isn't connected, whatever the app says. The dashboard on this site also lists every app that has signed in.";

/** For an assistant walking someone through setup: every guide, plain text (/guide.txt). */
export const guideText = (origin: string, hosted = false): string =>
  connectText(connectApp(origin, hosted), `Before this step, the user needs to sign in on ${origin} and link WhatsApp.\n\n${VERIFY}`);

/** One line per app for llms.txt; the full steps are in /guide.txt. */
export const guideShortLines = (origin: string, hosted = false): string =>
  guides(connectApp(origin, hosted)).filter((g) => g.id !== 'other').map((g) => `   - ${g.name}: ${g.short} ${g.copy}`).join('\n');

const css = `
.apps { display: flex; flex-wrap: wrap; gap: 8px; margin: 18px 0 20px; padding: 0; list-style: none; }
.apps a { display: inline-block; padding: 7px 12px; border: 1px solid var(--rule); border-radius: 999px; text-decoration: none; }
.apps a:hover { border-color: var(--action); }
section.guide { margin-top: 36px; scroll-margin-top: 16px; }
section.guide h2 { margin-bottom: 4px; }
section.guide h3 { font-size: 1rem; margin: 16px 0 6px; }
section.guide .muted { font-size: 14px; }
section.guide ol, section.guide ul { padding-left: 22px; margin: 0 0 12px; }
section.guide ol li, section.guide ul li { margin: 6px 0; }
section.guide li, section.guide code { overflow-wrap: anywhere; }
`;

/** The /guide page. */
export function guidePage(origin: string, hosted = false): string {
  const app = connectApp(origin, hosted);
  const all = guides(app);
  return page('Connect your assistant', `
<h1>Connect your assistant</h1>
<p>First, <a href="/setup">sign in and link WhatsApp</a>. Then add this address in your assistant and ${esc(app.signInShort ?? 'sign in')}:</p>
<p><code>${esc(app.mcp)}</code></p>
<ul class="apps">${all.map((g) => `<li><a href="#${esc(g.id)}">${esc(g.name)}</a></li>`).join('')}</ul>
<p>${esc(VERIFY)}</p>
${all.map((g) => guideHtml(g, app)).join('\n')}
<p style="margin-top:36px"><a href="/">Back</a></p>`, { css });
}
