import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { loadMemoryTopics } from './memory-schema.mjs';
import {
  bootstrapReceiptForTopic,
  createMemoryTrustLock,
  memoryGitState,
  writeMemoryTrustLock,
} from './memory-trust-store.mjs';
import { MEMORY_CONFIG_DIRECTORIES, resolveMemoryDir } from './memory-paths.mjs';

export const MEMORY_CONFIG_SCHEMA = 'ownmem.config/v1';
export const MEMORY_ADAPTER_VERSION = 1;
/**
 * Version of the hook configuration this installer writes.
 *
 * It is recorded in the installation's config so an installation can say how old its hooks are
 * without the installer having to read and interpret whatever is in the host's file. v1 was the
 * five Claude-only entries; v2 declares its host on every command, covers Codex with a file of its
 * own, and adds the unattended daily pass.
 */
export const MEMORY_HOOKS_VERSION = 2;
const GENERATED_ID = 'ownmem-agent-instructions-v1';
const START = id => `<!-- ownmem-generated:start ${id} -->`;
const END = id => `<!-- ownmem-generated:end ${id} -->`;
const VALID_LAYERS = new Set(['core', 'gates', 'compiler', 'dashboard']);

const compareText = (left, right) => (left < right ? -1 : left > right ? 1 : 0);
const sha256 = value => createHash('sha256').update(value).digest('hex');
const posix = value => value.split(path.sep).join('/');

function ensureInside(root, target) {
  const relative = path.relative(path.resolve(root), path.resolve(target));
  if (relative.startsWith('..') || path.isAbsolute(relative)) throw new Error(`init target escapes repository root: ${target}`);
  return target;
}

function writeIfChanged(file, content) {
  mkdirSync(path.dirname(file), { recursive: true });
  if (existsSync(file) && readFileSync(file, 'utf8') === content) return 'unchanged';
  const action = existsSync(file) ? 'updated' : 'created';
  writeFileSync(file, content, 'utf8');
  return action;
}

// The compiler and telemetry write to .local-test/, which must never be committed in a consumer
// repository, while the memory directory itself travels with git. A user-owned .gitignore is
// touched by exactly one appended line and never rewritten; repositories that do not use git are
// left without a stray .gitignore.
function hasLocalTestIgnore(content) {
  return content.split(/\r?\n/).some((line) => /^\/?\.local-test\/?$/.test(line.trim()));
}

function ensureLocalTestIgnored({ root, check }) {
  if (!existsSync(path.join(root, '.git'))) return null;
  const file = path.join(root, '.gitignore');
  const exists = existsSync(file);
  const current = exists ? readFileSync(file, 'utf8') : '';
  if (hasLocalTestIgnore(current)) return { path: '.gitignore', status: check ? 'valid' : 'preserved', sha256: null };
  if (check) return { path: '.gitignore', status: 'drifted', sha256: null };
  const separator = current === '' || current.endsWith('\n') ? '' : '\n';
  writeFileSync(file, `${current}${separator}.local-test/\n`, 'utf8');
  return { path: '.gitignore', status: exists ? 'updated' : 'created', sha256: null };
}

function generatedBlock(id, body) {
  return `${START(id)}\n${body.trim()}\n${END(id)}`;
}

function locateBoundary(content, start, end, id) {
  const starts = [...content.matchAll(new RegExp(start.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'g'))];
  const ends = [...content.matchAll(new RegExp(end.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'g'))];
  if (starts.length !== ends.length || starts.length > 1) throw new Error(`generated boundary ${id} must be unique and paired`);
  if (starts.length === 0) return null;
  if (starts[0].index >= ends[0].index) throw new Error(`generated boundary ${id} is reversed`);
  return { start: starts[0].index, end: ends[0].index + end.length };
}

function locateBlock(content, id) {
  return locateBoundary(content, START(id), END(id), id);
}

export function upsertGeneratedBlock(content, id, body) {
  const block = generatedBlock(id, body);
  const located = locateBlock(content, id);
  if (!located) return `${content.trimEnd()}${content.trim() ? '\n\n' : ''}${block}\n`;
  return `${content.slice(0, located.start)}${block}${content.slice(located.end)}`;
}

export function removeGeneratedBlock(content, id) {
  const located = locateBlock(content, id);
  if (!located) return content;
  const before = content.slice(0, located.start).trimEnd();
  const after = content.slice(located.end).replace(/^\s+/, '');
  if (!before) return after;
  return after ? `${before}\n\n${after}` : `${before}\n`;
}

// Claude Code inlines `@AGENTS.md` when it sits on a line of its own in CLAUDE.md, so a repository
// that keeps one shared rule file and imports it already delivers the AGENTS.md block to Claude.
// Writing the block into CLAUDE.md as well loaded the same instructions twice in every session.
function claudeImportsAgents(root) {
  const file = path.join(root, 'CLAUDE.md');
  return existsSync(file) && /^[ \t]*@(\.\/)?AGENTS\.md[ \t]*$/m.test(readFileSync(file, 'utf8'));
}

