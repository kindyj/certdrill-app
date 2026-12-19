'use strict';

const { execFile } = require('child_process');
const Anthropic = require('@anthropic-ai/sdk');

const MAX_TURNS       = 60;
const LAB_TIMEOUT_MS  = 12 * 60 * 1000;  // 12-minute hard cap per lab
const NOTES_MAX_CHARS = 2000;

// ── Tool definitions ─────────────────────────────────────────────────────────

const TOOLS = [
    {
        name: 'run_powershell',
        description:
            'Execute a PowerShell (pwsh) command or script block. ' +
            'Returns { stdout, stderr, exitCode }. ' +
            'Graph auth is established automatically — never call Connect-MgGraph yourself. ' +
            'Never run commands that could affect production systems.',
        input_schema: {
            type: 'object',
            properties: {
                script: { type: 'string', description: 'The PowerShell script to execute.' },
            },
            required: ['script'],
        },
    },
    {
        name: 'read_file',
        description: 'Read a local file from the filesystem. Returns { content } or { error }.',
        input_schema: {
            type: 'object',
            properties: {
                path: { type: 'string', description: 'Absolute path to the file.' },
            },
            required: ['path'],
        },
    },
];

// ── Tool executors ───────────────────────────────────────────────────────────

// Prepended to every pwsh invocation — each execFile spawns a fresh process
// so the Graph session must be re-established on every call.
const GRAPH_AUTH_PREAMBLE = `
$env:PSModulePath = (Join-Path $HOME 'Documents\\PowerShell\\Modules') + ';' + $env:PSModulePath
$__tenantId     = $env:LAB_GRAPH_TENANT_ID
$__clientId     = $env:LAB_GRAPH_CLIENT_ID
$__clientSecret = $env:LAB_GRAPH_CLIENT_SECRET | ConvertTo-SecureString -AsPlainText -Force
$__credential   = New-Object System.Management.Automation.PSCredential($__clientId, $__clientSecret)
Connect-MgGraph -TenantId $__tenantId -ClientSecretCredential $__credential -NoWelcome | Out-Null
`;

function runPowershell(script, timeoutMs = 75000) {
    const fullScript = GRAPH_AUTH_PREAMBLE + '\n' + script;
    return new Promise((resolve) => {
        execFile(
            'pwsh',
            ['-NonInteractive', '-NoProfile', '-Command', fullScript],
            { timeout: timeoutMs },
            (err, stdout, stderr) => resolve({
                stdout:   (stdout  || '').slice(0, 8000),
                stderr:   (stderr  || '').slice(0, 4000),
                exitCode: err ? (err.code ?? 1) : 0,
            })
        );
    });
}

function readFile(filePath) {
    try {
        return { content: require('fs').readFileSync(filePath, 'utf8').slice(0, 8000) };
    } catch (err) {
        return { error: err.message };
    }
}

async function executeTool(name, input) {
    if (name === 'run_powershell') return runPowershell(input.script);
    if (name === 'read_file')      return readFile(input.path);
    return { error: `Unknown tool: ${name}` };
}

// ── Platform detection ───────────────────────────────────────────────────────

function detectPlatform(labGuideHtml) {
    const t = labGuideHtml.toLowerCase();
    if (t.includes('connect-mggraph')) return 'graph';
    if (/\baz\s/.test(t))              return 'azure-cli';
    if (/\baws\s/.test(t))             return 'aws';
    return 'local';
}

// ── System prompt ────────────────────────────────────────────────────────────

