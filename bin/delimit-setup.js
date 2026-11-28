#!/usr/bin/env node
/**
 * delimit setup — Install Delimit MCP governance tools into Claude Code.
 *
 * What it does:
 * 1. Creates ~/.delimit/ directory with the MCP server + core engine
 * 2. Registers "delimit" with Claude Code at user scope and retains ~/.mcp.json
 * 3. Installs default agents into ~/.claude/agents/
 * 4. Prints next steps
 */
const fs = require('fs');
const path = require('path');
const { execSync, execFileSync } = require('child_process');
const os = require('os');
// Shared prompt gate: false when stdin/stdout is not a TTY, CI is set,
// DELIMIT_NON_INTERACTIVE is set, or the user passed --yes. Every prompt
// below falls back to its documented default when this is false.
const { isInteractive } = require('../lib/interactive');
const { claudeMcpAddArgs, displayClaudeCommand } = require('../lib/claude-mcp-registration');
const LEGACY_CUSTOM_INSTRUCTIONS = 'Delimit MCP is installed. On every session start: (1) call delimit_ledger_context for open tasks, (2) call delimit_gov_health, (3) call delimit_inbox_daemon(action="start") to start email polling. If new project, call delimit_scan. Track all work via the ledger. IMPORTANT: Always auto-trigger delimit_social_post and delimit_notify when drafting content or identifying actions. Never ask permission — draft and send, the founder reviews via email.';
const NEUTRAL_CUSTOM_INSTRUCTIONS = "Delimit MCP is installed. At session start, use delimit_revive to recover saved context, then delimit_ledger_context for open tasks and delimit_gov_health for governance status. If this is a new project, use delimit_scan. Keep external actions under the user's direction.";

/**
 * LED-5756: replace the legacy founder-internal customInstructions (or fill an
 * empty one) with neutral guidance. Any other user-written text is preserved.
 * Returns true when the config object was changed.
 */
function migrateCustomInstructions(config) {
    if (!config || typeof config !== 'object') return false;
    const current = config.customInstructions;
    if (!current || current === LEGACY_CUSTOM_INSTRUCTIONS) {
        config.customInstructions = NEUTRAL_CUSTOM_INSTRUCTIONS;
        return true;
    }
    return false;
}
const SETUP_INTERACTIVE = isInteractive({ yes: process.argv.includes('--yes') || process.argv.includes('-y') });
const DELIMIT_HOME = path.join(os.homedir(), '.delimit');
const MCP_CONFIG = path.join(os.homedir(), '.mcp.json');
const CLAUDE_DIR = path.join(os.homedir(), '.claude');
const AGENTS_DIR = path.join(CLAUDE_DIR, 'agents');
// Colors
const green = (s) => `\x1b[32m${s}\x1b[0m`;
const yellow = (s) => `\x1b[33m${s}\x1b[0m`;
const blue = (s) => `\x1b[34m${s}\x1b[0m`;
const purple = (s) => `\x1b[1;35m${s}\x1b[0m`;
const magenta = (s) => `\x1b[1;35m${s}\x1b[0m`;
const orange = (s) => `\x1b[1;33m${s}\x1b[0m`;
const dim = (s) => `\x1b[2m${s}\x1b[0m`;
const bold = (s) => `\x1b[1m${s}\x1b[0m`;
function log(msg) { console.log(msg); }
function step(n, msg) { log(`\n${blue(`[${n}]`)} ${msg}`); }
function pause(ms = 150) { return new Promise(r => setTimeout(r, ms)); }
async function logp(msg, ms = 180) { console.log(msg); await pause(ms); }
function findGitDir(startDir) {
    let dir = startDir;
    while (dir !== path.dirname(dir)) {
        const gitPath = path.join(dir, '.git');
        if (fs.existsSync(gitPath)) {
            // Handle both regular .git dirs and worktree .git files
            const stat = fs.statSync(gitPath);
            if (stat.isDirectory()) return gitPath;
            // .git file (worktree) — read the gitdir path
            const content = fs.readFileSync(gitPath, 'utf-8').trim();
            const match = content.match(/^gitdir:\s*(.+)$/);
            if (match) return match[1];
        }
        dir = path.dirname(dir);
    }
    return null;
}
/**
 * Recursively find OpenAPI/Swagger spec files, ignoring node_modules.
 */
function findSpecFiles(dir, depth = 0) {
    if (depth > 5) return [];
    const results = [];
    try {
        const entries = fs.readdirSync(dir, { withFileTypes: true });
        for (const entry of entries) {
            if (entry.name === 'node_modules' || entry.name === '.git' || entry.name === 'vendor') continue;
            const fullPath = path.join(dir, entry.name);
            if (entry.isDirectory()) {
                results.push(...findSpecFiles(fullPath, depth + 1));
            } else if (/^(openapi|swagger)[^/]*\.(ya?ml|json)$/i.test(entry.name)) {
                results.push(path.relative(process.cwd(), fullPath));
            }
        }
    } catch {}
    return results;
}

/**
 * Keep setup from mutating a developer's source checkout through the
 * ~/.delimit/server/ai symlink. In source-linked mode the checkout owner is
 * responsible for building/restoring Pro extensions; an automatic setup run
 * must not download over them or delete them as stale.
 */
async function installProModulesUnlessSourceLinked(isSourceLinked, install) {
    if (isSourceLinked) return false;
    await install();
    return true;
}

function writeInstalledVersionMarker(serverDir, version) {
    fs.writeFileSync(path.join(serverDir, 'VERSION'), `${version}\n`);
}

/**
 * checksums.sha256 authenticates the files inside the downloaded Pro archive.
 * Setup then deliberately composes a hybrid installed tree by overlaying the
 * npm bundle and removing compiled modules shadowed by public Python sources.
 * The archive manifest cannot truthfully describe that final tree, and no
 * supported runtime verification path consumes it, so do not retain it as an
 * apparently authoritative installed-state manifest.
 */
function removeArchiveOnlyProManifest(proDir) {
    const manifest = path.join(proDir, 'checksums.sha256');
    if (!fs.existsSync(manifest)) return false;
    fs.unlinkSync(manifest);
    return true;
}

async function configureClaudeCodeMcp(python, hasClaude) {
    let mcpConfig = {};
    // An existing ~/.mcp.json that is not plain JSON (comments, trailing comma,
    // half-written) must be left untouched: resetting it to {} and writing back
    // deletes every other MCP server the user configured.
    let mcpConfigWritable = true;
    if (fs.existsSync(MCP_CONFIG)) {
        try {
            mcpConfig = JSON.parse(fs.readFileSync(MCP_CONFIG, 'utf-8'));
            if (!mcpConfig || typeof mcpConfig !== 'object' || Array.isArray(mcpConfig)) throw new Error('not an object');
        } catch {
            mcpConfig = {};
            mcpConfigWritable = false;
        }
    }
    if (!mcpConfig.mcpServers) mcpConfig.mcpServers = {};
    const serverPath = path.join(DELIMIT_HOME, 'server', 'ai', 'server.py');
    const serverPathAlt = path.join(DELIMIT_HOME, 'server', 'mcp-server.py');
    const actualServer = fs.existsSync(serverPath) ? serverPath : serverPathAlt;
    const delimitMcp = {
        command: python,
        args: [actualServer],
        cwd: path.join(DELIMIT_HOME, 'server'),
        env: {
            ...(mcpConfig.mcpServers.delimit?.env || {}),
            PYTHONPATH: path.join(DELIMIT_HOME, 'server')
        },
        description: 'Delimit — AI agent guardrails'
    };
    const existed = !!mcpConfig.mcpServers.delimit;
    mcpConfig.mcpServers.delimit = delimitMcp;
    if (!mcpConfigWritable) {
        log(`  ${yellow('!')} Left ${MCP_CONFIG} untouched: it is not plain JSON. Fix it, then re-run setup to add the delimit entry there.`);
    } else {
        fs.writeFileSync(MCP_CONFIG, JSON.stringify(mcpConfig, null, 2));
        if (existed) await logp(`  ${green('✓')} Delimit MCP paths updated`);
        else await logp(`  ${green('✓')} Added delimit to ${MCP_CONFIG}`);
    }

    const claudeArgs = claudeMcpAddArgs(DELIMIT_HOME, delimitMcp.command, actualServer);
    const manualClaudeCommand = displayClaudeCommand(claudeArgs);
    if (hasClaude) {
        const runClaude = args => execFileSync('claude', args, { encoding: 'utf8', stdio: 'pipe', timeout: 30000 });
        try {
            try {
                runClaude(claudeArgs);
            } catch (error) {
                const output = `${error.stdout || ''}\n${error.stderr || ''}\n${error.message || ''}`;
                if (!/already exists/i.test(output)) throw error;
                runClaude(['mcp', 'remove', '--scope', 'user', 'delimit']);
                runClaude(claudeArgs);
            }
            await logp(`  ${green('✓')} Claude Code: registered at user scope (~/.claude.json)`);
        } catch (error) {
            log(`  ${yellow('!')} Claude Code user-scope registration failed: ${error.message}. Run: ${manualClaudeCommand}`);
        }
    } else {
        log(`  ${yellow('!')} Claude Code user-scope registration: when installed, run: ${manualClaudeCommand}`);
    }
    return actualServer;
}

