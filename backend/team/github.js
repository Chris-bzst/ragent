// A GitHub webhook as one line for a colleague, or null when there is
// nothing to tell. No analysis: it has `gh` to look for itself.
const INSIDERS = ['OWNER', 'MEMBER', 'COLLABORATOR'];

function cut(s, max) {
  const t = String(s || '').trim();
  return t.length > max ? `${t.slice(0, max)}…` : t;
}

// Written by a colleague: signed outside quoted lines (people quote us).
function signed(body) {
  return /— 🤖/.test(String(body || '').split('\n').filter((l) => !/^\s*>/.test(l)).join('\n'));
}

// ownLogin: the colleagues' own GitHub account, if they have one.
function describe(event, pl, { ownLogin = '', label = 'agent' } = {}) {
  const repo = pl.repository && pl.repository.full_name;
  const own = (u) => !!ownLogin && !!u && String(u.login).toLowerCase() === ownLogin.toLowerCase();
  // People of the repository, not strangers, bots or ourselves.
  const heard = (x) => x && x.user && x.user.type !== 'Bot' && !own(x.user) && INSIDERS.includes(x.author_association) && !signed(x.body);
  const who = (u) => `@${(u && u.login) || 'someone'}`;
  const quote = (b) => (String(b || '').trim() ? `:\n${cut(b, 1500)}` : '');

  if (event === 'issues' && pl.issue) {
    const i = pl.issue;
    if (pl.action === 'labeled' && pl.label && pl.label.name === label && !own(pl.sender)) { // only people with rights can label
      return `${who(pl.sender)} put the "${label}" label on issue ${repo}#${i.number} "${cut(i.title, 200)}": they want it done. ${i.html_url || ''}`.trim();
    }
    if (pl.action === 'opened' && heard(i)) return `${who(i.user)} opened issue ${repo}#${i.number} "${cut(i.title, 200)}" ${i.html_url || ''}${quote(i.body)}`;
    if (['closed', 'reopened'].includes(pl.action) && !own(pl.sender)) return `Issue ${repo}#${i.number} "${cut(i.title, 200)}" was ${pl.action} by ${who(pl.sender)}.`;
    return null;
  }
  if (event === 'issue_comment' && pl.action === 'created' && pl.issue && heard(pl.comment)) {
    return `${who(pl.comment.user)} commented on ${pl.issue.pull_request ? 'PR' : 'issue'} ${repo}#${pl.issue.number} "${cut(pl.issue.title, 200)}" ${pl.comment.html_url || ''}${quote(pl.comment.body)}`;
  }
  if (event === 'pull_request' && pl.pull_request) {
    const p = pl.pull_request;
    if (pl.action === 'opened' && heard(p)) return `${who(p.user)} opened PR ${repo}#${p.number} "${cut(p.title, 200)}" ${p.html_url || ''}`.trim();
    if (pl.action === 'closed' && !own(pl.sender)) return `PR ${repo}#${p.number} "${cut(p.title, 200)}" was ${p.merged ? 'merged' : 'closed without merging'} by ${who(pl.sender)}.`;
    return null;
  }
  if (event === 'pull_request_review_comment' && pl.action === 'created' && pl.pull_request && heard(pl.comment)) {
    const c = pl.comment;
    return `${who(c.user)} commented on ${c.path}${c.line ? `:${c.line}` : ''} in PR ${repo}#${pl.pull_request.number} ${c.html_url || ''}${quote(c.body)}`;
  }
  if (event === 'pull_request_review' && pl.action === 'submitted' && pl.pull_request && heard(pl.review)) {
    // Only line comments (GitHub wraps every reply to one in such a review): those come by themselves, above.
    if (String(pl.review.state).toLowerCase() === 'commented' && !String(pl.review.body || '').trim()) return null;
    const verdict = { approved: 'approved', changes_requested: 'requested changes on', commented: 'reviewed' }[String(pl.review.state).toLowerCase()] || 'reviewed';
    return `${who(pl.review.user)} ${verdict} PR ${repo}#${pl.pull_request.number} "${cut(pl.pull_request.title, 200)}" ${pl.review.html_url || ''}${quote(pl.review.body)}`;
  }
  if (event === 'check_suite' && pl.action === 'completed' && pl.check_suite) {
    const s = pl.check_suite;
    if (!s.conclusion || ['neutral', 'skipped'].includes(s.conclusion)) return null;
    const prs = (s.pull_requests || []).map((p) => `#${p.number}`).join(', ');
    return `CI (${(s.app && s.app.name) || 'checks'}) finished on ${repo}${prs ? ` PR ${prs}` : ''}, branch ${s.head_branch}, commit ${String(s.head_sha || '').slice(0, 8)}: ${s.conclusion}.`;
  }
  return null;
}

module.exports = { describe, signed };