function instructionBody({ command, memoryDir, locale }) {
  const language = new Intl.Locale(locale).language;
  const localized = {
    zh: ['工程记忆入口', '改代码或文档前运行', '问题、路径或符号', '用户说“记住”时，先判断应由机器门禁、项目规则、权威文档、临时开发包或回归测试承载；只有都不适合时才写长期记忆。', '写入后运行', '不要绕过 schema、配额或近重复告警。', '用户问近期效果时运行', '没有消费/反馈样本时不得声称准确率。', '不调用外部模型，不把多个召回结果重复注入上下文。'],
    es: ['Punto de entrada de memoria de ingeniería', 'Antes de cambiar código o documentación, ejecuta', 'problema, ruta o símbolo', 'Si piden recordar algo, decide primero si corresponde a una regla automática, una regla del proyecto, documentación canónica, un paquete temporal o una prueba de regresión. Crea memoria duradera solo si nada de eso aplica.', 'Después de escribir, ejecuta', 'No omitas el esquema, la cuota ni los avisos de casi duplicado.', 'Para evaluar el uso reciente, ejecuta', 'No afirmes precisión sin evidencia de consumo o comentarios.', 'No llames modelos externos ni inyectes sobres de recuperación duplicados.'],
    fr: ["Point d’entrée de la mémoire d’ingénierie", 'Avant de modifier le code ou la documentation, exécutez', 'problème, chemin ou symbole', 'Si on vous demande de mémoriser un élément, vérifiez d’abord s’il relève d’une règle automatique, des règles du projet, de la documentation canonique, d’un dossier temporaire ou d’un test de régression. Ne créez une mémoire durable que si aucun ne convient.', 'Après une écriture, exécutez', 'Ne contournez jamais le schéma, le quota ni les alertes de quasi-duplication.', 'Pour évaluer l’usage récent, exécutez', 'N’affirmez aucune précision sans preuve de consommation ou de retour explicite.', 'N’appelez aucun modèle externe et n’injectez pas plusieurs fois le même résultat de rappel.'],
    de: ['Einstiegspunkt für Engineering-Memory', 'Vor Änderungen an Code oder Dokumentation ausführen', 'Problem, Pfad oder Symbol', 'Wenn etwas gemerkt werden soll, zuerst prüfen, ob ein automatisches Gate, eine Projektregel, kanonische Dokumentation, ein temporäres Arbeitspaket oder ein Regressionstest zuständig ist. Langzeitwissen nur anlegen, wenn nichts davon passt.', 'Nach einem Schreibvorgang ausführen', 'Schema, Kontingent und Warnungen vor Beinahe-Duplikaten niemals umgehen.', 'Für die jüngste Wirksamkeit ausführen', 'Ohne Nutzungs- oder Feedbackdaten keine Genauigkeit behaupten.', 'Keine externen Modelle aufrufen und keine doppelten Recall-Ergebnisse in den Kontext einfügen.'],
    ja: ['エンジニアリングメモリの入口', 'コードや文書を変更する前に実行', '問題・パス・シンボル', '「覚えて」と依頼されたら、まず機械的ゲート、プロジェクト規則、正規文書、一時作業パッケージ、回帰テストのどれが保持すべきか判断します。どれにも該当しない場合だけ長期メモリを作成します。', '書き込み後に実行', 'スキーマ、容量制限、近似重複の警告を回避しないでください。', '最近の効果を確認するには実行', '利用・フィードバックの証拠なしに精度を主張しないでください。', '外部モデルを呼び出さず、同じ召回結果を重複してコンテキストへ注入しないでください。'],
    ko: ['엔지니어링 메모리 진입점', '코드나 문서를 변경하기 전에 실행', '문제, 경로 또는 심볼', '무언가를 기억해 달라는 요청을 받으면 먼저 자동 게이트, 프로젝트 규칙, 기준 문서, 임시 작업 패키지 또는 회귀 테스트가 담당해야 하는지 판단합니다. 어느 것도 맞지 않을 때만 장기 메모리를 만듭니다.', '작성 후 실행', '스키마, 할당량 또는 유사 중복 경고를 우회하지 마세요.', '최근 효과를 확인하려면 실행', '사용 또는 피드백 증거 없이 정확도를 주장하지 마세요.', '외부 모델을 호출하지 말고 같은 회상 결과를 중복 주입하지 마세요.'],
    pt: ['Ponto de entrada da memória de engenharia', 'Antes de alterar código ou documentação, execute', 'problema, caminho ou símbolo', 'Quando pedirem para lembrar algo, decida primeiro se isso pertence a uma regra automática, regra do projeto, documentação canônica, pacote temporário ou teste de regressão. Crie memória duradoura apenas se nenhuma opção servir.', 'Depois de escrever, execute', 'Nunca ignore o schema, a cota ou os alertas de quase duplicidade.', 'Para avaliar o uso recente, execute', 'Não afirme precisão sem evidência de consumo ou feedback.', 'Não chame modelos externos nem injete resultados de recuperação duplicados.'],
  }[language];
  const text = localized || ['Engineering memory entry point', 'Before changing code or docs, run', 'problem, path, or symbol', 'When asked to remember something, first decide whether a machine gate, project rule, canonical doc, temporary work package, or regression test owns it. Create long-term memory only if none fits.', 'After a write, run', 'Never bypass schema, quota, or near-duplicate findings.', 'For recent effectiveness, run', 'Never claim accuracy without consumption or feedback evidence.', 'Do not call external models and do not inject duplicate recall envelopes.'];
  return `## ${text[0]}

- ${text[1]}: \`${command} recall --memory-dir ${memoryDir} -- <${text[2]}>\`.
- ${text[3]}
- ${text[4]}: \`${command} audit --memory-dir ${memoryDir}\`. ${text[5]}
- ${text[6]}: \`${command} report --since 7d\`; ${text[7]}
- Launch the local dashboard with \`${command} dashboard --open\` when the dashboard layer is installed.
- ${text[8]}`;
}

// With no front matter, Claude Code takes the first line of the file as the command's description.
// Wrapping this in the generated block put `<!-- ownmem-generated:start -->` on line 1, so that
// marker became the description shown in the slash menu. Same family as the Cursor rule, the Codex
// skill, and the Gemini command; mildest symptom, because the command itself still ran.
// The description is deliberately English on every host: it is read by a model as a trigger, and
// it is the public package's outward identity.
function slashBody(command) {
  return `---
description: Route one natural-language memory intent through the deterministic memory CLI
---

Pass the user's natural-language intent to the single memory CLI dispatcher. Do not implement memory logic in this adapter.

Run:

\`\`\`bash
${command} intent -- "$ARGUMENTS"
\`\`\``;
}

