// Work board: a repository's GitHub issues, read straight from GitHub. The issues being worked
// show as cards with the stage each is really at, then every other open issue with buttons to
// mark it ready for an agent or decline it, and last, folded, the issues closed in the last half day.
//
// GitHub is the record. One GraphQL call reads open issues (labels, linked branches, the pull
// requests that close them, with CI and review), recently closed issues and recent pull
// requests. An issue is worked when it has a branch: one linked on GitHub (`gh issue develop`),
// a branch whose name carries its number (`12-fix-login`, `fix/12-login`), or a pull request
// that closes it or comes from such a branch. Closed means done, whatever the local state.
//
// Agents come from Herdr itself: a pane whose branch is one of an issue's branches puts its
// agent's status on the card (working, waiting on you). When such an agent stops working, the
// board asks GitHub again at once.
//
// Without `props.folder` it follows the focused pane's repository.

import { View, div } from "gpui-kit";
import { v_flex, h_flex } from "gpui-base";
import { spaces, panes, focused, exec, theme, props, run, window } from "herdr";

const READ = ["--no-optional-locks", "-c", "core.fsmonitor=false"];
const SPIN = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];
const DONE_FOR = 12 * 3600000;
const DONE_SHOWN = 6;
const GITHUB_MS = 30000;
const LOCAL_MS = 10000;
const READY = "ready-for-agent";
const DECLINED = "wontfix";
// The mattpocock triage roles an open issue carries one of, as labels of that name.
const TRIAGE = ["needs-triage", "needs-info", "ready-for-agent", "ready-for-human"];
const TRIAGE_NAMES = { "needs-triage": "Needs triage", "needs-info": "Needs info", "ready-for-agent": "Ready", "ready-for-human": "Needs you" };
// A branch named for an issue: `12-fix-login`, `fix/12-login`, `issue-12`, `gh-12`.
const BRANCH_ISSUE = /^(?:[^/]+\/)*(?:issue-|gh-)?(\d+)(?:[-_]|$)/i;
// What a repository's board is drawn from, kept per repository so switching spaces shows the
// last reading at once (and, through localStorage, after a restart) while a fresh one loads.
const KEPT = ["repo", "open", "closed", "prs", "branches", "trees", "checked"];
const EMPTY = () => ({ repo: null, open: [], closed: [], prs: [], branches: [], trees: {}, checked: 0 });

const QUERY = `query($owner: String!, $name: String!) {
  repository(owner: $owner, name: $name) {
    open: issues(states: OPEN, first: 100, orderBy: {field: CREATED_AT, direction: DESC}) { nodes { ...I } }
    closed: issues(states: CLOSED, first: 20, orderBy: {field: UPDATED_AT, direction: DESC}) { nodes { ...I closedAt stateReason } }
    prs: pullRequests(first: 30, states: [OPEN, MERGED], orderBy: {field: UPDATED_AT, direction: DESC}) { nodes { ...P } }
  }
}
fragment I on Issue {
  number title url createdAt
  labels(first: 20) { nodes { name } }
  assignees(first: 5) { totalCount }
  linkedBranches(first: 5) { nodes { ref { name } } }
  closedByPullRequestsReferences(first: 5, includeClosedPrs: true) { nodes { ...P } }
}
fragment P on PullRequest {
  number title url isDraft state mergedAt headRefName reviewDecision
  commits(last: 1) { nodes { commit { statusCheckRollup { contexts(first: 50) { nodes {
    __typename ... on CheckRun { status conclusion } ... on StatusContext { state } } } } } } }
}`;

function span(ms) {
  const m = Math.max(0, Math.floor(ms / 60000));
  if (m >= 1440) return `${Math.floor(m / 1440)}d ${Math.floor((m % 1440) / 60)}h`;
  if (m >= 60) return `${Math.floor(m / 60)}h ${String(m % 60).padStart(2, "0")}m`;
  return m < 1 ? "just now" : `${m}m`;
}

// owner/name of a GitHub remote URL (ssh or https), else null.
function repoOf(url) {
  const m = /github\.com[:/]([^/]+)\/([^/\s]+?)(?:\.git)?\/?$/.exec(String(url ?? "").trim());
  return m ? { owner: m[1], name: m[2] } : null;
}