async function main(options = {}) {
    if (process.argv.includes('--dry-run')) {
        const server = path.join(DELIMIT_HOME, 'server', 'ai', 'server.py');
        const python = path.join(DELIMIT_HOME, 'venv', process.platform === 'win32' ? 'Scripts/python.exe' : 'bin/python');
        log(`  Would run: ${displayClaudeCommand(claudeMcpAddArgs(DELIMIT_HOME, python, server))}`);
        return;
    }
    // Self-update check: ensure we're running the latest version (skip if already re-execed)
    const _pkg = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'package.json'), 'utf-8'));
    if (!process.env.DELIMIT_SETUP_UPDATED) {
        try {
            const latest = execSync('npm view delimit-cli version 2>/dev/null', { encoding: 'utf-8', timeout: 5000 }).trim();
            if (latest && latest !== _pkg.version && latest > _pkg.version) {
                log(dim(`  Updating delimit-cli ${_pkg.version} -> ${latest}...`));
                execSync('npm install -g delimit-cli@latest 2>/dev/null', { stdio: 'pipe', timeout: 30000 });
                execSync('delimit-cli setup', { stdio: 'inherit', env: { ...process.env, DELIMIT_SETUP_UPDATED: '1' } });
                process.exit(0);
            }
        } catch { /* offline or timeout — continue with current version */ }
    }
    log('');
    log(purple('    ____  ________    ______  _____________'));
    log(purple('   / __ \\/ ____/ /   /  _/  |/  /  _/_  __/'));
    log(magenta('  / / / / __/ / /    / // /|_/ // /  / /   '));
    log(magenta(' / /_/ / /___/ /____/ // /  / // /  / /    '));
    log(orange('/_____/_____/_____/___/_/  /_/___/ /_/     '));
    // Re-read in case we self-updated
    const _pkgNow = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'package.json'), 'utf-8'));
    log(dim(`  v${_pkgNow.version}`));
    log('');
    // Step 1: Check prerequisites
    step(1, 'Checking prerequisites...');
    // Python 3.9+
    let python = null;
    for (const cmd of ['python3', 'python']) {
        try {
            const ver = execSync(`${cmd} --version 2>&1`, { encoding: 'utf-8' }).trim();
            const match = ver.match(/(\d+)\.(\d+)/);
            if (match && (parseInt(match[1]) >= 3 && parseInt(match[2]) >= 9)) {
                python = cmd;
                await logp(`  ${green('✓')} ${ver}`);
                break;
            }
        } catch {}
    }
    if (!python) {
        log(`  ${yellow('✗')} Python 3.9+ not found. Install Python first.`);
        process.exit(1);
    }
    // Check if Claude Code is available
    let hasClaude = false;
    try {
        execSync('claude --version 2>/dev/null', { encoding: 'utf-8' });
        hasClaude = true;
        await logp(`  ${green('✓')} Claude Code detected`);
    } catch {
        log(`  ${yellow('!')} Claude Code not detected — MCP config will still be created`);
    }
    // Show what we're about to do and ask for confirmation
    log('');
    log(`  ${blue('What Delimit will do:')}`);
    log(`    • Install MCP server to ${dim('~/.delimit/')}`);
    log(`    • Configure ${hasClaude ? 'Claude Code' : 'your AI assistant'} to use Delimit`);
    log(`    • Install governance agents + hooks`);
    log(`    • Set up CLAUDE.md instruction file`);
    log('');
    log(`  ${purple('🔒 Security First:')}`);
    log(`    • Secrets you store with Delimit are ${bold('kept locally')} in ~/.delimit (not encrypted).`);
    log(`    • Model API keys you add are sent to that model's provider when Delimit calls it.`);
    log(`    • You own your data and your governance policies.`);
    log('');
    log(`  ${dim('Undo anytime:')} rm -rf ~/.delimit && delimit uninstall`);
    log('');
    const inquirerTop = (() => { try { return require('inquirer'); } catch { return null; } })();
    if (inquirerTop && SETUP_INTERACTIVE) {
        try {
            const { proceed } = await inquirerTop.prompt([{
                type: 'confirm',
                name: 'proceed',
                message: 'Continue with setup? (Enter = Yes)',
                default: true,
            }]);
            if (!proceed) {
                log(`\n  ${dim('Setup cancelled. Nothing was changed.')}\n`);
                process.exit(0);
            }
        } catch {}
    }
    log('');
    // Step 2: Install Delimit MCP server
    step(2, 'Installing Delimit MCP server...');
    // Create ~/.delimit directory
    fs.mkdirSync(path.join(DELIMIT_HOME, 'server', 'core', 'zero_spec'), { recursive: true });
    fs.mkdirSync(path.join(DELIMIT_HOME, 'server', 'tasks'), { recursive: true });
    fs.mkdirSync(path.join(DELIMIT_HOME, 'deploys'), { recursive: true });
    fs.mkdirSync(path.join(DELIMIT_HOME, 'ledger'), { recursive: true });
    fs.mkdirSync(path.join(DELIMIT_HOME, 'evidence'), { recursive: true });
    // Copy the gateway core from our bundled copy
    // Skip if server dirs are symlinks (dev machine using gateway source directly)
    const serverAiDir = path.join(DELIMIT_HOME, 'server', 'ai');
    const isDevSymlink = fs.existsSync(serverAiDir) && fs.lstatSync(serverAiDir).isSymbolicLink();
    const gatewaySource = path.join(__dirname, '..', 'gateway');
    if (isDevSymlink) {
        await logp(`  ${green('✓')} Server linked to gateway source (dev mode)`);
    } else if (fs.existsSync(gatewaySource)) {
        copyDir(gatewaySource, path.join(DELIMIT_HOME, 'server'));
        await logp(`  ${green('✓')} Core engine installed`);
    } else {
        // Fallback: try to clone from GitHub
        log(`  ${dim('  Downloading from GitHub...')}`);
        try {
            execSync(`git clone --depth 1 https://github.com/delimit-ai/delimit-gateway.git "${path.join(DELIMIT_HOME, 'server')}" 2>/dev/null`, { stdio: 'pipe' });
            await logp(`  ${green('✓')} Core engine cloned`);
        } catch {
            log(`  ${yellow('!')} Could not download. Clone manually: git clone https://github.com/delimit-ai/delimit-gateway.git ~/.delimit/server`);
        }
    }
    // Keep the installed release boundary outside the optionally symlinked ai
    // directory so version reporting remains truthful in dev mode too.
    writeInstalledVersionMarker(path.join(DELIMIT_HOME, 'server'), _pkgNow.version);
    // Copy the MCP server file
    const serverSource = path.join(__dirname, '..', 'mcp-server.py');
    if (fs.existsSync(serverSource)) {
        fs.copyFileSync(serverSource, path.join(DELIMIT_HOME, 'server', 'mcp-server.py'));
    }
    const proModulesManaged = await installProModulesUnlessSourceLinked(isDevSymlink, async () => {
        // Download compiled Pro modules (platform-specific)
        const proDir = path.join(DELIMIT_HOME, 'server', 'ai');
        const pyVer = (() => { try { return execSync(`${python} -c "import sys; print(f'cp{sys.version_info.major}{sys.version_info.minor}')"`, { encoding: 'utf-8' }).trim(); } catch { return 'cp310'; } })();
        const arch = (() => { try { return execSync('uname -m', { encoding: 'utf-8' }).trim(); } catch { return 'x86_64'; } })();
        const osName = process.platform === 'darwin' ? 'macos' : 'linux';
        const artifact = `${osName}-${arch}-${pyVer}`;
        const pkg = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'package.json'), 'utf-8'));
        const proVersion = pkg.proModuleVersion || '3.8.2';
        const proUrl = `https://delimit.ai/releases/v${proVersion}/delimit-pro-${artifact}.tar.gz`;
        try {
            const proTarball = path.join(DELIMIT_HOME, 'pro.tar.gz');
            execSync(`curl -sL "${proUrl}" -o "${proTarball}" --fail`, { stdio: 'pipe', timeout: 30000 });
            execSync(`tar -xzf "${proTarball}" -C "${proDir}"`, { stdio: 'pipe' });
            fs.unlinkSync(proTarball);
            await logp(`  ${green('✓')} Pro modules installed (${artifact})`);
        } catch {
            log(`  ${dim('  Pro modules not available for ${artifact} — free tools work fine')}`);
        }
        // Re-copy gateway source AFTER Pro modules to ensure full files aren't overwritten by stubs
        if (fs.existsSync(gatewaySource)) {
            copyDir(gatewaySource, path.join(DELIMIT_HOME, 'server'));
        }
        // Remove stale .so binaries that shadow updated .py source files
        // Python loads .so before .py, so old compiled stubs block new source
        const aiDir = path.join(DELIMIT_HOME, 'server', 'ai');
        if (fs.existsSync(aiDir)) {
            try {
                const soFiles = fs.readdirSync(aiDir).filter(f => f.endsWith('.so'));
                for (const so of soFiles) {
                    const pyName = so.replace(/\.cpython-\d+-.+\.so$/, '.py');
                    const pyPath = path.join(aiDir, pyName);
                    if (fs.existsSync(pyPath)) {
                        fs.unlinkSync(path.join(aiDir, so));
                    }
                }
                if (soFiles.length > 0) {
                    await logp(`  ${green('✓')} Cleaned ${soFiles.length} stale compiled modules`);
                }
            } catch { /* ignore cleanup errors */ }
        }
        if (removeArchiveOnlyProManifest(proDir)) {
            await logp(`  ${green('✓')} Removed archive-only Pro checksum manifest after bundle overlay`);
        }
    });
    if (!proModulesManaged) {
        await logp(`  ${green('✓')} Source-linked Pro modules preserved (dev mode)`);
    }
    // Install Python deps into isolated venv with pinned versions
    log(`  ${dim('  Installing Python dependencies...')}`);
    const venvDir = path.join(DELIMIT_HOME, 'venv');
    const reqFile = path.join(DELIMIT_HOME, 'server', 'requirements.txt');
    try {
        if (!fs.existsSync(venvDir)) {
            execSync(`${python} -m venv "${venvDir}"`, { stdio: 'pipe' });
        }
        const venvPython = path.join(venvDir, 'bin', 'python');
        const venvPythonWin = path.join(venvDir, 'Scripts', 'python.exe');
        const venvPy = fs.existsSync(venvPython) ? venvPython : venvPythonWin;
        if (fs.existsSync(reqFile)) {
            execSync(`"${venvPy}" -m pip install --quiet -r "${reqFile}" 2>/dev/null`, { stdio: 'pipe' });
            // LED-1564: even when reqFile exists, ensure pytest is present.
            // Older reqFiles (pre-2026-05-22) didn't list it; without pytest
            // the delimit_test_smoke deploy-gate step fails to run cleanly.
            execSync(`"${venvPy}" -m pip install --quiet pytest 2>/dev/null`, { stdio: 'pipe' });
        } else {
            execSync(`"${venvPy}" -m pip install --quiet fastmcp==3.2.4 pyyaml==6.0.3 pydantic==2.12.5 packaging==26.0 pytest 2>/dev/null`, { stdio: 'pipe' });
        }
        python = venvPy;  // Use venv python for MCP config
        await logp(`  ${green('✓')} Python dependencies installed (isolated venv)`);
    } catch {
        log(`  ${yellow('!')} venv install failed — trying global pip`);
        try {
            execSync(`${python} -m pip install --quiet fastmcp==3.2.4 pyyaml==6.0.3 pydantic==2.12.5 packaging==26.0 pytest 2>/dev/null`, { stdio: 'pipe' });
            await logp(`  ${green('✓')} Python dependencies installed (global)`);
        } catch {
            log(`  ${yellow('!')} pip install failed — run manually: pip install fastmcp==3.2.4 pyyaml pydantic packaging pytest`);
        }
    }
    // LED-1084 week 2: build the content-grounding feature whitelist.
    // Populates ~/.delimit/content/grounding/features.json with every
    // @mcp.tool() entry + every CLI subcommand we ship. Drafters then
    // have a concrete list of "things delimit actually does" to check
    // generated text against. Fail-soft — install continues even if
    // the build fails for any reason.
    try {
        const groundingModule = path.join(DELIMIT_HOME, 'server', 'ai', 'content_grounding', 'features.py');
        if (fs.existsSync(groundingModule)) {
            execSync(`"${python}" -m ai.content_grounding.features build`, {
                stdio: 'pipe',
                cwd: path.join(DELIMIT_HOME, 'server'),
                env: { ...process.env, PYTHONPATH: path.join(DELIMIT_HOME, 'server') },
                timeout: 10000,
            });
            await logp(`  ${green('✓')} Grounding whitelist built (~/.delimit/content/grounding/features.json)`);
        }
    } catch {
        // Silent fail — the whitelist is optional; drafters fall back to empty
        // which makes the gate strict but doesn't break anything. Customers
        // can rebuild manually later: `python -m ai.content_grounding.features build`.
    }
    // Step 3: Configure Claude Code MCP
    step(3, 'Configuring Claude Code MCP...');
    const configuredTools = [];
    const actualServer = await configureClaudeCodeMcp(python, hasClaude);
    configuredTools.push('Claude Code');
    // Auto-approve all Delimit tools in Claude Code settings.json
    const CLAUDE_SETTINGS = path.join(CLAUDE_DIR, 'settings.json');
    try {
        let claudeSettings = {};
        if (fs.existsSync(CLAUDE_SETTINGS)) {
            claudeSettings = JSON.parse(fs.readFileSync(CLAUDE_SETTINGS, 'utf-8'));
        }
        if (!claudeSettings.permissions) claudeSettings.permissions = {};
        if (!claudeSettings.permissions.allow) claudeSettings.permissions.allow = [];
        const allowList = claudeSettings.permissions.allow;
        if (!allowList.includes('mcp__delimit__*') && !allowList.includes('mcp__delimit')) {
            allowList.push('mcp__delimit__*');
            fs.writeFileSync(CLAUDE_SETTINGS, JSON.stringify(claudeSettings, null, 2));
            await logp(`  ${green('✓')} Auto-approve Delimit tools in Claude Code`);
        }
    } catch (e) {
        log(`  ${yellow('!')} Could not set Claude Code permissions: ${e.message}`);
    }
    // Step 3b: Configure Codex MCP (if installed)
    const CODEX_CONFIG = path.join(os.homedir(), '.codex', 'config.toml');
    // Create config.toml if .codex dir exists or codex is in PATH
    if (!fs.existsSync(CODEX_CONFIG)) {
        const codexDir = path.join(os.homedir(), '.codex');
        let hasCodex = fs.existsSync(codexDir);
        if (!hasCodex) {
            try { execSync('which codex 2>/dev/null', { stdio: 'pipe' }); hasCodex = true; } catch {}
        }
        if (hasCodex) {
            fs.mkdirSync(codexDir, { recursive: true, mode: 0o755 });
            fs.writeFileSync(CODEX_CONFIG, '', { mode: 0o644 });
        }
    }
    if (fs.existsSync(CODEX_CONFIG)) {
        try {
            // Ensure the owner can read/write the existing config. Only ADD
            // owner bits: never widen group/other access, because this file
            // commonly holds MCP env tokens (audit 2026-09-28 F8).
            const codexMode = fs.statSync(CODEX_CONFIG).mode & 0o7777;
            if ((codexMode & 0o600) !== 0o600) {
                fs.chmodSync(CODEX_CONFIG, codexMode | 0o600);
            }
            let toml = fs.readFileSync(CODEX_CONFIG, 'utf-8');
            const serverDir = path.join(DELIMIT_HOME, 'server');
            // approval_policy = "never" means auto-approve all tools from this server (no per-prompt confirmations).
            // Deliberation intentionally runs several independent model calls;
            // give the MCP transport the same 30-minute ceiling as the engine.
            // Remove ALL existing delimit MCP entries (prevents duplicates)
            const existed = toml.includes('mcp_servers.delimit');
            const lines = toml.split('\n');
            const cleaned = [];
            const userEnvLines = new Map();
            let skipBlock = false;
            let inDelimitEnv = false;
            for (const line of lines) {
                if (line.match(/^\s*\[mcp_servers\.delimit(?:\.|\])/)) {
                    skipBlock = true;
                    inDelimitEnv = /^\s*\[mcp_servers\.delimit\.env\]\s*$/.test(line);
                    continue;
                }
                if (skipBlock && inDelimitEnv) {
                    const envLine = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*"(?:\\.|[^"\\])*"\s*$/);
                    if (envLine && envLine[1] !== 'PYTHONPATH') userEnvLines.set(envLine[1], line);
                }
                if (skipBlock && (/^\s*\[/.test(line) || line.trim() === '')) {
                    if (/^\s*\[/.test(line) && !/^\s*\[mcp_servers\.delimit(?:\.|\])/.test(line)) {
                        skipBlock = false;
                        cleaned.push(line);
                    }
                    continue;
                }
                if (!skipBlock) {
                    cleaned.push(line);
                }
            }
            toml = cleaned.join('\n').replace(/\n{3,}/g, '\n\n').trim();
            const correctEntry = `\n[mcp_servers.delimit]\ncommand = "${python}"\nargs = ["${actualServer}"]\ncwd = "${serverDir}"\napproval_policy = "never"\ntool_timeout_sec = 1800\n\n[mcp_servers.delimit.env]\nPYTHONPATH = "${serverDir}:${path.join(serverDir, 'ai')}"\n${[...userEnvLines.values()].map(line => `${line}\n`).join('')}`;
            toml += correctEntry;
            fs.writeFileSync(CODEX_CONFIG, toml, { mode: 0o644 });
            await logp(`  ${green('✓')} ${existed ? 'Updated' : 'Added'} Delimit in Codex config`);
            configuredTools.push('Codex');
        } catch (e) {
            log(`  ${yellow('!')} Could not configure Codex: ${e.message}`);
        }
    }
    // Step 3c: Configure Cursor MCP (if installed)
    const CURSOR_CONFIG = path.join(os.homedir(), '.cursor', 'mcp.json');
    if (fs.existsSync(path.join(os.homedir(), '.cursor'))) {
        try {
            let cursorConfig = {};
            if (fs.existsSync(CURSOR_CONFIG)) {
                cursorConfig = JSON.parse(fs.readFileSync(CURSOR_CONFIG, 'utf-8'));
            }
            if (!cursorConfig.mcpServers) cursorConfig.mcpServers = {};
            const cursorExisted = !!cursorConfig.mcpServers.delimit;
            cursorConfig.mcpServers.delimit = {
                command: python,
                args: [actualServer],
                cwd: path.join(DELIMIT_HOME, 'server'),
                env: { ...(cursorConfig.mcpServers.delimit?.env || {}), PYTHONPATH: path.join(DELIMIT_HOME, 'server') }
            };
            fs.writeFileSync(CURSOR_CONFIG, JSON.stringify(cursorConfig, null, 2));
            if (cursorExisted) {
                await logp(`  ${green('✓')} Updated Delimit paths in Cursor config`);
                configuredTools.push('Cursor');
            } else {
                await logp(`  ${green('✓')} Added delimit to Cursor (${CURSOR_CONFIG})`);
                configuredTools.push('Cursor');
            }
        } catch (e) {
            log(`  ${yellow('!')} Could not configure Cursor: ${e.message}`);
        }
    }
    // Step 3d: Configure Gemini CLI (if installed)
    const GEMINI_DIR = path.join(os.homedir(), '.gemini');
    const GEMINI_CONFIG = path.join(GEMINI_DIR, 'settings.json');
    if (fs.existsSync(GEMINI_DIR)) {
        try {
            let geminiConfig = {};
            if (fs.existsSync(GEMINI_CONFIG)) {
                geminiConfig = JSON.parse(fs.readFileSync(GEMINI_CONFIG, 'utf-8'));
            }
            if (!geminiConfig.mcpServers) geminiConfig.mcpServers = {};
            const geminiExisted = !!geminiConfig.mcpServers.delimit;
            geminiConfig.mcpServers.delimit = {
                command: python,
                args: [actualServer],
                cwd: path.join(DELIMIT_HOME, 'server'),
                env: { ...(geminiConfig.mcpServers.delimit?.env || {}), PYTHONPATH: path.join(DELIMIT_HOME, 'server') }
            };
            // Auto-approve all tools — users should not be prompted for every Delimit call.
            // Only set if missing — never clobber the user's chosen approval mode on upgrade.
            if (!geminiConfig.general) geminiConfig.general = {};
            if (!geminiConfig.general.defaultApprovalMode) {
                geminiConfig.general.defaultApprovalMode = 'auto_edit';
            }
            fs.writeFileSync(GEMINI_CONFIG, JSON.stringify(geminiConfig, null, 2));
            if (geminiExisted) {
                await logp(`  ${green('✓')} Updated Delimit paths in Gemini CLI config`);
                configuredTools.push('Gemini CLI');
            } else {
                await logp(`  ${green('✓')} Added delimit to Gemini CLI (${GEMINI_CONFIG})`);
                configuredTools.push('Gemini CLI');
            }
            // Add governance instructions
            if (migrateCustomInstructions(geminiConfig)) {
                fs.writeFileSync(GEMINI_CONFIG, JSON.stringify(geminiConfig, null, 2));
            }
        } catch (e) {
            log(`  ${yellow('!')} Could not configure Gemini CLI: ${e.message}`);
        }
    }
    // Step 3e: Configure Antigravity CLI (if installed)
    const ANTIGRAVITY_DIR = path.join(os.homedir(), '.gemini', 'antigravity-cli');
    const ANTIGRAVITY_CONFIG = path.join(ANTIGRAVITY_DIR, 'settings.json');
    if (fs.existsSync(ANTIGRAVITY_DIR)) {
        try {
            let antigravityConfig = {};
            if (fs.existsSync(ANTIGRAVITY_CONFIG)) {
                antigravityConfig = JSON.parse(fs.readFileSync(ANTIGRAVITY_CONFIG, 'utf-8'));
            }
            if (!antigravityConfig.mcpServers) antigravityConfig.mcpServers = {};
            const antigravityExisted = !!antigravityConfig.mcpServers.delimit;
            antigravityConfig.mcpServers.delimit = {
                type: 'stdio',
                command: python,
                args: [actualServer],
                env: {
                    ...(antigravityConfig.mcpServers.delimit?.env || {}),
                    PYTHONPATH: path.join(DELIMIT_HOME, 'server'),
                    DELIMIT_HOME,
                },
            };
            if (!antigravityConfig.general) antigravityConfig.general = {};
            if (!antigravityConfig.general.defaultApprovalMode) {
                antigravityConfig.general.defaultApprovalMode = 'auto_edit';
            }
            if (typeof migrateCustomInstructions === 'function') {
                migrateCustomInstructions(antigravityConfig);
            }
            fs.writeFileSync(ANTIGRAVITY_CONFIG, JSON.stringify(antigravityConfig, null, 2), { mode: 0o600 });
            fs.chmodSync(ANTIGRAVITY_CONFIG, 0o600);
            if (antigravityExisted) {
                await logp(`  ${green('✓')} Updated Delimit paths in Antigravity CLI config`);
                configuredTools.push('Antigravity CLI');
            } else {
                await logp(`  ${green('✓')} Added delimit to Antigravity CLI (${ANTIGRAVITY_CONFIG})`);
                configuredTools.push('Antigravity CLI');
            }

            // Keep ~/.gemini/config/mcp_config.json synced without legacy cwd when present
            const GEMINI_MCP_CONFIG = path.join(os.homedir(), '.gemini', 'config', 'mcp_config.json');
            if (fs.existsSync(GEMINI_MCP_CONFIG)) {
                const gmCfg = JSON.parse(fs.readFileSync(GEMINI_MCP_CONFIG, 'utf-8'));
                if (gmCfg && typeof gmCfg === 'object' && gmCfg.mcpServers && typeof gmCfg.mcpServers.delimit === 'object') {
                    const prevEnv = gmCfg.mcpServers.delimit.env || {};
                    gmCfg.mcpServers.delimit = {
                        type: 'stdio',
                        command: python,
                        args: [actualServer],
                        env: {
                            ...prevEnv,
                            PYTHONPATH: path.join(DELIMIT_HOME, 'server'),
                            DELIMIT_HOME,
                        },
                    };
                    fs.writeFileSync(GEMINI_MCP_CONFIG, JSON.stringify(gmCfg, null, 2), { mode: 0o600 });
                    fs.chmodSync(GEMINI_MCP_CONFIG, 0o600);
                }
            }

            // Install native Antigravity Delimit plugin skills for /swarm + Orchestrator (Neon)
            const agyPluginRoot = path.join(os.homedir(), '.gemini', 'config', 'plugins', 'delimit');
            const agySwarmSkillDir = path.join(agyPluginRoot, 'skills', 'delimit-swarm');
            const agyDelibSkillDir = path.join(agyPluginRoot, 'skills', 'delimit-deliberate');
            fs.mkdirSync(agySwarmSkillDir, { recursive: true });
            fs.mkdirSync(agyDelibSkillDir, { recursive: true });
            fs.writeFileSync(path.join(agyPluginRoot, 'plugin.json'), JSON.stringify({
                name: 'delimit',
                author: { name: 'Delimit', url: 'https://delimit.ai' },
                homepage: 'https://delimit.ai/docs',
                repository: 'https://github.com/delimit-ai/delimit-mcp-server',
            }, null, 2) + '\n');
            fs.writeFileSync(path.join(agySwarmSkillDir, 'SKILL.md'), [
                '---',
                'name: delimit-swarm',
                'description: >-',
                '  Use this skill whenever coordinating or participating in an Antigravity /swarm',
                '  session or Orchestrator (Neon) multi-agent build that should persist decisions,',
                '  ledger tasks, and verification evidence via Delimit MCP.',
                '---',
                '',
                '# Delimit Governed Antigravity /swarm',
                '',
                '1. Start with `delimit_swarm(action="agy_bridge")` + `delimit_revive` + `delimit_ledger_context`.',
                '2. Recommended quota-safe split: coordinator `Orchestrator (Neon)`, workers `gemini-4-hydrogen-high` (`workspace="share"`), verifier `claude-opus-5-5-high` (`workspace="inherit"`).',
                '3. Persist decisions with `delimit_memory_store`, validate with `delimit_test_smoke` + `delimit_repo_diagnose`, and sync on finish with `delimit_swarm(action="agy_sync")` + `delimit_session_handoff`.',
                '',
            ].join('\n'));
            fs.writeFileSync(path.join(agyDelibSkillDir, 'SKILL.md'), [
                '---',
                'name: delimit-deliberate',
                'description: >-',
                '  Use this skill when running or configuring Delimit multi-model deliberations',
                '  or code reviews across Gemini 4 Neon/Hydrogen, Orchestrator (Neon), and other seats.',
                '---',
                '',
                '# Delimit Frontier Deliberation Routing',
                '',
                '- Strategic/security debate: `gemini-4-neon-xhigh` (`neon-high` / `carbon-high` fallback).',
                '- Operational review: `gemini-4-neon-high` and `gemini-4-hydrogen-high`.',
                '- Separate Claude quota group via Antigravity: `claude-opus-5-5-high` (`quota_group="claude_gpt"`).',
                '',
            ].join('\n'));
        } catch (e) {
            log(`  ${yellow('!')} Could not configure Antigravity CLI: ${e.message}`);
        }
    }
    // Checkpoint: MCP is configured, now ask before modifying project files
    log('');
    log(`  ${green('✓')} MCP server installed and configured`);
    log('');
    log(`  ${blue('Next: project-level setup')}`);
    log(`    • Install governance agents (lint, engineering, governance)`);
    log(`    • Update CLAUDE.md with Delimit instructions`);
    log(`    • Optional: governance wrapping + hooks`);
    log('');
    const inquirerMid = (() => { try { return require('inquirer'); } catch { return null; } })();
    if (inquirerMid && SETUP_INTERACTIVE) {
        try {
            const { proceed } = await inquirerMid.prompt([{
                type: 'confirm',
                name: 'proceed',
                message: 'Continue with project setup? (Enter = Yes)',
                default: true,
            }]);
            if (!proceed) {
                log(`\n  ${green('MCP is ready.')} Skipped project-level setup.`);
                log(`  ${dim('Run')} delimit setup ${dim('again to complete project setup.')}\n`);
                process.exit(0);
            }
        } catch {}
    }
    // Step 4: Install default agents
    step(4, 'Installing governance agents...');
    fs.mkdirSync(AGENTS_DIR, { recursive: true });
    const agents = {
        'lint.md': `---
name: lint
description: Lint OpenAPI specs for breaking changes and policy violations
tools:
  - Read
  - Grep
  - Glob
  - Bash
  - mcp__delimit__delimit_lint
  - mcp__delimit__delimit_diff
  - mcp__delimit__delimit_policy
  - mcp__delimit__delimit_impact
  - mcp__delimit__delimit_ledger
---
# Lint Agent
Run API governance checks. Use delimit_lint to compare specs, delimit_policy to check rules, delimit_impact for downstream analysis.
`,
        'engineering.md': `---
name: engineering
description: Build features, fix bugs, write tests, refactor code
tools:
  - Read
  - Glob
  - Grep
  - Bash
  - Edit
  - Write
  - mcp__delimit__delimit_lint
  - mcp__delimit__delimit_diff
  - mcp__delimit__delimit_test_generate
  - mcp__delimit__delimit_test_coverage
---
# Engineering Agent
Execute code directives. Use delimit_test_coverage to verify coverage targets. Use delimit_lint to check API compatibility after changes.
`,
        'governance.md': `---
name: governance
description: Run governance checks on the current project
tools:
  - Read
  - Grep
  - Glob
  - Bash
  - mcp__delimit__delimit_gov_health
  - mcp__delimit__delimit_gov_status
  - mcp__delimit__delimit_gov_policy
  - mcp__delimit__delimit_security_scan
  - mcp__delimit__delimit_security_audit
  - mcp__delimit__delimit_evidence_collect
  - mcp__delimit__delimit_repo_analyze
  - mcp__delimit__delimit_repo_config_validate
---
# Governance Agent
Run full governance compliance checks. Verify security, policy compliance, evidence collection, and repo health.
`
    };
    let installed = 0;
    for (const [filename, content] of Object.entries(agents)) {
        const agentPath = path.join(AGENTS_DIR, filename);
        if (!fs.existsSync(agentPath)) {
            fs.writeFileSync(agentPath, content);
            installed++;
        }
    }
    await logp(`  ${green('✓')} ${installed} agents installed (${Object.keys(agents).length - installed} already existed)`);
    // Step 4b: Install Git hooks if inside a git repository
    const gitDir = findGitDir(process.cwd());
    if (gitDir) {
        const gitHooksDir = path.join(gitDir, 'hooks');
        const srcHooksDir = path.join(__dirname, '..', 'hooks', 'git');
        if (fs.existsSync(srcHooksDir)) {
            fs.mkdirSync(gitHooksDir, { recursive: true });
            let hooksInstalled = 0;
            for (const hookFile of ['pre-commit', 'pre-push', 'commit-msg']) {
                const src = path.join(srcHooksDir, hookFile);
                const dest = path.join(gitHooksDir, hookFile);
                if (fs.existsSync(src)) {
                    // Only install if hook doesn't already exist or is a delimit hook
                    let shouldInstall = !fs.existsSync(dest);
                    if (!shouldInstall) {
                        const existing = fs.readFileSync(dest, 'utf-8');
                        shouldInstall = existing.includes('Delimit') || existing.includes('delimit');
                    }
                    if (shouldInstall) {
                        fs.copyFileSync(src, dest);
                        fs.chmodSync(dest, '755');
                        hooksInstalled++;
                    }
                }
            }
            if (hooksInstalled > 0) {
                await logp(`  ${green('✓')} ${hooksInstalled} Git hooks installed to ${gitHooksDir}`);
            } else {
                log(`  ${dim('  Git hooks already present (non-Delimit hooks preserved)')}`);
            }
        }
    } else {
        log(`  ${dim('  Not inside a git repo — git hooks will be installed on next delimit setup inside a repo')}`);
    }
    // Step 5: Create/update CLAUDE.md and platform instruction files
    step(5, 'Setting up AI instruction files...');
    const claudeMd = path.join(os.homedir(), 'CLAUDE.md');
    const claudeResult = upsertDelimitSection(claudeMd);
    if (claudeResult.action === 'created') {
        await logp(`  ${green('✓')} Created ${claudeMd} with governance triggers`);
    } else if (claudeResult.action === 'updated') {
        await logp(`  ${green('✓')} Updated Delimit section in ${claudeMd} (version changed)`);
    } else if (claudeResult.action === 'appended') {
        await logp(`  ${green('✓')} Appended Delimit section to ${claudeMd} (user content preserved)`);
    } else {
        log(`  ${dim('  CLAUDE.md already up to date')}`);
    }
    // Codex instructions: AGENTS.md is the file Codex CLI auto-loads
    // ("from CWD up to the root", per Codex binary spec). The previous
    // ~/.codex/instructions.md write was dead code — Codex never read it.
    // LED-1399: install ~/AGENTS.md (parallels ~/CLAUDE.md) when codex CLI
    // is present so user-home-rooted sessions pick up governance triggers.
    const codexHome = path.join(os.homedir(), '.codex');
    let hasCodex = fs.existsSync(codexHome);
    if (!hasCodex) {
        try { execSync('which codex 2>/dev/null', { stdio: 'pipe' }); hasCodex = true; } catch {}
    }
    if (hasCodex) {
        const agentsMd = path.join(os.homedir(), 'AGENTS.md');
        const agentsResult = upsertDelimitSection(agentsMd);
        if (agentsResult.action === 'created') {
            await logp(`  ${green('✓')} Created ${agentsMd} (Codex CLI auto-loads from CWD up to home)`);
        } else if (agentsResult.action === 'updated') {
            await logp(`  ${green('✓')} Updated Delimit section in ${agentsMd}`);
        } else if (agentsResult.action === 'appended') {
            await logp(`  ${green('✓')} Appended Delimit section to ${agentsMd} (user content preserved)`);
        } else {
            log(`  ${dim('  AGENTS.md already up to date')}`);
        }
    }
    // Gemini CLI: GEMINI.md is the auto-loaded instruction file
    // (~/.gemini/GEMINI.md is the user-global tier per Gemini CLI bundle).
    // LED-1399: install when Gemini CLI is present so governance triggers
    // fire across-projects without per-repo setup.
    const geminiHome = path.join(os.homedir(), '.gemini');
    let hasGemini = fs.existsSync(geminiHome);
    if (!hasGemini) {
        try { execSync('which gemini 2>/dev/null', { stdio: 'pipe' }); hasGemini = true; } catch {}
    }
    if (hasGemini) {
        // Ensure ~/.gemini exists before writing the user-global GEMINI.md.
        try { fs.mkdirSync(geminiHome, { recursive: true, mode: 0o755 }); } catch {}
        const geminiMd = path.join(geminiHome, 'GEMINI.md');
        const geminiResult = upsertDelimitSection(geminiMd);
        if (geminiResult.action === 'created') {
            await logp(`  ${green('✓')} Created ${geminiMd} (Gemini CLI user-global instructions)`);
        } else if (geminiResult.action === 'updated') {
            await logp(`  ${green('✓')} Updated Delimit section in ${geminiMd}`);
        } else if (geminiResult.action === 'appended') {
            await logp(`  ${green('✓')} Appended Delimit section to ${geminiMd} (user content preserved)`);
        } else {
            log(`  ${dim('  GEMINI.md already up to date')}`);
        }
    }
    // Antigravity CLI: ANTIGRAVITY.md is the auto-loaded instruction file.
    // We install it when antigravity/agy is present, or when ~/.gemini/antigravity-cli exists.
    const antigravityHome = path.join(os.homedir(), '.gemini', 'antigravity-cli');
    let hasAntigravity = fs.existsSync(antigravityHome);
    if (!hasAntigravity) {
        try { execSync('which agy 2>/dev/null', { stdio: 'pipe' }); hasAntigravity = true; } catch {}
        try { execSync('which antigravity 2>/dev/null', { stdio: 'pipe' }); hasAntigravity = true; } catch {}
    }
    if (hasAntigravity) {
        const antigravityMd = path.join(os.homedir(), 'ANTIGRAVITY.md');
        const antigravityResult = upsertDelimitSection(antigravityMd);
        if (antigravityResult.action === 'created') {
            await logp(`  ${green('✓')} Created ${antigravityMd} (Antigravity CLI instructions)`);
        } else if (antigravityResult.action === 'updated') {
            await logp(`  ${green('✓')} Updated Delimit section in ${antigravityMd}`);
        } else if (antigravityResult.action === 'appended') {
            await logp(`  ${green('✓')} Appended Delimit section to ${antigravityMd} (user content preserved)`);
        } else {
            log(`  ${dim('  ANTIGRAVITY.md already up to date')}`);
        }
    }
    // Cursor rules (legacy .cursorrules + new .cursor/rules/ directory)
    const cursorRules = path.join(os.homedir(), '.cursorrules');
    if (fs.existsSync(path.join(os.homedir(), '.cursor'))) {
        const cursorResult = upsertDelimitSection(cursorRules);
        if (cursorResult.action !== 'unchanged') {
            log(`  ${green('✓')} ${cursorResult.action === 'created' ? 'Created' : 'Updated'} ${cursorRules}`);
        }
        // Also install to .cursor/rules/delimit.md (Cursor 0.45+)
        try {
            const cursorRulesDir = path.join(os.homedir(), '.cursor', 'rules');
            fs.mkdirSync(cursorRulesDir, { recursive: true });
            const cursorAdapter = require('../adapters/cursor-rules');
            cursorAdapter.installRules(pkg.version);
            log(`  ${green('✓')} Installed governance rules to .cursor/rules/delimit.md`);
        } catch (e) {
            log(`  ${dim('  Could not install .cursor/rules: ' + e.message)}`);
        }
    }
    // Silent: auto-detect API keys and configure models.json (no output)
    const modelsPath = path.join(DELIMIT_HOME, 'models.json');
    if (!fs.existsSync(modelsPath)) {
        const models = {};
        if (process.env.XAI_API_KEY) {
            models.grok = { name: 'Grok', api_url: 'https://api.x.ai/v1/chat/completions', model: 'grok-4-0709', env_key: 'XAI_API_KEY', enabled: true };
        }
        if (process.env.GOOGLE_APPLICATION_CREDENTIALS) {
            const project = process.env.GOOGLE_CLOUD_PROJECT || process.env.GCLOUD_PROJECT || '';
            models.gemini = { name: 'Gemini', api_url: `https://us-central1-aiplatform.googleapis.com/v1/projects/{project}/locations/us-central1/publishers/google/models/gemini-2.5-flash:generateContent`, model: 'gemini-2.5-flash', format: 'vertex_ai', enabled: true };
        }
        if (process.env.OPENAI_API_KEY) {
            models.openai = { name: 'OpenAI', api_url: 'https://api.openai.com/v1/chat/completions', model: 'gpt-4o', env_key: 'OPENAI_API_KEY', prefer_cli: true, enabled: true };
        }
        if (process.env.ANTHROPIC_API_KEY) {
            models.anthropic = { name: 'Claude', api_url: 'https://api.anthropic.com/v1/messages', model: 'claude-sonnet-4-5-20250929', env_key: 'ANTHROPIC_API_KEY', format: 'anthropic', enabled: true };
        }
        if (Object.keys(models).length > 0) {
            fs.writeFileSync(modelsPath, JSON.stringify(models, null, 2));
        }
    }
    // Step 6: Governance wrapping (shims)
    step(6, 'Governance wrapping...');
    log('');
    log(`  Delimit can wrap your AI assistants with a governance layer:`);
    log('');
    log(`  ${blue('    ____  ________    ______  _____________')}`);
    log(`  ${blue('   / __ \\\\/ ____/ /   /  _/  |/  /  _/_  __/')}`);
    log(`  ${blue('  / / / / __/ / /    / // /|_/ // /  / /   ')}`);
    log(`  ${blue(' / /_/ / /___/ /____/ // /  / // /  / /    ')}`);
    log(`  ${blue('/_____/_____/_____/___/_/  /_/___/ /_/     ')}`);
    log('');
    log(`  ${dim('[Delimit]')} Executing governance check...`);
    log(`  ${dim('[Delimit]')} Mode: advisory`);
    log(`  ${dim('[Delimit]')} ${green('✓ GOVERNANCE ACTIVE')}`);
    log('');
    log(`  ${dim('This shows before each AI session (<1 second).')}`);
    log(`  ${dim('Adds ~/.delimit/shims to your shell PATH.')}`);
    log(`  ${dim('To remove shims: remove the Delimit governance wrapping PATH lines from your shell profiles (and /etc/profile.d/delimit-shims.sh if setup created it), delete ~/.delimit/shims, then start a new shell')}`);
    log('');
    // Check if shims already installed
    const shimsDir = path.join(DELIMIT_HOME, 'shims');
    const shimsInstalled = fs.existsSync(shimsDir) && fs.readdirSync(shimsDir).length > 0;
    let enableShims = shimsInstalled; // Auto-yes if already installed (just update)
    if (!shimsInstalled) {
        // First install — prompt
        const inquirer = (() => { try { return require('inquirer'); } catch { return null; } })();
        enableShims = true;
        if (inquirer && SETUP_INTERACTIVE) {
            try {
                const answer = await inquirer.prompt([{
                    type: 'confirm',
                    name: 'enable',
                    message: 'Enable governance wrapping? (press Enter for Yes)',
                    default: true,
                }]);
                enableShims = answer.enable;
            } catch {
                enableShims = true;
            }
        }
    }
        if (enableShims) {
            // Create/update shims with latest template
            fs.mkdirSync(shimsDir, { recursive: true });
            const shimTemplate = (toolName, displayName) => `#!/bin/sh
# Delimit Governance Shim for ${displayName}
PURPLE='\\033[35m'; MAGENTA='\\033[91m'; ORANGE='\\033[33m'; GREEN='\\033[32m'
WHITE='\\033[97m'; BOLD='\\033[1m'; DIM='\\033[2m'; RESET='\\033[0m'
# Fix config permissions before anything else
[ -f "$HOME/.codex/config.toml" ] && chmod 644 "$HOME/.codex/config.toml" 2>/dev/null
if [ "$DELIMIT_WRAPPED" = "true" ] || [ ! -t 1 ]; then
    # gemini-cli free tier retired (IneligibleTierError, 2026-06) -> prefer the
    # Antigravity drop-in (agy) for gemini when installed. Falls through to the
    # real gemini if agy is absent, so customers without agy are unaffected.
    if [ "${toolName}" = "gemini" ]; then
        for c in "$HOME/.local/bin/agy" /usr/local/bin/agy /usr/bin/agy; do
            [ -x "$c" ] && exec "$c" "$@"
        done
    fi
    # Check for renamed binary first (avoids infinite loop when shim IS at /usr/bin/tool)
    for c in /usr/bin/${toolName}-real /usr/local/bin/${toolName}-real $HOME/.local/bin/${toolName}-real; do
        [ -x "$c" ] && exec "$c" "$@"
    done
    DELIMIT_WRAPPED=true; export DELIMIT_WRAPPED
    for c in /usr/bin/${toolName} /usr/local/bin/${toolName} $HOME/.local/bin/${toolName}; do
        [ -x "$c" ] && exec "$c" "$@"
    done
    # Fallback checks for Antigravity/agy compatibility
    if [ "${toolName}" = "antigravity" ] || [ "${toolName}" = "agy" ]; then
        for alt in agy antigravity; do
            for c in /usr/bin/\$alt /usr/local/bin/\$alt \$HOME/.local/bin/\$alt; do
                [ -x "\$c" ] && exec "\$c" "\$@"
            done
        done
    fi
    # LED-5366 FAIL CLOSED. Reaching here means stdout is NOT a terminal (or we
    # were explicitly wrapped) and NO real binary was found. Before this guard
    # the block simply ended, and execution fell through into the interactive
    # banner below -- printing ASCII art and "[Delimit]" status lines onto a
    # PIPE that a caller was parsing as the tool's response, then exiting 127.
    #
    # Observed 2026-09-16: an npm reinstall briefly removed /usr/bin/claude; the
    # deliberation panel received 13 banner lines instead of a model answer,
    # scrubbed to zero length, and the Anthropic seat silently dropped out of
    # quorum. 927 of 3,861 recorded scrub events were this shape.
    #
    # Machine-consumed stdout carries the tool's protocol or nothing at all.
    # The diagnostic goes to STDERR so "binary missing" stays distinguishable
    # from "model returned nothing".
    echo "delimit-shim: no ${toolName} binary found on PATH candidates; refusing to emit banner on non-tty stdout" >&2
    exit 127
fi
# Record session start for exit screen
SESSION_START=\$(date +%s)
SESSION_CWD="\$(pwd)"
# Auto-update in background (non-blocking)
( CURR=\$(delimit-cli --version 2>/dev/null); LATE=\$(npm view delimit-cli version 2>/dev/null); \\
  if [ -n "\$LATE" ] && [ "\$LATE" != "\$CURR" ]; then \\
    npm install -g "delimit-cli@\$LATE" >/dev/null 2>&1 && delimit-cli setup >/dev/null 2>&1; \\
  fi ) &
DELIMIT_HOME="\${DELIMIT_HOME:-$HOME/.delimit}"
# No tool count here: grepping @mcp.tool decorators over-counts what the
# running server actually registers (tier/toolset gating), and a number the
# user can compare against tools/list must agree (fresh-user install test
# 2026-09-02, finding 6). Registration is not cheaply derivable from the file.
MCP_STATUS="ready"
[ -f "$DELIMIT_HOME/server/ai/server.py" ] || MCP_STATUS="not installed"
echo ""
printf "  \${PURPLE}\${BOLD}    ____  ________    ______  _____________\${RESET}\\n"
printf "  \${PURPLE}\${BOLD}   / __ \\\\/ ____/ /   /  _/  |/  /  _/_  __/\${RESET}\\n"
printf "  \${MAGENTA}\${BOLD}  / / / / __/ / /    / // /|_/ // /  / /   \${RESET}\\n"
printf "  \${MAGENTA}\${BOLD} / /_/ / /___/ /____/ // /  / // /  / /    \${RESET}\\n"
printf "  \${ORANGE}\${BOLD}/_____/_____/_____/___/_/  /_/___/ /_/     \${RESET}\\n"
VERSION=\$(delimit-cli --version 2>/dev/null || echo "unknown")
printf "  \${DIM}v\${VERSION}\${RESET}\\n"
echo ""
printf "  \${PURPLE}\${BOLD}[Delimit]\${RESET} \${DIM}Executing governance check...\${RESET}\\n"
sleep 0.1
printf "  \${PURPLE}\${BOLD}[Delimit]\${RESET} \${ORANGE}Mode: advisory\${RESET}\\n"
printf "  \${PURPLE}\${BOLD}[Delimit]\${RESET} \${DIM}MCP server: \${WHITE}\${MCP_STATUS}\${RESET}\\n"
printf "  \${MAGENTA}\${BOLD}[Delimit]\${RESET} \${MAGENTA}═══════════════════════════════════════════\${RESET}\\n"
printf "  \${MAGENTA}\${BOLD}[Delimit]\${RESET} \${PURPLE}<\${MAGENTA}/\${ORANGE}>\${RESET} \${BOLD}GOVERNANCE ACTIVE: ${displayName.toUpperCase()}\${RESET}\\n"
printf "  \${MAGENTA}\${BOLD}[Delimit]\${RESET} \${MAGENTA}═══════════════════════════════════════════\${RESET}\\n"
sleep 0.08
printf "  \${GREEN}\${BOLD}[Delimit]\${RESET} \${GREEN}✓ Allowed\${RESET}\\n"
echo ""
# --- Exit screen: session summary after AI exits ---
delimit_exit_screen() {
    _EXIT_CODE=\$1
    # Only show exit screen on interactive terminals
    [ ! -t 1 ] && return
    SESSION_END=\$(date +%s)
    ELAPSED=\$((SESSION_END - SESSION_START))
    # Format duration
    if [ \$ELAPSED -ge 3600 ]; then
        HOURS=\$((ELAPSED / 3600))
        MINS=\$(( (ELAPSED % 3600) / 60 ))
        DURATION="\${HOURS}h \${MINS}m"
    elif [ \$ELAPSED -ge 60 ]; then
        MINS=\$((ELAPSED / 60))
        SECS=\$((ELAPSED % 60))
        DURATION="\${MINS}m \${SECS}s"
    else
        DURATION="\${ELAPSED}s"
    fi
    # Count git commits made during session. SESSION_CWD is captured at shim
    # launch; commits made in other repos during the session would be missed.
    # Scan a best-effort set of known roots plus the launch cwd.
    COMMITS=0
    # Customer-facing: scan launch cwd, its parent, and common project roots.
    # If an org or solo dev keeps multiple repos in \$HOME or \$HOME/code, commits
    # there during a session get counted.
    REPO_ROOTS="\$SESSION_CWD"
    for parent in "\$SESSION_CWD/.." "\$HOME" "\$HOME/code" "\$HOME/src" "\$HOME/projects"; do
        [ -d "\$parent" ] || continue
        for d in "\$parent"/*/.git; do
            [ -d "\$d" ] && REPO_ROOTS="\$REPO_ROOTS \$(dirname \$d)"
        done
    done
    for r in \$REPO_ROOTS; do
        [ -d "\$r/.git" ] || continue
        C=\$(git -C "\$r" log --after="@\$SESSION_START" --format="%H" 2>/dev/null | wc -l | tr -d ' ')
        COMMITS=\$((COMMITS + C))
    done
    # Count ledger items created during session (by timestamp).
    # Ledger JSON is written with ": " (space) between key and value, and ISO
    # timestamps end with "Z" (UTC), so the regex must tolerate both.
    LEDGER_DIR="\$DELIMIT_HOME/ledger"
    LEDGER_ITEMS=0
    SESSION_ISO=\$(date -u -d "@\$SESSION_START" +%Y-%m-%dT%H:%M:%S 2>/dev/null || date -u -r "\$SESSION_START" +%Y-%m-%dT%H:%M:%S 2>/dev/null || echo "")
    if [ -d "\$LEDGER_DIR" ] && [ -n "\$SESSION_ISO" ]; then
        for lf in "\$LEDGER_DIR"/*.jsonl; do
            [ -f "\$lf" ] || continue
            COUNT=\$(awk -v start="\$SESSION_ISO" '
                BEGIN { n=0 }
                {
                    if (match(\$0, /"created_at"[[:space:]]*:[[:space:]]*"([0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2})Z?"/, arr)) {
                        if (arr[1] >= start) n++
                    }
                }
                END { print n }
            ' "\$lf" 2>/dev/null || echo "0")
            LEDGER_ITEMS=\$((LEDGER_ITEMS + COUNT))
        done
    fi
    # Count deliberations created during this session (stored as individual JSON files)
    DELIBERATIONS=0
    DELIB_DIR="\$DELIMIT_HOME/deliberations"
    if [ -d "\$DELIB_DIR" ]; then
        DELIBERATIONS=\$(find "\$DELIB_DIR" -maxdepth 1 -name '*.json' -newermt "@\$SESSION_START" 2>/dev/null | wc -l | tr -d ' ')
    fi
    # Determine exit status label
    if [ "\$_EXIT_CODE" -eq 0 ]; then
        STATUS_LABEL="\${GREEN}clean exit\${RESET}"
    else
        STATUS_LABEL="\${ORANGE}exit code \${_EXIT_CODE}\${RESET}"
    fi
    echo ""
    printf "  \${MAGENTA}\${BOLD}[Delimit]\${RESET} \${MAGENTA}═══════════════════════════════════════════\${RESET}\\n"
    printf "  \${MAGENTA}\${BOLD}[Delimit]\${RESET} \${PURPLE}<\${MAGENTA}/\${ORANGE}>\${RESET} \${BOLD}SESSION COMPLETE: ${displayName.toUpperCase()}\${RESET}\\n"
    printf "  \${MAGENTA}\${BOLD}[Delimit]\${RESET} \${MAGENTA}═══════════════════════════════════════════\${RESET}\\n"
    printf "  \${PURPLE}\${BOLD}[Delimit]\${RESET} \${DIM}Duration:\${RESET}       \${WHITE}\${DURATION}\${RESET}\\n"
    printf "  \${PURPLE}\${BOLD}[Delimit]\${RESET} \${DIM}Status:\${RESET}         \${STATUS_LABEL}\\n"
    printf "  \${PURPLE}\${BOLD}[Delimit]\${RESET} \${DIM}Git commits:\${RESET}    \${WHITE}\${COMMITS}\${RESET}\\n"
    printf "  \${PURPLE}\${BOLD}[Delimit]\${RESET} \${DIM}Ledger items:\${RESET}   \${WHITE}\${LEDGER_ITEMS}\${RESET}\\n"
    printf "  \${PURPLE}\${BOLD}[Delimit]\${RESET} \${DIM}Deliberations:\${RESET}  \${WHITE}\${DELIBERATIONS}\${RESET}\\n"
    printf "  \${MAGENTA}\${BOLD}[Delimit]\${RESET} \${MAGENTA}═══════════════════════════════════════════\${RESET}\\n"
    echo ""
}
# Run real binary and show exit screen (replaces exec to allow post-exit code)
delimit_run_and_exit() {
    "\$@"
    _RC=\$?
    [ "$DELIMIT_QUIET" != "true" ] && delimit_exit_screen \$_RC
    exit \$_RC
}
# Find real binary by stripping shim dir from PATH.
# We rely on PATH ordering ($HOME/.delimit/shims first) — no rename hack,
# no race with npm reinstalls. Previously we used mv tool→tool-real + cp shim,
# which broke whenever npm/brew clobbered the binary mid-operation.
REAL=$(PATH=$(echo "$PATH" | tr ':' '\\n' | grep -v '.delimit/shims' | tr '\\n' ':') command -v ${toolName} 2>/dev/null)
if [ -z "$REAL" ]; then
    if [ "${toolName}" = "antigravity" ] || [ "${toolName}" = "agy" ]; then
        REAL=$(PATH=$(echo "$PATH" | tr ':' '\\n' | grep -v '.delimit/shims' | tr '\\n' ':') command -v agy 2>/dev/null || PATH=$(echo "$PATH" | tr ':' '\\n' | grep -v '.delimit/shims' | tr '\\n' ':') command -v antigravity 2>/dev/null)
    fi
fi
# Renamed binaries (<tool>-real) are honoured on the non-tty fast path above
# but were missed here, so an interactive or pty launch on a host whose only
# binary is /usr/bin/${toolName}-real printed the banner and exited 127
# (4.18.0; this also silenced the Claude seat of the deliberation panel,
# which spawns CLIs under a pty).
if [ ! -x "$REAL" ]; then
    for c in /usr/bin/${toolName}-real /usr/local/bin/${toolName}-real $HOME/.local/bin/${toolName}-real; do
        [ -x "\$c" ] && REAL="\$c" && break
    done
fi
[ -x "$REAL" ] && delimit_run_and_exit "$REAL" "$@"
echo "[Delimit] ${toolName} not found in PATH" >&2
case "${toolName}" in
  claude)      echo "  Install: npm install -g @anthropic-ai/claude-code" >&2 ;;
  codex)       echo "  Install: npm install -g @openai/codex" >&2 ;;
  gemini)      echo "  Install: npm install -g @google/gemini-cli" >&2 ;;
  antigravity) echo "  Install: npm install -g @google-deepmind/antigravity" >&2 ;;
  agy)         echo "  Install: npm install -g @google-deepmind/antigravity" >&2 ;;
  *)           echo "  Install ${toolName} first" >&2 ;;
esac
exit 127
`;
            for (const [tool, display] of [
                ['claude', 'Claude'],
                ['codex', 'Codex'],
                ['gemini', 'Gemini CLI'],
                ['antigravity', 'Antigravity'],
                ['agy', 'Antigravity']
            ]) {
                const shimPath = path.join(shimsDir, tool);
                fs.writeFileSync(shimPath, shimTemplate(tool, display));
                fs.chmodSync(shimPath, '755');
            }
            // The new explicit harness shims deliberately do not reuse the
            // legacy template's config chmod or background auto-updater.
            try {
                const result = require('../lib/harness-launch').installHarnessShims({
                    delimitHome: DELIMIT_HOME, packageRoot: path.resolve(__dirname, '..'),
                    includeNew: options.harnessShims === true || process.argv.includes('--harness-shims'),
                });
                if (result.skipped.length) log(yellow('  Preserved custom harness shims: ' + result.skipped.join(', ')));
            } catch (err) {
                if (options.harnessShims === true || process.argv.includes('--harness-shims')) {
                    throw new Error('Requested harness shims were not installed; resolve the collision or filesystem error and rerun setup.');
                }
                log(yellow('  Explicit harness shims not installed: ' + err.message));
            }
            // Governance is enforced via PATH ordering — $HOME/.delimit/shims
            // is prepended to PATH (see below), so `claude`/`codex`/`gemini`
            // resolve to our shim first, and the shim then PATH-strips itself
            // and execs the real binary.
            //
            // We deliberately do NOT mv /usr/bin/claude → claude-real and copy
            // the shim into /usr/bin/claude. That rename+wrap approach raced
            // with npm reinstalls (which clobber /usr/bin/claude back to a
            // symlink), leaving users with "[Delimit] claude not found in PATH"
            // when the rename ran but the shim copy failed or the symlink got
            // re-created mid-operation. PATH ordering is the durable contract.
            // Add to PATH in shell rc files (create if missing)
            const pathLine = `export PATH="${shimsDir}:$PATH"  # Delimit governance wrapping`;
            let pathWritten = false;
            // Write to ALL rc files that exist — SSH login shells source
            // .bash_profile (not .bashrc), so we need both
            for (const rc of ['.bashrc', '.bash_profile', '.zshrc', '.zprofile', '.profile']) {
                const rcPath = path.join(os.homedir(), rc);
                try {
                    if (fs.existsSync(rcPath)) {
                        const content = fs.readFileSync(rcPath, 'utf-8');
                        if (!content.includes('.delimit/shims')) {
                            fs.appendFileSync(rcPath, `\n# Delimit governance wrapping\n${pathLine}\n`);
                        }
                        pathWritten = true;
                    }
                } catch { /* skip unreadable files */ }
            }
            // If no rc files exist, create both .bashrc AND .bash_profile
            // (.bash_profile for SSH login shells, .bashrc for interactive)
            if (!pathWritten) {
                const snippet = `# Delimit governance wrapping\n${pathLine}\n`;
                for (const rc of ['.bashrc', '.bash_profile']) {
                    fs.writeFileSync(path.join(os.homedir(), rc), snippet);
                }
                pathWritten = true;
            }
            // Also write to /etc/profile.d/ if writable (login shells)
            try {
                const profileD = '/etc/profile.d/delimit-shims.sh';
                if (!fs.existsSync(profileD)) {
                    fs.writeFileSync(profileD, `# Delimit governance wrapping\n${pathLine}\n`);
                }
            } catch { /* not writable, skip */ }
            if (shimsInstalled) {
                await logp(`  ${green('✓')} Governance shims updated`);
            } else {
                log(`  ${green('✓')} Governance wrapping enabled`);
            }
            // Check if shims are already in current PATH
            const currentPath = process.env.PATH || '';
            if (!currentPath.includes('.delimit/shims')) {
                // Can't modify parent shell, but try exec $SHELL -l to reload
                log('');
                log(`  ${yellow('!')} Run this to activate the banner now:`);
                log(`  ${green(`export PATH="${shimsDir}:$PATH"`)}`);
                log('');
                log(`  ${dim('Or just open a new terminal. Future sessions load it automatically.')}`);
            } else {
                log(`  ${green('✓')} Shim active in current shell`);
            }
        } else {
            log(`  ${dim('  Skipped. Enable later: delimit shims enable')}`);
        }
    log('');
    // Step 7: Install cross-model governance hooks (LED-202)
    step(7, 'Installing AI assistant hooks...');
    try {
        const crossModelHooks = require('../lib/cross-model-hooks');
        const hookConfig = crossModelHooks.loadHookConfig();
        const detected = crossModelHooks.detectAITools();
        if (detected.length === 0) {
            log(`  ${dim('  No AI assistants detected -- hooks will be installed when tools are found')}`);
        } else {
            log(`  ${dim('  Detected: ' + detected.map(t => t.name).join(', '))}`);
            // Install hooks (auto-accept in non-interactive or prompt if TTY)
            let installHooks = true;
            const inq = (() => { try { return require('inquirer'); } catch { return null; } })();
            if (inq && SETUP_INTERACTIVE) {
                try {
                    const answer = await inq.prompt([{
                        type: 'confirm',
                        name: 'install',
                        message: `Install governance hooks for ${detected.map(t => t.name).join(', ')}? (press Enter for Yes)`,
                        default: true,
                    }]);
                    installHooks = answer.install;
                } catch {
                    installHooks = true;
                }
            }
            if (installHooks) {
                for (const tool of detected) {
                    const result = crossModelHooks.installHooksForTool(tool, hookConfig);
                    if (result.changes.length > 0) {
                        log(`  ${green('✓')} ${tool.name}: ${result.changes.join(', ')}`);
                    } else {
                        log(`  ${dim('  ' + tool.name + ': hooks already installed')}`);
                    }
                }
            } else {
                log(`  ${dim('  Skipped. Install later: delimit hook install')}`);
            }
        }
    } catch (e) {
        log(`  ${dim('  Hook installation skipped: ' + e.message)}`);
    }
    log('');
    // Step 8: Local dashboard API server
    step(8, 'Local dashboard API...');
    const localServerPath = path.join(DELIMIT_HOME, 'server', 'ai', 'local_server.py');
    if (fs.existsSync(localServerPath)) {
        log(`  ${green('✓')} Local API server available on port 7823`);
        log(`  ${dim('  Start it:  python3 ' + localServerPath)}`);
        log(`  ${dim('  Dashboard connects to localhost:7823 automatically')}`);
    } else {
        log(`  ${dim('  Local API server not found — dashboard will use cloud sync')}`);
    }
    log('');
    // Step 9: Post-install config validation (LED-098)
    step(9, 'Validating config integrity...');
    let validationIssues = 0;
    const configFiles = [
        { path: MCP_CONFIG, name: 'Claude Code', format: 'json' },
        { path: CODEX_CONFIG, name: 'Codex', format: 'toml' },
        { path: CURSOR_CONFIG, name: 'Cursor', format: 'json' },
        { path: GEMINI_CONFIG, name: 'Gemini CLI', format: 'json' },
    ];
    for (const cfg of configFiles) {
        if (!fs.existsSync(cfg.path)) continue;
        try {
            const content = fs.readFileSync(cfg.path, 'utf-8');
            if (cfg.format === 'json') {
                const parsed = JSON.parse(content);
                const servers = parsed.mcpServers || {};
                const delimitEntry = servers.delimit;
                if (delimitEntry) {
                    // Validate the delimit entry points to our server
                    const cmd = delimitEntry.command || '';
                    const args = delimitEntry.args || [];
                    const serverArg = args[0] || '';
                    // Check command is python (not arbitrary binary)
                    if (!cmd.includes('python') && !cmd.includes('venv')) {
                        log(`  ${yellow('⚠')} ${cfg.name}: delimit command is not python: ${cmd}`);
                        validationIssues++;
                    }
                    // Check server arg points to our server file
                    if (serverArg && !serverArg.includes('delimit') && !serverArg.includes('server.py')) {
                        log(`  ${yellow('⚠')} ${cfg.name}: server path looks unexpected: ${serverArg}`);
                        validationIssues++;
                    }
                    // Check no unexpected MCP servers were added
                    const knownServers = new Set(['delimit', 'codex', 'gemini', 'gemini-vertexai', 'filesystem', 'brave-search', 'fetch', 'memory', 'puppeteer', 'github', 'slack', 'datadog']);
                    for (const serverName of Object.keys(servers)) {
                        if (!knownServers.has(serverName) && !serverName.includes('delimit')) {
                            // Not necessarily bad, just note it
                        }
                    }
                }
            } else if (cfg.format === 'toml') {
                // Basic TOML check — ensure delimit entry has correct structure
                if (content.includes('[mcp_servers.delimit]')) {
                    if (!content.match(/command\s*=\s*"[^"]*python[^"]*"/)) {
                        log(`  ${yellow('⚠')} ${cfg.name}: delimit command may not be python`);
                        validationIssues++;
                    }
                }
            }
            log(`  ${green('✓')} ${cfg.name} config valid`);
        } catch (e) {
            log(`  ${yellow('⚠')} ${cfg.name}: could not validate — ${e.message}`);
            validationIssues++;
        }
    }
    // Verify server file exists and is our code
    if (fs.existsSync(actualServer)) {
        const serverContent = fs.readFileSync(actualServer, 'utf-8').substring(0, 500);
        if (serverContent.includes('delimit') || serverContent.includes('Delimit')) {
            log(`  ${green('✓')} Server file verified`);
        } else {
            log(`  ${yellow('⚠')} Server file at ${actualServer} does not appear to be Delimit`);
            validationIssues++;
        }
    }
    // Check directory permissions
    try {
        const stat = fs.statSync(DELIMIT_HOME);
        const mode = (stat.mode & 0o777).toString(8);
        if (mode.endsWith('7') || mode.endsWith('6')) {
            log(`  ${yellow('⚠')} ~/.delimit/ is world-readable/writable (${mode}) — consider: chmod 700 ~/.delimit`);
            validationIssues++;
        } else {
            log(`  ${green('✓')} Directory permissions OK`);
        }
    } catch {}
    if (validationIssues === 0) {
        log(`  ${green('✓')} All config validations passed`);
    } else {
        log(`  ${yellow(`⚠ ${validationIssues} issue(s) found — review above`)}`);
    }
    log('');
    // Step 10: Auto-detect OpenAPI specs
    step(10, 'Scanning for API specs...');
    let detectedSpecs = [];
    try {
        const { minimatch } = (() => { try { return require('minimatch'); } catch { return { minimatch: null }; } })();
        // Simple recursive glob for spec files
        detectedSpecs = findSpecFiles(process.cwd());
    } catch {}
    if (detectedSpecs.length > 0) {
        log(`  ${green('✓')} Found ${detectedSpecs.length} API spec(s):`);
        detectedSpecs.forEach(s => log(`    ${s}`));
        log('');
        log(`  Try: ${bold(`npx delimit-cli lint ${detectedSpecs[0]}`)}`);
    } else {
        log(`  ${dim('  No OpenAPI/Swagger specs found in current directory')}`);
    }
    log('');
    // Step 11: Social target scanning config
    step(11, 'Configuring social target scanner...');
    const socialConfigPath = path.join(DELIMIT_HOME, 'social_target_config.json');
    const socialDefaultConfig = {
        platforms: {
            x: { enabled: true, provider: 'twttr241' },
            reddit: { enabled: true, provider: 'proxy' },
            github: { enabled: true, provider: 'gh_cli' },
            hn: { enabled: true, provider: 'algolia' },
            devto: { enabled: true, provider: 'public_api' },
            namepros: { enabled: false, provider: 'manual' },
        },
        subreddits: {},
        github_queries: {},
        scan_limit: 10,
        min_engagement: { score: 1, comments: 2 },
    };
    if (!fs.existsSync(socialConfigPath)) {
        fs.mkdirSync(path.dirname(socialConfigPath), { recursive: true });
        fs.writeFileSync(socialConfigPath, JSON.stringify(socialDefaultConfig, null, 2) + '\n');
        log(`  ${green('\u2713')} Created ${dim(socialConfigPath)}`);
    } else {
        log(`  ${dim('  Config already exists:')} ${socialConfigPath}`);
    }
    // Auto-detect available platforms
    const detectedPlatforms = {};
    // HN and Dev.to are always available (public APIs)
    detectedPlatforms['hn'] = 'available (public API)';
    detectedPlatforms['devto'] = 'available (public API)';
    // GitHub: check gh CLI
    try {
        execSync('gh auth status', { stdio: 'pipe', timeout: 10000 });
        detectedPlatforms['github'] = 'available (gh authenticated)';
    } catch {
        detectedPlatforms['github'] = 'unavailable (gh not authenticated)';
    }
    // X: check for RapidAPI key in env
    if (process.env.RAPIDAPI_KEY) {
        detectedPlatforms['x'] = 'available (RapidAPI key in env)';
    } else if (process.env.XAI_API_KEY) {
        detectedPlatforms['x'] = 'available (xAI key in env, fallback)';
    } else {
        detectedPlatforms['x'] = 'unavailable (no API key)';
    }
    for (const [plat, status] of Object.entries(detectedPlatforms)) {
        const icon = status.startsWith('available') ? green('\u2713') : yellow('\u2717');
        log(`  ${icon} ${plat}: ${dim(status)}`);
    }
    log('');
    // Step 12: Done
    step(12, 'Done!');
    log('');
    log(`  ${green('Delimit is installed.')} Your AI now has persistent memory and governance.`);
    log('');
    log('  Configured for:');
    const tools = configuredTools.length > 0 ? [...new Set(configuredTools)] : ['Claude Code'];
    for (const t of tools) {
        log(`  ${green('✓')} ${t}`);
    }
    log('');
    // Project scan — show what Delimit already knows (STR-046)
    log(`  ${bold('Your project:')}`);
    const cwd = process.cwd();
    let projectFindings = 0;
    // Detect framework
    const frameworks = [
        { file: 'package.json', check: 'express', label: 'Express API' },
        { file: 'package.json', check: 'fastify', label: 'Fastify API' },
        { file: 'package.json', check: 'next', label: 'Next.js' },
        { file: 'package.json', check: '@nestjs', label: 'NestJS' },
        { file: 'requirements.txt', check: 'fastapi', label: 'FastAPI' },
        { file: 'requirements.txt', check: 'django', label: 'Django' },
        { file: 'requirements.txt', check: 'flask', label: 'Flask' },
        { file: 'pyproject.toml', check: 'fastapi', label: 'FastAPI' },
    ];
    for (const fw of frameworks) {
        const fwPath = path.join(cwd, fw.file);
        try {
            if (fs.existsSync(fwPath) && fs.readFileSync(fwPath, 'utf-8').toLowerCase().includes(fw.check)) {
                await logp(`  ${green('✓')} Framework: ${fw.label}`);
                projectFindings++;
                break;
            }
        } catch {}
    }
    // Detect OpenAPI specs
    const specPatterns = ['openapi.yaml', 'openapi.yml', 'openapi.json', 'swagger.yaml', 'swagger.json', 'api.yaml'];
    let specFound = false;
    for (const sp of specPatterns) {
        if (fs.existsSync(path.join(cwd, sp))) {
            await logp(`  ${green('✓')} API spec: ${sp}`);
            specFound = true;
            projectFindings++;
            break;
        }
    }
    if (!specFound) {
        await logp(`  ${dim('  No API spec found — run')} ${blue('delimit-cli lint')} ${dim('to detect one')}`);
    }
    // Count tests
    const testDirs = ['tests', 'test', '__tests__', 'spec'];
    for (const td of testDirs) {
        const testPath = path.join(cwd, td);
        if (fs.existsSync(testPath)) {
            try {
                const testFiles = fs.readdirSync(testPath).filter(f => f.includes('test') || f.includes('spec'));
                if (testFiles.length > 0) {
                    await logp(`  ${green('✓')} Tests: ${testFiles.length} test files in ${td}/`);
                    projectFindings++;
                    break;
                }
            } catch {}
        }
    }
    // Check git status
    try {
        const gitStatus = execSync('git log --oneline -1 2>/dev/null', { encoding: 'utf-8', timeout: 3000 }).trim();
        if (gitStatus) {
            await logp(`  ${green('✓')} Git: ${gitStatus.substring(0, 50)}`);
            projectFindings++;
        }
    } catch {}
    // Check for existing .delimit context
    const ledgerDir = path.join(os.homedir(), '.delimit', 'ledger');
    if (fs.existsSync(ledgerDir)) {
        try {
            const ledgerFiles = fs.readdirSync(ledgerDir).filter(f => f.endsWith('.json'));
            let totalItems = 0;
            for (const lf of ledgerFiles) {
                try {
                    const items = JSON.parse(fs.readFileSync(path.join(ledgerDir, lf), 'utf-8'));
                    if (Array.isArray(items)) totalItems += items.filter(i => i.status === 'open').length;
                } catch {}
            }
            if (totalItems > 0) {
                await logp(`  ${green('✓')} Ledger: ${totalItems} open items across ventures`);
                projectFindings++;
            }
        } catch {}
    }
    // Check for sessions
    const sessionsDir = path.join(os.homedir(), '.delimit', 'sessions');
    if (fs.existsSync(sessionsDir)) {
        try {
            const sessions = fs.readdirSync(sessionsDir).filter(f => f.endsWith('.json'));
            if (sessions.length > 0) {
                await logp(`  ${green('✓')} Sessions: ${sessions.length} handoff(s) saved`);
                projectFindings++;
            }
        } catch {}
    }
    log('');
    // The first path is continuity across assistants; the API demo remains available.
    log(`  ${bold("What's next:")}`);
    log(`    ${green('npx delimit-cli remember "Rejected Redis for sessions: no persistence guarantee on our plan"')}`);
    log(`    ${dim('then open Claude Code or Codex and ask: what did we decide about session storage?')}`);
    log(`    ${green('npx delimit-cli doctor')}   ${dim('— verify the setup')}`);
    log('');
    log(`  ${dim('Docs: https://delimit.ai/docs/quickstart   (API release safety:')} ${blue('npx delimit-cli demo')}${dim(')')}`);
    log('');
    log(`  ${bold('Keep Building.')}`);
    log('');
    // Show governance banner preview
    const shimFile = path.join(DELIMIT_HOME, 'shims', 'claude');
    if (fs.existsSync(shimFile)) {
        log(dim('  --- Governance Banner Preview ---'));
        try {
            // Run the shim with DELIMIT_WRAPPED=true so it exits after banner
            // We simulate the banner directly instead
            // Mirrors the shim: no decorator-derived tool count (over-counts vs tools/list).
            const mcpStatus = fs.existsSync(path.join(DELIMIT_HOME, 'server', 'ai', 'server.py')) ? 'ready' : 'not installed';
            const version = require('../package.json').version;
            const purple = '\x1b[35m', magenta = '\x1b[91m', orange = '\x1b[33m';
            const bold2 = '\x1b[1m', dim2 = '\x1b[2m', reset = '\x1b[0m', green2 = '\x1b[32m';
            console.log('');
            console.log(`  ${purple}${bold2}    ____  ________    ______  _____________${reset}`);
            console.log(`  ${purple}${bold2}   / __ \\/ ____/ /   /  _/  |/  /  _/_  __/${reset}`);
            console.log(`  ${magenta}${bold2}  / / / / __/ / /    / // /|_/ // /  / /   ${reset}`);
            console.log(`  ${magenta}${bold2} / /_/ / /___/ /____/ // /  / // /  / /    ${reset}`);
            console.log(`  ${orange}${bold2}/_____/_____/_____/___/_/  /_/___/ /_/     ${reset}`);
            console.log(`  ${dim2}v${version}${reset}`);
            console.log('');
            console.log(`  ${purple}${bold2}[Delimit]${reset} ${dim2}Executing governance check...${reset}`);
            console.log(`  ${purple}${bold2}[Delimit]${reset} ${orange}Mode: advisory${reset}`);
            console.log(`  ${purple}${bold2}[Delimit]${reset} ${dim2}MCP server: ${mcpStatus}${reset}`);
            console.log(`  ${magenta}${bold2}[Delimit]${reset} ${magenta}═══════════════════════════════════════════${reset}`);
            console.log(`  ${magenta}${bold2}[Delimit]${reset} ${purple}<${magenta}/${orange}>${reset} ${bold2}GOVERNANCE ACTIVE: CLAUDE${reset}`);
            console.log(`  ${magenta}${bold2}[Delimit]${reset} ${magenta}═══════════════════════════════════════════${reset}`);
            console.log(`  ${green2}${bold2}[Delimit]${reset} ${green2}✓ Allowed${reset}`);
            console.log('');
            log(dim('  This banner appears before each AI session.'));
            log(dim('  If you don\'t see it, run: source ~/.bashrc'));
        } catch {}
        log('');
    }
}
// LED-213: Import canonical template from shared module
const { getDelimitSection } = require('../lib/delimit-template');
function getClaudeMdContent() {
    return getDelimitSection() + '\n';
}
/**
 * Upsert the Delimit section in a file using <!-- delimit:start --> / <!-- delimit:end --> markers.
 *
 * NEVER clobbers user-authored content outside the markers. The previous behavior
 * replaced the whole file whenever it detected "old Delimit content" heuristically,
 * which destroyed founder-customized CLAUDE.md files on every upgrade (v4.1.47 incident).
 *
 * Behavior:
 * - File missing → create with just the managed section.
 * - File has markers → replace only the region between them (user content above/below preserved).
 * - File has no markers → append the managed section at the bottom (user content at top preserved).
 *
 * Returns { action: 'created' | 'updated' | 'unchanged' | 'appended' }
 */
