import type { Server, ServerWebSocket, Subprocess } from "bun";
import { Database } from "bun:sqlite";
import { chmodSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmdirSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir, hostname } from "node:os";
import { basename, dirname, extname, isAbsolute, join, relative, resolve, sep } from "node:path";
import {
  DOCKER_FORMAT, MODES, configIn, configView, designConfigIn, contextFile, ownerOf, parseCwd, parseDocker, parseListen, parsePs, defaultsOf, ghOutcome, parseGhLogins, isInside, migrateDb, nextRun, parseGitStatus, parseMarks, parseOscTitle, revealCommand, vscodeCommand, versionAtLeast, parseGithubRemote, parseRefCounts, prFromNode, prQuery, parseWorktreeList, worktreeVerdict, SCAN_PR_FIELDS, safeFileName, scheduleIn, scheduleText, slugify, statusAfterRun, tokenOk, uniqueSlug,
  type ConfigOption, type Pr, type Schedule, type Status, type Verdict, type WorktreeFacts,
  descendants, addTurn, type Turn, accessOf, hostOk, type Access, type LanConfig,
} from "./lib";
import { CLI_HELP, lanApi, lanCli, lanUrls, loginOk, machineNames, pruneLogins, readLan, tlsFiles, type Here } from "./lan";
import { AuthRequired, authenticate, describe, killNow, killTree, probeConfig, sessionExists } from "./acp";
import { DEFAULT_AGENT, agentList, codexAppConfig, onPath, agentName, isBuiltin, isClaude, isKnown, resumeHint, specOf } from "./agents";
import { WORKER_TOOLS, grant, handleMcp, revoke } from "./apptools";
import { designAfterRestart, startDesign } from "./design";
import {
  contractFor, releaseAgent, DEFAULT_BACKGROUND_HOURS, DEFAULT_STARTED_PER_TURN, terminalContract, agentConfigs, modelPick, answerPermission, applyConfig, backgroundCount, backgroundTasks, cancelRouting, changeRepo, closeAgent, closeAgents, metaKey, commandsOf, commitMessage,
  commitOperatorMessage, deliver, fireDue, fireSchedule, interrupt, isGitFolder, isRunning, isScanning, liveAgent, modeOf, newSession, scanError, scanRepo, start, stopAll, worktreeRoot,
} from "./runner";

// No login on this server: it must only ever listen on 127.0.0.1. The network listener (server.json, lan.ts) is a
// second server with logins, on its own port.
export const HOST = "127.0.0.1";
export const PORT = Number(process.env.PORT ?? 4477);
const CHANNEL = process.env.SWITCHBOARD_CHANNEL ?? "stable"; // set by electron/main.js: "beta" in a beta build

// ---------- storage ----------

// Resolved once (macOS /tmp is /private/tmp), so attach_file can compare real paths against it.
mkdirSync(process.env.SWITCHBOARD_HOME ?? join(homedir(), ".switchboard"), { recursive: true });
export const HOME = realpathSync.native(process.env.SWITCHBOARD_HOME ?? join(homedir(), ".switchboard"));
const dbPath = join(HOME, "db.sqlite");
const fresh = !existsSync(dbPath);
export const db = new Database(dbPath);
// WAL: a commit appends to the log instead of syncing the whole journal, ~3 ms → ~0.1 ms on Windows. NORMAL can lose
// the last commits on a power cut but never corrupts the file. busy_timeout: a reader in another process (a backup,
// the sqlite3 shell) makes a write wait instead of failing with SQLITE_BUSY.
db.run("PRAGMA journal_mode = WAL");
db.run("PRAGMA synchronous = NORMAL");
db.run("PRAGMA busy_timeout = 5000");
migrateDb(db);
// The flags of the network setup (--lan, --password, --add-passkey, --logout-all) work on this database and exit
// before any port is bound, so they run next to a live server.
if (process.argv.includes("--help")) { console.log(CLI_HELP); process.exit(0); }
if ((await lanCli(process.argv.slice(2), db, HOME, PORT)) === "exit") process.exit(0);

export type Todo = {
  id: number; project_id: number | null; title: string; status: Status; attention: number; session_id: string | null;
  worktree_path: string | null; pr_number: number | null; last_tool: string | null; last_read_at: string | null; created_at: string; updated_at: string;
  removed_at: string | null; removed_by: string | null; ctx: string | null; plan: string | null; places: string | null;
  mode: string | null; permission: string | null; attention_by: string | null; config: string | null; overrides: string | null;
  agent: string | null; suggestions: string | null; run_started_at: string | null; routing: string | null; routed_at: string | null;
  schedule: string | null; next_run_at: string | null; parent_id: number | null; key: string | null; auto_effort: string | null; design: string | null;
};
export type Session = { no: number; session_id: string; started_at: string; ended_at: string | null; agent: string | null };
export type Project = {
  id: number; name: string; slug: string; local_path: string; agent_prompt: string; created_at: string; mode: string | null; defaults: string | null;
  default_agent: string | null; profile: string | null; profile_at: string | null; profile_edited: number | null;
  independent: number | null; design: string | null;
};

export const now = () => new Date().toISOString();
export const todoRow = (id: number) => db.query("SELECT * FROM todos WHERE id = ?").get(id) as Todo | null;
// A TODO's topic: null before routing and for a TODO without a topic (801).
export const projectRow = (id: number | null) => (id == null ? null : db.query("SELECT * FROM projects WHERE id = ?").get(id) as Project | null);
// work: the file sits in work/, where agents keep output meant for themselves; the Files tab folds those.
export const filesOf = (todoId: number) =>
  (db.query("SELECT id, path, session_no, by_user FROM files WHERE todo_id = ? ORDER BY id").all(todoId) as { id: number; path: string; session_no: number | null; by_user: number | null }[])
    .map((f) => ({ ...f, work: f.path.startsWith(join(artifactDir(todoId), "work") + sep) }));
// A comment is the user's first text (body) and the turns after it, the agent's replies and the user's answers (thread).
export type Comment = { id: number; todo_id: number; root: string; rel: string; path: string; quote: string; line: number | null; body: string; thread: Turn[]; state: "open" | "replied" | "resolved"; created_at: string; replied_at: string | null };
export const commentsOf = (todoId: number, where = "1") =>
  (db.query(`SELECT * FROM comments WHERE todo_id = ? AND ${where} ORDER BY path, line, id`).all(todoId) as (Omit<Comment, "thread"> & { thread: string | null; reply?: unknown })[])
    .map(({ reply, ...c }) => ({ ...c, thread: c.thread ? JSON.parse(c.thread) as Turn[] : [] }));

// Since 801 the folder no longer depends on the topic, so it exists before routing and never moves.
export const artifactDir = (todoId: number) => join(HOME, "data", String(todoId));
export const attachmentsOf = (messageId: number) =>
  db.query("SELECT id, name, path FROM attachments WHERE message_id = ? ORDER BY id").all(messageId) as { id: number; name: string; path: string }[];

// Files the user sends with a message, base64 inside the JSON body (see the content-type check in Bun.serve).
export type Upload = { name: string; data: string };
// Written to <artifact folder>/uploads/<message id>-<n>-<name>, so two pasted "image.png" never collide.
export function saveAttachments(todoId: number, messageId: number, uploads: Upload[]) {
  if (!uploads.length) return;
  const dir = join(artifactDir(todoId), "uploads");
  mkdirSync(dir, { recursive: true });
  uploads.forEach((u, i) => {
    const name = safeFileName(u.name);
    const path = join(dir, `${messageId}-${i + 1}-${name}`);
    writeFileSync(path, Buffer.from(u.data, "base64"));
    db.run("INSERT INTO attachments (message_id, name, path) VALUES (?, ?, ?)", [messageId, name, path]);
  });
}

export const getMeta = (key: string) => (db.query("SELECT value FROM meta WHERE key = ?").get(key) as any)?.value as string | undefined;
export function setMeta(key: string, value: string | null) {
  if (value === null) db.run("DELETE FROM meta WHERE key = ?", [key]);
  else db.run("INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value", [key, value]);
}
const getDraft = (key: string) => (db.query("SELECT body FROM drafts WHERE key = ?").get(key) as any)?.body ?? "";
export function setDraft(key: string, body: string) {
  if (!body.trim()) db.run("DELETE FROM drafts WHERE key = ?", [key]);
  else db.run("INSERT INTO drafts (key, body) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET body = excluded.body", [key, body]);
}
// A pill click: false when the agent no longer offers this text; else logs the pick, before the run's launch events.
function pickSuggestion(id: number, text: string) {
  if (!(JSON.parse(todoRow(id)!.suggestions ?? "[]") as string[]).includes(text)) return false;
  addEvent(id, "suggestion picked", "user", text);
  return true;
}

// 801: artifact folders move once from data/<project slug>/<todo id>/ to data/<todo id>/, and the stored file and
// attachment paths with them. HOME is a real path, so the stored paths start with these folders exactly.
// ponytail: a project slug that is a number ("12") shares its name with TODO 12's new folder; that TODO's folder stays
// and the log says so.
function moveArtifactFolders() {
  if (getMeta("artifact_layout") === "todo-id") return;
  const rows = db.query("SELECT t.id, p.slug FROM todos t JOIN projects p ON p.id = t.project_id ORDER BY t.id").all() as { id: number; slug: string }[];
  let blocked = false;
  for (const r of rows) {
    const a = join(HOME, "data", r.slug, String(r.id)), b = artifactDir(r.id);
    if (!existsSync(a)) continue;
    if (existsSync(b)) { console.error(`artifact folders: ${b} exists already, so ${a} stays where it is`); continue; }
    // Windows refuses to rename a folder while a process holds a file in it open; the next start tries again.
    try { renameSync(a, b); } catch (e) { blocked = true; console.error(`artifact folders: could not move ${a} (${(e as any).code}), it stays until the next start`); continue; }
    for (const tbl of ["attachments", "files"])
      db.run(`UPDATE ${tbl} SET path = ? || substr(path, ?) WHERE substr(path, 1, ?) = ?`, [b + sep, a.length + 2, a.length + 1, a + sep]);
    db.run("INSERT INTO events (todo_id, kind, actor, detail, at) VALUES (?, 'moved', 'app', ?, ?)", [r.id, `data/${r.slug}/${r.id}/ → data/${r.id}/`, now()]);
    console.log(`artifact folders: moved data/${r.slug}/${r.id}/ to data/${r.id}/`);
  }
  for (const slug of new Set(rows.map((r) => r.slug))) try { rmdirSync(join(HOME, "data", slug)); } catch {} // only when empty
  if (!blocked) setMeta("artifact_layout", "todo-id");
}

// ---------- live updates (one SSE stream) ----------
// A TODO event carries the TODO's summary and the transcript rows, messages and comments that changed, so the page
// patches them in place. `full` asks the page to refetch the TODO's whole transcript: a write the patches do not cover
// (sessions, files) sets it, so it is never missed.

const clients = new Set<ReadableStreamDefaultController>();
const enc = new TextEncoder();
type TodoNote = { todo: number; full: boolean; events: Set<number>; messages: Set<number>; comments: boolean };
// One change often writes a status, a message and an event; they go out together, 50 ms after the first.
const outbox = new Map<string, object | TodoNote>();
let flushing: Promise<void> = Promise.resolve();
const send = (s: string) => { for (const c of clients) try { c.enqueue(enc.encode(`data: ${s}\n\n`)); } catch { clients.delete(c); } };
function queue(key: string, ev: object) {
  outbox.set(key, ev);
  if (outbox.size === 1) setTimeout(() => { flushing = flushing.then(flush, flush); }, 50);
}
// seq numbers the flushes. The rows a flush sends are read in the same tick its number is taken (before any await),
// and GET /api/todos/:id reports the number current when it read the transcript: the page drops a patch that is
// not newer than the transcript it loaded meanwhile.
let seq = 0;
export const flushSeq = () => seq;
async function flush() {
  const batch = [...outbox.values()];
  outbox.clear();
  const n = ++seq;
  const out = await Promise.all(batch.map(async (ev: any) => {
    if (typeof ev.todo !== "number") return JSON.stringify(ev);
    const note = ev as TodoNote;
    const events = note.full || !note.events.size ? undefined
      : (db.query(`SELECT id, kind, actor, detail, at, session_no, meta FROM events WHERE id IN (${[...note.events].join(",")})`).all() as any[])
        .map((e) => ({ ...e, meta: e.meta ? JSON.parse(e.meta) : null }));
    const messages = note.full || !note.messages.size ? undefined : [...note.messages].map(messageOut).filter((m) => m);
    const comments = note.full || !note.comments ? undefined : commentsOf(note.todo);
    const [todo] = await summaries("t.id = ?", [note.todo]);
    // A TODO deleted meanwhile has no summary: the page refetches the list.
    return JSON.stringify(todo ? { type: "todo", id: note.todo, seq: n, todo, events, messages, comments, full: note.full || undefined } : { type: "todos" });
  }));
  for (const s of out) send(s);
}
export function emit(ev: any) {
  if (ev.type === "todo") return noteTodo(ev.id, "summary");
  queue(JSON.stringify(ev), ev);
}
// `full`: the transcript may have changed anywhere; a number: that event row changed; "comments": the TODO's comments;
// "summary": only the todos row. `git` (all but a git refresh's own note, a draft and a comment) marks the worktree's
// git state for a new look.
export function noteTodo(id: number, part: "full" | "summary" | "comments" | number, git = true) {
  const p = todoNote(id, git);
  if (part === "full") p.full = true;
  else if (part === "comments") p.comments = true;
  else if (typeof part === "number") p.events.add(part);
}
// Messages of a TODO added or changed (state, session); the operator's own messages refetch the operator chat.
export function noteMessages(todoId: number | null, ids: number[]) {
  if (todoId === null) return emit({ type: "operator" });
  const p = todoNote(todoId);
  for (const id of ids) p.messages.add(id);
}
function todoNote(id: number, git = true) {
  const key = `todo:${id}`;
  let p = outbox.get(key) as TodoNote | undefined;
  if (!p) queue(key, p = { todo: id, full: false, events: new Set(), messages: new Set(), comments: false });
  if (git) gitTouched(id);
  return p;
}
export const changed = (todoId: number | null) => todoId === null ? emit({ type: "operator" }) : noteTodo(todoId, "full");

// `touch` = false for changes that must not move the TODO up its lane (last tool, read marker).
export function setTodo(id: number, fields: Partial<Todo>, touch = true) {
  const f: Record<string, any> = touch ? { ...fields, updated_at: now() } : fields;
  const keys = Object.keys(f);
  if (keys.length) db.run(`UPDATE todos SET ${keys.map((k) => `${k} = ?`).join(", ")} WHERE id = ?`, [...keys.map((k) => f[k]), id]);
  noteTodo(id, "summary");
}
// The live session's number (items 68, 77): agent and app messages, events and files belong to the session they
// happen in; a user message gets its session when it is delivered (take() in runner.ts).
export const liveSessionNo = (todoId: number | null) =>
  todoId === null ? null : ((db.query("SELECT MAX(no) AS n FROM sessions WHERE todo_id = ?").get(todoId) as any)?.n ?? null) as number | null;
export const sessionsOf = (todoId: number) =>
  db.query("SELECT no, session_id, started_at, ended_at, agent FROM sessions WHERE todo_id = ? ORDER BY no").all(todoId) as Session[];
export function addMessage(todoId: number | null, author: string, body: string, state = "delivered", fileId: number | null = null, via: string | null = null) {
  const at = now();
  const id = Number(db.run(
    "INSERT INTO messages (todo_id, author, body, state, file_id, committed_at, delivered_at, session_no, via) VALUES (?,?,?,?,?,?,?,?,?)",
    [todoId, author, body, state, fileId, at, state === "delivered" ? at : null, state === "delivered" ? liveSessionNo(todoId) : null, via],
  ).lastInsertRowid);
  if (todoId !== null) db.run("UPDATE todos SET updated_at = ? WHERE id = ?", [at, todoId]);
  noteMessages(todoId, [id]);
  return id;
}
export function addEvent(todoId: number | null, kind: string, actor: string, detail: string | null = null, meta: object | null = null) {
  const id = Number(db.run("INSERT INTO events (todo_id, kind, actor, detail, at, session_no, meta) VALUES (?,?,?,?,?,?,?)",
    [todoId, kind, actor, detail, now(), liveSessionNo(todoId), meta && JSON.stringify(meta)]).lastInsertRowid);
  if (todoId === null) changed(null); else noteTodo(todoId, id);
  return id;
}
// A transcript row that grows while the agent works (a tool call's status, input, diff and output; the plan).
export function setEvent(id: number, todoId: number, detail: string | null, meta: object | null) {
  db.run("UPDATE events SET detail = ?, meta = ? WHERE id = ?", [detail, meta && JSON.stringify(meta), id]);
  noteTodo(todoId, id);
}