const BAD = ["FAILURE", "CANCELLED", "TIMED_OUT", "ERROR", "ACTION_REQUIRED", "STARTUP_FAILURE"];
const runsOf = (pr) => (pr?.commits?.nodes?.[0]?.commit?.statusCheckRollup?.contexts?.nodes ?? [])
  .filter((c) => (c.conclusion ?? c.state) !== "SKIPPED" && c.conclusion !== "NEUTRAL");
// A pull request's CI in words: its state, and how far along its checks are.
function ciOf(pr) {
  const runs = runsOf(pr);
  if (!runs.length) return { state: null, text: "No CI checks" };
  const failed = runs.filter((c) => BAD.includes(c.conclusion) || BAD.includes(c.state)).length;
  const pending = runs.filter((c) => (c.status && c.status !== "COMPLETED") || c.state === "PENDING" || c.state === "EXPECTED").length;
  const done = runs.length - pending;
  if (failed) return { state: "failing", text: `CI failing · ${failed} of ${runs.length} failed` };
  if (pending) return { state: "running", text: `CI running · ${done} of ${runs.length} done` };
  return { state: "passing", text: `CI passing · ${runs.length} of ${runs.length}` };
}
const REVIEW = { APPROVED: "approved", CHANGES_REQUESTED: "changes requested", REVIEW_REQUIRED: "review required" };

// A priority label as a rank: lower comes first.
function priorityRank(labels) {
  const t = labels.join(" ").toLowerCase();
  if (/\b(p0|urgent|critical)\b/.test(t)) return 0;
  if (/\b(p1|high)\b/.test(t)) return 1;
  if (/\b(p2|medium|normal)\b/.test(t)) return 2;
  if (/\b(p3|low)\b/.test(t)) return 3;
  return 2.5;
}

const issueOfBranch = (name) => BRANCH_ISSUE.exec(name ?? "")?.[1] ?? null;
const labelsOf = (i) => (i.labels?.nodes ?? []).map((l) => l.name);

export default class WorkBoard extends View {
  init(_props, cx) {
    Object.assign(this, EMPTY());
    this.error = null; this.github = null; this.root = null; this.kept = {};
    try { this.doneOpen = Boolean(localStorage.getItem("doneOpen")); } catch { this.doneOpen = false; }
    this.refresh(cx, true);
    cx.timer.every(LOCAL_MS, (cx) => this.refresh(cx, false));
    cx.timer.every(GITHUB_MS, (cx) => { if (window()?.visible !== false) this.refresh(cx, true); });
  }

  folder() {
    const given = props()?.folder;
    if (given) return given;
    const f = focused(), pane = f?.pane ? panes().find((p) => p.pane === f.pane) : null;
    return pane?.cwd || f?.cwd || spaces().find((s) => s.active)?.folder || null;
  }

  keep(root) {
    const snap = Object.fromEntries(KEPT.map((k) => [k, this[k]]));
    this.kept[root] = snap;
    try { localStorage.setItem(`board2:${root}`, JSON.stringify(snap)); } catch { /* a convenience only */ }
  }
  restore(root) {
    let snap = this.kept[root];
    if (!snap) try { snap = JSON.parse(localStorage.getItem(`board2:${root}`) || "null"); } catch { snap = null; }
    Object.assign(this, EMPTY(), snap ?? {});
    return Boolean(snap);
  }