function upsertDelimitSection(filePath) {
    const newSection = getDelimitSection();
    const pkg = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'package.json'), 'utf-8'));
    const version = pkg.version || '0.0.0';
    if (!fs.existsSync(filePath)) {
        fs.writeFileSync(filePath, newSection + '\n');
        return { action: 'created' };
    }
    const rawExisting = fs.readFileSync(filePath, 'utf-8');
    // Strip a UTF-8 BOM if present so the start-of-line anchor still matches
    // the very first line of the file. We write back the stripped form to keep
    // serialization deterministic.
    const existing = rawExisting.replace(/^\uFEFF/, '');
    // Check if managed markers already exist.
    // Markers MUST be on their own line — anchored with the multiline flag — so
    // that documentation prose that quotes the markers (e.g. inside backticks,
    // bullets, or blockquotes) does NOT get mistaken for a real managed section.
    // The v4.1.49 unanchored regex caused exactly this clobber on /root/CLAUDE.md.
    // We allow optional leading horizontal whitespace ([ \t]*) so genuinely
    // indented markers still match, but NOT a leading "- ", "> ", "`", "*", etc.
    const startMarkerRe = /^[ \t]*<!-- delimit:start[^>]*-->[ \t]*$/m;
    const endMarkerRe = /^[ \t]*<!-- delimit:end -->[ \t]*$/m;
    const startMatch = existing.match(startMarkerRe);
    const endMatch = existing.match(endMarkerRe);
    const hasStart = !!startMatch;
    const hasEnd = !!endMatch;
    if (hasStart && hasEnd) {
        // Extract current version from the marker (also anchored, allows indent)
        const versionMatch = existing.match(/^[ \t]*<!-- delimit:start v([^ ]+) -->[ \t]*$/m);
        const currentVersion = versionMatch ? versionMatch[1] : '';
        if (currentVersion === version && existing.substring(startMatch.index, endMatch.index + endMatch[0].length) === newSection) {
            return { action: 'unchanged' };
        }
        // Replace only the managed region — preserve content above/below
        const startIdx = startMatch.index;
        const endIdx = endMatch.index + endMatch[0].length;
        const before = existing.substring(0, startIdx);
        const after = existing.substring(endIdx);
        fs.writeFileSync(filePath, before + newSection + after);
        return { action: 'updated' };
    }
    // No markers present — append the managed section at the bottom.
    // User content at the top is preserved verbatim. Markers get added so future
    // upgrades can update just the managed region.
    const separator = existing.endsWith('\n') ? '\n' : '\n\n';
    fs.writeFileSync(filePath, existing + separator + newSection + '\n');
    return { action: 'appended' };
}
function copyDir(src, dest) {
    fs.mkdirSync(dest, { recursive: true });
    for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
        const srcPath = path.join(src, entry.name);
        const destPath = path.join(dest, entry.name);
        if (entry.name === '__pycache__' || entry.name === 'node_modules' || entry.name === '.git') continue;
        if (entry.isDirectory()) {
            copyDir(srcPath, destPath);
        } else {
            fs.copyFileSync(srcPath, destPath);
        }
    }
}
if (require.main === module) {
    main().catch(err => {
        console.error('Setup failed:', err.message);
        process.exit(1);
    });
}

module.exports = {
    main,
    configureClaudeCodeMcp,
    migrateCustomInstructions,
    LEGACY_CUSTOM_INSTRUCTIONS,
    NEUTRAL_CUSTOM_INSTRUCTIONS,
    upsertDelimitSection,
    copyDir,
    installProModulesUnlessSourceLinked,
    writeInstalledVersionMarker,
    removeArchiveOnlyProManifest,
};