// ---------- shell ----------

async function sh(cmd: string[], opts: { env?: Record<string, string>; timeout?: number; verbatim?: boolean } = {}) {
  const p = Bun.spawn(cmd, { stdin: "ignore", stdout: "pipe", stderr: "pipe", env: opts.env && { ...process.env, ...opts.env }, timeout: opts.timeout, windowsVerbatimArguments: opts.verbatim });
  const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  return { ok: code === 0, code, out: out.trim(), err: err.trim() || out.trim() };
}

// Shows a file in Finder / Explorer. Not awaited: Explorer exits with 1 even when it opened the window.
// Verbatim arguments only matter on Windows; see revealCommand.
function reveal(file: string) {
  if (!existsSync(file)) throw httpError(404, `${file} no longer exists on disk`);
  try { Bun.spawn(revealCommand(process.platform, file), { stdin: "ignore", stdout: "ignore", stderr: "ignore", windowsVerbatimArguments: true }); }
  catch (e: any) { throw httpError(500, `could not open the folder: ${e.message}`); }
  return json({ ok: true });
}

// ---------- git state of a worktree (local, cached per path) ----------

export type GitState = ReturnType<typeof parseGitStatus> & ReturnType<typeof parseRefCounts>;
// Two git processes, ~0.03 s each. --no-optional-locks: a plain `git status` may rewrite the index and hold
// .git/index.lock, which would fail a `git commit` the agent runs in the same worktree at that moment.
// null when the worktree is gone or not a repository.
export async function gitState(wt: string): Promise<GitState | null> {
  const st = await sh(["git", "-C", wt, "--no-optional-locks", "status", "--porcelain=v2", "--branch"]);
  if (!st.ok) return null;
  const s = parseGitStatus(st.out);
  const refs = ["refs/remotes/origin/HEAD", ...(s.branch ? [`refs/remotes/origin/${s.branch}`] : [])];
  const r = await sh(["git", "-C", wt, "for-each-ref", "--format=%(refname) %(symref:short) %(ahead-behind:HEAD)", ...refs]);
  return { ...s, ...parseRefCounts(r.ok ? r.out : "", s.branch) };
}

// The list reads git state from this cache, so a list fetch starts no git process once a path was seen. A change to
// the TODO (an agent's tool call, a status) or terminal input marks its worktree for a new look, at most one per
// second per path; a read of an entry older than GIT_TTL_MS does too, for changes made outside the app. A new look
// that finds a different state sends the TODO's summary again.
type GitEntry = { value: GitState | null; at: number; run: Promise<void> | null; again: boolean; timer: Timer | null };
const gitCache = new Map<string, GitEntry>();
const GIT_MIN_MS = 1000, GIT_TTL_MS = 10_000;
function gitLook(wt: string, e: GitEntry): Promise<void> {
  if (e.run) { e.again = true; return e.run; }
  e.run = (async () => {
    const before = JSON.stringify(e.value), first = !e.at;
    const v = await gitState(wt).catch(() => null);
    e.value = v;
    e.at = Date.now();
    e.run = null;
    if (!first && JSON.stringify(v) !== before)
      for (const r of db.query("SELECT id FROM todos WHERE worktree_path = ?").all(wt) as { id: number }[]) noteTodo(r.id, "summary", false);
    if (e.again) { e.again = false; gitSoon(wt); }
  })();
  return e.run;
}
function gitSoon(wt: string) {
  const e = gitCache.get(wt);
  if (!e) return; // never read: the next read looks
  if (e.run) { e.again = true; return; }
  if (e.timer) return;
  e.timer = setTimeout(() => { e.timer = null; void gitLook(wt, e); }, Math.max(0, e.at + GIT_MIN_MS - Date.now()));
}
export async function cachedGitState(wt: string): Promise<GitState | null> {
  let e = gitCache.get(wt);
  if (!e) gitCache.set(wt, e = { value: null, at: 0, run: null, again: false, timer: null });
  if (!e.at) { await (e.run ?? gitLook(wt, e)); return e.value; }
  if (Date.now() - e.at > GIT_TTL_MS) gitSoon(wt);
  return e.value;
}
const worktreeOf = (id: number) => (db.query("SELECT worktree_path FROM todos WHERE id = ?").get(id) as { worktree_path: string | null } | null)?.worktree_path;
function gitTouched(todoId: number) {
  const wt = worktreeOf(todoId);
  if (wt) gitSoon(wt);
}

// ---------- pull requests (GitHub, refreshed every 2 minutes and after each run, never on a list fetch) ----------

type GhError = { kind: "no network" | "gh access failed" | "unclear"; why: string };
type PrStore = { at: string | null; byBranch: Map<string, Pr>; byNumber: Map<number, Pr>; error: GhError | null };
const prStore = new Map<number, PrStore>(); // project id -> the last result; an error keeps the last good PRs
const prInFlight = new Map<number, Promise<void>>();
const ghLoginOf = new Map<number, string>(); // project id -> the gh account that can read its repository
let ghLogins: string[] | null = null;        // every gh account on this machine; read once, again after an access failure

// One call per project for all its worktree TODOs. Each gh account sees only its own repositories, so the call runs
// as each logged-in account in turn (GH_TOKEN for that call only; the active `gh` account is never switched).
export function refreshPrs(projectId: number) {
  let p = prInFlight.get(projectId);
  if (!p) {
    p = fetchPrs(projectId).catch((e) => console.error(`PR refresh for project ${projectId}: ${e?.message ?? e}`)).finally(() => prInFlight.delete(projectId));
    prInFlight.set(projectId, p);
  }
  return p;
}
// A TODO is looked up when it has a worktree (by its branch) or a PR registered with set_pr (by number, also without a worktree).
const PR_TODOS = "removed_at IS NULL AND (worktree_path IS NOT NULL OR pr_number IS NOT NULL)";
export async function refreshAllPrs() {
  const ids = db.query(`SELECT DISTINCT project_id AS id FROM todos WHERE project_id IS NOT NULL AND ${PR_TODOS}`).all() as { id: number }[];
  await Promise.all(ids.map((r) => refreshPrs(r.id)));
}

async function fetchPrs(projectId: number) {
  const p = projectRow(projectId);
  const todos = db.query(`SELECT worktree_path, pr_number FROM todos WHERE project_id = ? AND ${PR_TODOS}`)
    .all(projectId) as { worktree_path: string | null; pr_number: number | null }[];
  if (!p || !todos.length) return;
  const remote = await sh(["git", "-C", p.local_path, "remote", "get-url", "origin"]);
  const repo = remote.ok ? parseGithubRemote(remote.out) : null;
  if (!repo) return; // not on GitHub: no PR line
  const numbers = [...new Set(todos.map((t) => t.pr_number).filter((n): n is number => !!n))];
  const branches = [...new Set((await Promise.all(todos.flatMap((t) => (!t.pr_number && t.worktree_path ? [cachedGitState(t.worktree_path)] : []))))
    .map((g) => g?.branch).filter((b): b is string => !!b))];
  if (!numbers.length && !branches.length) return;
  const prev = prStore.get(projectId) ?? { at: null, byBranch: new Map(), byNumber: new Map(), error: null };
  const o = await ghRepoQuery(projectId, repo, prQuery(branches.length, numbers.length),
    [...branches.flatMap((b, i) => ["-f", `b${i}=${b}`]), ...numbers.flatMap((n, i) => ["-F", `n${i}=${n}`])]);
  const next: PrStore = "error" in o ? { ...prev, error: o.error } : {
    at: now(), error: null,
    byBranch: new Map(branches.flatMap((b, i) => (newest(o.repo, i) ? [[b, prFromNode(newest(o.repo, i))]] : []))),
    byNumber: new Map(numbers.flatMap((n, i) => (o.repo[`n${i}`] ? [[n, prFromNode(o.repo[`n${i}`])]] : []))),
  };
  prStore.set(projectId, next);
  // The list refetches only when a PR or the error changed; the 2-minute refresh mostly finds nothing new.
  if (prSig(next) !== prSig(prev)) emit({ type: "todos" });
}
const newest = (repo: any, i: number) => repo[`b${i}`]?.nodes?.[0]; // pullRequests(...) returns a list
const prSig = (s: PrStore) => JSON.stringify([!!s.at, [...s.byBranch], [...s.byNumber], s.error]);   // !!at: "no PR" shows after the first check

// One `gh api graphql` call on the repository, for the PR refresh and the worktree scan. Each gh account sees only its
// own repositories, so the call runs as each logged-in account in turn; the one that worked for the project goes first.
async function ghRepoQuery(projectId: number, repo: NonNullable<ReturnType<typeof parseGithubRemote>>, query: string, vars: string[]):
  Promise<{ repo: any } | { error: GhError }> {
  const args = ["gh", "api", "graphql", "-f", `query=${query}`, "-f", `o=${repo.owner}`, "-f", `n=${repo.name}`, ...vars];
  let logins: string[];
  try {
    if (!ghLogins) {
      const j = await sh(["gh", "auth", "status", "--json", "hosts"], { timeout: 15_000 });
      const t = j.ok ? null : await sh(["gh", "auth", "status", "--hostname", "github.com"], { timeout: 15_000 });
      ghLogins = parseGhLogins(j.ok ? j.out : null, t ? `${t.out}\n${t.err}` : "");
    }
    logins = ghLogins;
  } catch {
    return { error: { kind: "gh access failed", why: "gh is not installed or did not answer. Install it, run gh auth login, then retry." } };
  }
  const known = ghLoginOf.get(projectId);
  for (const login of known ? [known, ...logins.filter((l) => l !== known)] : logins) {
    const token = await sh(["gh", "auth", "token", "--user", login], { timeout: 15_000 });
    if (!token.ok) continue;
    const r = await sh(args, { env: { GH_TOKEN: token.out }, timeout: 15_000 });
    const o = ghOutcome(r.code, r.out, r.err);
    if ("error" in o && o.error === "no access") continue;
    if ("error" in o)
      return { error: o.error === "no network" ? { kind: "no network", why: "Can't reach github.com." }
        : { kind: "unclear", why: `gh answered, but not in a form Switchboard can read (${o.detail}). Usually passes on the next try.` } };
    ghLoginOf.set(projectId, login);
    return o;
  }
  ghLogins = null; // a `gh auth login` since then is seen on the next try
  ghLoginOf.delete(projectId);
  return { error: { kind: "gh access failed", why: `gh could not open ${repo.owner}/${repo.name} with any logged-in account (${logins.join(", ") || "none"}). Run gh auth login, then retry.` } };
}

// ---------- worktree scan (Settings › Worktrees) ----------

// A row is a worktree (key: its path) or a local branch no worktree has checked out (key: "<repo folder>#<branch>").
type WorktreeRow = WorktreeFacts & Verdict & {
  key: string; kind: "worktree" | "branch"; project: string; repo: string; path: string | null; kb: number | null; last_commit: string | null };
let worktreeScan: { at: string; rows: WorktreeRow[]; errors: string[] } | null = null;  // the last scan, kept until the next
let worktreeScanning: Promise<void> | null = null;

// Commits of `ref` on no remote branch, minus the PR's: a merged PR's branch is often deleted on GitHub, so its
// commits are then on no remote, but GitHub keeps them in the PR. "<sha8> <subject>" each.
async function localOnly(dir: string, ref: string, pr: any) {
  const inPr = new Set<string>((pr?.commits?.nodes ?? []).map((c: any) => c.commit.oid));
  const log = await sh(["git", "-C", dir, "log", "--no-merges", "--format=%H %s", ref, "--not", "--remotes"]);
  return log.ok && log.out ? log.out.split("\n").filter((l) => !inPr.has(l.slice(0, 40))).map((l) => l.slice(0, 8) + l.slice(40)) : [];
}
const prOf = (n: any): WorktreeFacts["pr"] => n ? { number: n.number, url: n.url, state: String(n.state).toLowerCase() as "open" | "merged" | "closed" } : null;