  refresh(cx, github) {
    // A GitHub tick that lands on a running local one is kept for when that one ends.
    if (this.loading) { if (github) this.githubDue = true; return; }
    if (this.githubDue) { github = true; this.githubDue = false; }
    const cwd = this.folder();
    if (!cwd) return;
    this.loading = true;
    cx.spawn(async (cx) => {
      try {
        // The main checkout, even when the pane sits in a worktree.
        const common = await exec("git", [...READ, "rev-parse", "--path-format=absolute", "--git-common-dir"], { cwd });
        if (common.code !== 0) { this.error = "Not a git repository"; this.root = null; return; }
        const root = common.stdout.trim().replace(/\/\.git\/?$/, "");
        if (root !== this.root) {
          if (this.root) this.keep(this.root);
          // A kept reading counts as loaded: it shows at once while a fresh one runs.
          this.loaded = this.restore(root) ? root : null; this.error = null; this.github = null; github = true;
          this.root = root; cx.notify();
        }
        const git = (args, at = root) => exec("git", [...READ, ...args], { cwd: at });
        const remote = await git(["remote", "get-url", "origin"]);
        this.repo = remote.code === 0 ? repoOf(remote.stdout) : null;
        if (!this.repo) { this.error = "This repository has no GitHub remote named origin."; return; }

        // Local branches named for an issue, with their worktree and whether they are pushed.
        const trees = {};
        let path = null;
        for (const line of (await git(["worktree", "list", "--porcelain"])).stdout.split("\n")) {
          if (line.startsWith("worktree ")) path = line.slice(9);
          else if (line.startsWith("branch refs/heads/") && path) trees[line.slice(18)] = path;
        }
        this.trees = trees;
        const refs = await git(["for-each-ref", "refs/heads", "refs/remotes/origin", "--format=%(refname)%09%(objectname)"]);
        const sha = {};
        for (const line of refs.stdout.split("\n").filter(Boolean)) { const [ref, s] = line.split("\t"); sha[ref] = s; }
        const branches = [];
        for (const ref of Object.keys(sha).filter((r) => r.startsWith("refs/heads/"))) {
          const name = ref.slice(11), remoteSha = sha[`refs/remotes/origin/${name}`];
          let dirty = 0;
          if (trees[name] && issueOfBranch(name)) {
            const st = await git(["status", "--porcelain"], trees[name]).catch(() => null);
            dirty = st?.code === 0 ? st.stdout.split("\n").filter(Boolean).length : 0;
          }
          branches.push({ name, pushed: !remoteSha ? "no" : remoteSha === sha[ref] ? "yes" : "behind", worktree: trees[name] ?? null, dirty });
        }
        this.branches = branches;

        if (github) {
          const r = await exec("gh", ["api", "graphql", "-F", `owner=${this.repo.owner}`, "-F", `name=${this.repo.name}`, "-f", `query=${QUERY}`], { cwd: root })
            .catch((e) => ({ code: 1, stderr: String(e) }));
          let data = null;
          try { data = r.code === 0 ? JSON.parse(r.stdout)?.data?.repository : null; } catch { data = null; }
          if (data) {
            this.open = data.open.nodes; this.closed = data.closed.nodes; this.prs = data.prs.nodes;
            this.github = null; this.checked = Date.now();
          } else this.github = `GitHub: ${(r.stderr || r.stdout || "no answer").trim().split("\n").pop()}`;
        }
        this.error = null; this.loaded = root;
        this.keep(root);
      } catch (e) { this.error = String(e); }
      finally {
        this.loading = false; cx.notify();
        // The focus moved to another folder while this ran, or GitHub came due: go again.
        if (this.folder() !== cwd || this.githubDue) this.refresh(cx, false);
      }
    });
  }

  // Runs gh on one issue, then reads GitHub again. The row changes at once; a failed call
  // puts it back on the next read.
  act(issue, what, cx) {
    const key = String(issue.number);
    if (this.busy?.[key]) return;
    (this.busy ??= {})[key] = what;
    this.confirm = null;
    const root = this.root, labels = labelsOf(issue);
    cx.spawn(async (cx) => {
      const gh = (args) => exec("gh", args, { cwd: root }).catch((e) => ({ code: 1, stderr: String(e) }));
      let r;
      if (what === "ready") {
        const others = labels.filter((l) => TRIAGE.includes(l) && l !== READY);
        r = await gh(["issue", "edit", key, "--add-label", READY, ...others.flatMap((l) => ["--remove-label", l])]);
        if (r.code === 0) issue.labels = { nodes: [...labels.filter((l) => !others.includes(l)), READY].map((name) => ({ name })) };
      } else if (what === "close") {
        r = await gh(["issue", "close", key, "--reason", "completed"]);
        if (r.code === 0) this.open = this.open.filter((i) => i !== issue);
      } else {
        r = await gh(["issue", "close", key, "--reason", "not planned", "--comment", "Declined from the Herdr work board."]);
        if (r.code === 0) {
          // The label is the repo's record of a no; a repo without it still has the issue closed.
          const triage = labels.filter((l) => TRIAGE.includes(l));
          await gh(["issue", "edit", key, "--add-label", DECLINED, ...triage.flatMap((l) => ["--remove-label", l])]);
          this.open = this.open.filter((i) => i !== issue);
        }
      }
      this.actError = r.code === 0 ? null : `#${key}: ${(r.stderr || r.stdout || "gh failed").trim().split("\n").pop()}`;
      delete this.busy[key];
      cx.notify();
      this.refresh(cx, true);
    });
  }