// Repository-level `.agents/skills/<name>/SKILL.md` is the shared discovery path: Codex (0.147+),
// Cursor, and Grok CLI all read it directly from the working tree, so one generated file covers
// every AGENTS.md-family tool with no linking step. Codex users can also invoke it explicitly as
// `$ownmem`. The pre-0.147 `~/.codex/skills` symlink workaround is retired; the old in-memory-dir
// copy migrates through legacyPath.
function agentsSkillBody(command, memoryDir) {
  return `---
name: ownmem
description: Use before editing code or documentation in this repository, and whenever the user asks what is already known about a symbol, path, error, or past decision. Retrieves curated engineering memory from ${memoryDir} through a local, deterministic, zero-network CLI.
---

# OwnMem engineering memory

## When to use

- Before changing code or docs: recall first, so a prior decision or a known trap is not rediscovered the hard way.
- When the user asks "why is it like this", "have we hit this before", or names a symbol, path, or error code.
- Before writing anything down as a memory: ask where it belongs first.

## How to use

Recall (local, no model, no network):

\`\`\`bash
${command} recall -- "<question, symbol, path, or error>"
\`\`\`

Decide where a new piece of knowledge belongs instead of guessing:

\`\`\`bash
${command} intent -- "<what you just learned>"
\`\`\`

## Rules

- Recall answers in one of three ways. It quotes a memory when it is confident; it lists the closest
  memories without quoting them when it is not; and it abstains when there is nothing to name. A
  list without quotes is not a weaker answer to the same question -- it is the runtime declining to
  vouch, so open the files it names and decide for yourself rather than repeating the summaries.
- An abstention means "nothing recorded", not "look harder".
- Never paste a recalled excerpt as fact without opening the topic it came from.
- Do not implement memory logic here. This skill only routes to the CLI.`;
}

function geminiCommand(command) {
  return `description = "Route one natural-language memory intent through the deterministic memory CLI"
prompt = """
Run \`${command} intent -- {{args}}\`, then follow its structured action. Do not duplicate memory logic in this command.
"""`;
}

function adapterSpecs({ root, command, memoryDir, locale, hosts }) {
  const instructions = instructionBody({ command, memoryDir, locale });
  const specs = [];
  // grok reads Claude's files through a compatibility layer, so selecting it selects the same two
  // adapters rather than a set of its own. Emitted once when both are selected.
  if (hosts.includes('claude') || hosts.includes('grok')) {
    const host = hosts.includes('claude') ? 'claude' : 'grok';
    // `absent-block` keeps CLAUDE.md in the manifest and under `--check`, with the opposite
    // expectation: the block must not be there, and an update removes one an earlier run wrote.
    const covered = hosts.includes('codex') && claudeImportsAgents(root);
    specs.push({ host, kind: covered ? 'absent-block' : 'block', path: 'CLAUDE.md', id: GENERATED_ID, body: instructions });
    specs.push({ host, kind: 'whole', path: '.claude/commands/ownmem.md', id: 'ownmem-slash-v1', body: slashBody(command) });
  }
  if (hosts.includes('codex')) {
    specs.push({ host: 'codex', kind: 'block', path: 'AGENTS.md', id: GENERATED_ID, body: instructions });
  }
  // The shared skill is emitted once even when several of its readers are selected as hosts.
  if (hosts.includes('codex') || hosts.includes('cursor')) {
    specs.push({
      host: hosts.includes('codex') ? 'codex' : 'cursor',
      kind: 'whole',
      path: '.agents/skills/ownmem/SKILL.md',
      legacyPath: `${memoryDir}/codex-skill/SKILL.md`,
      id: 'ownmem-agents-skill-v1',
      body: agentsSkillBody(command, memoryDir),
    });
  }
  if (hosts.includes('gemini')) {
    specs.push({ host: 'gemini', kind: 'block', path: 'GEMINI.md', id: GENERATED_ID, body: instructions });
    // TOML has no HTML comments. Wrapping this file in the generated block put `<!-- ... -->` on
    // line 1, so every parse failed at column 1 and the Gemini command never loaded -- the same
    // silent failure the Cursor rule and the Codex skill already hit, just one host later. Like
    // them, it is generated end to end, so ownership lives in adapters.json instead of a marker.
    specs.push({ host: 'gemini', kind: 'whole', path: '.gemini/commands/ownmem.toml', id: 'ownmem-slash-v1', body: geminiCommand(command) });
  }
  if (hosts.includes('cursor')) specs.push({
    host: 'cursor',
    kind: 'whole',
    path: '.cursor/rules/ownmem.mdc',
    id: GENERATED_ID,
    body: `---\ndescription: Deterministic engineering memory discipline\nalwaysApply: true\n---\n\n${instructions}`,
  });
  if (hosts.includes('generic')) specs.push({ host: 'generic', kind: 'block', path: 'MEMORY_INSTRUCTIONS.md', id: GENERATED_ID, body: instructions });
  return specs.map(spec => ({ ...spec, absolutePath: ensureInside(root, path.join(root, spec.path)) }));
}

export function detectMemoryHosts(root) {
  const hosts = [];
  // A root CLAUDE.md or GEMINI.md is as much a host marker as the settings directory, and the more
  // common one: a repository with only CLAUDE.md used to install for every host except Claude Code.
  if (existsSync(path.join(root, '.claude')) || existsSync(path.join(root, 'CLAUDE.md'))) hosts.push('claude');
  if (existsSync(path.join(root, 'AGENTS.md'))) hosts.push('codex');
  if (existsSync(path.join(root, '.gemini')) || existsSync(path.join(root, 'GEMINI.md'))) hosts.push('gemini');
  if (existsSync(path.join(root, '.cursor'))) hosts.push('cursor');
  if (hosts.length === 0) hosts.push('generic');
  return hosts;
}

function normalizedLayers(layers) {
  const requested = [...new Set(layers || ['core'])];
  for (const layer of requested) if (!VALID_LAYERS.has(layer)) throw new Error(`unknown memory layer: ${layer}`);
  if (requested.includes('dashboard')) requested.push('compiler');
  if (requested.includes('compiler')) requested.push('gates');
  if (requested.includes('gates')) requested.push('core');
  const order = ['core', 'gates', 'compiler', 'dashboard'];
  return [...new Set(requested)].sort((left, right) => order.indexOf(left) - order.indexOf(right));
}