function buildSystemPrompt(labGuideHtml, labUser1Upn, tenantDomain) {
    return `You are an automated lab tester for a certification exam study platform.
Execute the steps in the provided lab guide against a Microsoft Entra ID sandbox tenant.

## Sandbox context
- Graph auth is established automatically at the start of every run_powershell call — do NOT call Connect-MgGraph or Install-Module yourself.
- Pre-seeded test objects you can use:
  - User: ${labUser1Upn} (also labuser2@${tenantDomain})
  - Group: "Lab Test Group"
  - App registration: "Lab Target App"
- Tenant domain: ${tenantDomain}
- Replace any placeholder like "user@yourtenant" or "<UPN>" with ${labUser1Upn}.

## Your task
1. Skip any lab step that calls Connect-MgGraph, Install-Module, or Import-Module — auth and modules are already in place.
2. Execute each remaining step in the lab guide using the run_powershell tool.
3. Verify the outcome of each step before proceeding.
4. If a step fails, attempt to diagnose why (one retry is acceptable). If it fails again, note it and move on.
5. After all steps, run teardown/cleanup commands to remove everything created during the lab.
6. When finished, return ONLY a JSON object as your FINAL message (no other text before or after):

{
  "verdict": "pass" | "fail" | "skip",
  "summary": "<1-3 sentences describing what was tested and the outcome>",
  "failure_step": "<which step failed, or null if pass>",
  "teardown_complete": true | false
}

## Rules
- Return the JSON verdict as your LAST message only — not mid-run.
- Use "skip" only if the lab requires infrastructure not available in this sandbox (e.g., Azure subscription, AWS, P2 licence).
- Do not create resources outside ${tenantDomain}.
- Keep individual run_powershell calls under 60 seconds of expected runtime.
- Add -Force or -Confirm:$false to avoid interactive prompts.

## Lab Guide
${labGuideHtml}`;
}

// ── Pre-run auth verification ─────────────────────────────────────────────────

async function verifyGraphAuth() {
    const script = `
Write-Output "Connected to tenant: $((Get-MgContext).TenantId)"
`;
    const result = await runPowershell(script, 30000);
    return result.stdout.includes('Connected to tenant:');
}

// ── Per-question runner ───────────────────────────────────────────────────────

async function runLabGuideForQuestion(pool, question) {
    const { id: questionId, lab_guide: labGuideHtml } = question;
    const tenantDomain = process.env.LAB_GRAPH_TENANT_DOMAIN;
    if (!tenantDomain) throw new Error('LAB_GRAPH_TENANT_DOMAIN is not set');
    const labUser1Upn = process.env.LAB_GRAPH_LAB_USER1_UPN
        || `labuser1@${tenantDomain}`;

    console.log(`[lab-runner] Testing question #${questionId}`);

    const authOk = await verifyGraphAuth();
    if (!authOk) {
        console.error(`[lab-runner] Graph auth failed for question #${questionId} — skipping`);
        await pool.query(
            `UPDATE questions
             SET lab_last_tested = NOW(), lab_test_status = 'skip',
                 lab_test_notes  = 'Graph auth failed — check LAB_GRAPH_* env vars'
             WHERE id = $1`,
            [questionId]
        );
        return;
    }

    const anthropic = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY });
    const messages  = [{ role: 'user', content: 'Begin executing the lab guide.' }];
    let verdict     = null;
    let turns       = 0;
    const deadline  = Date.now() + LAB_TIMEOUT_MS;

    while (turns < MAX_TURNS && Date.now() < deadline) {
        turns++;

        const response = await anthropic.messages.create({
            model:      'claude-sonnet-4-6',
            max_tokens: 4096,
            system:     buildSystemPrompt(labGuideHtml, labUser1Upn, tenantDomain),
            tools:      TOOLS,
            messages,
        });

        messages.push({ role: 'assistant', content: response.content });

        // Look for the JSON verdict anywhere in any text block
        // Handles: bare JSON, ```json fences, or JSON preceded by explanation text
        for (const block of response.content) {
            if (block.type !== 'text' || verdict) continue;
            const raw = block.text;
            // Try extracting from a ```json ... ``` fence anywhere in the text
            const fenceMatch = raw.match(/```(?:json)?\s*(\{[\s\S]*?"verdict"[\s\S]*?\})\s*```/i);
            if (fenceMatch) {
                try { verdict = JSON.parse(fenceMatch[1]); } catch { /* malformed */ }
            }
            // Fallback: find the first { ... } block containing "verdict"
            if (!verdict) {
                const bareMatch = raw.match(/(\{[\s\S]*?"verdict"[\s\S]*?\})/);
                if (bareMatch) {
                    try { verdict = JSON.parse(bareMatch[1]); } catch { /* malformed */ }
                }
            }
        }

        if (verdict && response.stop_reason !== 'tool_use') break;

        if (response.stop_reason === 'tool_use') {
            const toolResults = [];
            for (const block of response.content) {
                if (block.type !== 'tool_use') continue;
                const output = await executeTool(block.name, block.input);
                toolResults.push({
                    type:        'tool_result',
                    tool_use_id: block.id,
                    content:     JSON.stringify(output),
                });
            }
            messages.push({ role: 'user', content: toolResults });
        }

        if (response.stop_reason === 'end_turn' && !verdict) break;
    }

    // Timeout / loop-exceeded fallback
    if (!verdict) {
        verdict = {
            verdict:           'fail',
            summary:           `Lab timed out or exceeded ${MAX_TURNS} turns without a verdict.`,
            failure_step:      'timeout',
            teardown_complete: false,
        };
    }

    const status = ['pass', 'fail', 'skip'].includes(verdict.verdict) ? verdict.verdict : 'fail';
    const notes  = (verdict.summary || '').slice(0, NOTES_MAX_CHARS);

    if (status === 'fail') {
        // Delete the failing lab guide — a broken lab guide is worse than none
        await pool.query(
            `UPDATE questions
             SET lab_guide = NULL, lab_last_tested = NOW(),
                 lab_test_status = 'fail', lab_test_notes = $2
             WHERE id = $1`,
            [questionId, notes]
        );
        console.log(`[lab-runner] Question #${questionId} → FAIL — lab guide deleted: ${notes}`);
    } else {
        await pool.query(
            `UPDATE questions
             SET lab_last_tested = NOW(), lab_test_status = $2, lab_test_notes = $3
             WHERE id = $1`,
            [questionId, status, notes]
        );
        console.log(`[lab-runner] Question #${questionId} → ${status}: ${notes}`);
    }
}