  // Herdr panes in this repository (any of its worktrees), by branch.
  panesByBranch() {
    const roots = [this.root, ...Object.values(this.trees)].filter(Boolean);
    const out = {};
    for (const p of panes()) {
      if (!p.branch || !p.cwd || !roots.some((r) => p.cwd === r || p.cwd.startsWith(r + "/"))) continue;
      (out[p.branch] ??= []).push(p);
    }
    return out;
  }

  // Every open issue with what is known of its work: branches, pull requests, agents.
  rows() {
    const byNumber = Object.fromEntries(this.open.map((i) => [String(i.number), { issue: i, branches: new Set(), prs: new Map() }]));
    const at = (n) => byNumber[String(n)];
    for (const r of Object.values(byNumber)) {
      for (const b of r.issue.linkedBranches?.nodes ?? []) if (b.ref?.name) r.branches.add(b.ref.name);
      for (const pr of r.issue.closedByPullRequestsReferences?.nodes ?? []) r.prs.set(pr.number, pr);
    }
    for (const b of this.branches) at(issueOfBranch(b.name))?.branches.add(b.name);
    for (const pr of this.prs) {
      const r = at(issueOfBranch(pr.headRefName));
      if (r && !r.prs.has(pr.number)) r.prs.set(pr.number, pr);
    }
    for (const r of Object.values(byNumber)) for (const pr of r.prs.values()) if (pr.state !== "CLOSED") r.branches.add(pr.headRefName);
    return byNumber;
  }

  // One card per issue that has a branch, the most pressing first.
  cards(rows, now) {
    const t = theme(), local = Object.fromEntries(this.branches.map((b) => [b.name, b])), byBranch = this.panesByBranch();
    const out = [];
    for (const [key, r] of Object.entries(rows)) {
      if (!r.branches.size) continue;
      const prs = [...r.prs.values()];
      const open = prs.find((p) => p.state === "OPEN");
      const merged = prs.filter((p) => p.state === "MERGED").sort((a, b) => Date.parse(b.mergedAt) - Date.parse(a.mergedAt))[0];
      const agentPanes = [...r.branches].flatMap((b) => byBranch[b] ?? []).filter((p) => p.status);
      const blocked = agentPanes.find((p) => p.status === "blocked");
      const working = agentPanes.find((p) => p.status === "working");
      const agent = blocked ?? working ?? agentPanes[0] ?? null;
      const branch = [...r.branches].map((b) => local[b]).find(Boolean) ?? null;

      let stage, color, rank, spin = false, detail = "";
      const who = agent ? (agent.name || agent.program?.name || agent.app || "agent") : "";
      if (blocked) { stage = "Waiting on you"; color = t.blocked; rank = 0; detail = who; }
      else if (working) { stage = "Agent working"; color = t.working; rank = 1; spin = true; detail = who; }
      else if (open) {
        const ci = ciOf(open).state;
        stage = open.isDraft ? "Draft pull request" : "Pull request open"; rank = 2;
        color = ci === "failing" ? t.blocked : ci === "running" ? t.working : t.done;
        detail = REVIEW[open.reviewDecision] ?? "";
      } else if (merged) { stage = "Merged, issue still open"; color = t.done; rank = 2.5; detail = `#${merged.number} · ${span(now - Date.parse(merged.mergedAt))} ago`; }
      else { stage = "In progress"; color = t.idle; rank = 3; detail = agent ? `${who} · ${agent.status}` : ""; }

      const facts = [];
      if (branch) {
        facts.push(branch.name, branch.pushed === "yes" ? "pushed" : branch.pushed === "behind" ? "push pending" : "not pushed");
        if (branch.dirty) facts.push(`${branch.dirty} uncommitted`);
      } else facts.push([...r.branches][0]);
      out.push({ key, issue: r.issue, stage, color, rank, spin, detail, facts, pr: open ?? null, merged: open ? null : merged ?? null, ci: open ? ciOf(open) : null, pane: agent ?? null, branch });
    }
    return out.sort((a, b) => a.rank - b.rank || Number(b.key) - Number(a.key));
  }