function skeleton({ locale }) {
  const zh = locale === 'zh-CN';
  const description = zh
    ? '示例：修改文件前先召回与目标路径相关的工程约束'
    : 'Example: recall repository constraints before changing a target file';
  const exampleTrigger = zh ? '修改文件前先查约束' : 'check constraints before editing a file';
  return {
    l1: '# OwnMem\n\n- [General](MEMORY-general.md)\n',
    l2: `# General\n\n- [Example](example_repository_memory.md) - ${description}\n`,
    topic: `---
name: example_repository_memory
description: ${JSON.stringify(description)}
metadata:
  node_type: memory
  type: lesson
  status: active
  scopes: [general]
  applies_to: [all]
  triggers: ["repository constraint", ${JSON.stringify(exampleTrigger)}]
  last_verified: ${new Date().toISOString().slice(0, 10)}
  expires_at: null
  authority: observed
  authority_docs: []
  history_docs: []
  supersedes: []
  code_evidence: []
  evidence: [synthetic-example]
---

# Example repository memory

Replace this synthetic topic with a verified, reusable lesson from your repository. Keep symptoms and exact identifiers in triggers; never store secrets or private conversation text.
`,
  };
}

/**
 * Every host integration the package has, as one list.
 *
 * Whatever this table holds is what "installed" means; anything missing from it is a surface a
 * consumer silently does not have. The drift is invisible from the outside, so the table is the
 * only place the answer lives.
 *
 * It is deliberately short. Three collection hooks were removed in 2.0 -- PostToolUse and
 * PostToolUseFailure on `Bash|WebFetch|WebSearch|mcp__.*`, and `hook stop` -- because the events
 * they wrote (`command.completed`, `external.context.observed`, `correction.observed`) had no
 * reader anywhere: no report, no metric, no gate. They cost a Node process per shell command and
 * per turn to fill a file nothing opened. Adding a hook here means naming what reads it.
 */
const MEMORY_HOOK_SPECS = Object.freeze([
  // Recall, and the consumption receipt that pairs with it.
  { event: 'PreToolUse', matcher: 'Edit|Write', argument: 'hook', legacyArgument: 'hook', timeout: 5 },
  { event: 'PreToolUse', matcher: 'Read', argument: 'hook', legacyArgument: 'hook', timeout: 5 },
  // The unattended daily pass, on the two events that bracket a session. Session start is where its
  // findings reach a model's context; stop catches a session that outlived a UTC boundary. Both are
  // no-ops for the rest of the day, so the second one costs a process spawn.
  { event: 'SessionStart', matcher: null, argument: 'daily', flags: ['--source', 'session-start'], timeout: 10 },
  // Start the resident daemon while the session is opening, so the first Edit or Write does not pay
  // for it. Measured 2026-09-18: an Edit hook costs 530ms against a cold daemon, 110ms against a
  // warm one.
  { event: 'SessionStart', matcher: null, argument: 'hook warm', timeout: 5 },
  { event: 'Stop', matcher: null, argument: 'daily', flags: ['--source', 'stop'], timeout: 10 },
]);

/**
 * The hosts that read a hook configuration, and the file each one reads.
 *
 * grok is not in this table because it has no file of its own: it reads the Claude configuration
 * through a compatibility layer. It therefore receives `--host claude` in every command, which is
 * correct as a declaration and wrong as an attribution -- and is why the runtime lets a host-specific
 * environment marker (`GROK_HOOK_EVENT`) override the declaration rather than trusting it blindly.
 */
const MEMORY_HOOK_HOSTS = Object.freeze([
  { host: 'claude', shared_with: ['grok'], path: '.claude/settings.json' },
  { host: 'codex', shared_with: [], path: '.codex/hooks.json' },
]);

/**
 * What a Codex hook process actually is, measured rather than assumed (2026-09-09).
 *
 * It runs with the working directory set to the project root, with `node_modules/.bin` on PATH,
 * and receives the same JSON on stdin that Claude Code sends -- including `cwd` and
 * `hook_event_name`. It is given no `CODEX_*` variable of any kind, which is why every command
 * written here declares its host explicitly instead of sniffing for one, and why none of them may
 * reference `CLAUDE_PROJECT_DIR`.
 *
 * Reaching that process takes three separate permissions, and the first two are silent when
 * missing: the `hooks` feature (on by default since Codex 0.154 -- measured 2026-09-23, a 0.154
 * session with no `[features]` table listed `CodexHooks` among its enabled features; only an
 * explicit `hooks = false` turns it off), the project itself trusted in `~/.codex/config.toml`, and
 * each hook entry trusted at an interactive prompt. That last trust is per entry and keyed by a hash
 * of its content, so an upgrade that changes an entry needs it approved again through `/hooks`. An untrusted project does not run
 * these hooks and does not report that it declined to -- it never discovers the file at all, and
 * `--dangerously-bypass-hook-trust` and a `-c projects...` override do not reach that layer.
 */
const CODEX_CONFIG = '.codex/config.toml';

export const MEMORY_HOOK_CAPABLE_HOSTS = Object.freeze(
  MEMORY_HOOK_HOSTS.flatMap(entry => [entry.host, ...entry.shared_with]),
);

/** Where grok records the directories whose hook configuration it is allowed to run. */
const GROK_TRUSTED_FOLDERS = '.grok/trusted_folders.toml';

function hookCommand(spec, command, host) {
  return [command, spec.argument, '--host', host, ...(spec.flags || [])].join(' ');
}

/**
 * Whether a configured command is this installation's own entry for one hook.
 *
 * Matching on the whole string was what made an upgrade additive: a v1 command differs from its v2
 * replacement in every trailing character, so the old entry was never recognised and a second one
 * was appended beside it. Ownership is decided by the argument the command opens with instead, so
 * an entry keeps its position and a hand-written hook that happens to sit on the same event is
 * never touched.
 */
function ownsHookCommand(text, spec, command) {
  const prefixes = [`${command} ${spec.argument}`];
  if (spec.legacyArgument) prefixes.push(`${command} ${spec.legacyArgument}`);
  return prefixes.some(prefix => text === prefix || text.startsWith(`${prefix} `));
}

