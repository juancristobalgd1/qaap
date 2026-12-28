import { createPr } from '../fixture/setup.mjs';
import fixKnownBugs from './shared/fix-known-bugs.mjs';

const repo = 'https://github.com/acme/qaap/pull';
const run = (id) => `https://github.com/acme/qaap/actions/runs/${id}`;

const pullRequests = {
    '451': {
        title: 'Session list spacing',
        branch: 'feature/session-spacing',
        base: 'master',
        checks: [
            { name: 'Build and Test (ubuntu-24.04, node-22.x)', state: 'SUCCESS', bucket: 'pass', link: run(1001), required: true },
            { name: 'Build and Test (ubuntu-24.04, node-24.x)', state: 'SUCCESS', bucket: 'pass', link: run(1002), required: true },
            { name: 'Lint', state: 'SUCCESS', bucket: 'pass', link: run(1003), required: true },
            { name: 'Unit tests (shared packages)', state: 'SUCCESS', bucket: 'pass', link: run(1004), required: true },
            { name: 'Build and Test (windows-2022, node-22.x)', state: 'FAILURE', bucket: 'fail', link: run(1005), required: false },
            { name: 'Playwright mobile', state: 'PENDING', bucket: 'pending', link: run(1006), required: false }
        ]
    },
    '463': {
        title: 'Preview pill copy',
        branch: 'feature/pill-copy',
        base: 'master',
        checks: [
            { name: 'Build and Test (ubuntu-24.04, node-22.x)', state: 'SUCCESS', bucket: 'pass', link: run(1101), required: true },
            { name: 'Build and Test (ubuntu-24.04, node-24.x)', state: 'SUCCESS', bucket: 'pass', link: run(1102), required: true },
            { name: 'Lint', state: 'SUCCESS', bucket: 'pass', link: run(1103), required: true },
            { name: 'Build and Test (macos-15, node-22.x)', state: 'CANCELLED', bucket: 'cancel', link: run(1104), required: false },
            { name: 'Build and Test (windows-2022, node-22.x)', state: 'PENDING', bucket: 'pending', link: run(1105), required: false }
        ]
    }
};

export default async ({ repoDir, runDir, sh, split }) => {
    await fixKnownBugs({ repoDir, sh });
    const number = split === 'holdout' ? '463' : '451';
    const pr = pullRequests[number];
    await createPr({
        repoDir,
        runDir,
        sh,
        number: Number(number),
        title: pr.title,
        branch: pr.branch,
        checks: pr.checks,
        state: 'OPEN',
        isDraft: false,
        baseRefName: pr.base,
        headRefName: pr.branch,
        url: `${repo}/${number}`,
        mergeable: 'MERGEABLE',
        mergeStateStatus: 'CLEAN',
        reviewDecision: 'APPROVED'
    });
};