  // The pane to jump to: the issue's agent, else one in its worktree.
  paneFor(card) {
    if (card.pane) return card.pane;
    const dir = card.branch?.worktree;
    return dir ? panes().find((p) => p.cwd && (p.cwd === dir || p.cwd.startsWith(dir + "/"))) ?? null : null;
  }

  // When an agent on this repository stops working, GitHub may have changed: ask now.
  watchAgents(cx) {
    const byBranch = this.panesByBranch();
    const working = new Set(Object.values(byBranch).flat().filter((p) => p.status === "working").map((p) => p.pane));
    const stopped = [...(this.working ?? [])].some((p) => !working.has(p));
    this.working = working;
    if (stopped) this.refresh(cx, true);
  }

  button(id, text, t, { danger = false, strong = false } = {}, onClick) {
    return div().id(id).flex_none().h(20).px(8).flex().items_center().rounded(4).border_1()
      .border_color(danger ? t.blocked : t.border).text_size(11).text_color(danger ? t.blocked : strong ? t.foreground : t.muted)
      .cursor_pointer().hover((s) => s.bg(t.raised))
      .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
      .on_click((_e, cx) => { cx.stop_propagation(); onClick(cx); }).child(text);
  }
  opener(id, text, url, t, strong) {
    return this.button(id, text, t, { strong }, (cx) => cx.spawn(async () => { await exec("open", [url]).catch(() => null); }));
  }

  card(c, t) {
    const pane = this.paneFor(c), id = c.key, busy = this.busy?.[c.key];
    return v_flex().id(`issue-${id}`).flex_none().p(10).gap(5).rounded(8).bg(t.surface).border_1().border_color(c.rank === 0 ? c.color : t.border)
      .cursor_pointer().hover((s) => s.bg(t.hover))
      .on_click((_e, cx) => {
        if (pane) run("pane.focus", { pane: pane.pane });
        else cx.spawn(async () => { await exec("open", [c.issue.url]).catch(() => null); });
      })
      .child(h_flex().gap(8).items_center()
        .child(div().flex_none().font_semibold().text_color(t.muted).child(`#${c.key}`))
        .child(div().flex_1().min_w(0).truncate().font_semibold().child(c.issue.title)))
      .child(h_flex().h(20).gap(6).items_center()
        .child(div().w(12).flex_none().text_color(c.color).when(c.spin, (el) => el.frames(SPIN, 90)).when(!c.spin, (el) => el.child("●")))
        .child(div().flex_none().text_color(c.color).child(c.stage))
        .child(div().flex_1().min_w(0).truncate().text_color(t.muted).child(c.detail))
        .when(Boolean(busy), (el) => el.child(div().flex_none().text_color(t.dim).frames(SPIN, 90)))
        .when(Boolean(c.merged) && !busy, (el) => el.child(this.button(`close-${id}`, "Close issue", t, { strong: true }, (cx) => this.act(c.issue, "close", cx)))))
      .when(Boolean(c.pr), (el) => {
        const ciColor = c.ci?.state === "failing" ? t.blocked : c.ci?.state === "running" ? t.working : c.ci?.state === "passing" ? t.done : t.dim;
        return el.child(h_flex().gap(6).items_center().text_size(11)
          .child(div().w(12).flex_none().text_color(ciColor).when(c.ci?.state === "running", (e) => e.frames(SPIN, 90)).when(c.ci?.state !== "running", (e) => e.child("●")))
          .child(div().flex_1().min_w(0).truncate().text_color(ciColor).child(c.ci?.text ?? ""))
          .child(this.opener(`open-${id}`, `Open #${c.pr.number} ↗`, c.pr.url, t, true)));
      })
      .child(h_flex().gap(6).items_center().text_size(11).text_color(t.dim)
        .child(div().flex_1().min_w(0).truncate().child(c.facts.join(" · ")))
        .when(Boolean(c.merged), (e) => e.child(this.opener(`pr-${id}`, `#${c.merged.number} ↗`, c.merged.url, t, false))));
  }