/**
 * Hooks this installation used to register and no longer does.
 *
 * Removal has to be explicit, because installing is additive by design -- everything not owned is
 * copied through untouched, and an entry that simply stopped appearing in MEMORY_HOOK_SPECS would
 * be left in place forever. That is not a cosmetic leftover: `ownmem hook posttool` now exits
 * non-zero with "unknown memory hook command", so an upgraded v1 installation would fire a failing
 * hook on every single Bash call until someone edited the file by hand.
 *
 * Matched exactly like an active spec -- same event, same matcher, ownership decided by the
 * argument the command opens with -- so a hand-written hook on the same event is never touched.
 */
export const RETIRED_MEMORY_HOOK_SPECS = Object.freeze([
  { event: 'PostToolUse', matcher: 'Bash|WebFetch|WebSearch|mcp__.*', argument: 'hook posttool', legacyArgument: 'posttool' },
  { event: 'PostToolUseFailure', matcher: 'Bash|WebFetch|WebSearch|mcp__.*', argument: 'hook posttool', legacyArgument: 'posttool' },
  { event: 'Stop', matcher: null, argument: 'hook stop', legacyArgument: 'stop' },
]);

function removeRetiredHooks(settings, command) {
  let removed = 0;
  for (const spec of RETIRED_MEMORY_HOOK_SPECS) {
    let found = findOwnedHook(settings, spec, command);
    while (found) {
      found.entry.hooks.splice(found.index, 1);
      removed += 1;
      found = findOwnedHook(settings, spec, command);
    }
  }
  // An entry left with no hooks is dead weight the host still walks; drop it, and drop an event
  // key that has no entries left.
  for (const event of Object.keys(settings.hooks || {})) {
    settings.hooks[event] = settings.hooks[event].filter(entry => !Array.isArray(entry.hooks) || entry.hooks.length > 0);
    if (settings.hooks[event].length === 0) delete settings.hooks[event];
  }
  return removed;
}

function findOwnedHook(settings, spec, command) {
  for (const entry of settings.hooks?.[spec.event] || []) {
    if ((entry.matcher ?? null) !== (spec.matcher ?? null)) continue;
    if (!Array.isArray(entry.hooks)) continue;
    const index = entry.hooks.findIndex(hook => hook?.type === 'command'
      && ownsHookCommand(String(hook.command || ''), spec, command));
    if (index >= 0) return { entry, index, hook: entry.hooks[index] };
  }
  return null;
}

/**
 * Install or refresh one host's hook configuration in place.
 *
 * Everything not owned by this installation is copied through untouched: other tools' hooks, other
 * events, and any key a person added to the file. Codex reads the same JSON shape from
 * `<project>/.codex/hooks.json`, so one function serves both files.
 */
function ensureHostHooks({ root, command, host, relative, check }) {
  const file = ensureInside(root, path.join(root, relative));
  let settings = {};
  if (existsSync(file)) {
    try {
      settings = JSON.parse(readFileSync(file, 'utf8'));
    } catch {
      // An unparsable configuration is drift, not a crash: report it and let update rewrite it.
      if (check) return { path: relative, status: 'drifted', sha256: null };
      settings = {};
    }
  }
  settings.hooks ||= {};
  const fingerprint = sha256(MEMORY_HOOK_SPECS
    .map(spec => `${spec.event}:${spec.matcher ?? ''}:${hookCommand(spec, command, host)}`).join('\n'));
  if (check) {
    const present = MEMORY_HOOK_SPECS.every(spec => {
      const found = findOwnedHook(settings, spec, command);
      return Boolean(found) && found.hook.command === hookCommand(spec, command, host)
        && found.hook.timeout === spec.timeout;
    })
      // A retired hook still present is drift too. Reporting `valid` while a hook that exits
      // non-zero fires on every Bash call is exactly the invisible state this check exists to catch.
      && RETIRED_MEMORY_HOOK_SPECS.every(spec => findOwnedHook(settings, spec, command) === null);
    return { path: relative, status: present ? 'valid' : 'drifted', sha256: present ? fingerprint : null };
  }
  removeRetiredHooks(settings, command);
  for (const spec of MEMORY_HOOK_SPECS) {
    settings.hooks[spec.event] ||= [];
    const desired = { type: 'command', command: hookCommand(spec, command, host), timeout: spec.timeout };
    const found = findOwnedHook(settings, spec, command);
    if (found) {
      found.entry.hooks[found.index] = desired;
      continue;
    }
    settings.hooks[spec.event].push(spec.matcher === null ? { hooks: [desired] } : { matcher: spec.matcher, hooks: [desired] });
  }
  const content = `${JSON.stringify(settings, null, 2)}\n`;
  return { path: relative, status: writeIfChanged(file, content), sha256: fingerprint };
}

/**
 * grok runs a repository's hooks only after that folder has been trusted, and it records the
 * decision outside the repository. Nothing here writes to a home directory; an untrusted checkout
 * is reported so the person can trust it, because the alternative is a host that silently collects
 * nothing.
 */
function grokTrustNote(root, homeDir) {
  const file = path.join(homeDir, GROK_TRUSTED_FOLDERS);
  if (!existsSync(file)) return null;
  let content = '';
  try {
    content = readFileSync(file, 'utf8');
  } catch {
    return null;
  }
  if (content.includes(root)) return null;
  return `grok has a trusted-folder list and this checkout is not in it; run /hooks-trust inside grok (or \`grok --trust\`) or grok will skip these hooks`;
}

/**
 * Codex runs a project's hooks only after that project is trusted, and it records the decision
 * outside the repository. Nothing here writes to a home directory; an untrusted checkout is
 * reported because the failure mode is silence -- Codex does not decline these hooks, it never
 * finds them.
 */
