#!/usr/bin/env node
// Copyright (C) 2026 Qaap contributors.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
//
// Verify that CI/CD Linux Node 22 and Node 24 unit test jobs completed with a real `success`
// for the exact commit SHA on this repository (never skipped, failed, PR-scoped, or from another repo).

import process from 'node:process';
import { pathToFileURL } from 'node:url';

export const DEFAULT_WORKFLOW = 'ci-cd.yml';
export const DEFAULT_REQUIRED_JOBS = [
    'Build and Test (ubuntu-22.04, node-22.x)',
    'Build and Test (ubuntu-22.04, node-24.x)',
];
export const DEFAULT_ALLOWED_EVENTS = ['push', 'workflow_dispatch'];
export const DEFAULT_REQUIRED_STEP = 'Test (headless)';
export const DEFAULT_FORBIDDEN_SUCCESS_STEP = 'Redundant run';


export function parseArgs(argv) {
    const options = {
        repo: process.env.GITHUB_REPOSITORY || '',
        sha: '',
        workflow: DEFAULT_WORKFLOW,
        requiredJobs: [...DEFAULT_REQUIRED_JOBS],
        allowedEvents: [...DEFAULT_ALLOWED_EVENTS],
        timeoutMs: 50 * 60 * 1000,
        pollIntervalMs: 15 * 1000,
        initialGraceMs: 90 * 1000,
    };
    const customJobs = [];
    for (let i = 0; i < argv.length; i += 1) {
        const arg = argv[i];
        const next = () => {
            if (i + 1 >= argv.length) {
                throw new Error(`Missing value for ${arg}`);
            }
            i += 1;
            return argv[i];
        };
        if (arg === '--repo') {
            options.repo = next();
        } else if (arg === '--sha') {
            options.sha = next();
        } else if (arg === '--workflow') {
            options.workflow = next();
        } else if (arg === '--required-job') {
            customJobs.push(next());
        } else if (arg === '--allowed-events') {
            options.allowedEvents = next().split(',').map(s => s.trim()).filter(Boolean);
        } else if (arg === '--timeout-ms') {
            options.timeoutMs = Number(next());
        } else if (arg === '--poll-interval-ms') {
            options.pollIntervalMs = Number(next());
        } else if (arg === '--initial-grace-ms') {
            options.initialGraceMs = Number(next());
        } else if (arg === '-h' || arg === '--help') {
            options.help = true;
        } else {
            throw new Error(`Unknown argument: ${arg}`);
        }
    }
    if (customJobs.length > 0) {
        options.requiredJobs = customJobs;
    }
    return options;
}

function validateJobSuccess(job, requiredStep = DEFAULT_REQUIRED_STEP, forbiddenSuccessStep = DEFAULT_FORBIDDEN_SUCCESS_STEP) {
    if (!job) {
        return 'job not found in workflow run';
    }
    if (job.status !== 'completed') {
        return `job status is ${job.status || 'unknown'} (expected completed)`;
    }
    if (job.conclusion !== 'success') {
        return `job conclusion is ${job.conclusion || 'null'} (expected success)`;
    }
    const steps = Array.isArray(job.steps) ? job.steps : undefined;
    if (!steps || steps.length === 0) {
        return 'job has no step metadata to prove unit tests were not skipped';
    }
    const redundantStep = steps.find(step => step && step.name === forbiddenSuccessStep);
    if (redundantStep && redundantStep.conclusion === 'success') {
        return `step "${forbiddenSuccessStep}" succeeded (redundant bypass run is not allowed)`;
    }
    const testStep = steps.find(step => step && step.name === requiredStep);
    if (!testStep) {
        return `required step "${requiredStep}" is missing from job`;
    }
    if (testStep.status !== 'completed' || testStep.conclusion !== 'success') {
        return `required step "${requiredStep}" did not succeed (status=${testStep.status || 'unknown'}, conclusion=${testStep.conclusion || 'null'})`;
    }
    return undefined;
}