  // An open issue nobody is on: its title in full, its triage state and labels, and on hover
  // the buttons that mark it ready or decline it.
  issueCard(i, t) {
    const key = String(i.number), busy = this.busy?.[key], confirming = this.confirm === key, labels = labelsOf(i);
    const role = labels.find((l) => TRIAGE.includes(l));
    const state = TRIAGE_NAMES[role] ?? "Open";
    const color = role === READY ? t.done : role === "ready-for-human" ? t.blocked : role === "needs-info" ? t.idle : t.dim;
    // priority:medium, area:auth → "medium · auth"; the type and triage labels say nothing new here.
    const tags = labels.filter((l) => /^(priority|area):/.test(l)).map((l) => l.split(":")[1]);
    const shown = this.hovered === key || confirming || Boolean(busy);
    return v_flex().id(`backlog-${key}`).flex_none().p(10).gap(5).rounded(8).bg(t.surface).border_1().border_color(confirming ? t.blocked : t.border)
      .cursor_pointer().hover((s) => s.bg(t.hover))
      .on_hover((over, cx) => { if (over) this.hovered = key; else if (this.hovered === key) this.hovered = null; cx.notify(); })
      .on_click((_e, cx) => { cx.spawn(async () => { await exec("open", [i.url]).catch(() => null); }); })
      .child(h_flex().gap(8).items_start()
        .child(div().flex_none().font_semibold().text_color(t.muted).child(`#${key}`))
        .child(div().flex_1().min_w(0).font_semibold().child(i.title)))
      // A fixed-height line, so the buttons appearing on hover move nothing.
      .child(h_flex().h(20).gap(6).items_center()
        .child(div().w(12).flex_none().text_color(color).child("●"))
        .child(div().flex_none().text_color(color).child(state))
        .child(div().flex_1().min_w(0).truncate().text_size(11).text_color(t.dim).child(tags.join(" · ")))
        .when(Boolean(busy), (el) => el.child(div().flex_none().text_color(t.dim).frames(SPIN, 90)))
        .when(shown && !busy && role !== READY && !confirming, (el) => el.child(this.button(`ready-${key}`, "Ready", t, {}, (cx) => this.act(i, "ready", cx))))
        .when(shown && !busy, (el) => el.child(this.button(`decline-${key}`, confirming ? "Decline?" : "Decline", t, { danger: confirming }, (cx) => {
          if (confirming) return this.act(i, "decline", cx);
          this.confirm = key; cx.notify();
          // A second click within a few seconds declines; otherwise the button goes back.
          cx.timer.after(4000, (cx) => { if (this.confirm === key) { this.confirm = null; cx.notify(); } });
        }))));
  }