function codexTrustNote(root, homeDir) {
  const file = path.join(homeDir, CODEX_CONFIG);
  if (!existsSync(file)) return null;
  let content = '';
  try {
    content = readFileSync(file, 'utf8');
  } catch {
    return null;
  }
  const trusted = content.split(/\r?\n/).some((line) => {
    const header = line.trim().match(/^\[projects\.(?:"([^"]*)"|'([^']*)'|([^\]]*))\]$/);
    if (!header) return false;
    const named = (header[1] ?? header[2] ?? header[3] ?? '').trim();
    if (!named) return false;
    return path.resolve(named) === root;
  });
  if (trusted) return null;
  return `Codex has a project trust list and this checkout is not in it; open the project once in interactive codex and accept, or add [projects."${root}"] with trust_level = "trusted" to ~/${CODEX_CONFIG} -- an untrusted project never discovers these hooks`;
}

/** The three separate permissions between an installed Codex hook file and a hook that runs. */
function codexSetupSteps() {
  return [
    'codex step 1 of 3: hooks are on by default since Codex 0.154; only a `hooks = false` under `[features]` in ~/.codex/config.toml needs removing',
    'codex step 2 of 3: trust this project -- interactive codex asks the first time it opens it, or add [projects."<path>"] with trust_level = "trusted"',
    'codex step 3 of 3: approve these hooks in interactive codex (`/hooks`) -- the first time, and again after any update that changes an entry',
  ];
}

/**
 * What the v2 hooks start doing that nobody asked for in v1, said out loud at install time.
 *
 * An upgrade path that quietly begins committing to somebody's repository and takes over a git
 * configuration key is the kind of thing that is discovered weeks later in a diff. Both behaviours
 * are on by default because the archive is worthless if it is not durable, and both are one line of
 * config away from off.
 */
function telemetryDisclosure({ command, memoryDir }) {
  return [
    `the daily pass writes counted telemetry packages under the local observability tree and does not commit them`,
  ];
}

/**
 * `core.hooksPath` left behind by a version that managed it, now pointing nowhere.
 *
 * Reported rather than repaired, and reported as a note rather than as drift. Repairing it would mean
 * writing to a git setting this version deliberately does not own -- the reader may have pointed it
 * somewhere of their own since -- and calling it drift would fail `init --check` over a file this
 * tool no longer manages. What it must not do is stay quiet: a hooksPath that does not resolve
 * disables every repository hook without a word from git.
 */
function retiredHooksPathNote({ root, memoryDir, command }) {
  let configured = '';
  try {
    configured = execFileSync('git', ['-C', root, 'config', '--get', 'core.hooksPath'], {
      encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
  } catch {
    // Not a git checkout, git missing, or the setting is unset: nothing to say.
    return null;
  }
  if (!configured) return null;
  const resolved = path.resolve(root, configured);
  const retired = path.resolve(root, memoryDir, 'git-hooks');
  const exists = existsSync(resolved) && statSync(resolved).isDirectory();
  if (resolved !== retired && exists) return null;
  if (resolved !== retired) {
    return `core.hooksPath is set to ${configured}, which is not a directory, so git is installing no`
      + ` repository hooks at all -- including any of your own. Point it somewhere real or clear it:`
      + ' `git config --unset core.hooksPath`';
  }
  return `core.hooksPath still points at ${configured}, which an earlier version of ${command} set and this`
    + ` version no longer manages${exists ? '' : ' (and that directory no longer exists, so git is installing no repository hooks at all -- including any of your own)'}.`
    + ' Clear it with `git config --unset core.hooksPath`';
}

export function initializeMemoryRepository({
  root,
  memoryDir = null,
  command = null,
  locale = null,
  layers = null,
  check = false,
  hook = null,
  hosts: suppliedHosts = null,
  homeDir = os.homedir(),
} = {}) {
  if (!root) throw new Error('memory init requires a repository root');
  const absoluteRoot = path.resolve(root);
  const selectedMemoryDir = resolveMemoryDir(absoluteRoot, memoryDir);
  if (!MEMORY_CONFIG_DIRECTORIES.includes(selectedMemoryDir)) {
    throw new Error(`memory init supports ${MEMORY_CONFIG_DIRECTORIES.join(' or ')} as the memory directory; '${selectedMemoryDir}' would be invisible to bare commands`);
  }
  const absoluteMemory = ensureInside(absoluteRoot, path.join(absoluteRoot, selectedMemoryDir));
  const existingConfigPath = path.join(absoluteMemory, 'config.json');
  let existingConfig = null;
  if (existsSync(existingConfigPath)) {
    try {
      existingConfig = JSON.parse(readFileSync(existingConfigPath, 'utf8'));
    } catch {
      // The expected config comparison below reports drift; update replaces invalid generated config.
    }
  }
  const selectedCommand = command || existingConfig?.command || 'npx ownmem';
  const requestedLocale = locale || existingConfig?.locale || 'en';
  const hookRequested = Boolean(hook ?? existingConfig?.hook_enabled ?? false);
  // Hooks are not a subset of an install: the pass that runs on session start lives in the
  // dashboard layer, so asking for hooks asks for the layers they need. Without this, `ownmem init
  // --hook` on the default `core` layer silently produced no hook configuration at all.
  const requestedLayers = layers || existingConfig?.layers || ['core'];
  const selectedLayers = normalizedLayers(hookRequested ? [...requestedLayers, 'dashboard'] : requestedLayers);
  // Detection is how the *first* install picks its hosts; after that the choice is a recorded fact
  // like the command and the locale. Re-detecting on every run forgot every host that has no marker
  // to find -- grok reads Claude's files and leaves nothing of its own behind, so an installation
  // that named it went back to reporting drift on the next check. An explicit --hosts still wins,
  // and is how a host is added or removed later.
  const detectedHosts = suppliedHosts
    || (Array.isArray(existingConfig?.adapters) && existingConfig.adapters.length > 0
      && existingConfig.adapters.every(host => typeof host === 'string' && host.trim())
      ? existingConfig.adapters
      : detectMemoryHosts(absoluteRoot));
  // `generic` is the fallback for a repository that carries no host marker at all, and it names a
  // Markdown file rather than an agent. Nothing can be hooked into it, so a request for hooks in a
  // bare repository installs the two hosts that read a hook configuration instead of quietly
  // installing none.
  const hosts = [...new Set(hookRequested && !suppliedHosts && detectedHosts.join(',') === 'generic'
    ? ['claude', 'codex']
    : detectedHosts)].sort(compareText);
  let selectedLocale;
  try {
    selectedLocale = new Intl.Locale(requestedLocale === 'auto' ? Intl.DateTimeFormat().resolvedOptions().locale : requestedLocale).toString();
  } catch {
    throw new Error(`--locale must be a valid BCP 47 language tag or auto: ${requestedLocale}`);
  }
  const config = {
    schema: MEMORY_CONFIG_SCHEMA,
    version: 1,
    memory_dir: posix(selectedMemoryDir),
    locale: selectedLocale,
    layers: selectedLayers,
    command: selectedCommand,
    adapters: hosts,
    hook_enabled: Boolean(hookRequested
      && hosts.some(host => MEMORY_HOOK_CAPABLE_HOSTS.includes(host))
      && selectedLayers.includes('compiler')),
    hooks_version: MEMORY_HOOKS_VERSION,
    // Hand-set and never generated: init has nothing to derive it from, so it is carried over like
    // the command and the locale. Dropping it would silently unmap every authority-doc anchor.
    ...(typeof existingConfig?.doc_catalog === 'string' && existingConfig.doc_catalog.trim()
      ? { doc_catalog: existingConfig.doc_catalog.trim() }
      : {}),
  };
  const configPath = path.join(absoluteMemory, 'config.json');
  const expectedConfig = `${JSON.stringify(config, null, 2)}\n`;
  const results = [];
  if (check) {
    results.push({ path: posix(path.relative(absoluteRoot, configPath)), status: existsSync(configPath) && readFileSync(configPath, 'utf8') === expectedConfig ? 'valid' : 'drifted', sha256: sha256(expectedConfig) });
  } else {
    results.push({ path: posix(path.relative(absoluteRoot, configPath)), status: writeIfChanged(configPath, expectedConfig), sha256: sha256(expectedConfig) });
  }

  const files = skeleton({ locale: selectedLocale });
  // `seedOnly` files are the starting corpus, not part of an installation. The example topic tells
  // its reader to replace it, and the general index exists to hold what replaces it -- so a mature
  // repository that did exactly that had `init --check` reporting `missing` on both of them
  // forever, and `init --update` putting the synthetic topic back into a governed corpus where it
  // fails the quota and has no trust receipt. They are written when the memory directory has no L1
  // index yet, and never mentioned again.
  const skeletonSpecs = [
    ['MEMORY.md', files.l1, false],
    ['MEMORY-general.md', files.l2, true],
    ['example_repository_memory.md', files.topic, true],
    ['quota.lock.json', `${JSON.stringify({
      schema: 'ownmem.quota/v3',
      mode: 'growth',
      updated_at: new Date().toISOString().slice(0, 10),
      transitioned_at: null,
      growth_threshold: 50,
      target_hooks_per_l2: 40,
      max_active_l3: 50,
      l2_baseline: {},
    }, null, 2)}\n`, false],
  ];
  const seeded = existsSync(path.join(absoluteMemory, 'MEMORY.md'));
  for (const [relative, content, seedOnly] of skeletonSpecs) {
    const file = path.join(absoluteMemory, relative);
    if (seedOnly && seeded && !existsSync(file)) continue;
    if (check) results.push({ path: posix(path.relative(absoluteRoot, file)), status: existsSync(file) ? 'valid' : 'missing', sha256: existsSync(file) ? sha256(readFileSync(file)) : null });
    else if (!existsSync(file)) results.push({ path: posix(path.relative(absoluteRoot, file)), status: writeIfChanged(file, content), sha256: sha256(content) });
    else results.push({ path: posix(path.relative(absoluteRoot, file)), status: 'preserved', sha256: sha256(readFileSync(file)) });
  }

  const trustFile = path.join(absoluteMemory, 'trust.lock.json');
  if (check) {
    results.push({
      path: posix(path.relative(absoluteRoot, trustFile)),
      status: existsSync(trustFile) ? 'valid' : 'missing',
      sha256: existsSync(trustFile) ? sha256(readFileSync(trustFile)) : null,
    });
  } else if (existsSync(trustFile)) {
    results.push({ path: posix(path.relative(absoluteRoot, trustFile)), status: 'preserved', sha256: sha256(readFileSync(trustFile)) });
  } else {
    const now = new Date();
    const git = memoryGitState(absoluteRoot, selectedMemoryDir);
    const receipts = loadMemoryTopics({ root: absoluteRoot, memoryDir: selectedMemoryDir })
      .filter(topic => topic.record)
      .map(topic => {
        const topicPath = posix(path.join(selectedMemoryDir, topic.fileName));
        return bootstrapReceiptForTopic({
          root: absoluteRoot,
          memoryDir: selectedMemoryDir,
          topic,
          evidence: [{ kind: 'topic', locator: topicPath, path: topicPath, sha256: sha256(topic.content), symbol: null }],
          issuedAt: now.toISOString(),
          sourceCommit: git.repository_head,
        });
      });
    writeMemoryTrustLock({
      root: absoluteRoot,
      memoryDir: selectedMemoryDir,
      lock: createMemoryTrustLock({ receipts, now, source: { repository_head: git.repository_head, working_tree: git.working_tree } }),
    });
    results.push({ path: posix(path.relative(absoluteRoot, trustFile)), status: 'created', sha256: sha256(readFileSync(trustFile)) });
  }

  const gitignore = ensureLocalTestIgnored({ root: absoluteRoot, check });
  if (gitignore) results.push(gitignore);

  const adapters = adapterSpecs({ root: absoluteRoot, command: selectedCommand, memoryDir: posix(selectedMemoryDir), locale: selectedLocale, hosts });
  for (const adapter of adapters) {
    const legacyAbsolutePath = adapter.legacyPath ? ensureInside(absoluteRoot, path.join(absoluteRoot, adapter.legacyPath)) : null;
    const migrateLegacyFile = legacyAbsolutePath && !existsSync(adapter.absolutePath) && existsSync(legacyAbsolutePath);
    const sourcePath = migrateLegacyFile ? legacyAbsolutePath : adapter.absolutePath;
    const current = existsSync(sourcePath) ? readFileSync(sourcePath, 'utf8') : '';
    // `whole` files carry front matter that its reader requires on line 1. Wrapping them in the
    // generated-block comment pushed the `---` to line 2, and both Cursor and Codex then saw a plain
    // Markdown file with no metadata: the .mdc rule never applied, and the skill was never
    // discoverable. Those files are generated end to end anyway, so ownership is tracked in
    // adapters.json instead of by an inline marker.
    const wholeFile = adapter.kind === 'whole';
    const absentBlock = adapter.kind === 'absent-block';
    const expected = wholeFile ? `${adapter.body.trim()}\n`
      : absentBlock ? removeGeneratedBlock(current, adapter.id)
      : upsertGeneratedBlock(current, adapter.id, adapter.body);
    const located = wholeFile ? null : locateBlock(current, adapter.id);
    const currentBlock = wholeFile ? current : (located ? current.slice(located.start, located.end) : '');
    const expectedBlock = wholeFile ? expected : absentBlock ? '' : generatedBlock(adapter.id, adapter.body);
    if (check) {
      results.push({ path: adapter.path, host: adapter.host, status: currentBlock === expectedBlock ? 'valid' : 'drifted', sha256: sha256(expectedBlock) });
    } else {
      results.push({ path: adapter.path, host: adapter.host, status: writeIfChanged(adapter.absolutePath, expected), sha256: sha256(expectedBlock) });
      if (migrateLegacyFile) {
        // The only relocation still supported is the 0.2.x in-memory-dir Codex skill moving to
        // .agents/skills/. A marker-less whole file is removable only because it sits inside the
        // memory directory, which is generated end to end, so ownership is certain without a marker.
        const ownedWholeLegacy = wholeFile
          && posix(path.relative(absoluteRoot, legacyAbsolutePath)).startsWith(`${posix(selectedMemoryDir)}/`);
        if (ownedWholeLegacy) {
          rmSync(legacyAbsolutePath);
          const legacyParent = path.dirname(legacyAbsolutePath);
          if (existsSync(legacyParent) && readdirSync(legacyParent).length === 0) rmSync(legacyParent, { recursive: true });
          results.push({ path: adapter.legacyPath, host: adapter.host, status: 'removed', sha256: null });
        }
      }
    }
  }
  const notes = [];
  if (config.hook_enabled) {
    for (const entry of MEMORY_HOOK_HOSTS) {
      if (!hosts.includes(entry.host) && !entry.shared_with.some(host => hosts.includes(host))) continue;
      results.push(ensureHostHooks({
        root: absoluteRoot, command: selectedCommand, host: entry.host, relative: entry.path, check,
      }));
    }
    // The post-commit fallback the daily pass triggers from. Generated here rather than shipped in
    // the package: it names this installation's own command, and it has to live somewhere every
    // consumer has -- `core.hooksPath` pointed at a directory that does not exist installs no hooks
    // at all, which silently disables whatever hooks the repository already had.
    if (hosts.includes('grok')) {
      const trust = grokTrustNote(absoluteRoot, homeDir);
      if (trust) notes.push(trust);
    }
    if (hosts.includes('codex')) {
      const trust = codexTrustNote(absoluteRoot, homeDir);
      if (trust) notes.push(trust);
      if (!check) notes.push(...codexSetupSteps());
    }
    if (!check) notes.push(...telemetryDisclosure({ command: selectedCommand, memoryDir: posix(selectedMemoryDir) }));
  }
  // Said on a check of an installation whose hooks predate this version, because the daily pass that
  // would otherwise report it is itself part of what the upgrade installs.
  //
  // Only on a check. Every note describes the state the run leaves behind, and an update has just
  // rewritten the config to the current version -- printing "hooks outdated: run init --update" as
  // the last line of a successful `init --update` told the reader their upgrade had not happened.
  const installedHooksVersion = existingConfig ? (existingConfig.hooks_version ?? 1) : MEMORY_HOOKS_VERSION;
  if (check && installedHooksVersion < MEMORY_HOOKS_VERSION) {
    notes.push(`hooks outdated (v${installedHooksVersion} -> v${MEMORY_HOOKS_VERSION}): run ${selectedCommand} init --update`);
  }
  // Said on every run, check or update, because it is the one thing this version cannot repair and
  // the one that fails silently. 0.6.0 pointed `core.hooksPath` at <memory-dir>/git-hooks while
  // generating a post-commit script there; this version generates neither and, per the release notes,
  // does not hand the setting back. Measured 2026-09-20 on a real 0.6.0 checkout upgraded in place:
  // once that directory is gone -- a cleanup, a fresh clone, a colleague who read the changelog --
  // git installs no hooks at all from it, so the repository's own pre-commit stopped running and the
  // commit still exited 0. Nothing reported it: `init --check` was green and said nothing. This
  // repository lost hooks that way on 2026-09-18, which is how the failure mode is known at all.
  const orphanedHooksPath = retiredHooksPathNote({
    root: absoluteRoot, memoryDir: selectedMemoryDir, command: selectedCommand,
  });
  if (orphanedHooksPath) notes.push(orphanedHooksPath);

  const manifest = {
    schema: 'ownmem.adapters/v1',
    version: MEMORY_ADAPTER_VERSION,
    hosts,
    files: results.filter(result => result.host).map(({ path: filePath, host, sha256: digest }) => ({ path: filePath, host, sha256: digest })),
  };
  const manifestPath = path.join(absoluteMemory, 'adapters.json');
  const manifestContent = `${JSON.stringify(manifest, null, 2)}\n`;
  if (check) results.push({ path: posix(path.relative(absoluteRoot, manifestPath)), status: existsSync(manifestPath) && readFileSync(manifestPath, 'utf8') === manifestContent ? 'valid' : 'drifted', sha256: sha256(manifestContent) });
  else results.push({ path: posix(path.relative(absoluteRoot, manifestPath)), status: writeIfChanged(manifestPath, manifestContent), sha256: sha256(manifestContent) });
  return {
    schema: 'ownmem.init-result/v1',
    mode: check ? 'check' : 'update',
    root: absoluteRoot,
    config,
    hosts,
    results,
    notes,
    healthy: results.every(result => ['valid', 'unchanged', 'created', 'updated', 'preserved', 'removed'].includes(result.status)),
  };
}
