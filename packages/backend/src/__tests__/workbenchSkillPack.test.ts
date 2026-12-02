import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { spawnSync } from 'child_process';
import { bashScriptFile } from './helpers/bashScript.js';
import { readFileSync } from 'fs';
import { promises as fs } from 'fs';
import os from 'os';
import path from 'path';
import { eq } from 'drizzle-orm';
import {
  renderMemoryIndex,
  TALYN_MEMORY_NOTE,
  TALYN_BRIEFING,
  TALYN_SKILL_PACK,
  TALYN_SKILLS_NOTE,
  TALYN_THREAD_NOTE,
  TALYN_TOOLS_NOTE,
  workbenchTurnPrompt,
} from '@talyn/shared';
import { createTestDb, seedUser } from './helpers/testDb.js';
import { workspaces } from '../db/schema.js';
import { TOOLS } from '../mcp/tools/index.js';

/**
 * Talyn's built-in session skills: the files themselves, the tool names they
 * cite, delivery into the box (scripts run for real in bash against a temp
 * HOME, as in workbenchInstructions.test.ts), the setting, and the build step
 * that puts them in `dist`.
 */

const sandbox = vi.hoisted(() => ({
  home: '',
  calls: [] as Array<{ script: string; env: Record<string, string> }>,
}));

const runInSandbox = async (_row: unknown, script: string, opts: { env?: Record<string, string> } = {}) => {
  sandbox.calls.push({ script, env: opts.env ?? {} });
  const r = spawnSync('bash', [bashScriptFile(script)], {
    cwd: '/',
    env: { PATH: process.env.PATH, HOME: sandbox.home, ...(opts.env ?? {}) },
    encoding: 'utf8',
  });
  return { exitCode: r.status ?? -1, stdout: r.stdout, stderr: r.stderr, stdoutBytes: Buffer.from(r.stdout) };
};

const runtime = await import('../services/workbenches/sandboxRuntime.js');
const {
  CODEX_BRIEFING_END,
  CODEX_BRIEFING_START,
  MAX_SKILL_DESCRIPTION_CHARS,
  SKILL_PACK_SOURCE_DIR,
  SKILL_PACK_STAMP,
  loadSkillPack,
  parseSkillFrontmatter,
  readSkillPack,
  sessionSkillPackEnabled,
  skillPackSyncPlan,
  syncSkillPack,
} = await import('../services/workbenches/skillPack.js');
const { observeSessionFiles, sessionFileProbe } = await import('../services/workbenches/sessionFileSync.js');
const { sandboxScriptEnv } = await import('../services/workbenches/sandboxRuntime.js');

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Loose = any;

const BACKEND_ROOT = path.resolve(__dirname, '..', '..');
const skillText = (name: string) => readFileSync(path.join(SKILL_PACK_SOURCE_DIR, name, 'SKILL.md'), 'utf8');
const toolsByName = new Map(TOOLS.map((t) => [t.name, t]));

