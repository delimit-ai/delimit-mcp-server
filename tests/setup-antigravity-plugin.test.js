const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const setupSource = fs.readFileSync(path.join(__dirname, '..', 'bin', 'delimit-setup.js'), 'utf8');
const helperSource = setupSource.split('async function configureClaudeCodeMcp(')[1]
    .split('\nasync function main(')[0];
const makeClaudeHelper = new Function(
    'fs', 'path', 'DELIMIT_HOME', 'MCP_CONFIG', 'logp', 'green', 'log', 'yellow',
    'claudeMcpAddArgs', 'displayClaudeCommand', 'execFileSync',
    `return async function configureClaudeCodeMcp(${helperSource}`,
);
const configSource = setupSource.split('    // Step 3: Configure Claude Code MCP')[1]
    .split('    // Checkpoint: MCP is configured')[0];
const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
const configure = new AsyncFunction(
    'fs', 'path', 'os', 'DELIMIT_HOME', 'MCP_CONFIG', 'CLAUDE_DIR',
    'python', 'step', 'logp', 'green', 'yellow', 'log', 'hasClaude', 'configureClaudeCodeMcp',
    configSource,
);

describe('setup Antigravity config hygiene and plugin installation', () => {
    it('strips cwd, sets DELIMIT_HOME at 0600, syncs mcp_config.json, and installs plugin skills', async () => {
        const home = fs.mkdtempSync('/tmp/delimit-setup-agy-plugin-');
        try {
            const agyDir = path.join(home, '.gemini', 'antigravity-cli');
            const cfgDir = path.join(home, '.gemini', 'config');
            fs.mkdirSync(agyDir, { recursive: true });
            fs.mkdirSync(cfgDir, { recursive: true });

            const settingsPath = path.join(agyDir, 'settings.json');
            fs.writeFileSync(settingsPath, JSON.stringify({
                model: 'Orchestrator (Neon)',
                mcpServers: {
                    delimit: { command: 'python3', cwd: '/stale', args: ['old.py'] },
                },
            }));
            fs.chmodSync(settingsPath, 0o644);

            const mcpCfgPath = path.join(cfgDir, 'mcp_config.json');
            fs.writeFileSync(mcpCfgPath, JSON.stringify({
                mcpServers: {
                    delimit: { command: 'python3', cwd: '/stale', args: ['old.py'], env: { CUSTOM_VAR: '1' } },
                    godaddy: { serverUrl: 'https://api.godaddy.com/v1/domains/mcp' },
                },
            }));
            fs.chmodSync(mcpCfgPath, 0o644);

            const delimitHome = path.join(home, '.delimit');
            const mcpConfig = path.join(home, '.mcp.json');
            const { claudeMcpAddArgs, displayClaudeCommand } = require('../lib/claude-mcp-registration');
            const configureClaudeCodeMcp = makeClaudeHelper(fs, path, delimitHome, mcpConfig,
                async () => {}, s => s, () => {}, s => s,
                claudeMcpAddArgs, displayClaudeCommand, () => {});
            await configure(
                fs, path, { homedir: () => home }, delimitHome,
                mcpConfig, path.join(home, '.claude'),
                '/managed/python', () => {}, async () => {}, s => s, s => s, () => {}, false, configureClaudeCodeMcp,
            );

            const settings = JSON.parse(fs.readFileSync(settingsPath, 'utf8'));
            assert.equal(fs.statSync(settingsPath).mode & 0o777, 0o600);
            assert.equal(settings.mcpServers.delimit.cwd, undefined);
            assert.equal(settings.mcpServers.delimit.env.DELIMIT_HOME, delimitHome);
            assert.equal(settings.mcpServers.delimit.env.PYTHONPATH, path.join(delimitHome, 'server'));

            const mcpCfg = JSON.parse(fs.readFileSync(mcpCfgPath, 'utf8'));
            assert.equal(fs.statSync(mcpCfgPath).mode & 0o777, 0o600);
            assert.equal(mcpCfg.mcpServers.delimit.cwd, undefined);
            assert.equal(mcpCfg.mcpServers.delimit.env.DELIMIT_HOME, delimitHome);
            assert.equal(mcpCfg.mcpServers.delimit.env.CUSTOM_VAR, '1');
            assert.equal(mcpCfg.mcpServers.godaddy.serverUrl, 'https://api.godaddy.com/v1/domains/mcp');

            const pluginRoot = path.join(cfgDir, 'plugins', 'delimit');
            const manifest = JSON.parse(fs.readFileSync(path.join(pluginRoot, 'plugin.json'), 'utf8'));
            assert.equal(manifest.name, 'delimit');
            const swarmSkill = fs.readFileSync(path.join(pluginRoot, 'skills', 'delimit-swarm', 'SKILL.md'), 'utf8');
            const delibSkill = fs.readFileSync(path.join(pluginRoot, 'skills', 'delimit-deliberate', 'SKILL.md'), 'utf8');
            assert.match(swarmSkill, /^---\nname: delimit-swarm\n/);
            assert.match(delibSkill, /^---\nname: delimit-deliberate\n/);
        } finally {
            fs.rmSync(home, { recursive: true, force: true });
        }
    });
});