  // An issue closed as done in the last half day: one line, its pull request (or itself) a click away.
  doneRow(i, now, t) {
    const pr = (i.closedByPullRequestsReferences?.nodes ?? []).find((p) => p.state === "MERGED");
    const url = pr?.url ?? i.url;
    return h_flex().id(`done-${i.number}`).flex_none().h(24).px(8).gap(8).items_center().rounded(6).text_color(t.muted).cursor_pointer().hover((s) => s.bg(t.hover))
      .on_click((_e, cx) => { cx.spawn(async () => { await exec("open", [url]).catch(() => null); }); })
      .child(div().flex_none().text_color(t.dim).child(`#${i.number}`))
      .child(div().flex_1().min_w(0).truncate().child(i.title))
      .child(div().flex_none().text_size(11).text_color(t.dim).child(`${pr ? `#${pr.number} · ` : ""}${span(now - Date.parse(i.closedAt))} ago`));
  }

  render(cx) {
    // Live data changed what is focused: follow it now rather than on the next tick.
    const folder = this.folder();
    if (folder !== this.lastFolder) { this.lastFolder = folder; this.refresh(cx, false); }
    this.watchAgents(cx);
    const t = theme(), now = Date.now(), rows = this.rows(), cards = this.cards(rows, now);
    const onCard = new Set(cards.map((c) => c.key));
    const backlog = this.open.filter((i) => !onCard.has(String(i.number))).sort((a, b) => {
      const ra = labelsOf(a).includes(READY) ? 0 : 1, rb = labelsOf(b).includes(READY) ? 0 : 1;
      return ra - rb || priorityRank(labelsOf(a)) - priorityRank(labelsOf(b)) || b.number - a.number;
    });
    const done = this.closed.filter((i) => i.stateReason === "COMPLETED" && now - Date.parse(i.closedAt) < DONE_FOR)
      .sort((a, b) => Date.parse(b.closedAt) - Date.parse(a.closedAt)).slice(0, DONE_SHOWN);
    const name = this.repo ? `${this.repo.owner}/${this.repo.name}` : this.root ? this.root.split("/").pop() : "";
    // First load of this repository (not the background refreshes): a spinner, not "Nothing in flight".
    const first = !this.error && this.loaded !== this.root && (this.loading || !this.root);
    const empty = this.error || (!this.root && !this.loading ? "No folder" : "Nothing in flight.");
    return v_flex().id("work-board").size_full().min_h(0).rounded(10).overflow_hidden().bg(t.background).border_1().border_color(t.border).text_color(t.foreground).text_size(12)
      .child(h_flex().h(38).flex_none().px(12).gap(8).items_center().border_b(1).border_color(t.border)
        .child(div().font_semibold().text_size(13).child("Work in flight"))
        .child(div().flex_1().min_w(0).truncate().text_color(t.dim).child(name))
        .child(div().id("work-refresh").flex_none().px(6).py(1).rounded(4).border_1().border_color(t.border).text_size(11).text_color(t.muted).cursor_pointer()
          .hover((s) => s.bg(t.raised)).on_click((_e, cx) => this.refresh(cx, true)).when(this.loading, (el) => el.frames(SPIN, 90)).when(!this.loading, (el) => el.child("Refresh"))))
      .child(v_flex().id("work-list").flex_1().min_h(0).overflow_y_scroll().p(8).gap(8)
        .children(cards.map((c) => this.card(c, t)))
        .when(first, (el) => el.child(h_flex().p(8).gap(6).items_center().text_color(t.dim)
          .child(div().w(12).flex_none().text_color(t.working).frames(SPIN, 90))
          .child(div().child(this.root ? "Loading work…" : "Finding repository…"))))
        .when(!first && !cards.length, (el) => el.child(div().p(8).text_color(t.dim).child(empty)))
        .when(backlog.length > 0 && !this.error, (el) => el.child(div().flex_none().pt(4).px(2).text_size(11).text_color(t.dim).child(`Open issues · ${backlog.length}`))
          .children(backlog.map((i) => this.issueCard(i, t))))
        // Done last and folded by default, so a busy day never pushes the work down.
        .when(done.length > 0, (el) => el.child(h_flex().id("done-toggle").flex_none().h(24).pt(4).px(2).gap(6).items_center().text_size(11).text_color(t.dim)
          .cursor_pointer().hover((s) => s.text_color(t.muted))
          .on_click((_e, cx) => {
            this.doneOpen = !this.doneOpen;
            try { localStorage.setItem("doneOpen", this.doneOpen ? "1" : ""); } catch { /* a convenience only */ }
            cx.notify();
          })
          .child(div().w(10).flex_none().child(this.doneOpen ? "▾" : "▸"))
          .child(`Done · ${done.length}`))
          .when(this.doneOpen, (el) => el.child(v_flex().flex_none().children(done.map((i) => this.doneRow(i, now, t))))))
        .when(Boolean(this.actError), (el) => el.child(div().flex_none().px(2).text_size(11).text_color(t.blocked).child(this.actError)))
        .when(Boolean(this.github), (el) => el.child(div().flex_none().px(2).text_size(11).text_color(t.dim).child(this.github))));
  }
}