describe('session skill pack', () => {
  describe('the files', () => {
    it('ships the nine skills, in the order the prompt names them', () => {
      expect([...TALYN_SKILL_PACK]).toEqual([
        'talyn-multi-repo',
        'talyn-delegate',
        'talyn-ci-triage',
        'talyn-ship-pr',
        'talyn-review-loop',
        'talyn-wrap-up',
        'talyn-memory',
        'talyn-thread',
        'talyn-speed',
      ]);
      expect(readSkillPack().map((s) => s.name)).toEqual([...TALYN_SKILL_PACK]);
    });

    it.each(TALYN_SKILL_PACK.map((n) => [n]))('%s has valid frontmatter and a usable length', (name) => {
      const content = skillText(name);
      const meta = parseSkillFrontmatter(content);
      expect(meta).not.toBeNull();
      expect(meta!.name).toBe(name);
      expect(meta!.name).toMatch(/^[a-z0-9-]{1,64}$/);
      expect(meta!.description.length).toBeGreaterThan(80);
      expect(meta!.description.length).toBeLessThanOrEqual(MAX_SKILL_DESCRIPTION_CHARS);
      // The router picks a skill from its description, so it must say when.
      expect(meta!.description).toMatch(/^Use (when|at)\b/);
      const lines = content.split('\n').length;
      expect(lines).toBeGreaterThanOrEqual(60);
      expect(lines).toBeLessThanOrEqual(150);
    });

    it.each(TALYN_SKILL_PACK.map((n) => [n]))('%s cites only real tools a session token may call', (name) => {
      const content = skillText(name);
      const cited = new Set(content.match(/\btalyn_[a-z0-9_]+\b/g) ?? []);
      expect(cited.size).toBeGreaterThan(0);
      for (const tool of cited) {
        expect(toolsByName.has(tool), `${name} cites ${tool}, which is not a registered tool`).toBe(true);
      }
    });

    it('the briefing explains subscriptions and cites only real session tools', () => {
      expect(TALYN_BRIEFING).toContain('## Subscriptions');
      expect(TALYN_BRIEFING).toContain('is not a code problem');
      expect(TALYN_BRIEFING).toContain('Never wait and retry on the same account.');
      const cited = new Set(TALYN_BRIEFING.match(/\btalyn_[a-z0-9_]+\b/g) ?? []);
      for (const tool of ['talyn_list_accounts', 'talyn_set_session_account']) expect(cited.has(tool)).toBe(true);
      for (const tool of cited) {
        expect(toolsByName.has(tool), `the briefing cites ${tool}, which is not a registered tool`).toBe(true);
      }
    });

    it.each(TALYN_SKILL_PACK.map((n) => [n]))('%s never names a tool without its talyn_ prefix', (name) => {
      const bare = new Set(TOOLS.map((t) => t.name.replace(/^talyn_/, '')));
      const backticked = [...skillText(name).matchAll(/`([a-z][a-z0-9_]*)`/g)].map((m) => m[1]);
      expect(backticked.filter((word) => bare.has(word))).toEqual([]);
    });

    it.each(TALYN_SKILL_PACK.map((n) => [n]))('%s passes only arguments the tool accepts', (name) => {
      const lines = skillText(name).split('\n');
      let checked = 0;
      for (let i = 0; i < lines.length; i++) {
        const head = /^(talyn_[a-z0-9_]+)\s*$/.exec(lines[i]);
        if (!head) continue;
        const props = (toolsByName.get(head[1])!.inputSchema as { properties?: Record<string, unknown> }).properties ?? {};
        for (let j = i + 1; j < lines.length && /^\s+[a-z_]+:/.test(lines[j]); j++) {
          const arg = /^\s+([a-z_]+):/.exec(lines[j])![1];
          expect(Object.keys(props), `${name}: ${head[1]} has no argument ${arg}`).toContain(arg);
          checked++;
        }
      }
      expect(checked).toBeGreaterThan(0);
    });

    it('says the same things about the product in every skill that touches them', () => {
      const all = TALYN_SKILL_PACK.map(skillText);
      // Never invent a Slack channel path. The one Slack path is a DM to the owner, on request.
      for (const name of ['talyn-multi-repo', 'talyn-ship-pr', 'talyn-wrap-up', 'talyn-thread']) {
        expect(skillText(name)).toMatch(/Talyn does not post (in Slack channels|there)/);
        expect(skillText(name)).toContain('When the person asked for a Slack DM');
        expect(skillText(name)).toContain('`talyn_slack_dm`');
      }
      // The box has no gh login; every skill that calls GitHub uses the proxy.
      for (const content of all) {
        if (content.includes('curl')) expect(content).toContain('http://github.$YAS_INTEGRATIONS_DOMAIN');
        expect(content).not.toMatch(/\bgh (api|pr|run|auth)\b/);
      }
      // Work across repositories becomes a thread by default, with no question first.
      for (const text of [skillText('talyn-multi-repo'), TALYN_BRIEFING]) {
        expect(text).toContain('talyn_continue_as_thread');
        expect(text).toContain('Do not ask the person first.');
        expect(text).not.toMatch(/ask them if they want one/);
      }
      // Work that must continue after the pull request merges also becomes a thread, with no question first.
      for (const text of [skillText('talyn-ship-pr'), skillText('talyn-wrap-up'), TALYN_BRIEFING]) {
        expect(text).toContain('talyn_continue_as_thread');
        expect(text).toMatch(/after (this|the|this session's) pull request merges/);
        expect(text).toContain('Do not ask the person first.');
        expect(text).toContain('which steps wait for the merge');
      }
      // The thread holds those steps until Talyn's merge wake.
      expect(skillText('talyn-thread')).toContain('Talyn wakes you when the pull request merges.');
      // The depth limit on starting sessions.
      for (const name of ['talyn-multi-repo', 'talyn-delegate']) {
        expect(skillText(name)).toContain('2 levels');
      }
      // Memory: the skill, the turn note and the delivered index name the same tools and the same rule.
      const memory = skillText('talyn-memory');
      const index = renderMemoryIndex([{ name: 'n', type: 'project', scope: 'repository', description: 'd' }]);
      for (const text of [memory, TALYN_MEMORY_NOTE, index]) expect(text).toContain('talyn_memory_write');
      expect(memory).toContain('Read an entry before you rely on it');
      expect(index).toContain('before you rely on it');
      expect(memory).toContain('talyn-memory.md');
      // A thread uses depth, no polling, and thread-scoped memory.
      const thread = skillText('talyn-thread');
      expect(thread).toContain('2 levels');
      expect(thread).toContain('Do not poll');
      expect(thread).toContain('talyn_list_thread_sessions');
      expect(thread).toContain('`thread`');
      // A rate limit is recovered with accounts, not retried on the same one.
      for (const tool of ['talyn_list_accounts', 'talyn_set_session_account', 'talyn_send_session_message']) expect(thread).toContain(tool);
      expect(thread).toContain('Do not wait and retry on the same account.');
      expect(TALYN_THREAD_NOTE).toContain('`talyn-thread`');
      // Speed: the skill and the briefing give the same rules for waits, tests, background work and a bigger box.
      const speed = skillText('talyn-speed');
      for (const text of [speed, TALYN_BRIEFING]) {
        expect(text).toContain('talyn_resize_session');
        expect(text).toContain('talyn_run_background');
        expect(text).toContain('more than about 2 minutes');
        expect(text).toContain('Claude Agent calls can use `run_in_background: true`.');
        expect(text).toContain('turn stays open until');
        expect(text).not.toMatch(/nohup <command>|sleep 45/);
        expect(text).toContain('cargo binstall');
        expect(text).toContain('Never `sleep` for minutes');
      }
    });

    it('the briefing has a short speed section that names no tool Talyn lacks', () => {
      const section = TALYN_BRIEFING.split('## Speed\n')[1]?.split('\n## ')[0] ?? '';
      expect(section).not.toBe('');
      expect(section.trim().split('\n').length).toBeLessThanOrEqual(8);
      expect(section).toContain('memory');
      expect(section).toContain('`talyn-speed`');
      expect(section).toContain('talyn_record_setup_step');
      expect(section).toContain('Never record secrets.');
      expect(section.match(/\btalyn_[a-z0-9_]+\b/g)).toEqual(['talyn_run_background', 'talyn_resize_session', 'talyn_record_setup_step']);
    });

    it('the briefing sends long work to talyn_run_background, not the agent\'s own background tasks', () => {
      const section = TALYN_BRIEFING.split('## Background work\n')[1]?.split('\n## ')[0] ?? '';
      expect(section).not.toBe('');
      expect(section).toContain('Then end your turn.');
      for (const own of ['`run_in_background`', '`&`', '`nohup`']) expect(section).toContain(own);
      const named = new Set(section.match(/\btalyn_[a-z0-9_]+\b/g));
      expect(named).toEqual(new Set(['talyn_run_background', 'talyn_background_logs', 'talyn_list_background', 'talyn_create_session', 'talyn_list_thread_sessions', 'talyn_get_session_transcript']));
      for (const tool of named) expect(toolsByName.has(tool)).toBe(true);
      expect(toolsByName.get('talyn_run_background')!.description).toContain('more than about 2 minutes');
    });

    it('the briefing tells the agent to wait through Talyn, not its own tools', () => {
      const section = TALYN_BRIEFING.split('## Waiting\n')[1]?.split('\n## ')[0] ?? '';
      expect(section).not.toBe('');
      expect(section).toContain('`until_ci: true`');
      expect(section).toContain('`head_sha`');
      expect(section).toContain('git rev-parse HEAD');
      expect(section).toContain('end your turn');
      expect(section).toContain('`delay_seconds`');
      expect(section).toContain('`Monitor`');
      expect(section).toContain('ToolSearch');
      expect(new Set(section.match(/\btalyn_[a-z0-9_]+\b/g))).toEqual(new Set(['talyn_schedule_wakeup']));
      const props = (toolsByName.get('talyn_schedule_wakeup')!.inputSchema as { properties: Record<string, unknown> }).properties;
      for (const arg of ['until_ci', 'head_sha', 'delay_seconds']) expect(Object.keys(props)).toContain(arg);
    });
  });

  describe('parseSkillFrontmatter', () => {
    it.each([
      ['---\nname: a\ndescription: Use when x.\n---\nbody', { name: 'a', description: 'Use when x.' }],
      ['---\r\nname: a\r\ndescription: "Use when x."\r\n---\r\nbody', { name: 'a', description: 'Use when x.' }],
      ["---\nname: 'a'\ndescription: d\nlicense: MIT\n---\n", { name: 'a', description: 'd' }],
      ['---\nname: a\n---\nbody', null],
      ['---\ndescription: d\n---\nbody', null],
      ['name: a\ndescription: d\n', null],
      ['---\nname: a\ndescription: d\n', null],
    ])('%j', (content, expected) => {
      expect(parseSkillFrontmatter(content)).toEqual(expected);
    });

    it('refuses a pack whose skill is misnamed, too long or missing', async () => {
      const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'talyn-pack-'));
      try {
        await fs.cp(SKILL_PACK_SOURCE_DIR, tmp, { recursive: true });
        const file = path.join(tmp, 'talyn-delegate', 'SKILL.md');
        const good = await fs.readFile(file, 'utf8');
        await fs.writeFile(file, good.replace('name: talyn-delegate', 'name: delegate'));
        expect(() => readSkillPack(tmp)).toThrow(/named "delegate"/);
        await fs.writeFile(file, good.replace(/description: .*/, `description: ${'x'.repeat(MAX_SKILL_DESCRIPTION_CHARS + 1)}`));
        expect(() => readSkillPack(tmp)).toThrow(/over 1024/);
        await fs.rm(file);
        expect(() => readSkillPack(tmp)).toThrow();
      } finally {
        await fs.rm(tmp, { recursive: true, force: true });
      }
    });
  });

  describe('skillPackSyncPlan', () => {
    it('stages nothing and only removes when the pack is off', () => {
      const [files, { after }] = skillPackSyncPlan(null);
      expect(files).toEqual([]);
      expect(after).not.toContain('SKILL.md.talyn-tmp');
      expect(after).toContain(SKILL_PACK_STAMP);
    });

    it('stages the whole pack as one file, for both agents to share', () => {
      const [files, { after }] = skillPackSyncPlan(loadSkillPack());
      expect(files.map((f) => f.path)).toEqual(['~/.talyn/skill-pack/bundle']);
      expect(Buffer.from(files[0].base64, 'base64').toString('utf8')).toBe(TALYN_SKILL_PACK.map(skillText).join(''));
      expect(after).toContain('"$HOME"/.claude/skills');
      expect(after).toContain('"$HOME"/.codex/skills');
    });
  });

  // Each test runs the real sync script in bash up to three times. Git Bash on
  // the Windows CI runner takes several seconds per run, so 10 s is too short.
  describe('syncSkillPack', { timeout: 60_000 }, () => {
    let testDb: Awaited<ReturnType<typeof createTestDb>>;
    let tmp: string;
    const row = { id: 'wb-1', workspaceId: 'ws-a', repositoryId: 'repo-x', repoFullName: 'acme/app', agent: 'claude' } as Loose;
    const home = (...p: string[]) => path.join(sandbox.home, ...p);
    const exists = (p: string) => fs.access(p).then(() => true, () => false);
    const roots = [['.claude', 'skills'], ['.codex', 'skills']] as const;
    const setPack = (value: unknown) =>
      testDb.db.update(workspaces).set({ settings: value === undefined ? {} : { sessionSkillPack: value } }).where(eq(workspaces.id, 'ws-a'));

    beforeEach(async () => {
      testDb = await createTestDb();
      await seedUser(testDb.db, { id: 'owner-a' });
      await testDb.db.insert(workspaces).values({ id: 'ws-a', ownerId: 'owner-a', name: 'A' });
      tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'talyn-skills-'));
      sandbox.home = path.join(tmp, 'home');
      sandbox.calls = [];
      vi.spyOn(runtime, 'runCapture').mockImplementation(runInSandbox);
      await fs.mkdir(sandbox.home, { recursive: true });
    });

    afterEach(async () => {
      vi.restoreAllMocks();
      await testDb.cleanup();
      await fs.rm(tmp, { recursive: true, force: true });
    });

    function probe(target = row) {
      const result = spawnSync('bash', [bashScriptFile(sessionFileProbe('/workspace/app'))], {
        env: { ...process.env, HOME: sandbox.home }, encoding: 'utf8',
      });
      expect(result.status, result.stderr).toBe(0);
      observeSessionFiles(target, result.stderr);
    }

    it('skips unchanged files and invalidates changes to settings, disk, and sandbox identity', async () => {
      await syncSkillPack(row, { talynTools: true });
      probe();
      sandbox.calls = [];
      await syncSkillPack(row, { talynTools: true });
      expect(sandbox.calls).toHaveLength(0);
      await fs.writeFile(home('.claude/skills/talyn-speed/SKILL.md'), 'edited');
      probe();
      await syncSkillPack(row, { talynTools: true });
      expect(sandbox.calls).toHaveLength(1);
      probe();
      await setPack(false);
      expect(await syncSkillPack(row, { talynTools: true })).toBe(false);
      expect(sandbox.calls).toHaveLength(2);
      const replacement = { ...row, sandboxId: 'new-box' };
      probe(replacement);
      await syncSkillPack(replacement, { talynTools: true });
      expect(sandbox.calls).toHaveLength(3);
    });

    it.each([
      [undefined, true],
      [true, true],
      [false, false],
    ])('reads settings.sessionSkillPack %j as %j', async (value, expected) => {
      await setPack(value);
      expect(await sessionSkillPackEnabled('ws-a')).toBe(expected);
    });

    it('treats a workspace it cannot find as on, so a missing row never strips a box', async () => {
      expect(await sessionSkillPackEnabled('ws-missing')).toBe(true);
    });

    describe('the Talyn briefing', () => {
      const claudeFile = () => home('.claude', 'rules', 'talyn.md');
      const agentsFile = () => home('.codex', 'AGENTS.md');
      const block = `${CODEX_BRIEFING_START}\n${TALYN_BRIEFING}${CODEX_BRIEFING_END}\n`;

      it('goes to Claude as a rule and to the top of Codex AGENTS.md, in the same exec', async () => {
        await fs.mkdir(home('.codex'), { recursive: true });
        await fs.writeFile(agentsFile(), 'Fleet briefing.\n\n<!-- talyn:instructions:start -->\nmine\n<!-- talyn:instructions:end -->\n');
        await syncSkillPack(row, { talynTools: true });
        expect(sandbox.calls).toHaveLength(1);
        expect(await fs.readFile(claudeFile(), 'utf8')).toBe(TALYN_BRIEFING);
        const agents = await fs.readFile(agentsFile(), 'utf8');
        expect(agents).toBe(`${block}\nFleet briefing.\n\n<!-- talyn:instructions:start -->\nmine\n<!-- talyn:instructions:end -->\n`);
        // Unchanged on the next turn, so the agents' caches keep it.
        await syncSkillPack(row, { talynTools: true });
        expect(await fs.readFile(agentsFile(), 'utf8')).toBe(agents);
        expect(await fs.readFile(claudeFile(), 'utf8')).toBe(TALYN_BRIEFING);
      });

      it('creates AGENTS.md when the box has none', async () => {
        await syncSkillPack(row, { talynTools: true });
        expect(await fs.readFile(agentsFile(), 'utf8')).toBe(block);
      });

      it('still goes in when the skill pack is off, because it describes the talyn tools', async () => {
        await setPack(false);
        expect(await syncSkillPack(row, { talynTools: true })).toBe(false);
        expect(await fs.readFile(claudeFile(), 'utf8')).toBe(TALYN_BRIEFING);
      });

      it('comes out of both files when the box has no talyn server, and leaves the rest', async () => {
        await fs.mkdir(home('.codex'), { recursive: true });
        await fs.writeFile(agentsFile(), 'Fleet briefing.\n');
        await syncSkillPack(row, { talynTools: true });
        await syncSkillPack(row, { talynTools: false });
        expect(await exists(claudeFile())).toBe(false);
        expect(await fs.readFile(agentsFile(), 'utf8')).toBe('Fleet briefing.\n');
      });

      it('never replaces or removes a talyn.md rule a person wrote', async () => {
        await fs.mkdir(home('.claude', 'rules'), { recursive: true });
        await fs.writeFile(claudeFile(), 'My own Talyn notes.\n');
        await syncSkillPack(row, { talynTools: true });
        expect(await fs.readFile(claudeFile(), 'utf8')).toBe('My own Talyn notes.\n');
        await syncSkillPack(row, { talynTools: false });
        expect(await fs.readFile(claudeFile(), 'utf8')).toBe('My own Talyn notes.\n');
      });
    });

    it('writes every skill for Claude and Codex, stamped, in one exec, and clears the staging', async () => {
      expect(await syncSkillPack(row, { talynTools: true })).toBe(true);
      for (const root of roots) {
        for (const name of TALYN_SKILL_PACK) {
          expect(await fs.readFile(home(...root, name, 'SKILL.md'), 'utf8')).toBe(skillText(name));
          expect(await exists(home(...root, name, SKILL_PACK_STAMP))).toBe(true);
        }
      }
      expect(sandbox.calls).toHaveLength(1);
      expect(await exists(home('.talyn', 'skill-pack'))).toBe(false);
    });

    it('does not rewrite an unchanged skill, and restores one edited in the box', async () => {
      await syncSkillPack(row, { talynTools: true });
      const old = new Date('2020-01-01T00:00:00Z');
      const kept = home('.claude', 'skills', 'talyn-ci-triage', 'SKILL.md');
      const edited = home('.codex', 'skills', 'talyn-wrap-up', 'SKILL.md');
      await fs.utimes(kept, old, old);
      await fs.writeFile(edited, 'changed in the box');
      await fs.utimes(edited, old, old);

      await syncSkillPack(row, { talynTools: true });

      expect((await fs.stat(kept)).mtime.getTime()).toBe(old.getTime());
      expect(await fs.readFile(edited, 'utf8')).toBe(skillText('talyn-wrap-up'));
      expect((await fs.stat(edited)).mtime.getTime()).not.toBe(old.getTime());
    });

    it("never overwrites or removes a skill directory that is not Talyn's", async () => {
      const mine = home('.claude', 'skills', 'talyn-ci-triage');
      await fs.mkdir(mine, { recursive: true });
      await fs.writeFile(path.join(mine, 'SKILL.md'), 'my own skill');
      const mineNoFile = home('.codex', 'skills', 'talyn-delegate');
      await fs.mkdir(mineNoFile, { recursive: true });
      await fs.writeFile(path.join(mineNoFile, 'notes.txt'), 'mine');

      await syncSkillPack(row, { talynTools: true });
      expect(await fs.readFile(path.join(mine, 'SKILL.md'), 'utf8')).toBe('my own skill');
      expect(await exists(path.join(mine, SKILL_PACK_STAMP))).toBe(false);
      expect(await exists(path.join(mineNoFile, 'SKILL.md'))).toBe(false);
      // The same name under the other agent's root is still Talyn's to write.
      expect(await fs.readFile(home('.codex', 'skills', 'talyn-ci-triage', 'SKILL.md'), 'utf8')).toBe(skillText('talyn-ci-triage'));

      await setPack(false);
      await syncSkillPack(row, { talynTools: true });
      expect(await fs.readFile(path.join(mine, 'SKILL.md'), 'utf8')).toBe('my own skill');
      expect(await fs.readFile(path.join(mineNoFile, 'notes.txt'), 'utf8')).toBe('mine');
    });

    it.each([
      ['the setting is off', false, true],
      ['the box has no Talyn MCP server', true, false],
    ])('removes the pack when %s, and leaves other skills alone', async (_label, setting, talynTools) => {
      await syncSkillPack(row, { talynTools: true });
      await fs.mkdir(home('.claude', 'skills', 'other-skill'), { recursive: true });
      await fs.writeFile(home('.claude', 'skills', 'other-skill', 'SKILL.md'), 'other');

      await setPack(setting);
      expect(await syncSkillPack(row, { talynTools })).toBe(false);

      for (const root of roots) {
        for (const name of TALYN_SKILL_PACK) expect(await exists(home(...root, name))).toBe(false);
      }
      expect(await fs.readFile(home('.claude', 'skills', 'other-skill', 'SKILL.md'), 'utf8')).toBe('other');

      await setPack(true);
      await syncSkillPack(row, { talynTools: true });
      expect(await exists(home('.claude', 'skills', 'talyn-delegate', 'SKILL.md'))).toBe(true);
    });

    it('removes a Talyn skill that left the pack, but not an unstamped talyn- directory', async () => {
      const stale = home('.claude', 'skills', 'talyn-old');
      await fs.mkdir(stale, { recursive: true });
      await fs.writeFile(path.join(stale, 'SKILL.md'), 'old');
      await fs.writeFile(path.join(stale, SKILL_PACK_STAMP), '');
      const userOwned = home('.codex', 'skills', 'talyn-mine');
      await fs.mkdir(userOwned, { recursive: true });
      await fs.writeFile(path.join(userOwned, 'SKILL.md'), 'mine');

      await syncSkillPack(row, { talynTools: true });

      expect(await exists(stale)).toBe(false);
      expect(await fs.readFile(path.join(userOwned, 'SKILL.md'), 'utf8')).toBe('mine');
    });

    it('works on a box whose agent homes do not exist yet when the pack is off', async () => {
      await setPack(false);
      expect(await syncSkillPack(row, { talynTools: true })).toBe(false);
      expect(sandbox.calls).toHaveLength(1);
    });
  });

  describe('the turn prompt', () => {
    const prompt = (talynTools: boolean, talynSkills: boolean, memory = false) =>
      workbenchTurnPrompt({
        agent: 'claude',
        text: 'hi',
        planMode: false,
        createPr: { branch: 'b', baseBranch: 'main' },
        talynTools,
        talynSkills,
        memory,
      }).appendSystemPrompt ?? '';

    it.each([
      [true, true, true],
      [true, false, false],
      [false, true, false],
      [false, false, false],
    ])('tools %j, skills %j: names the skills = %j', (tools, skills, named) => {
      const text = prompt(tools, skills);
      expect(text.includes(TALYN_SKILLS_NOTE)).toBe(named);
      expect(text.includes(TALYN_TOOLS_NOTE)).toBe(tools);
    });

    it.each([
      [true, true, true],
      [true, false, false],
      [false, true, false],
      [false, false, false],
    ])('tools %j, memory %j: asks to save memory = %j', (tools, memory, asked) => {
      expect(prompt(tools, true, memory).includes(TALYN_MEMORY_NOTE)).toBe(asked);
    });

    it('gives Codex the memory note in front of the prompt', () => {
      const { prompt: text, appendSystemPrompt } = workbenchTurnPrompt({
        agent: 'codex',
        text: 'hi',
        planMode: false,
        createPr: { branch: 'b', baseBranch: 'main' },
        talynTools: true,
        memory: true,
      });
      expect(appendSystemPrompt).toBeUndefined();
      expect(text).toContain(TALYN_MEMORY_NOTE);
      expect(text.endsWith('---\n\nhi')).toBe(true);
    });

    it('keeps the memory note to two sentences that name the write tool', () => {
      expect(TALYN_MEMORY_NOTE).toContain('`talyn_memory_write`');
      expect(TALYN_MEMORY_NOTE.trim().split(/[.!?](\s|$)/).filter((s) => s.trim()).length).toBeLessThanOrEqual(2);
    });

    it.each([
      [true, true],
      [false, false],
      [undefined, false],
    ])('thread %j: adds the thread note = %j, and drops the auto PR and services notes', (thread, noted) => {
      const text = workbenchTurnPrompt({
        agent: 'claude',
        text: 'hi',
        planMode: false,
        createPr: { branch: '', baseBranch: '' },
        ...(thread === undefined ? {} : { thread }),
      }).appendSystemPrompt ?? '';
      expect(text.includes(TALYN_THREAD_NOTE)).toBe(noted);
      expect(text.includes('talyn-pr')).toBe(!noted);
      expect(text.includes('Docker')).toBe(!noted);
    });

    it('names every skill in the pack, in one sentence', () => {
      for (const name of TALYN_SKILL_PACK) expect(TALYN_SKILLS_NOTE).toContain(`\`${name}\``);
      expect(TALYN_SKILLS_NOTE.trim().split(/[.!?](\s|$)/).filter((s) => s.trim()).length).toBe(1);
    });
  });

  it('gives every turn and script the session id the skills ask for', () => {
    const env = sandboxScriptEnv({ id: 'wb-42', repoFullName: 'acme/app', name: 'tokyo', baseBranch: 'main' } as Loose);
    expect(env.TALYN_SESSION_ID).toBe('wb-42');
  });

  describe('the build', () => {
    it('keeps the source directory where the compiled module looks for it', () => {
      expect(path.relative(path.join(BACKEND_ROOT, 'src'), SKILL_PACK_SOURCE_DIR).split(path.sep).join('/')).toBe(
        'services/workbenches/skillPack',
      );
    });

    it('copies the pack into dist, and the copy loads', async () => {
      const pkg = JSON.parse(readFileSync(path.join(BACKEND_ROOT, 'package.json'), 'utf8')) as { scripts: Record<string, string> };
      expect(pkg.scripts.build).toContain('npm run build:copy-skill-pack');
      const inline = /^node -e "(.*)"$/s.exec(pkg.scripts['build:copy-skill-pack']);
      expect(inline).not.toBeNull();

      const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'talyn-build-'));
      try {
        await fs.cp(SKILL_PACK_SOURCE_DIR, path.join(tmp, 'src', 'services', 'workbenches', 'skillPack'), { recursive: true });
        const r = spawnSync(process.execPath, ['-e', inline![1]], { cwd: tmp, encoding: 'utf8' });
        expect(r.status, r.stderr).toBe(0);
        const copied = readSkillPack(path.join(tmp, 'dist', 'services', 'workbenches', 'skillPack'));
        expect(copied.map((s) => s.content)).toEqual(TALYN_SKILL_PACK.map(skillText));
      } finally {
        await fs.rm(tmp, { recursive: true, force: true });
      }
    });

    it('keeps the Markdown in the Docker build context', () => {
      const ignore = readFileSync(path.join(BACKEND_ROOT, '..', '..', '.dockerignore'), 'utf8').split('\n');
      expect(ignore).toContain('!packages/backend/src/services/workbenches/skillPack/**');
      expect(ignore.indexOf('!packages/backend/src/services/workbenches/skillPack/**')).toBeGreaterThan(ignore.indexOf('*.md'));
    });
  });
});