// Every git worktree of every topic folder that is a git repository, except the main checkouts, and every local branch
// that no worktree has checked out, except the default branch. Read-only: git and gh only read, and `du` measures.
// One GraphQL call per repository finds each branch's newest PR with its commits; a branch named pr-<n> or pr-<n>-head
// (made by `git fetch origin pull/<n>/head:pr-<n>`) is looked up as PR <n>.
// ponytail: `du -sk` takes ~1 s on a 550 MB worktree; runs on the button only, results kept in memory.
function scanWorktrees() {
  return worktreeScanning ??= (async () => {
    const errors: string[] = [], rows: WorktreeRow[] = [];
    // git prints real paths (/private/tmp/…); a TODO's path is as the agent gave it (/tmp/…)
    const real = (f: string) => { try { return realpathSync(f); } catch { return f; } };
    const todos = (db.query("SELECT id, worktree_path, removed_at FROM todos WHERE worktree_path IS NOT NULL").all() as { id: number; worktree_path: string; removed_at: string | null }[])
      .map((t) => ({ ...t, worktree_path: real(t.worktree_path) }));
    const seen = new Set<string>();   // two topics on one folder list it once
    for (const p of db.query("SELECT id, name, local_path FROM projects ORDER BY name").all() as { id: number; name: string; local_path: string }[]) {
      const list = await sh(["git", "-C", p.local_path, "worktree", "list", "--porcelain"]);
      if (!list.ok) continue;   // not a git repository
      const all = parseWorktreeList(list.out), repoDir = all[0]!.path;
      if (seen.has(repoDir)) continue;
      seen.add(repoDir);
      const wts = all.slice(1);
      const [heads, def] = await Promise.all([
        sh(["git", "-C", repoDir, "for-each-ref", "--format=%(refname:short)", "refs/heads"]),
        sh(["git", "-C", repoDir, "symbolic-ref", "--short", "refs/remotes/origin/HEAD"]),
      ]);
      const out = new Set([...all.map((w) => w.branch), def.ok ? def.out.replace(/^origin\//, "") : "main", "main", "master"]);
      const loose = (heads.ok && heads.out ? heads.out.split("\n") : []).filter((b) => !out.has(b));
      const remote = await sh(["git", "-C", repoDir, "remote", "get-url", "origin"]);
      const repo = remote.ok ? parseGithubRemote(remote.out) : null;
      const prNo = (b: string) => Number(b.match(/^pr-(\d+)(?:-head)?$/)?.[1]) || null;
      const branches = [...new Set([...wts.map((w) => w.branch), ...loose].filter((b): b is string => !!b && !prNo(b)))];
      const numbers = [...new Set(loose.map(prNo).filter((n): n is number => !!n))];
      const prs = new Map<string, any>();
      if (repo && (branches.length || numbers.length)) {
        const o = await ghRepoQuery(p.id, repo, prQuery(branches.length, numbers.length, SCAN_PR_FIELDS),
          [...branches.flatMap((b, i) => ["-f", `b${i}=${b}`]), ...numbers.flatMap((n, i) => ["-F", `n${i}=${n}`])]);
        if ("error" in o) errors.push(`${p.name}: ${o.error.why}`);
        else {
          branches.forEach((b, i) => { const n = o.repo[`b${i}`]?.nodes?.[0]; if (n) prs.set(b, n); });
          numbers.forEach((n, i) => { if (o.repo[`n${i}`]) prs.set(`#${n}`, o.repo[`n${i}`]); });
        }
      }
      const prFor = (b: string | null) => !b ? null : prs.get(prNo(b) ? `#${prNo(b)}` : b) ?? null;
      const row = (f: WorktreeFacts, r: Omit<WorktreeRow, keyof WorktreeFacts | keyof Verdict | "project" | "repo">): WorktreeRow =>
        ({ ...f, ...worktreeVerdict(f), ...r, project: p.name, repo: repoDir });
      rows.push(...await Promise.all(wts.map(async (w) => {
        const node = prFor(w.branch);
        const [st, only, last, du] = w.prunable ? [] : await Promise.all([
          sh(["git", "-C", w.path, "--no-optional-locks", "status", "--porcelain"]),
          localOnly(w.path, "HEAD", node),
          sh(["git", "-C", w.path, "log", "-1", "--format=%cI"]),
          sh(["du", "-sk", w.path]),
        ]);
        return row({
          prunable: w.prunable, locked: w.locked, branch: w.branch, changed: st?.ok && st.out ? st.out.split("\n") : [], localOnly: only ?? [],
          pr: prOf(node), todos: todos.filter((t) => t.worktree_path === w.path).map((t) => ({ id: t.id, removed: !!t.removed_at })),
        }, { key: w.path, kind: "worktree", path: w.path, kb: du?.ok ? Number(du.out.split(/\s/)[0]) : null, last_commit: last?.ok ? last.out : null });
      })));
      rows.push(...await Promise.all(loose.map(async (b) => {
        const node = prFor(b);
        const [only, last] = await Promise.all([localOnly(repoDir, `refs/heads/${b}`, node), sh(["git", "-C", repoDir, "log", "-1", "--format=%cI", `refs/heads/${b}`])]);
        return row({ prunable: false, locked: false, branch: b, changed: [], localOnly: only, pr: prOf(node), todos: [], branchOnly: true },
          { key: `${repoDir}#${b}`, kind: "branch", path: null, kb: null, last_commit: last.ok ? last.out : null });
      })));
    }
    worktreeScan = { at: now(), rows, errors };
  })().finally(() => { worktreeScanning = null; });
}

// Deletes the rows the user ticked, after a fresh scan. A Can remove row goes; a Check first row only with force, and
// only when its reasons still read as the user saw them (`seen`) when confirming what is lost. A Keep row, a locked
// worktree or a key the scan no longer finds is refused.
// A worktree goes with `git worktree remove` (--force when forced: it has changed files), then its branch with
// `git branch -D`: -d refuses a squash-merged branch, and the verdict already checked that no commit exists only there.
async function deleteWorktrees(items: { key: string; force: boolean; seen: string }[]) {
  await scanWorktrees();
  const done: string[] = [], failed: { key: string; why: string }[] = [];
  for (const { key, force, seen } of items) {
    const r = worktreeScan!.rows.find((x) => x.key === key), said = r?.reasons.join(" · ");
    const why = !r ? "not found in a fresh scan" : r.verdict === "keep" ? `kept: ${said}` : r.locked ? "locked"
      : r.verdict === "check" && !force ? `check first: ${said}`
      : r.verdict === "check" && said !== seen ? `changed since you confirmed: ${said}` : null;
    if (why || !r) { failed.push({ key, why: why! }); continue; }
    const git = (...a: string[]) => sh(["git", "-C", r.repo, ...a], { timeout: 120_000 });
    let res = r.prunable ? await git("worktree", "prune")
      : r.kind === "worktree" ? await git("worktree", "remove", ...(force ? ["--force"] : []), r.path!) : { ok: true, err: "" };
    if (res.ok && r.branch && !r.prunable) res = await git("branch", "-D", r.branch);
    if (res.ok) done.push(key); else failed.push({ key, why: res.err.split("\n")[0]! });
  }
  if (worktreeScan) worktreeScan.rows = worktreeScan.rows.filter((x) => !done.includes(x.key));
  return { done, failed, scan: worktreeScan };
}

// ---------- read models ----------

const SUMMARY_SQL = `
SELECT t.*, p.name AS project_name,
  (SELECT COUNT(*) FROM messages m WHERE m.todo_id = t.id) AS message_count,
  (SELECT COUNT(*) FROM messages m WHERE m.todo_id = t.id AND m.state = 'queued') AS queued_count,
  (SELECT COUNT(*) FROM messages m WHERE m.todo_id = t.id AND m.state = 'pending') AS pending_count,
  (SELECT COUNT(*) FROM attachments a JOIN messages m ON m.id = a.message_id WHERE m.todo_id = t.id AND m.state = 'pending') AS pending_attachments,
  (SELECT COUNT(*) FROM sessions s WHERE s.todo_id = t.id) AS session_count,
  (SELECT author FROM messages m WHERE m.todo_id = t.id ORDER BY m.id LIMIT 1) AS creator,
  EXISTS (SELECT 1 FROM messages m WHERE m.todo_id = t.id AND m.author = 'agent'
          AND (t.last_read_at IS NULL OR m.committed_at > t.last_read_at)) AS unread,
  EXISTS (SELECT 1 FROM drafts d WHERE d.key = 'todo:' || t.id) AS has_draft,
  (SELECT json_object('author', author, 'body', body, 'at', committed_at,
     'files', (SELECT group_concat(name, ', ') FROM (SELECT name FROM attachments a WHERE a.message_id = m.id ORDER BY a.id))) FROM messages m
   WHERE m.todo_id = t.id ORDER BY m.id DESC LIMIT 1) AS last_message,
  (SELECT json_object('body', body, 'at', committed_at) FROM messages m
   WHERE m.todo_id = t.id AND m.author = 'agent' ORDER BY m.id DESC LIMIT 1) AS last_agent_message,
  (SELECT json_group_array(path) FROM (SELECT path FROM files f WHERE f.todo_id = t.id ORDER BY f.id)) AS file_paths,
  (SELECT json_object('kind', kind, 'detail', detail, 'at', at) FROM events e
   WHERE e.todo_id = t.id AND e.kind IN ('scheduled run', 'schedule skipped') ORDER BY e.id DESC LIMIT 1) AS schedule_last
FROM todos t LEFT JOIN projects p ON p.id = t.project_id`;

// Item 136: the TODO shows running only for the agent's background tasks, between turns.
const backgroundWait = (r: { id: number; status: string }) => r.status === "running" && !isRunning(r.id) && backgroundCount(r.id) > 0;

// Git state comes from cachedGitState, PRs from prStore in memory: a list fetch runs no git or gh process.
export async function summaries(where = "1", args: any[] = []) {
  const rows = db.query(`${SUMMARY_SQL} WHERE ${where} ORDER BY t.updated_at DESC`).all(...args) as any[];
  return Promise.all(rows.map(async ({ file_paths, ctx, permission, config, overrides, auto_effort, suggestions, routing, schedule, schedule_last, places, ...r }) => {
    const names = (JSON.parse(file_paths) as string[]).map((p) => basename(p));
    const git = r.worktree_path ? await cachedGitState(r.worktree_path) : null;
    const store = prStore.get(r.project_id);
    // set_pr wins over the branch: a review worktree's local branch need not match the PR's head branch.
    const pr = store ? (r.pr_number ? store.byNumber.get(r.pr_number) : git?.branch ? store.byBranch.get(git.branch) : null) : null;
    return {
      ...r, agent: r.agent || DEFAULT_AGENT, attention: !!r.attention, unread: !!r.unread, has_draft: !!r.has_draft,
      last_message: r.last_message ? JSON.parse(r.last_message) : null,
      last_agent_message: r.last_agent_message ? JSON.parse(r.last_agent_message) : null,
      file_names: names, file_count: names.length, ctx: ctx ? JSON.parse(ctx) : null, plan: r.plan ? JSON.parse(r.plan) : null,
      permission: permission ? JSON.parse(permission) : null,
      config: config ? JSON.parse(config) : null, overrides: overrides ? JSON.parse(overrides) : {}, auto_effort: auto_effort ? JSON.parse(auto_effort) : null,
      suggestions: suggestions ? JSON.parse(suggestions) : null, routing: routing ? JSON.parse(routing) : null,
      design: r.design ? JSON.parse(r.design) : null,   // item 151: Design on the author, {of} on the reviewer
      // Change topic: the worktree, branch and PR each other topic keeps for this TODO.
      places: Object.entries(places ? JSON.parse(places) : {}).map(([k, v]: [string, any]) => ({ project_id: k === "none" ? null : Number(k), ...v })),
      // Item 144: the schedule, its chip text, and its last firing (run or skipped) for the chip's amber state.
      schedule: schedule ? JSON.parse(schedule) : null, schedule_text: schedule ? scheduleText(JSON.parse(schedule)) : null,
      schedule_last: schedule_last ? JSON.parse(schedule_last) : null,
      branch: git?.branch ?? null, git, pr: pr ? { ...pr, via: r.pr_number ? "set_pr" : null } : null,
      pr_checked_at: store?.at ?? null, gh_error: store?.error ?? null,
      // Item 136: the agent's background tasks still running, and whether the TODO shows running only for them.
      background: backgroundCount(r.id), background_wait: backgroundWait(r), background_tasks: backgroundTasks(r.id),
    };
  }));
}

// ---------- ports (item 148): what listens on a TCP port, and which TODO or topic folder it runs in ----------

// `since`: a process's start; a container has Docker's own text ("17 hours ago") in `age` instead.
type PortRow = { kind: "process" | "container"; key: string; ports: number[]; name: string; command: string; folder: string; since: string | null; age: string;
  todo_id: number | null; project_id: number | null; self: boolean; agent: boolean };
// The last scan's rows: Stop only acts on a pid or container it listed, never on one the request names on its own.
let lastScan: PortRow[] = [];

async function scanPorts() {
  if (process.platform === "win32") return { unsupported: true, rows: [], docker: "not checked", at: now(), home: homedir() };
  // lsof exits 1 when nothing listens; the output is still read.
  const listen = parseListen((await sh(["lsof", "-nP", "-iTCP", "-sTCP:LISTEN", "-Fpcn"], { timeout: 15_000 })).out);
  const pids = listen.map((l) => l.pid);
  const [cwd, ps, dk, tree] = await Promise.all([
    pids.length ? sh(["lsof", "-a", "-p", pids.join(","), "-d", "cwd", "-Fn"], { timeout: 15_000 }).then((r) => parseCwd(r.out)) : new Map<number, string>(),
    sh(["/bin/ps", "-A", "-o", "pid=,etime=,command="]).then((r) => parsePs(r.out)),
    Bun.which("docker") ? sh(["docker", "ps", "--format", DOCKER_FORMAT], { timeout: 10_000 }) : null,
    sh(["/bin/ps", "-A", "-o", "pid=,ppid="]).then((r) => new Set(descendants(r.out, process.pid))),
  ]);
  // An agent's own process (Claude Code listens for its IDE and MCP links): a `claude` this server started. Stopping it
  // breaks the run, so the row offers no Stop; the user stops the run in the TODO.
  const isAgent = (pid: number, name: string) => tree.has(pid) && /^claude\b/i.test(name);
  // lsof reports real paths (macOS /var is /private/var), so the stored folders are resolved too.
  const real = (p: string) => { try { return realpathSync(p); } catch { return p; } };
  const todos = (db.query("SELECT id, worktree_path FROM todos WHERE removed_at IS NULL AND worktree_path IS NOT NULL").all() as { id: number; worktree_path: string }[])
    .map((t) => ({ ...t, worktree_path: real(t.worktree_path) }));
  const projects = (db.query("SELECT id, local_path FROM projects").all() as { id: number; local_path: string }[]).map((p) => ({ ...p, local_path: real(p.local_path) }));
  const containers = dk?.ok ? parseDocker(dk.out) : [];
  // A published container port also listens in Docker's own process (OrbStack, Docker Desktop): the container's row shows it.
  const taken = new Set(containers.flatMap((c) => c.ports));
  const rows: PortRow[] = [
    ...listen.map((l) => ({ ...l, ports: l.ports.filter((p) => !taken.has(p)) })).filter((l) => l.ports.length).map((l) => {
      const folder = cwd.get(l.pid) ?? "", p = ps.get(l.pid);
      return { kind: "process" as const, key: String(l.pid), ports: l.ports, name: l.name, command: p?.command ?? "", folder,
        since: p ? new Date(Date.now() - p.secs * 1000).toISOString() : null, age: "",
        ...ownerOf(folder, todos, projects), self: l.pid === process.pid || l.pid === process.ppid, agent: isAgent(l.pid, l.name) };
    }),
    ...containers.filter((c) => c.ports.length).map((c) => ({ kind: "container" as const, key: c.name, ports: c.ports, name: c.name, command: c.image,
      folder: c.folder, since: null, age: c.age, ...ownerOf(c.folder, todos, projects), self: false, agent: false })),
  ].sort((a, b) => a.ports[0]! - b.ports[0]!);
  lastScan = rows;
  const docker = !dk ? "not installed" : dk.ok ? "ok" : "not running";
  return { unsupported: false, rows, docker, at: now(), home: homedir() };
}

// Stop: a process and the processes it started (SIGTERM, SIGKILL 5 s later), or `docker stop` for a container.
async function stopPort(kind: string, key: string) {
  const row = lastScan.find((r) => r.kind === kind && r.key === key);
  if (!row) throw httpError(409, "not in the last scan: scan again");
  if (row.self) throw httpError(400, "that is Switchboard itself");
  if (row.agent) throw httpError(400, "that is an agent: stop its run in the TODO");
  if (kind === "container") {
    const r = await sh(["docker", "stop", key], { timeout: 30_000 });
    if (!r.ok) throw httpError(500, `docker stop failed: ${r.err}`);
  } else await killTree(Number(key), "SIGTERM");
  lastScan = lastScan.filter((r) => r !== row);
  return json({ ok: true });
}

function messageOut(id: number) {
  const m = db.query(`SELECT m.id, m.author, m.body, m.state, m.committed_at AS at, m.file_id, m.session_no, m.via, f.path AS file_path
    FROM messages m LEFT JOIN files f ON f.id = m.file_id WHERE m.id = ?`).get(id) as any;
  if (!m) return null;   // its TODO was deleted before a patch read it
  const { file_path, ...rest } = m;
  return { ...rest, file_name: file_path ? basename(file_path) : null, attachments: attachmentsOf(id).map(({ id, name, path }) => ({ id, name, size: Bun.file(path).size })) };
}

function fileOut(f: { id: number; path: string; session_no: number | null; by_user: number | null; work: boolean }) {
  try {
    // Images, binaries and files over MAX_TEXT have no line count; the list shows their size instead (the same test as fileFacts).
    const st = statSync(f.path), image = IMAGE_EXT.test(f.path) && !/\.svg$/i.test(f.path);
    const buf = image || st.size > MAX_TEXT ? null : readFileSync(f.path);
    const lines = buf && !buf.subarray(0, 8192).includes(0) ? buf.toString("utf8").trimEnd().split("\n").length : null;
    return { id: f.id, name: basename(f.path), path: f.path, session_no: f.session_no, by_user: !!f.by_user, work: f.work, lines, size: st.size, mtime: st.mtimeMs };
  } catch {
    return { id: f.id, name: basename(f.path), path: f.path, session_no: f.session_no, by_user: !!f.by_user, work: f.work, lines: null, mtime: null }; // deleted on disk
  }
}

// Item 85: every file in the artifact folder is a TODO file, also one written from a terminal. Files no session
// registered get session_no NULL ("added outside a session"). uploads/ (attachments), terminal/ (context) and archive/
// (files the user removed) are skipped. A file gone from disk leaves the list, with its comments.
// Symlinks are skipped: they could point the editor at files outside the folder, or loop.
// ponytail: stops after 500 files; an artifact folder holds plans and notes, not a checkout.
function registerDiskFiles(t: Todo) {
  const dir = artifactDir(t.id);
  if (!existsSync(dir)) return;
  const found: string[] = [];
  const walk = (d: string, top: boolean) => {
    let names: string[];
    try { names = readdirSync(d); } catch { return; }
    for (const n of names) {
      if (found.length >= 500 || n.startsWith(".") || (top && (n === "uploads" || n === "terminal" || n === "archive"))) continue;
      const p = join(d, n);
      try {
        const st = lstatSync(p);
        if (st.isDirectory()) walk(p, false);
        else if (st.isFile()) found.push(p);
      } catch {}
    }
  };
  walk(realpathSync.native(dir), true);
  for (const p of found) db.run("INSERT OR IGNORE INTO files (todo_id, path) VALUES (?, ?)", [t.id, p]);
  for (const f of filesOf(t.id)) if (!existsSync(f.path)) dropFile(t.id, f.id);
}

// A file's stored path is its real path as the disk spells it (realpathSync.native): on Windows `C:/x` and `c:\X` name
// the same file, and the Files list showed it twice. Rows stored in another spelling are rewritten once at start; a
// row that turns out to be a copy of another moves its comments and messages to that row and goes.
function canonicalFilePaths() {
  if (getMeta("file_paths") === "native") return;
  for (const f of db.query("SELECT id, todo_id, path FROM files ORDER BY id").all() as { id: number; todo_id: number; path: string }[]) {
    let p: string;
    try { p = realpathSync.native(f.path); } catch { continue; }   // gone from disk: registerDiskFiles drops it
    if (p === f.path) continue;
    const keep = db.query("SELECT id FROM files WHERE path = ?").get(p) as { id: number } | null;
    db.transaction(() => {
      db.run("UPDATE comments SET rel = ?, path = ? WHERE root = 'todo' AND rel = ?", [String(keep?.id ?? f.id), p, String(f.id)]);
      if (!keep) return void db.run("UPDATE files SET path = ? WHERE id = ?", [p, f.id]);
      db.run("UPDATE messages SET file_id = ? WHERE file_id = ?", [keep.id, f.id]);
      db.run("DELETE FROM files WHERE id = ?", [f.id]);
    })();
  }
  setMeta("file_paths", "native");
}

function dropFile(todoId: number, fileId: number) {
  db.run("DELETE FROM comments WHERE todo_id = ? AND root = 'todo' AND rel = ?", [todoId, String(fileId)]);
  db.run("DELETE FROM files WHERE id = ?", [fileId]);
  changed(todoId);
}

async function projectOut(p: Project) {
  const [r, g] = await Promise.all([sh(["git", "-C", p.local_path, "remote", "get-url", "origin"]), sh(["git", "-C", p.local_path, "rev-parse", "--git-dir"])]);
  const c = db.query(`SELECT EXISTS (SELECT 1 FROM todos WHERE project_id = ? AND session_id IS NOT NULL) AS locked,
    (SELECT COUNT(*) FROM todos WHERE project_id = ? AND removed_at IS NULL) AS todo_count`).get(p.id, p.id) as any;
  return { ...p, default_agent: p.default_agent ?? DEFAULT_AGENT, defaults: defaultsOf(p.defaults), repo: r.ok ? r.out : null, git: g.ok, locked: !!c.locked, todo_count: c.todo_count,
    profile_edited: !!p.profile_edited, independent: !!p.independent, design: p.design ? JSON.parse(p.design) : null, scanning: isScanning(p.id), scan_error: scanError(p.id) };
}

// ---------- writes shared with runner.ts ----------

// One transaction, so a failed file write leaves no TODO behind. A new TODO has no topic: routing picks it at Start (801).
// `agent` is the agent of the first session (P5); when not given, routing takes the topic's default.
// Item 145: an agent's TODO (`actor` agent) records its creator in parent_id, and its first message says "From T-12"
// (via); `project_id` given (null: no topic) decides the topic now, so Start skips routing. Item 144: `schedule`.
// `title`, from an agent's create_todo, replaces the first instruction as the title; session 1 is told to keep it.
export function createTodo(instruction: string, actor: "user" | "operator" | "agent", uploads: Upload[] = [], agent: string | null = null,
  o: { parent_id?: number | null; key?: string | null; project_id?: number | null; schedule?: Schedule | null; title?: string | null; model?: [string, string] } = {}) {
  const routed = o.project_id !== undefined, p = projectRow(o.project_id ?? null);
  const id = db.transaction(() => {
    const at = now();
    const id = Number(db.run(
      `INSERT INTO todos (title, status, created_at, updated_at, agent, parent_id, key, project_id, routed_at, schedule, next_run_at, overrides)
       VALUES (?, 'not_started', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [o.title || instruction, at, at, agent ?? (routed ? p?.default_agent ?? null : null), o.parent_id ?? null, o.key ?? null, p?.id ?? null, routed ? at : null,
        o.schedule ? JSON.stringify(o.schedule) : null, o.schedule && !o.schedule.paused ? nextRun(o.schedule, new Date())?.toISOString() ?? null : null,
        o.model ? JSON.stringify({ [o.model[0]]: o.model[1] }) : null],
    ).lastInsertRowid);
    const mid = addMessage(id, actor === "user" ? "user" : "user via operator", instruction, "pending", null, o.parent_id ? `T-${o.parent_id}` : null);
    saveAttachments(id, mid, uploads);
    return id;
  })();
  addEvent(id, "created", actor, [o.parent_id && `by T-${o.parent_id}`, routed && `topic ${p?.name ?? "none"}`, o.schedule && `scheduled · ${scheduleText(o.schedule)}`, "not started yet"].filter(Boolean).join(" · "));
  emit({ type: "todos" });
  return id;
}

// Removes a live TODO, for the user, the operator's remove_todo or a worker's remove_todo on a TODO it created (`T-<id>`). Like Esc in Claude Code; queued messages stay queued.
// The agent process ends with the run, or now when idle. Routing that asks ends here; routing that runs ends with its run.
// Either way the TODO is not started again.
export function removeTodo(id: number, by: "user" | "operator" | `T-${number}`) {
  setTodo(id, { removed_at: now(), removed_by: by, suggestions: null });
  addEvent(id, "removed", by.startsWith("T-") ? "agent" : by, by.startsWith("T-") ? `by ${by}` : null);
  if (isRunning(id)) interrupt(id);
  else { closeAgent(id); cancelRouting(id); }
  closeTerms(id); // restoring does not bring them back (item 115)
  emit({ type: "todos" });
}

// Item 144: sets, changes, pauses or removes (null) a TODO's schedule, for the user or a worker's set_schedule (`T-<id>`).
// The next slot counts from now.
export function setSchedule(id: number, s: Schedule | null, by: "user" | `T-${number}`) {
  setTodo(id, { schedule: s && JSON.stringify(s), next_run_at: s && !s.paused ? nextRun(s, new Date())?.toISOString() ?? null : null });
  addEvent(id, "schedule", by === "user" ? "user" : "agent", [!s ? "removed" : s.paused ? "paused" : scheduleText(s), by !== "user" && `by ${by}`].filter(Boolean).join(" · "));
  emit({ type: "todos" });
}

// ---------- migration from auto-coder (only when this database is new) ----------

function migrate() {
  const old = join(homedir(), ".auto-coder", "db.sqlite");
  if (!existsSync(old)) return;
  try {
    const odb = new Database(old, { readonly: true }); // never written: the old reviews and findings are just left behind
    const taken = new Set<string>();
    const projects = odb.query("SELECT name, path FROM projects ORDER BY id").all() as { name: string; path: string }[];
    for (const p of projects) {
      const slug = uniqueSlug(slugify(p.name), taken);
      taken.add(slug);
      db.run("INSERT INTO projects (name, slug, local_path, created_at) VALUES (?, ?, ?, ?)", [p.name, slug, p.path, now()]);
    }
    const prompt = (odb.query("SELECT value FROM settings WHERE key = 'prompt'").get() as any)?.value;
    if (prompt) writeFileSync(join(HOME, "old-review-prompt.md"), prompt);
    odb.close();
    console.log(`imported ${projects.length} projects${prompt ? " and the old review prompt" : ""} from ${old}`);
  } catch (e: any) {
    console.error(`could not import from ${old}: ${e.message}`);
  }
}
if (fresh) migrate();

// ---------- HTTP ----------

const json = (v: unknown, status = 200) => Response.json(v, { status });
const fail = (msg: string, status = 400) => json({ error: msg }, status);
// A permission mode from a request body: null for "not set" (empty or null), the mode when known, undefined when not.
// Claude's modes are known here; another agent's are its own, so any name is taken and the agent reports a miss.
const modeIn = (v: unknown, agent: string | null): string | null | undefined =>
  v == null || v === "" ? null : !isClaude(agent) || MODES.includes(v as any) ? String(v) : undefined;
// A model from a request body (P1) for a TODO or session on `agent`: undefined when not given, a string when not taken.
// A model needs a chosen agent: the topic's default agent is not known before routing.
const modelIn = (v: unknown, agent: string | null): [string, string] | string | undefined =>
  v == null || v === "" ? undefined : !agent ? "pick the agent to pick its model" : modelPick(agent, String(v));
// A project's defaults from a request body, {agent: {config id: value, mode}}, stored as JSON (null when none is set);
// a string when a value is not taken.
function defaultsIn(v: unknown): string | null | { error: string } {
  const out: Record<string, Record<string, string>> = {};
  for (const [agent, d] of Object.entries(v && typeof v === "object" && !Array.isArray(v) ? v : {})) {
    if (!isKnown(agent)) return { error: `no agent ${agent}` };
    const config: Record<string, string> = configIn(d);
    const mode = modeIn((d as any)?.mode, agent);
    if (mode === undefined) return { error: `mode must be one of ${MODES.join(", ")}` };
    if (mode && !(isClaude(agent) && mode === "auto")) config.mode = mode; // auto is Claude's default anyway
    if (Object.keys(config).length) out[agent] = config;
  }
  return Object.keys(out).length ? JSON.stringify(out) : null;
}
// Item 151: a topic's design review settings, stored as JSON (null when none is set); { error } when a value is not taken.
const designIn = (v: unknown): string | null | { error: string } => {
  const d = designConfigIn(v, isKnown);
  return typeof d === "string" ? { error: d } : d && JSON.stringify(d);
};
const agentIn = (v: unknown): string | null | undefined => (v == null || v === "" ? null : isKnown(String(v)) ? String(v) : undefined);
// A custom agent's arguments (a list, or one string split on spaces) and environment ({name: value}, or NAME=value lines).
const agentArgs = (v: unknown): string[] => Array.isArray(v) ? v.map(String) : String(v ?? "").split(/\s+/).filter(Boolean);
const agentEnv = (v: unknown): Record<string, string> => v && typeof v === "object" && !Array.isArray(v)
  ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, String(x)]))
  : Object.fromEntries(String(v ?? "").split("\n").map((l) => l.trim()).filter((l) => l.includes("=")).map((l) => [l.slice(0, l.indexOf("=")).trim(), l.slice(l.indexOf("=") + 1)]));
const httpError = (status: number, msg: string) => Object.assign(new Error(msg), { status });

function todoOr404(id: number) {
  const t = todoRow(id);
  if (!t) throw httpError(404, "no such TODO");
  return t;
}
// A config or mode change reaches a live agent process at once (applyConfig). The change is stored either way; what
// the agent did not take (a mode the model lacks) comes back as a warning, and the next turn tries again.
async function applyNow(todoId: number, reset?: string) {
  const a = liveAgent(todoId);
  if (!a) return json({});
  await applyConfig(todoId, a, reset);
  const warning = a.configError || null;
  a.configError = "";
  if (warning) addEvent(todoId, "error", "app", warning);
  return json({ warning });
}
function liveTodo(id: number) {
  const t = todoOr404(id);
  if (t.removed_at) throw httpError(409, "this TODO is removed");
  return t;
}
const expandHome = (p: string) => resolve(p.trim().replace(/^~(?=\/|$)/, homedir()));
// A topic's folder: any existing folder, a git repository or not.
function requireFolder(path: string) {
  let dir = false;
  try { dir = statSync(path).isDirectory(); } catch {}
  if (!dir) throw httpError(400, `${path} is not a folder`);
}
function uploadsIn(v: unknown): Upload[] {
  if (v == null) return [];
  if (!Array.isArray(v) || !v.every((u) => typeof u?.name === "string" && typeof u?.data === "string"))
    throw httpError(400, "attachments must be a list of {name, data}");
  return v;
}

// ---------- worktree and project files (items 101-110) ----------

// A request names a root and a path relative to it. The real path must lie inside the topic's folder or its
// worktree root (item 110; a folder that is not a git repository has none), so the worktree skill's symlinks into the main folder open and nothing else does.
function rootDir(t: Todo, root: string) {
  const base = root === "worktree" ? t.worktree_path : root === "project" ? projectRow(t.project_id)?.local_path : null;
  if (!base || !existsSync(base)) throw httpError(404, root === "worktree" ? "this TODO has no worktree on disk" : root === "project" ? "this TODO has no topic" : "unknown root");
  return base;
}
async function fsTarget(t: Todo, root: string, rel: string, write = false) {
  const base = rootDir(t, root);
  const p = projectRow(t.project_id)!;   // rootDir found a folder, so the TODO has a topic
  if (typeof rel !== "string" || !rel || isAbsolute(rel)) throw httpError(400, "path must be relative to the root");
  const lexical = resolve(base, rel);
  if (!isInside(lexical, resolve(base))) throw httpError(403, `${rel} is outside the ${root}`);
  // A link whose target is missing would make a write create that target, wherever it points.
  if (!existsSync(lexical)) { let link = false; try { link = lstatSync(lexical).isSymbolicLink(); } catch {} if (link) throw httpError(403, `${rel} is a link to a missing file`); }
  const real = existsSync(lexical) ? realpathSync(lexical) : join(realpathSync(dirname(lexical)), basename(lexical));
  const wt = await worktreeRoot(p.local_path);
  const allowed = [realpathSync(p.local_path), ...(wt ? [realpathSync(wt)] : [])];
  if (!allowed.some((d) => isInside(real, d))) throw httpError(403, `${rel} points outside the project`);
  if (write && (rel.split("/").includes(".git") || real.split("/").includes(".git"))) throw httpError(403, "writes inside .git/ are refused");
  return { base, real };
}
// The Files tree of a folder git does not know: its files, without dot entries and node_modules.
// ponytail: stops after 5000 files, enough for notes and documents; a big checkout is a git repository anyway.
function plainFiles(base: string) {
  const found: string[] = [];
  const walk = (rel: string) => {
    let names: string[];
    try { names = readdirSync(join(base, rel)).sort(); } catch { return; }
    for (const n of names) {
      if (found.length >= 5000 || n.startsWith(".") || n === "node_modules") continue;
      const r = rel ? `${rel}/${n}` : n;
      try {
        const st = lstatSync(join(base, r));
        if (st.isDirectory()) walk(r);
        else if (st.isFile() || (st.isSymbolicLink() && statSync(join(base, r), { throwIfNoEntry: false })?.isFile())) found.push(r);
      } catch {}
    }
  };
  walk("");
  return found;
}
// The base the marks and Diff compare with: the merge base of HEAD with origin/HEAD, else HEAD.
async function diffBase(dir: string) {
  const mb = await sh(["git", "-C", dir, "merge-base", "HEAD", "origin/HEAD"]);
  if (mb.ok) return { sha: mb.out, label: "merge-base" };
  const head = await sh(["git", "-C", dir, "rev-parse", "HEAD"]);
  return head.ok ? { sha: head.out, label: "HEAD" } : null;
}
const IMAGE_EXT = /\.(png|jpe?g|gif|webp|avif|bmp|ico|svg)$/i;
const MAX_TEXT = 2 * 1024 * 1024;
// ponytail: a whole read per request; fine for source files, the 2 MB cut keeps big files out of the JSON.
function fileFacts(real: string) {
  const st = statSync(real);
  if (!st.isFile()) throw httpError(400, "not a file");
  const image = IMAGE_EXT.test(real) && !/\.svg$/i.test(real);
  if (image || st.size > MAX_TEXT) return { size: st.size, mtime: st.mtimeMs, image, large: !image, binary: false, content: null };
  const buf = readFileSync(real);
  const binary = buf.subarray(0, 8192).includes(0);
  return { size: st.size, mtime: st.mtimeMs, image, large: false, binary, content: binary ? null : buf.toString("utf8") };
}

// ---------- terminals (items 111-120) ----------

// Kept in memory only: a terminal ends with its tab, its TODO's removal or the app (item 115).
type Term = {
  id: number; todoId: number; kind: "shell" | "claude" | "codex"; root: "worktree" | "project"; cwd: string; no: number; message: string;
  title: string | null; proc: Subprocess | null; exited: boolean; code: number | null; signal: string | null;
  secret: string | null;   // an agent terminal's grant for the app tools (P6), revoked when its process ends
  buf: Uint8Array[]; bufLen: number; sockets: Set<ServerWebSocket<WsData>>; cols: number; rows: number; fresh: boolean;
};
const terms = new Map<number, Term>();
const termNos = new Map<string, number>();   // "todo:kind" -> last number; numbers only count up (Shell 1, Shell 2, ...)
let termSeq = 0;
const TERM_BUF = 256 * 1024;   // scrollback replayed when a page attaches
// Bun's PTY runs on Windows (ConPTY) since 1.4; 1.4.2 is the version it was checked with.
const TERM_MIN = process.platform === "win32" ? "1.4.2" : "1.3.5";
export const TERM_UNSUPPORTED = !versionAtLeast(Bun.version, TERM_MIN) ? `Terminals need Bun ${TERM_MIN} or newer${process.platform === "win32" ? " on Windows" : ""}. This server runs Bun ${Bun.version}.` : null;
// The shell of a new terminal: a login shell on macOS and Linux; PowerShell (else cmd.exe) on Windows, which has none.
const SHELL = process.env.SWITCHBOARD_SHELL || (process.platform === "win32"
  ? Bun.which("pwsh") || Bun.which("powershell") || process.env.COMSPEC || "cmd.exe"
  : process.env.SHELL || "/bin/zsh");
const LOGIN_SHELL = process.platform !== "win32";
const termOut = (x: Term) => ({ id: x.id, kind: x.kind, root: x.root, cwd: x.cwd, no: x.no, title: x.title, exited: x.exited, code: x.code, signal: x.signal });
const termsOf = (todoId: number) => [...terms.values()].filter((x) => x.todoId === todoId);
const enc8 = new TextEncoder(), dec8 = new TextDecoder();

// Item 114: the TODO as a Claude terminal reads it, rewritten at each launch.
async function writeContext(t: Todo) {
  const [s] = await summaries("t.id = ?", [t.id]);
  const msgs = db.query("SELECT author, body, committed_at AS at, session_no FROM messages WHERE todo_id = ? ORDER BY id").all(t.id) as any[];
  const dir = artifactDir(t.id);
  const g = s.git, pr = s.pr;
  const text = contextFile({
    title: s.title, project: s.project_name ? `${s.project_name} (folder ${projectRow(t.project_id)!.local_path})` : t.routed_at ? "none (thinking only)" : "not picked yet", status: s.status, first: msgs[0]?.body ?? "", worktree: s.worktree_path, branch: s.branch,
    git: g ? [g.commits != null && `${g.commits} commits`, g.changed && `${g.changed} changed`, g.untracked && `${g.untracked} untracked`,
      g.push === "none" ? "not pushed" : g.push === "unpushed" ? `${g.unpushed} unpushed` : g.push].filter(Boolean).join(" · ") : null,
    pr: pr ? `#${pr.number} ${pr.state}${pr.draft ? " (draft)" : ""} · ${pr.url}` : s.pr_number ? `#${s.pr_number}` : null,
    sessions: sessionsOf(t.id), messages: msgs, files: filesOf(t.id).filter((f) => !f.work).map((f) => f.path),
  });
  mkdirSync(join(dir, "terminal"), { recursive: true });
  writeFileSync(join(dir, "terminal", "context.md"), text);
}

function termSend(x: Term, data: Uint8Array | string) { for (const ws of x.sockets) ws.send(data); }
async function spawnTerm(x: Term) {
  const t = todoRow(x.todoId)!;
  const dir = artifactDir(t.id);
  mkdirSync(dir, { recursive: true });
  let cmd: string[], secret: string | null = null;
  if (x.kind === "claude") {
    const claude = onPath("claude", []);
    if (!claude) throw httpError(400, "claude is not on PATH");
    await writeContext(t);
    if (terms.get(x.id) !== x || x.proc) return;   // closed, or restarted twice, while the context file was written
    // P6: the app tools, granted to this process and named in files rather than argv. The header is a ${VAR} reference
    // that Claude Code expands from its environment, so the secret is in neither the file nor the command line.
    const g = grant({ kind: "worker", todoId: t.id, dir, onPost: () => {}, via: `Claude ${x.no}` }, () => "${SWITCHBOARD_MCP_SECRET}");
    x.secret = secret = g.secret;
    const mcp = join(dir, "terminal", "mcp.json"), contract = join(dir, "terminal", "contract.md");
    writeFileSync(mcp, JSON.stringify({ mcpServers: { app: { type: "http", url: g.server.url, headers: { "X-Switchboard-Session": "${SWITCHBOARD_MCP_SECRET}" } } } }, null, 1));
    writeFileSync(contract, terminalContract("claude", dir));
    // Run directly with its arguments, not through a shell, so the first message needs no quoting.
    // `--add-dir` and the other list flags take every argument after them, so `--` ends them before the first message.
    cmd = [...claude, "--chrome", "--add-dir", dir, "--mcp-config", mcp, "--append-system-prompt-file", contract, "--allowedTools", WORKER_TOOLS.filter((n) => !n.endsWith("__suggest_follow_ups") && !n.endsWith("__set_effort")).join(","),
      ...(x.message ? ["--", x.message] : [])];
  } else if (x.kind === "codex") {
    // Codex's own CLI, else the bundled one. The app tools and the contract go in as config overrides (-c): the server
    // in Codex's form (codexAppConfig), its header read from SWITCHBOARD_MCP_SECRET, so the secret is not in argv.
    const codex = onPath("codex", []) ?? [process.execPath, Bun.resolveSync("@openai/codex/bin/codex.js", import.meta.dir)];
    await writeContext(t);
    if (terms.get(x.id) !== x || x.proc) return;
    const g = grant({ kind: "worker", todoId: t.id, dir, onPost: () => {}, via: `Codex ${x.no}` }, () => "");
    x.secret = secret = g.secret;
    const app = JSON.parse(codexAppConfig(g.server.url)).mcp_servers.app;
    // shortcut: -c developer_instructions replaces one set in ~/.codex/config.toml (the worker path appends to it); read and
    // join the user's own when someone sets it.
    const contract = terminalContract("codex", dir);
    cmd = [...codex, "--add-dir", dir, "-c", `developer_instructions=${JSON.stringify(contract)}`,
      "-c", `mcp_servers.app.url=${JSON.stringify(app.url)}`, "-c", `mcp_servers.app.env_http_headers={ "X-Switchboard-Session" = "SWITCHBOARD_MCP_SECRET" }`,
      "-c", `mcp_servers.app.default_tools_approval_mode="approve"`, ...(x.message ? ["--", x.message] : [])];
  } else cmd = LOGIN_SHELL ? [SHELL, "-l"] : [SHELL];
  const env: Record<string, string | undefined> = { ...process.env, TERM: "xterm-256color", COLORTERM: "truecolor", SWITCHBOARD_TODO_ID: String(t.id), SWITCHBOARD_FILES: dir };
  if (secret) env.SWITCHBOARD_MCP_SECRET = secret;
  delete env.SWITCHBOARD_PARENT;   // a `bun server.ts` started in the terminal must not take this server's stdin rule
  Object.assign(x, { exited: false, code: null, signal: null, buf: [], bufLen: 0, title: null });
  let proc: Subprocess;
  try { proc = Bun.spawn(cmd, {
    cwd: x.cwd, env,
    terminal: {
      cols: x.cols, rows: x.rows,
      data: (_term, data) => {
        x.buf.push(data); x.bufLen += data.length;
        while (x.bufLen > TERM_BUF && x.buf.length > 1) x.bufLen -= x.buf.shift()!.length;
        const title = parseOscTitle(dec8.decode(data));
        if (title !== null && title !== x.title) { x.title = title; emit({ type: "terminals", id: x.todoId }); }
        termSend(x, data);
      },
    },
  }); } catch (e: any) {
    // e.g. the worktree was deleted after a merge: the tab shows the failure instead of a terminal with no process
    x.exited = true;
    endGrant(x);
    emit({ type: "terminals", id: x.todoId });
    throw httpError(400, `could not start ${cmd[0]}: ${e.message}`);
  }
  x.proc = proc;
  emit({ type: "terminals", id: x.todoId });
  // The exit code comes from the process; the PTY's own exit callback only reports that the stream closed.
  proc.exited.then((code) => {
    if (x.proc !== proc) return;
    x.exited = true;
    endGrant(x);
    x.signal = proc.signalCode ?? null;
    x.code = x.signal ? null : code;
    termSend(x, JSON.stringify({ type: "exit", code: x.code, signal: x.signal }));
    emit({ type: "terminals", id: x.todoId });
  });
}
function endGrant(x: Term) {
  if (x.secret) revoke(x.secret);
  x.secret = null;
}
function killTerm(x: Term) {
  const p = x.proc;
  x.proc = null;
  endGrant(x);
  // SIGHUP, as when a terminal window closes; the processes started in it end too, also nohup or disowned ones.
  // The PTY closes once the tree is read: the shell may exit on it, and its children would leave the tree.
  const close = () => { try { p?.terminal?.close(); } catch {} };
  if (p && p.exitCode === null && !p.signalCode) void killTree(p.pid, "SIGHUP").finally(close);   // an ended shell's pid may be reused
  else close();
}
// Item 156: a shell runs a foreground program when the terminal's foreground process group is not the shell's own.
// Background jobs (`cmd &`) do not count; closing the tab ends them with the shell. Unknown (Windows, ps fails): busy.
async function termBusy(x: Term) {
  if (x.exited || !x.proc) return false;
  if (x.kind !== "shell" || process.platform === "win32") return true;
  const [tpgid, pgid] = (await sh(["ps", "-o", "tpgid=,pgid=", "-p", String(x.proc.pid)])).out.split(/\s+/);
  return !tpgid || tpgid !== pgid;
}
export function closeTerms(todoId: number | null) {
  for (const x of [...terms.values()]) if (todoId === null || x.todoId === todoId) {
    killTerm(x);
    for (const ws of x.sockets) ws.close();
    terms.delete(x.id);
  }
  if (todoId !== null) emit({ type: "terminals", id: todoId });
}
// token: the login token of a socket opened from another machine (null on loopback); drop closes it at a logout.
type WsData = { tid: number; token: string | null; drop?: () => void };
const termWs = {
  open(ws: ServerWebSocket<WsData>) {
    const x = terms.get(ws.data.tid);
    if (!x) return ws.close(4404, "no such terminal");
    x.sockets.add(ws);
    if (ws.data.token) lanConns.set(ws.data.drop = () => ws.close(4401, "logged out"), ws.data.token);
    // Reset, then the recent output, then live output; the first resize makes full-screen programs redraw.
    ws.send(enc8.encode("\x1bc"));
    for (const b of x.buf) ws.send(b);
    if (x.exited) ws.send(JSON.stringify({ type: "exit", code: x.code, signal: x.signal }));
    x.fresh = true;
  },
  message(ws: ServerWebSocket<WsData>, msg: string | Buffer) {
    const x = terms.get(ws.data.tid);
    if (!x?.proc || x.exited) return;
    // Typing in a TODO's terminal may run git there: its worktree gets a new look (at most one a second).
    if (typeof msg !== "string") { gitTouched(x.todoId); return void x.proc.terminal?.write(msg); }
    const c = JSON.parse(msg);
    if (c.type !== "resize") return;
    const cols = Math.max(2, Math.min(500, c.cols | 0)), rows = Math.max(2, Math.min(300, c.rows | 0));
    // A page that attaches with the same size would not send SIGWINCH, so vim or Claude Code would not redraw.
    if (x.fresh && cols === x.cols && rows === x.rows) x.proc.terminal?.resize(cols, rows - 1);
    x.fresh = false;
    x.cols = cols; x.rows = rows;
    x.proc.terminal?.resize(cols, rows);
  },
  close(ws: ServerWebSocket<WsData>) { terms.get(ws.data.tid)?.sockets.delete(ws); if (ws.data.drop) lanConns.delete(ws.data.drop); },
};

const RESTORE_DETAIL = (agent: string | null) => "Nothing was started and the TODO stays removed." + ((agent || DEFAULT_AGENT) === "claude" ? " Claude Code deletes session transcripts after 30 days by default (cleanupPeriodDays in ~/.claude/settings.json)." : "");

async function api(req: Request, path: string): Promise<Response> {
  const method = req.method;
  const body: any = method === "GET" ? null : await req.json().catch(() => ({}));
  let m: RegExpMatchArray | null;

  if (path === "/api/events") {
    let ctl: ReadableStreamDefaultController;
    const ping = setInterval(() => { try { ctl.enqueue(enc.encode(": ping\n\n")); } catch {} }, 20000);
    // A stream opened with a login token ends when that login does (a logout from Settings or the command line).
    const token = lanTokens.get(req);
    const end = () => { clients.delete(ctl); clearInterval(ping); lanConns.delete(end); try { ctl.close(); } catch {} };
    const stream = new ReadableStream({
      start(c) { ctl = c; clients.add(c); if (token) lanConns.set(end, token); },
      cancel: end,
    });
    return new Response(stream, { headers: { "content-type": "text/event-stream", "cache-control": "no-cache" } });
  }

  if (path === "/api/meta" && method === "GET") {
    // The Waiting lane (laneOf): the status, or a running agent waiting for a permission answer, or for background
    // tasks only after it raised attention itself.
    const w = db.query("SELECT COUNT(*) AS n FROM todos WHERE (status = 'waiting' OR (status = 'running' AND permission IS NOT NULL)) AND removed_at IS NULL").get() as any;
    w.n += (db.query("SELECT id, status FROM todos WHERE status = 'running' AND permission IS NULL AND attention_by = 'agent' AND removed_at IS NULL").all() as Todo[]).filter(backgroundWait).length;
    // P4: the config options last seen from any session, for Settings and a TODO without a session yet.
    // P5: the agents, and per agent its last seen config options.
    // machine: the page is open on another machine (the network listener), so its title names this one.
    return json({ contract: contractFor(DEFAULT_AGENT, "{artifact_dir}"), waiting_count: w.n, machine: lanTokens.has(req) ? hostname() : null, agents: agentList(), agent_config: agentConfigs(),
      shell: basename(SHELL).replace(/\.exe$/i, ""), login_shell: LOGIN_SHELL,
      background_wait_hours: Number(getMeta("background_wait_hours")) || DEFAULT_BACKGROUND_HOURS,
      started_todos_per_turn: Number(getMeta("started_todos_per_turn")) || DEFAULT_STARTED_PER_TURN });
  }
  // Settings › Runs: how long an agent may wait for its background tasks between turns (item 136), and how many TODOs
  // one agent turn may start with create_todo (item 145). Each field is optional.
  if (path === "/api/settings" && method === "PUT") {
    if (body.background_wait_hours !== undefined) {
      const h = Number(body.background_wait_hours);
      if (!(h >= 0.25 && h <= 48)) return fail("background tasks: between 0.25 and 48 hours");
      setMeta("background_wait_hours", String(h));
    }
    if (body.started_todos_per_turn !== undefined) {
      const n = Number(body.started_todos_per_turn);
      if (!Number.isInteger(n) || n < 1 || n > 100) return fail("started TODOs per turn: a whole number from 1 to 100");
      setMeta("started_todos_per_turn", String(n));
    }
    return json({ background_wait_hours: Number(getMeta("background_wait_hours")) || DEFAULT_BACKGROUND_HOURS,
      started_todos_per_turn: Number(getMeta("started_todos_per_turn")) || DEFAULT_STARTED_PER_TURN });
  }

  // ----- projects -----

  if (path === "/api/projects" && method === "GET")
    return json(await Promise.all((db.query("SELECT * FROM projects ORDER BY name").all() as Project[]).map(projectOut)));
  if (path === "/api/projects" && method === "POST") {
    const name = String(body.name ?? "").trim();
    if (!name || !String(body.local_path ?? "").trim()) return fail("name and local folder are required");
    const localPath = expandHome(body.local_path);
    requireFolder(localPath);
    const taken = new Set((db.query("SELECT slug FROM projects").all() as any[]).map((r) => r.slug));
    const defaults = defaultsIn(body.defaults), agent = agentIn(body.default_agent);
    if (defaults && typeof defaults === "object") return fail(defaults.error);
    if (agent === undefined) return fail(`no agent ${body.default_agent}`);
    const design = designIn(body.design);
    if (design && typeof design === "object") return fail(design.error);
    const id = Number(db.run(
      "INSERT INTO projects (name, slug, local_path, agent_prompt, created_at, defaults, default_agent, independent, design) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
      [name, uniqueSlug(slugify(name), taken), localPath, String(body.agent_prompt ?? ""), now(), defaults, agent === DEFAULT_AGENT ? null : agent, body.independent ? 1 : null, design],
    ).lastInsertRowid);
    scanRepo(id);   // the profile routing reads (801)
    emit({ type: "projects" });
    return json(await projectOut(projectRow(id)!));
  }
  if ((m = path.match(/^\/api\/projects\/(\d+)$/)) && method === "PUT") {
    const p = projectRow(Number(m[1]));
    if (!p) return fail("no such project", 404);
    const name = body.name === undefined ? p.name : String(body.name).trim();
    const localPath = body.local_path === undefined ? p.local_path : expandHome(body.local_path);
    if (!name) return fail("name is required");
    if (localPath !== p.local_path) {
      // Claude Code keeps transcripts under the launch folder, so moving it would orphan every started session.
      if ((await projectOut(p)).locked) return fail("the local folder is read-only once a TODO in this project has started");
      requireFolder(localPath);
    }
    const defaults = body.defaults === undefined ? p.defaults : defaultsIn(body.defaults);
    if (defaults && typeof defaults === "object") return fail(defaults.error);
    const agent = body.default_agent === undefined ? p.default_agent : agentIn(body.default_agent);
    if (agent === undefined) return fail(`no agent ${body.default_agent}`);
    const design = body.design === undefined ? p.design : designIn(body.design);
    if (design && typeof design === "object") return fail(design.error);
    db.run("UPDATE projects SET name = ?, local_path = ?, agent_prompt = ?, defaults = ?, default_agent = ?, independent = ?, design = ? WHERE id = ?",
      [name, localPath, body.agent_prompt === undefined ? p.agent_prompt : String(body.agent_prompt), defaults, agent === DEFAULT_AGENT ? null : agent,
        body.independent === undefined ? p.independent : body.independent ? 1 : null, design, p.id]);
    // 801: a profile the user edits is marked edited, so a Rescan asks before it overwrites it.
    if (body.profile !== undefined && String(body.profile).trim() !== (p.profile ?? ""))
      db.run("UPDATE projects SET profile = ?, profile_edited = 1 WHERE id = ?", [String(body.profile).trim() || null, p.id]);
    emit({ type: "projects" });
    emit({ type: "todos" }); // rows show the project name
    return json(await projectOut(projectRow(p.id)!));
  }

  // 801: Rescan writes the profile again; an edited one only with force. Scan all scans every topic without a profile.
  if ((m = path.match(/^\/api\/projects\/(\d+)\/scan$/)) && method === "POST") {
    const p = projectRow(Number(m[1]));
    if (!p) return fail("no such topic", 404);
    if (p.profile_edited && body.force !== true) return json({ error: "edited" }, 409);
    scanRepo(p.id);
    return json({});
  }
  if (path === "/api/projects/scan-all" && method === "POST") {
    for (const p of db.query("SELECT id FROM projects WHERE profile IS NULL").all() as { id: number }[]) scanRepo(p.id);
    return json({});
  }

  // ----- TODOs -----

  if (path === "/api/todos" && method === "GET") return json(await summaries());
  if (path === "/api/ports" && method === "GET") return json(await scanPorts());
  if (path === "/api/ports/stop" && method === "POST") return stopPort(String(body.kind), String(body.key));
  if (path === "/api/todos" && method === "POST") {
    const instruction = String(body.instruction ?? "").trim();
    if (!instruction) return fail("the first instruction is required");
    const agent = agentIn(body.agent);
    if (agent === undefined) return fail(`no agent ${body.agent}`);
    const schedule = body.schedule == null ? null : scheduleIn(body.schedule);   // item 144: Repeat in the New TODO dialog
    if (typeof schedule === "string") return fail(schedule);
    const model = modelIn(body.model, agent);
    if (typeof model === "string") return fail(model);
    const id = createTodo(instruction, "user", uploadsIn(body.attachments), agent, { schedule, model });
    // Item 151: Design review first. Refused (one agent only), the TODO stays as added and the answer says why.
    const refused = body.design_review === true ? startDesign(id, "user") : null;
    if (refused) addMessage(id, "app", refused);
    if (body.start === true) start(id);   // Add & start (item 92): one request, so the TODO never sits in the backlog
    return json((await summaries("t.id = ?", [id]))[0]);
  }

  // Item 144: set, change, pause or remove (null) a TODO's schedule.
  if ((m = path.match(/^\/api\/todos\/(\d+)\/schedule$/)) && method === "PUT") {
    const t = liveTodo(Number(m[1]));
    const s = body.schedule == null ? null : scheduleIn(body.schedule);
    if (typeof s === "string") return fail(s);
    setSchedule(t.id, s, "user");
    return json((await summaries("t.id = ?", [t.id]))[0]);
  }
  // Item 144: Run now, with the skip rules of a firing; the refusal says why.
  if ((m = path.match(/^\/api\/todos\/(\d+)\/run-now$/)) && method === "POST") {
    const why = fireSchedule(liveTodo(Number(m[1])).id, "run now");
    return why ? fail(`Not started: ${why}.`, 409) : json({});
  }

  // The user renames a TODO, at any time; an agent's later set_title still replaces it.
  if ((m = path.match(/^\/api\/todos\/(\d+)\/title$/)) && method === "PUT") {
    const t = liveTodo(Number(m[1])), title = String(body.title ?? "").trim();
    if (!title) return fail("the title is required");
    if (title !== t.title) { setTodo(t.id, { title }, false); addEvent(t.id, "set_title", "user", title); }
    return json((await summaries("t.id = ?", [t.id]))[0]);
  }

  // Items 94-97: the first instruction and the agent can change until the TODO starts. The topic has its own route below.
  if ((m = path.match(/^\/api\/todos\/(\d+)\/edit$/)) && method === "POST") {
    const t = liveTodo(Number(m[1]));
    if (t.status !== "not_started") return fail("this TODO has started; its first instruction is fixed now", 409);
    const first = db.query("SELECT id, body FROM messages WHERE todo_id = ? ORDER BY id LIMIT 1").get(t.id) as { id: number; body: string };
    const instruction = body.instruction === undefined ? null : String(body.instruction).trim();
    if (instruction === "") return fail("the first instruction is required");
    const agent = body.agent === undefined ? null : agentIn(body.agent);
    if (agent === undefined) return fail(`no agent ${body.agent}`);
    // P1: the model of the first session; "" goes back to the agent's default.
    const model = body.model === "" ? null : modelIn(body.model, agent ?? t.agent ?? DEFAULT_AGENT);
    if (typeof model === "string") return fail(model);
    db.transaction(() => {
      // P5: the agent of the first session, like the project, until the start.
      if (agent && agent !== (t.agent || DEFAULT_AGENT)) {
        setTodo(t.id, { agent, mode: null, overrides: null, config: null });
        addEvent(t.id, "edited", "user", `agent ${agentName(t.agent)} → ${agentName(agent)}`);
      }
      if (model !== undefined) {
        const own = configIn(todoRow(t.id)!.overrides ? JSON.parse(todoRow(t.id)!.overrides!) : null);
        const id = model?.[0] ?? (JSON.parse(getMeta(metaKey("agent_config", agent ?? t.agent ?? DEFAULT_AGENT)) ?? "[]") as ConfigOption[]).find((o) => o.category === "model")?.id ?? "model";
        if (model) own[id] = model[1];
        else delete own[id];
        setTodo(t.id, { overrides: Object.keys(own).length ? JSON.stringify(own) : null });
        addEvent(t.id, "edited", "user", `model ${model?.[1] ?? "agent's default"}`);
      }
      if (instruction !== null && instruction !== first.body) {
        db.run("UPDATE messages SET body = ? WHERE id = ?", [instruction, first.id]);
        // The title is the first instruction until an agent sets one (item 7).
        setTodo(t.id, t.title === first.body ? { title: instruction } : {});
        addEvent(t.id, "edited", "user", "first instruction");
      }
    })();
    emit({ type: "todos" });
    return json((await summaries("t.id = ?", [t.id]))[0]);
  }

  // 801: Change topic, and a click on one of the operator's options while routing asks. project_id null is "no topic".
  // Allowed while the agent and the TODO's terminals are stopped, as their folder is fixed at launch. A worktree is let go.
  if ((m = path.match(/^\/api\/todos\/(\d+)\/topic$/)) && method === "POST") {
    const t = liveTodo(Number(m[1]));
    const to = body.project_id == null ? null : projectRow(Number(body.project_id));
    if (body.project_id != null && !to) return fail("no such topic");
    if (isRunning(t.id)) return fail("the agent is running; change the topic once it stops", 409);
    if (termsOf(t.id).some((x) => !x.exited)) return fail("close this TODO's terminals first; they run in the old topic's folder", 409);
    changeRepo(t.id, to?.id ?? null, t.worktree_path ? (await gitState(t.worktree_path))?.branch ?? null : null);
    return json((await summaries("t.id = ?", [t.id]))[0]);
  }

  // Opens the TODO's folder in VS Code: its worktree, else its topic folder, else its own folder (no topic).
  if ((m = path.match(/^\/api\/todos\/(\d+)\/vscode$/)) && method === "POST") {
    const t = todoOr404(Number(m[1]));
    // v10: `place` opens the worktree a TODO keeps in another topic; only a folder listed in its places is taken.
    const kept = body.place ? Object.values(t.places ? JSON.parse(t.places) : {}).map((x: any) => x.worktree_path).find((d) => d === body.place) : null;
    if (body.place && !kept) return fail("not a worktree this TODO keeps", 400);
    const dir = (kept ? [kept] : [t.worktree_path, projectRow(t.project_id)?.local_path, artifactDir(t.id)]).find((d) => d && existsSync(d));
    if (!dir) return fail("this TODO has no folder on disk yet", 404);
    let r;
    try { r = await sh(vscodeCommand(process.platform, dir), { timeout: 15_000, verbatim: true }); }
    catch (e: any) { r = { ok: false, err: e.message }; }
    const hint = process.platform === "darwin" ? "Is VS Code installed?" : "Is VS Code's code command on PATH?";
    if (!r.ok) return fail(`could not open VS Code. ${hint} ${r.err}`.trim(), 500);
    return json({ ok: true, dir });
  }

  // Item 147: New note. The user's own markdown file in the artifact folder, notes.md, then notes-2.md, notes-3.md.
  if ((m = path.match(/^\/api\/todos\/(\d+)\/files$/)) && method === "POST") {
    const t = todoOr404(Number(m[1])), dir = artifactDir(t.id);
    mkdirSync(dir, { recursive: true });
    let n = 1, p = join(dir, "notes.md");
    while (existsSync(p)) p = join(dir, `notes-${++n}.md`);
    writeFileSync(p, "", { flag: "wx" });
    const r = db.run("INSERT INTO files (todo_id, path, by_user) VALUES (?, ?, 1)", [t.id, realpathSync.native(p)]);
    addEvent(t.id, "file created", "user", basename(p));
    changed(t.id);
    return json({ id: Number(r.lastInsertRowid), name: basename(p) });
  }

  if ((m = path.match(/^\/api\/todos\/(\d+)\/files\/(\d+)(?:\/(reveal))?$/))) {
    const id = Number(m[1]);
    const t = todoOr404(id);
    const f = db.query("SELECT id, path, by_user FROM files WHERE id = ? AND todo_id = ?").get(Number(m[2]), id) as { id: number; path: string; by_user: number | null } | null;
    if (!f) return fail("no such file", 404);
    if (m[3] === "reveal") return method === "POST" ? reveal(f.path) : fail("not found", 404);
    // Item 147: the user deletes a note made with New note, with its comments. Any other file moves to archive/ in the
    // artifact folder, which the list skips; the user gets it back by moving it out in Finder.
    if (method === "DELETE") {
      if (f.by_user) {
        try { unlinkSync(f.path); } catch (e: any) { if (e.code !== "ENOENT") throw e; }
      } else if (existsSync(f.path)) {
        if (t.status === "running") return json({ error: "running" }, 409);
        const dir = artifactDir(id), rel = relative(dir, f.path);
        if (rel.startsWith("..") || isAbsolute(rel)) return fail(`${f.path} is outside the artifact folder`, 403);
        const ext = extname(rel), stem = join(dir, "archive", rel.slice(0, rel.length - ext.length));
        let to = stem + ext, n = 1;
        while (existsSync(to)) to = `${stem}-${++n}${ext}`;
        mkdirSync(dirname(to), { recursive: true });
        renameSync(f.path, to);
      }
      dropFile(id, f.id);
      addEvent(id, f.by_user ? "file deleted" : "file archived", "user", basename(f.path));
      changed(id);
      return json({ ok: true });
    }
    if (method === "GET") {
      if (!existsSync(f.path)) return fail(`${f.path} no longer exists on disk`, 404);
      if (new URL(req.url).searchParams.has("raw")) return new Response(Bun.file(f.path), { headers: { "content-security-policy": "sandbox" } });
      return json({ id: f.id, name: basename(f.path), path: f.path, by_user: !!f.by_user, ...fileFacts(f.path) });
    }
    if (method === "PUT") {
      if (typeof body.content !== "string") return fail("content is required");
      // The user's own notes stay editable while the agent runs (item 147); the mtime check guards them, as for Repo files.
      if (t.status === "running" && !f.by_user) return json({ error: "running" }, 409);
      const mtime = existsSync(f.path) ? statSync(f.path).mtimeMs : null;
      if (!body.force && mtime !== body.base_mtime) return json({ error: "changed", mtime }, 409);
      writeFileSync(f.path, body.content); // the agent is not told; the user hands work back with a chat message
      addEvent(id, "file saved", "user", `${basename(f.path)} · agent not notified`);
      return json({ mtime: statSync(f.path).mtimeMs });
    }
  }

  // Item 146: comments on selected text of a file the TODO shows. The agent reads them with list_comments.
  if ((m = path.match(/^\/api\/todos\/(\d+)\/comments(?:\/(\d+)(\/replies)?)?$/))) {
    const t = todoOr404(Number(m[1]));
    if (!m[2] && method === "POST") {
      const quote = String(body.quote ?? ""), text = String(body.body ?? "").trim();
      if (!quote.trim() || !text) return fail("quote and body are required");
      let file: string, rel: string;
      if (body.root === "todo") {
        const f = db.query("SELECT path FROM files WHERE id = ? AND todo_id = ?").get(Number(body.file_id), t.id) as { path: string } | null;
        if (!f) return fail("no such file", 404);
        file = f.path; rel = String(body.file_id);
      } else { file = (await fsTarget(t, String(body.root), String(body.path))).real; rel = String(body.path); }
      const line = Number.isInteger(body.line) && body.line > 0 ? body.line : null;
      const r = db.run("INSERT INTO comments (todo_id, root, rel, path, quote, line, body, state, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, 'open', ?)",
        [t.id, String(body.root), rel, file, quote, line, text, now()]);
      noteTodo(t.id, "comments", false);
      // The TODO's comments come back, so the page shows the change without refetching the transcript.
      return json({ id: Number(r.lastInsertRowid), comments: commentsOf(t.id) });
    }
    const c = m[2] ? commentsOf(t.id, `id = ${Number(m[2])}`)[0] : null;
    if (!c) return fail("no such comment", 404);
    // The user answers the agent's reply: the comment is open again, and list_comments returns the whole thread.
    if (m[3]) {
      const text = String(body.body ?? "").trim();
      if (method !== "POST") return fail("method not allowed", 405);
      if (!text) return fail("body is required");
      addTurn(db, c.id, "user", text);
      noteTodo(t.id, "comments", false);
      return json({ ok: true, comments: commentsOf(t.id) });
    }
    if (method === "DELETE") { db.run("DELETE FROM comments WHERE id = ?", [c.id]); noteTodo(t.id, "comments", false); return json({ ok: true, comments: commentsOf(t.id) }); }
    if (method === "PATCH") {
      // Only the last text of the thread is edited, and only while it is the user's: an agent's reply is answered with a reply.
      // The edited comment is open again: the agent's next list_comments returns the thread with the new text.
      if (typeof body.body === "string" && body.body.trim()) {
        const last = c.thread.at(-1);
        if (last?.by === "agent") return fail("the agent replied last: reply instead of editing", 409);
        if (last) db.run("UPDATE comments SET thread = json_set(thread, '$[#-1].body', ?), state = 'open' WHERE id = ?", [body.body.trim(), c.id]);
        else db.run("UPDATE comments SET body = ?, state = 'open' WHERE id = ?", [body.body.trim(), c.id]);
      }
      else if (body.state === "resolved" || body.state === "open") db.run("UPDATE comments SET state = ? WHERE id = ?", [body.state, c.id]);
      else return fail("body or state (resolved, open) is required");
      noteTodo(t.id, "comments", false);
      return json({ ok: true, comments: commentsOf(t.id) });
    }
  }

  if ((m = path.match(/^\/api\/todos\/(\d+)\/(tree|fs|fs\/raw|fs\/reveal|diff)$/))) {
    const t = todoOr404(Number(m[1])), what = m[2];
    const url = new URL(req.url), root = url.searchParams.get("root") ?? body?.root, rel = url.searchParams.get("path") ?? body?.path;
    if (what === "tree" && method === "GET") {
      const base = rootDir(t, String(root));
      // A topic folder that is not a git repository: every file, no marks and no base, so no Diff either.
      if (!(await isGitFolder(base))) return json({ paths: plainFiles(base), marks: {}, links: [], base: null, dir: base, git: false });
      const b = await diffBase(base);
      const [files, others, diff] = await Promise.all([
        sh(["git", "-C", base, "--no-optional-locks", "ls-files", "--cached", "--others", "--exclude-standard", "-z"]),
        sh(["git", "-C", base, "--no-optional-locks", "ls-files", "--others", "--exclude-standard", "-z"]),
        b ? sh(["git", "-C", base, "--no-optional-locks", "diff", "--relative", "--name-status", "-z", b.sha]) : Promise.resolve({ ok: true, out: "" }),
      ]);
      if (!files.ok) return fail(`git could not list ${base}`, 500);
      const marks = parseMarks(diff.ok ? diff.out : "", others.out);
      const paths = new Set(files.out.split("\0").filter(Boolean));
      // The worktree skill links .env or CLAUDE.local.md into the main folder; git ignores them, the tree shows them.
      // ponytail: only symlinks at the top of the root are found this way.
      const links: string[] = [];
      for (const n of readdirSync(base)) {
        try { if (lstatSync(join(base, n)).isSymbolicLink()) { links.push(n); paths.add(n); } } catch {}
      }
      const tree = { paths: [...paths].filter((p) => marks[p] !== "D" || existsSync(join(base, p))), marks, links, base: b, dir: base, git: true };
      // The page polls the tree; a tree like the one it has (its tag) is answered without the paths.
      const tag = String(Bun.hash(JSON.stringify(tree)));
      return json(url.searchParams.get("tag") === tag ? { unchanged: true } : { ...tree, tag });
    }
    if (what === "fs" && method === "GET") {
      const { real } = await fsTarget(t, String(root), String(rel));
      if (!existsSync(real)) return fail(`${rel} no longer exists on disk`, 404);
      return json({ path: rel, abs: real, ...fileFacts(real) });
    }
    if (what === "fs/raw" && method === "GET") {
      const { real } = await fsTarget(t, String(root), String(rel));
      if (!existsSync(real)) return fail("no such file", 404);
      return new Response(Bun.file(real), { headers: { "content-security-policy": "sandbox" } });
    }
    if (what === "fs/reveal" && method === "POST") return reveal((await fsTarget(t, String(root), String(rel))).real);
    if (what === "fs" && method === "PUT") {
      const { real } = await fsTarget(t, String(root), String(rel), true);
      if (typeof body.content !== "string") return fail("content is required");
      // Item 108: worktree files lock while the agent runs; the project folder has no lock, the mtime check guards it.
      if (root === "worktree" && t.status === "running") return json({ error: "running" }, 409);
      const mtime = existsSync(real) ? statSync(real).mtimeMs : null;
      if (!body.force && mtime !== body.base_mtime) return json({ error: "changed", mtime }, 409);
      writeFileSync(real, body.content);   // to the resolved file, so a symlink stays a symlink
      addEvent(t.id, "file saved", "user", `${root} · ${rel} · agent not notified`);
      return json({ mtime: statSync(real).mtimeMs });
    }
    if (what === "diff" && method === "GET") {
      const { base, real } = await fsTarget(t, String(root), String(rel));
      const b = await diffBase(base);
      const top = await sh(["git", "-C", base, "rev-parse", "--show-toplevel"]);
      const inRepo = relative(top.ok ? realpathSync(top.out) : base, join(realpathSync(base), String(rel)));
      // Not through sh(): it trims, and a diff needs the exact text. A file added since the base has no old version.
      let old = "";
      if (b) {
        const pr = Bun.spawn(["git", "-C", base, "show", `${b.sha}:${inRepo}`], { stdout: "pipe", stderr: "ignore" });
        const [text, code] = await Promise.all([new Response(pr.stdout).text(), pr.exited]);
        if (code === 0) old = text;
      }
      return json({ base: old, base_sha: b?.sha ?? null, base_label: b?.label ?? null, current: existsSync(real) ? (fileFacts(real).content ?? "") : "" });
    }
  }

  if ((m = path.match(/^\/api\/todos\/(\d+)\/terminals(?:\/(\d+)\/(restart|close|busy))?$/))) {
    const id = Number(m[1]);
    if (!m[2] && method === "GET") { todoOr404(id); return json({ terminals: await Promise.all(termsOf(id).map(async (x) => ({ ...termOut(x), busy: await termBusy(x) }))), unsupported: TERM_UNSUPPORTED }); }
    if (!m[2] && method === "POST") {
      const t = liveTodo(id);
      if (TERM_UNSUPPORTED) return fail(TERM_UNSUPPORTED, 409);
      const kind = body.kind === "claude" || body.kind === "codex" ? body.kind : "shell";
      const root = body.root === "worktree" && t.worktree_path && existsSync(t.worktree_path) ? "worktree" : "project";
      const key = `${id}:${kind}`, no = (termNos.get(key) ?? 0) + 1;
      termNos.set(key, no);
      const x: Term = {
        // A TODO without a topic (not routed yet, or thinking only) opens its terminals in the artifact folder (801).
        id: ++termSeq, todoId: id, kind, root, cwd: root === "worktree" ? t.worktree_path! : projectRow(t.project_id)?.local_path ?? artifactDir(id), no,
        message: String(body.message ?? "").trim(), title: null, proc: null, exited: false, code: null, signal: null, secret: null,
        buf: [], bufLen: 0, sockets: new Set(), fresh: false,
        cols: Math.max(2, Math.min(500, Number(body.cols) || 100)), rows: Math.max(2, Math.min(300, Number(body.rows) || 30)),
      };
      terms.set(x.id, x);
      try { await spawnTerm(x); } catch (e) { terms.delete(x.id); throw e; }
      return json(termOut(x));
    }
    const x = terms.get(Number(m[2]));
    if (!x || x.todoId !== id) return fail("no such terminal", 404);
    if (m[3] === "close" && method === "POST") {
      killTerm(x); for (const ws of x.sockets) ws.close(); terms.delete(x.id);
      emit({ type: "terminals", id });
      return json({});
    }
    if (m[3] === "busy" && method === "GET") return json({ busy: await termBusy(x) });
    if (m[3] === "restart" && method === "POST") {
      killTerm(x);
      termSend(x, enc8.encode("\x1bc"));
      await spawnTerm(x);
      return json(termOut(x));
    }
  }

  if ((m = path.match(/^\/api\/attachments\/(\d+)$/)) && method === "GET") {
    const a = db.query("SELECT path FROM attachments WHERE id = ?").get(Number(m[1])) as { path: string } | null;
    if (!a || !existsSync(a.path)) return fail("no such attachment", 404);
    // sandbox: an uploaded SVG or HTML opened in a tab cannot run script against this API.
    return new Response(Bun.file(a.path), { headers: { "content-security-policy": "sandbox" } });
  }

  if ((m = path.match(/^\/api\/todos\/(\d+)$/)) && method === "GET") {
    const id = Number(m[1]);
    const [todo] = await summaries("t.id = ?", [id]);
    if (!todo) return fail("no such TODO", 404);
    registerDiskFiles(todoRow(id)!);
    const ids = db.query("SELECT id FROM messages WHERE todo_id = ? ORDER BY id").all(id) as { id: number }[];
    return json({
      todo,
      // P5: each session's agent, and how to resume it outside the app where that agent has a command for it.
      sessions: sessionsOf(id).map((s) => ({ ...s, agent: s.agent || DEFAULT_AGENT, agent_name: agentName(s.agent), resume: resumeHint(s.agent, s.session_id) })),
      artifact_dir: artifactDir(id) + "/",
      seq: flushSeq(),
      messages: ids.map((r) => messageOut(r.id)),
      files: filesOf(id).map(fileOut),
      comments: commentsOf(id),
      events: (db.query("SELECT id, kind, actor, detail, at, session_no, meta FROM events WHERE todo_id = ? ORDER BY id").all(id) as any[])
        .map((e) => ({ ...e, meta: e.meta ? JSON.parse(e.meta) : null })),
      draft: getDraft(`todo:${id}`),
    });
  }

  if ((m = path.match(/^\/api\/todos\/(\d+)\/draft$/)) && method === "PUT") {
    const id = todoOr404(Number(m[1])).id;
    setDraft(`todo:${id}`, String(body.body ?? ""));
    noteTodo(id, "summary", false);   // has_draft; the page keeps the text itself
    return json({});
  }

  // P3: the TODO's own permission mode (null: the project's). A live agent process gets it at once, also mid-turn;
  // otherwise the next run applies it.
  if ((m = path.match(/^\/api\/todos\/(\d+)\/mode$/)) && method === "PUT") {
    const t = liveTodo(Number(m[1]));
    const mode = modeIn(body.mode, t.agent);
    if (mode === undefined) return fail(`mode must be one of ${MODES.join(", ")}, or empty for the project's`);
    setTodo(t.id, { mode }, false);
    addEvent(t.id, "mode", "user", mode ?? `topic's (${modeOf({ mode, agent: t.agent }, projectRow(t.project_id) ?? { defaults: null }) ?? "the agent's own"})`);
    return applyNow(t.id);
  }

  // P4: one of the TODO's own config values (model, effort, …; empty: the project's). Like the mode, a live agent
  // process gets it at once, also mid-turn; otherwise the next run applies it. Only options and values the agent has
  // offered are taken.
  if ((m = path.match(/^\/api\/todos\/(\d+)\/config$/)) && method === "PUT") {
    const t = liveTodo(Number(m[1]));
    const id = String(body.id ?? ""), value = body.value == null ? "" : String(body.value);
    const known = (JSON.parse(t.config ?? getMeta(metaKey("agent_config", t.agent || DEFAULT_AGENT)) ?? "[]") as ConfigOption[]).find((o) => o.id === id);
    if (!known || id === "mode") return fail(`no config option ${id || "(none)"}`);
    if (value && !known.options.some((o) => o.value === value)) return fail(`${known.name} has no value ${value}`);
    const overrides = configIn(t.overrides ? JSON.parse(t.overrides) : null);
    if (value) overrides[id] = value;
    else delete overrides[id];
    setTodo(t.id, { overrides: Object.keys(overrides).length ? JSON.stringify(overrides) : null }, false);
    addEvent(t.id, "config", "user", `${known.name}: ${value ? known.options.find((o) => o.value === value)!.name : "not set"}`);
    return applyNow(t.id, value ? undefined : id);
  }

  // P4: the slash commands the composer completes.
  if ((m = path.match(/^\/api\/todos\/(\d+)\/commands$/)) && method === "GET") return json(commandsOf(todoOr404(Number(m[1])).id));

  // P3: the user's answer to the open permission request.
  if ((m = path.match(/^\/api\/todos\/(\d+)\/permission$/)) && method === "POST") {
    const t = liveTodo(Number(m[1]));
    if (!answerPermission(t.id, String(body.optionId ?? ""))) return fail("no such open permission request; the agent may have moved on", 409);
    return json({});
  }

  if ((m = path.match(/^\/api\/todos\/(\d+)\/(start|messages|read|clear-attention|remove|restore|deliver|new-session|stop|release)$/)) && method === "POST") {
    const id = Number(m[1]);
    const action = m[2];

    // The user copied the resume command: Codex opens a session in one process only, so the idle agent process lets go.
    if (action === "release") return json({ release: releaseAgent(todoOr404(id).id) });

    // Item 72: ends the live session and starts the next with the hand-over header, the queued messages and this one.
    if (action === "new-session") {
      const t = liveTodo(id);
      if (!t.session_id) return fail("start the TODO first; its first session starts with Start", 409);
      if (isRunning(id)) return fail("the agent is running; a new session can start once it stops", 409);
      const agent = agentIn(body.agent);
      if (agent === undefined) return fail(`no agent ${body.agent}`);
      const model = modelIn(body.model, agent ?? t.agent ?? DEFAULT_AGENT);
      if (typeof model === "string") return fail(model);
      const text = String(body.body ?? "").trim();
      const uploads = uploadsIn(body.attachments);
      if (body.suggested === true && !pickSuggestion(id, text)) return fail("That suggestion is gone", 409);
      const mid = db.transaction(() => {
        const mid = addMessage(id, "user", text || "continue", "queued");
        saveAttachments(id, mid, uploads);
        return mid;
      })();
      if (body.suggested !== true) setDraft(`todo:${id}`, "");
      newSession(id, agent ?? undefined, undefined, model);
      return json(messageOut(mid));
    }

    if (action === "start") {
      if (liveTodo(id).status !== "not_started") return fail("this TODO has already started", 409);
      start(id);
    } else if (action === "messages") {
      liveTodo(id);
      const text = String(body.body ?? "").trim();
      const uploads = uploadsIn(body.attachments);
      if (!text && !uploads.length) return fail("empty message");
      if (body.suggested === true && !pickSuggestion(id, text)) return fail("That suggestion is gone", 409);
      const mid = commitMessage(id, "user", text, uploads);
      // A pill click sends its text; the draft in the composer stays.
      if (body.suggested !== true) setDraft(`todo:${id}`, "");
      return json(messageOut(mid));
    } else if (action === "read") {
      // Only an actual change is announced, so a page that marks read on every refetch cannot loop.
      const [s] = await summaries("t.id = ?", [todoOr404(id).id]);
      if (s.unread) setTodo(id, { last_read_at: now() }, false);
      else db.run("UPDATE todos SET last_read_at = ? WHERE id = ?", [now(), id]);
    } else if (action === "clear-attention") {
      const t = todoOr404(id);
      if (t.attention) {
        // A TODO whose routing asks (801) has no session to be idle in: it stays waiting for the pick.
        setTodo(id, { attention: 0, attention_by: null, status: t.status === "waiting" && !t.routing ? "idle" : t.status });
        addEvent(id, "attention cleared", "user");
      }
    } else if (action === "remove") {
      liveTodo(id);
      removeTodo(id, "user");
    } else if (action === "restore") {
      const t = todoOr404(id);
      if (!t.removed_at) return fail("this TODO is not removed", 409);
      // A session ended by Change topic is not resumed: the next message starts a new one.
      if (t.session_id && !sessionsOf(id).at(-1)?.ended_at) {
        const folder = projectRow(t.project_id)?.local_path ?? artifactDir(id);
        const spec = specOf(t.agent || DEFAULT_AGENT);
        if (spec && existsSync(folder) && !(await sessionExists(spec, folder, t.session_id).catch(() => true)))
          return json({ warning: `The ${agentName(t.agent)} session ${t.session_id} no longer exists.`, detail: RESTORE_DETAIL(t.agent) }, 409);
        if (t.worktree_path && !existsSync(t.worktree_path))
          return json({ warning: `The worktree ${t.worktree_path} no longer exists.`, detail: RESTORE_DETAIL(t.agent) }, 409);
        if (!existsSync(folder)) return json({ warning: `The topic's folder ${folder} no longer exists.`, detail: RESTORE_DETAIL(t.agent) }, 409);
      }
      // A scheduled TODO gets its next slot from now (item 144); the slots missed while removed are skipped.
      const s = t.schedule ? (JSON.parse(t.schedule) as Schedule) : null;
      setTodo(id, { removed_at: null, removed_by: null, ...(s ? { next_run_at: s.paused ? null : nextRun(s, new Date())?.toISOString() ?? null } : {}) });
      addEvent(id, "restored", "user");
      emit({ type: "todos" });
      // A never-started TODO goes back to not started with its pending messages; nothing launches.
      if (t.session_id) {
        // Queued messages plus the draft go out as one prompt; with neither, the prompt is "continue". "continue" is
        // queued like any message, so a restore while the interrupted run is still ending goes out when that run ends.
        const draft = getDraft(`todo:${id}`).trim();
        const queued = (db.query("SELECT COUNT(*) AS n FROM messages WHERE todo_id = ? AND state = 'queued'").get(id) as { n: number }).n;
        if (draft || !queued) addMessage(id, "user", draft || "continue", "queued");
        setDraft(`todo:${id}`, "");
        deliver(id, "restore");
      }
    } else if (action === "stop") {
      // Like Esc in Claude Code. Messages queued during the turn are answered right after.
      // Also ends the background tasks the agent waits for between turns (item 136), and routing (801): a routing
      // run ends with its interrupt, a question waiting for the user ends here. The TODO is not started again.
      if (todoRow(id)?.routing && !isRunning(id)) { cancelRouting(id); return json({}); }
      if (!isRunning(liveTodo(id).id) && !backgroundCount(id)) return fail("the agent is not running", 409);
      interrupt(id, "user");
    } else if (action === "deliver") {
      if (isRunning(liveTodo(id).id)) return fail("the agent is running; queued messages go out when it stops", 409);
      deliver(id, "deliver");
    }
    return json({});
  }

  // ----- agents (P5) -----

  if (path === "/api/worktrees" && method === "GET") return json(worktreeScan ?? { at: null, rows: [], errors: [] });
  if (path === "/api/worktrees/scan" && method === "POST") { await scanWorktrees(); return json(worktreeScan); }
  if (path === "/api/worktrees/delete" && method === "POST") {
    const items = Array.isArray(body?.items) ? body.items.filter((i: any) => typeof i?.key === "string").map((i: any) => ({ key: i.key, force: i.force === true, seen: String(i.seen ?? "") })) : [];
    if (!items.length) return fail("items required");
    return json(await deleteWorktrees(items));
  }
  if (path === "/api/agents" && method === "GET") return json(agentList());
  // A custom agent: an ACP agent started as `command args…` with `env` added (Settings › Agents).
  if (path === "/api/agents" && method === "POST") {
    const name = String(body.name ?? "").trim(), command = String(body.command ?? "").trim();
    if (!name || !command) return fail("name and command are required");
    const id = slugify(String(body.id ?? name));
    if (isKnown(id)) return fail(`an agent ${id} exists already`);
    const args = agentArgs(body.args), env = agentEnv(body.env);
    db.run("INSERT INTO agents (id, name, command, args, env, created_at) VALUES (?, ?, ?, ?, ?, ?)", [id, name, command, JSON.stringify(args), JSON.stringify(env), now()]);
    emit({ type: "agents" });
    return json(agentList().find((a) => a.id === id));
  }
  if ((m = path.match(/^\/api\/agents\/([\w-]+)$/)) && (method === "PUT" || method === "DELETE")) {
    const id = m[1]!;
    if (isBuiltin(id)) return fail("the built-in agents cannot be changed", 409);
    const r = db.query("SELECT * FROM agents WHERE id = ?").get(id) as any;
    if (!r) return fail("no such agent", 404);
    if (method === "DELETE") {
      const used = db.query("SELECT COUNT(*) AS n FROM todos WHERE agent = ? AND removed_at IS NULL").get(id) as { n: number };
      if (used.n) return fail(`${used.n} TODO${used.n > 1 ? "s run" : " runs"} on this agent`, 409);
      db.run("DELETE FROM agents WHERE id = ?", [id]);
      db.run("UPDATE projects SET default_agent = NULL WHERE default_agent = ?", [id]);
    } else {
      db.run("UPDATE agents SET name = ?, command = ?, args = ?, env = ? WHERE id = ?", [
        String(body.name ?? r.name).trim() || r.name, String(body.command ?? r.command).trim() || r.command,
        body.args === undefined ? r.args : JSON.stringify(agentArgs(body.args)), body.env === undefined ? r.env : JSON.stringify(agentEnv(body.env)), id]);
    }
    emit({ type: "agents" });
    return json({});
  }
  // P4: the agent's model list before its first session, from a throwaway session in the app's folder.
  if ((m = path.match(/^\/api\/agents\/([\w-]+)\/load-config$/)) && method === "POST") {
    const id = m[1]!, spec = specOf(id);
    if (!spec) return fail(`${agentName(id)} is not installed`, 409);
    try {
      const config = configView(await probeConfig(spec, HOME, "Switchboard model list"));
      if (config.length) setMeta(metaKey("agent_config", id), JSON.stringify(config));
      emit({ type: "agents" });
      return json(config);
    } catch (e: any) {
      return fail(e instanceof AuthRequired ? `${agentName(id)} needs a login first` : `${agentName(id)} did not start: ${e?.message ?? e}`, 502);
    }
  }
  // What the agent says about itself: its version and its ways to log in (Settings › Agents).
  if ((m = path.match(/^\/api\/agents\/([\w-]+)\/describe$/)) && method === "GET") {
    const id = m[1]!, spec = specOf(id);
    if (!spec) return fail(`${agentName(id)} is not installed`, 409);
    try { return json(await describe(spec)); } catch (e: any) { return fail(`${agentName(id)} did not start: ${e?.message ?? e}`, 502); }
  }
  // Log in with one of the agent's methods. The agent does it itself (Codex opens the browser); this waits until it is done.
  if ((m = path.match(/^\/api\/agents\/([\w-]+)\/login$/)) && method === "POST") {
    const id = m[1]!, spec = specOf(id);
    if (!spec) return fail(`${agentName(id)} is not installed`, 409);
    try {
      const apiKey = typeof body.apiKey === "string" && body.apiKey.trim() ? body.apiKey.trim() : undefined;
      if (!(await authenticate(spec, String(body.methodId ?? ""), apiKey))) return fail("the login did not complete", 409);
    } catch (e: any) {
      return fail(`the login failed: ${e?.message ?? e}`, 502);
    }
    emit({ type: "agents" });   // "Needs login" turns to "Found"
    return json({});
  }

  if (path === "/api/gh/retry" && method === "POST") {
    ghLogins = null; // pick up a `gh auth login` done since the last try
    await refreshAllPrs();
    return json({});
  }

  // ----- operator -----

  if (path === "/api/operator" && method === "GET") {
    const since = getMeta("operator_since") ?? "";
    const messages = db.query("SELECT id, author, body, committed_at AS at, state FROM messages WHERE todo_id IS NULL AND committed_at >= ? ORDER BY id").all(since) as any[];
    // Item 127: each reply lists the tools the operator used since the message before it.
    const used = db.query("SELECT kind, detail, at FROM events WHERE todo_id IS NULL AND actor = 'operator' AND at >= ? ORDER BY id").all(since) as any[];
    let prev = since;
    for (const m of messages) {
      if (m.author === "operator") m.tools = used.filter((e) => e.at > prev && e.at <= m.at).map((e) => `${e.kind}(${e.detail ?? ""})`);
      prev = m.at;
    }
    return json({
      status: isRunning("operator") ? "running" : "idle",
      session_id: getMeta("operator_session_id") ?? null,
      ctx: getMeta("operator_ctx") ? JSON.parse(getMeta("operator_ctx")!) : null,
      messages,
      draft: getDraft("operator"),
    });
  }
  if (path === "/api/operator/messages" && method === "POST") {
    const text = String(body.body ?? "").trim();
    if (!text) return fail("empty message");
    const viewing = Number.isInteger(body.viewing) && todoRow(body.viewing) ? `T-${body.viewing}` : null;
    const id = commitOperatorMessage(text, viewing);
    setDraft("operator", "");
    return json(db.query("SELECT id, author, body, committed_at AS at, state FROM messages WHERE id = ?").get(id));
  }
  if (path === "/api/operator/draft" && method === "PUT") {
    setDraft("operator", String(body.body ?? ""));   // no event: the page keeps the text itself
    return json({});
  }
  if (path === "/api/operator/new-session" && method === "POST") {
    if (isRunning("operator")) return fail("the operator is running; wait for its reply", 409);
    // The next message starts a new session id. Older messages stay in the database but are hidden.
    setMeta("operator_session_id", null);
    setMeta("operator_ctx", null);
    setMeta("operator_since", now());
    addEvent(null, "new operator session", "user");
    return json({});
  }

  return fail("not found", 404);
}

// Item 120: a random secret per start. Every /api/ request must carry it, so a program that can reach the port but
// cannot read ~/.switchboard/token (another user, a container on the host network) gets no data and no shell.
const TOKEN = Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("hex");
const TOKEN_FILE = join(HOME, "token");
const VENDOR = join(import.meta.dir, "vendor");

// server.json (lan.ts): the network listener. A broken file keeps the app off the network but never stops it, since the
// window app has no console to show why; Settings › Network shows the error.
let LAN: LanConfig | null = null, lanError: string | null = null, lanNames: string[] = [], lanUrlList: string[] = [];
try { LAN = readLan(HOME, PORT); } catch (e: any) { lanError = e.message; }
// The requests that came in through the network listener, with their login token, so api() can tell.
const lanTokens = new WeakMap<Request, string>();
// Connections opened with a login token (event streams, terminal sockets) and how to close each. A token is checked
// only when a connection starts, so a logout, or a login that ran out, closes them here: at once after a logout in
// Settings, and every 30 s for the command line's (another process) and for expiry.
const lanConns = new Map<() => void, string>();
function dropLoggedOut() { for (const [drop, token] of lanConns) if (!loginOk(db, token)) { lanConns.delete(drop); drop(); } }
setInterval(dropLoggedOut, 30_000);
// The machine's addresses change (Tailscale connects after boot, a new DHCP lease): a Host that fails the check
// re-reads them, at most every 10 s.
let namesAt = 0;
function namesAgain() {
  if (!LAN || Date.now() - namesAt < 10_000) return false;
  namesAt = Date.now();
  const tls = tlsFiles(LAN);
  lanNames = machineNames(LAN, tls ? tls.cert : null);
  return true;
}
// The buttons that open a program on this machine's screen: from another machine's browser they would open where
// nobody looks.
const ON_SCREEN = /^\/api\/todos\/\d+\/(vscode|files\/\d+\/reveal|fs\/reveal)$/;
const ICON = /^\/icons\/(48|128|256|512)\.png$/;

async function serve(req: Request, server: Server<WsData>, lan: boolean): Promise<Response | undefined> {
  const url = new URL(req.url);
  const host = req.headers.get("host") ?? "";
  const addr = server.requestIP(req)?.address ?? "";
  let access: Access = "allowed";
  if (lan) {
    // Sorted by the address before anything is served: a refused address gets no page and no login form.
    access = accessOf(addr, LAN!.allow, LAN!.trusted);
    if (access === "refused") return fail(`not allowed from ${addr}; add it to "allow" in server.json`, 403);
    // Blocks DNS rebinding: the name must be one of this machine's (lan.ts machineNames).
    const ok = () => hostOk(host, lanNames, LAN!.port, !!LAN!.tls);
    if (!ok() && !(namesAgain() && ok())) return fail("bad host", 403);
  }
  // Blocks DNS-rebinding pages: the Host header must name this loopback server.
  else if (![`${HOST}:${PORT}`, `localhost:${PORT}`].includes(host)) return fail("bad host", 403);
  // Cross-site forms can only send simple content types; requiring JSON forces a CORS preflight, which this server never answers.
  if (req.method !== "GET" && !req.headers.get("content-type")?.startsWith("application/json")) return fail("JSON body required", 415);
  // The page, the icons and the bundled libraries hold no data, so they stay open.
  // The channel lets a window of the other build (stable or beta, same data) see this one runs and refuse to start.
  if (url.pathname === "/") return new Response(Bun.file(join(import.meta.dir, "index.html")), { headers: { "x-switchboard-channel": CHANNEL } });
  if (url.pathname === "/favicon.svg") return new Response(Bun.file(join(import.meta.dir, "images/icons/flat/switchboard-flat-small.svg")));
  // Brave and Chrome install the page as an app with this name and these icons; the name says which machine it runs on.
  if (url.pathname === "/manifest.webmanifest") {
    const name = lan ? `Switchboard · ${hostname()}` : "Switchboard";
    return Response.json({
      name, short_name: name, start_url: "/", scope: "/", display: "standalone", background_color: "#0A0813", theme_color: "#0A0813",
      icons: [48, 128, 256, 512].map((n) => ({ src: `/icons/${n}.png`, sizes: `${n}x${n}`, type: "image/png" })),
    }, { headers: { "content-type": "application/manifest+json" } });
  }
  const icon = url.pathname.match(ICON);
  if (icon) return new Response(Bun.file(join(import.meta.dir, `images/icons/flat/switchboard-flat-${icon[1]}.png`)));
  if (url.pathname.startsWith("/vendor/")) {
    const file = resolve(VENDOR, "." + decodeURIComponent(url.pathname.slice(7)));
    if (!isInside(file, VENDOR) || file.startsWith(join(VENDOR, "src")) || !existsSync(file)) return fail("not found", 404);
    return new Response(Bun.file(file), { headers: { "cache-control": "no-cache" } });
  }
  // The agents' route to the app's MCP tools: each agent session carries its own secret instead of the launch token.
  // Agents run on this machine, so only the loopback server has it.
  if (url.pathname === "/mcp/app") return lan ? fail("not found", 404) : handleMcp(req);
  // Loopback: the launch token. The network: a login token (lan.ts), never the launch token, which stays on this machine.
  const token = req.headers.get("x-switchboard-token") ?? url.searchParams.get("token");
  const authed = lan ? loginOk(db, token) : tokenOk(TOKEN, req.headers.get("x-switchboard-token"), url.searchParams.get("token"));
  const here: Here = { lan, access, addr, host, secure: lan && !!LAN!.tls, token, authed };
  try {
    // Logging in needs no token; the other routes of lan.ts check `authed` themselves.
    const r = await lanApi(req, url.pathname, here, db, HOME, PORT, { on: !!lanServer, error: lanError, urls: lanUrlList });
    if (r && req.method === "DELETE" && url.pathname.startsWith("/api/logins")) dropLoggedOut();
    if (r) return r;
  } catch (e: any) {
    return fail(e.message ?? String(e), e.status ?? 500);
  }
  if (!authed) return lan ? fail("log in first", 401) : fail("open the link the server printed at start", 401);
  if (lan && ON_SCREEN.test(url.pathname)) return fail(`this opens on ${hostname()}'s screen, not in this browser`, 403);
  // Browsers apply no CORS to WebSockets, so any website could open one; the Origin check stops websites, the token programs.
  const ws = url.pathname.match(/^\/api\/todos\/(\d+)\/terminals\/(\d+)\/ws$/);
  if (ws) {
    const origins = lan ? [`${here.secure ? "https" : "http"}://${host}`] : [`http://${HOST}:${PORT}`, `http://localhost:${PORT}`];
    if (!origins.includes(req.headers.get("origin") ?? "")) return fail("bad origin", 403);
    const x = terms.get(Number(ws[2]));
    if (!x || x.todoId !== Number(ws[1])) return fail("no such terminal", 404);
    return server.upgrade(req, { data: { tid: x.id, token: lan ? token : null } }) ? undefined : fail("websocket upgrade failed", 400);
  }
  if (lan) lanTokens.set(req, token!);
  try {
    return await api(req, url.pathname);
  } catch (e: any) {
    return fail(e.message ?? String(e), e.status ?? 500);
  }
}

const httpServer = Bun.serve({
  hostname: HOST,
  port: PORT,
  idleTimeout: 0, // the default 10s would cut the SSE stream
  websocket: termWs,
  fetch: (req, server) => serve(req, server, false),
});
// Written only once the port is bound: a second copy that exits on EADDRINUSE never replaces the live server's token.
writeFileSync(TOKEN_FILE, TOKEN, { mode: 0o600 });
chmodSync(TOKEN_FILE, 0o600); // mode above applies only when the file is new
console.log(`switchboard on http://${HOST}:${PORT}/#token=${TOKEN} (data in ${HOME})`);

// After the loopback bind: a second copy that exits there never takes the network port either.
let lanServer: Server<WsData> | null = null;
if (LAN) {
  try {
    const tls = tlsFiles(LAN);
    lanNames = machineNames(LAN, tls ? tls.cert : null);
    // 255 s, Bun's longest: event streams ping every 20 s, and a connection that sends nothing (no login yet) does not
    // stay open for ever. The loopback server keeps 0.
    lanServer = Bun.serve({ hostname: LAN.listen, port: LAN.port, idleTimeout: 255, websocket: termWs, ...(tls ? { tls } : {}), fetch: (req, server) => serve(req, server, true) });
    lanUrlList = lanUrls(LAN, tls ? tls.cert : null);
    console.log(`on the network: ${lanUrlList.join("  ")}`);
    if (!LAN.password && !LAN.trusted.length) console.log("  no password set yet: run `bun server.ts --password`");
  } catch (e: any) {
    lanError = `not on the network: ${e.code === "EADDRINUSE" ? `port ${LAN.port} is in use` : e.message}`;
    LAN = null;
  }
}
if (lanError) console.error(`switchboard: ${lanError}`);
pruneLogins(db);
setInterval(() => pruneLogins(db), 86_400_000);

// After the bind, like the reset below: a second copy that exits on EADDRINUSE must not move a live app's folders.
moveArtifactFolders();
canonicalFilePaths();

// A run cannot survive a restart. Queued messages stay queued until the user presses Deliver.
// Only after Bun.serve has bound the port: a second copy that fails with EADDRINUSE must not touch the live app's TODOs.
// Routing that ran or asked at the crash starts over at the next Start (801).
for (const t of db.query("SELECT id FROM todos WHERE routing IS NOT NULL").all() as Todo[]) {
  cancelRouting(t.id);
  addEvent(t.id, "app restarted", "app");
}
const wasRunning = db.query("SELECT id, attention, attention_by, permission FROM todos WHERE status = 'running'").all() as Todo[];
for (const t of wasRunning) {
  // A permission request open at the crash died with its agent; the flag it raised drops with it.
  const attention = t.permission && t.attention_by === "permission" ? 0 : t.attention;
  setTodo(t.id, { status: statusAfterRun(attention), attention, attention_by: attention ? t.attention_by : null, permission: null });
  addEvent(t.id, "app restarted", "app");
}
designAfterRestart(wasRunning.map((t) => t.id));   // item 151: relays what a turn recorded before the stop
refreshAllPrs();
setInterval(refreshAllPrs, 120_000);
// Item 144: one catch-up run per scheduled TODO whose slot passed while the app was closed, after the reset above and
// the bind (a second copy must not fire the live app's schedules); then the slots every 30 seconds.
fireDue(true);
setInterval(fireDue, 30_000);

// Interrupts every running agent so none keeps working unseen; a second Ctrl-C exits at once.
let stopping = false;
async function shutdown() {
  if (stopping) process.exit(1);
  stopping = true;
  console.log("stopping: interrupting running agents");
  // The port frees at once, so a window reopened during the 5 s below starts a new server instead of reading this
  // server's token and attaching to a server that is about to exit.
  httpServer.stop(true);
  lanServer?.stop(true);
  closeTerms(null);
  await Promise.race([stopAll(), Bun.sleep(5000)]);
  // A run that did not end in the 5 s still has its agent process. One second for SIGTERM and SIGHUP, then SIGKILL to
  // every process of the terminals and agents still there.
  closeAgents();
  await Bun.sleep(1000);
  killNow();
  try { if (readFileSync(TOKEN_FILE, "utf8") === TOKEN) unlinkSync(TOKEN_FILE); } catch {}
  process.exit(0);
}
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
// Started by electron/main.js: its stdin closes when the window app quits or crashes. Bun emits "end" only once stdin flows.
if (process.env.SWITCHBOARD_PARENT) process.stdin.on("end", shutdown).resume();