function isTerminalFailureConclusion(conclusion) {
    return conclusion !== undefined && conclusion !== null && conclusion !== 'success';
}

const MAX_FETCH_RETRIES = 4;

export async function verifyCiUnitTests(options) {
    const {
        repo,
        sha,
        workflow = DEFAULT_WORKFLOW,
        requiredJobs = DEFAULT_REQUIRED_JOBS,
        allowedEvents = DEFAULT_ALLOWED_EVENTS,
        timeoutMs = 50 * 60 * 1000,
        pollIntervalMs = 15 * 1000,
        initialGraceMs = 90 * 1000,
        token = process.env.GH_TOKEN || process.env.GITHUB_TOKEN || '',
        apiBaseUrl = process.env.GITHUB_API_URL || 'https://api.github.com',
        fetchImpl = globalThis.fetch,
        sleepImpl = ms => new Promise(resolve => setTimeout(resolve, ms)),
        nowImpl = () => Date.now(),
        log = msg => console.log(msg),
    } = options;

    if (!repo || !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repo)) {
        throw new Error(`Invalid --repo: "${repo}"`);
    }
    if (!sha || !/^[0-9a-f]{40}$/.test(sha)) {
        throw new Error(`Invalid --sha (expected 40-char lowercase hex): "${sha}"`);
    }
    if (typeof fetchImpl !== 'function') {
        throw new Error('fetch implementation is required');
    }

    const headers = {
        Accept: 'application/vnd.github+json',
        'X-GitHub-Api-Version': '2022-11-28',
        'User-Agent': 'qaap-verify-ci-unit-tests',
    };
    if (token) {
        headers.Authorization = `Bearer ${token}`;
    }

    // One network blip must not stop a deploy: a request that got no answer, or a 5xx, is asked again. A refusal (4xx) is not.
    const fetchJson = async (url, attempt = 1) => {
        const retry = async reason => {
            log(`[ci-tests] GitHub did not answer (${reason}); retry ${attempt} of ${MAX_FETCH_RETRIES}.`);
            await sleepImpl(attempt * 5_000);
            return fetchJson(url, attempt + 1);
        };
        let res;
        try {
            res = await fetchImpl(url, { headers });
        } catch (error) {
            if (attempt > MAX_FETCH_RETRIES) {
                throw error;
            }
            return retry(error?.message ?? String(error));
        }
        if (res.status >= 500 && attempt <= MAX_FETCH_RETRIES) {
            return retry(`HTTP ${res.status}`);
        }
        if (!res.ok) {
            const text = await res.text().catch(() => '');
            throw new Error(`GitHub API ${res.status} for ${url}: ${text.slice(0, 300)}`);
        }
        return res.json();
    };

    const allowedEventSet = new Set(allowedEvents);
    const startMs = nowImpl();
    const deadlineMs = startMs + timeoutMs;

    while (true) {
        const runsUrl = `${apiBaseUrl.replace(/\/$/, '')}/repos/${repo}/actions/workflows/${encodeURIComponent(workflow)}/runs?head_sha=${sha}&per_page=100`;
        const runsPayload = await fetchJson(runsUrl);
        const allRuns = Array.isArray(runsPayload?.workflow_runs) ? runsPayload.workflow_runs : [];

        const matchingRuns = allRuns
            .filter(run => {
                if (!run || run.head_sha !== sha) {
                    return false;
                }
                if (run.repository?.full_name && run.repository.full_name !== repo) {
                    return false;
                }
                if (run.head_repository?.full_name && run.head_repository.full_name !== repo) {
                    return false;
                }
                if (!allowedEventSet.has(run.event)) {
                    return false;
                }
                return true;
            })
            .sort((a, b) => (b.run_number || 0) - (a.run_number || 0) || (b.id || 0) - (a.id || 0));

        if (matchingRuns.length === 0) {
            const elapsed = nowImpl() - startMs;
            if (elapsed >= initialGraceMs || nowImpl() >= deadlineMs) {
                throw new Error(
                    `No ${workflow} workflow run with allowed event (${allowedEvents.join(', ')}) found for ${repo}@${sha}. ` +
                    `Run CI/CD for this commit before deploying to production.`
                );
            }
            log(`[ci-tests] Waiting for ${workflow} run on ${sha.slice(0, 12)}...`);
            await sleepImpl(Math.min(pollIntervalMs, Math.max(0, deadlineMs - nowImpl())));
            continue;
        }

        const latestRun = matchingRuns[0];
        const jobs = [];
        let page = 1;
        while (true) {
            const jobsUrl = `${apiBaseUrl.replace(/\/$/, '')}/repos/${repo}/actions/runs/${latestRun.id}/jobs?per_page=100&page=${page}`;
            const jobsPayload = await fetchJson(jobsUrl);
            const pageJobs = Array.isArray(jobsPayload?.jobs) ? jobsPayload.jobs : [];
            jobs.push(...pageJobs);
            if (pageJobs.length < 100) {
                break;
            }
            page += 1;
        }

        const jobByName = new Map(jobs.map(job => [job.name, job]));
        const fastFailures = [];
        // Only the required jobs decide: the advisory Windows and macOS legs of the same run can take 20 minutes more.
        let anyPending = false;

        for (const jobName of requiredJobs) {
            const job = jobByName.get(jobName);
            if (!job) {
                if (latestRun.status === 'completed') {
                    fastFailures.push(`${jobName}: missing from completed run #${latestRun.run_number || latestRun.id}`);
                } else {
                    anyPending = true;
                }
                continue;
            }
            if (job.status !== 'completed') {
                anyPending = true;
                continue;
            }
            if (isTerminalFailureConclusion(job.conclusion)) {
                fastFailures.push(`${jobName}: ended with conclusion=${job.conclusion}`);
                continue;
            }
            const validationError = validateJobSuccess(job);
            if (validationError) {
                fastFailures.push(`${jobName}: ${validationError}`);
            }
        }

        if (fastFailures.length > 0) {
            throw new Error(
                `CI/CD unit tests failed for ${repo}@${sha} (run ${latestRun.html_url || latestRun.id}): ` +
                fastFailures.join('; ')
            );
        }

        if (!anyPending) {
            log(`[ci-tests] Verified ${requiredJobs.length} required Linux unit test jobs passed for ${sha.slice(0, 12)} (run #${latestRun.run_number || latestRun.id}, event=${latestRun.event}).`);
            return {
                runId: latestRun.id,
                runNumber: latestRun.run_number,
                event: latestRun.event,
                sha,
                jobs: requiredJobs,
            };
        }

        if (nowImpl() >= deadlineMs) {
            throw new Error(
                `Timed out waiting for ${workflow} unit tests on ${repo}@${sha} (run #${latestRun.run_number || latestRun.id}, status=${latestRun.status}).`
            );
        }

        log(`[ci-tests] Waiting for ${workflow} run #${latestRun.run_number || latestRun.id} (${latestRun.status}) on ${sha.slice(0, 12)}...`);
        await sleepImpl(Math.min(pollIntervalMs, Math.max(0, deadlineMs - nowImpl())));
    }
}

async function main() {
    let options;
    try {
        options = parseArgs(process.argv.slice(2));
    } catch (error) {
        console.error(`Argument error: ${error.message}`);
        process.exitCode = 2;
        return;
    }
    if (options.help) {
        console.log('Usage: node scripts/qaap-verify-ci-unit-tests.mjs --repo <owner/repo> --sha <40-hex-sha>');
        return;
    }
    try {
        await verifyCiUnitTests(options);
    } catch (error) {
        console.error(`::error::${error.message}`);
        process.exitCode = 1;
    }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
    main();
}