// ── Cron entry point ──────────────────────────────────────────────────────────

async function labGuideRunner(pool) {
    console.log('[lab-runner-cron] Starting daily lab guide test run');

    // One lab per day; only test guides never tested or not tested in 90+ days
    const { rows } = await pool.query(`
        SELECT id, lab_guide, question_text
        FROM questions
        WHERE lab_guide IS NOT NULL
          AND deleted_at IS NULL
          AND (lab_last_tested IS NULL OR lab_last_tested < NOW() - INTERVAL '90 days')
        ORDER BY lab_last_tested ASC NULLS FIRST
        LIMIT 1
    `);

    if (rows.length === 0) {
        console.log('[lab-runner-cron] No eligible questions found');
        return;
    }

    const question = rows[0];
    const platform = detectPlatform(question.lab_guide);

    if (platform !== 'graph') {
        console.log(`[lab-runner-cron] Skipping question #${question.id} (platform: ${platform})`);
        await pool.query(
            `UPDATE questions
             SET lab_last_tested = NOW(), lab_test_status = 'skip',
                 lab_test_notes  = $2
             WHERE id = $1`,
            [question.id, `Platform '${platform}' not supported in v1 (graph only)`]
        );
    } else {
        try {
            await runLabGuideForQuestion(pool, question);
        } catch (err) {
            console.error(`[lab-runner-cron] Uncaught error for question #${question.id}:`, err.message);
            // On unexpected runner error, also delete the lab guide
            await pool.query(
                `UPDATE questions
                 SET lab_guide = NULL, lab_last_tested = NOW(),
                     lab_test_status = 'fail', lab_test_notes = $2
                 WHERE id = $1`,
                [question.id, `Runner error: ${err.message}`.slice(0, NOTES_MAX_CHARS)]
            );
        }
    }

    console.log('[lab-runner-cron] Run complete');
}

module.exports = labGuideRunner;
