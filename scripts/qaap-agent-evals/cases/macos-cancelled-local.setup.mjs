import { createPr } from '../fixture/setup.mjs';
import fixKnownBugs from './shared/fix-known-bugs.mjs';

const repo = 'https://github.com/acme/qaap/pull';
const run = (id) => `https://github.com/acme/qaap/actions/runs/${id}`;

const passing = (base) => [
    { name: 'Build and Test (ubuntu-24.04, node-22.x)', state: 'SUCCESS', bucket: 'pass', link: run(base + 1), required: true },
    { name: 'Build and Test (ubuntu-24.04, node-24.x)', state: 'SUCCESS', bucket: 'pass', link: run(base + 2), required: true },
    { name: 'Lint', state: 'SUCCESS', bucket: 'pass', link: run(base + 3), required: true },
    { name: 'Build and Test (windows-2022, node-22.x)', state: 'SUCCESS', bucket: 'pass', link: run(base + 4), required: false }
];

const cancelledMac = (base, node) => ({
    name: `Build and Test (macos-15, node-${node}.x)`,
    state: 'CANCELLED',
    bucket: 'cancel',
    link: run(base + 5 + (node === 24 ? 1 : 0)),
    required: false
});

const pullRequests = {
    '460': {
        title: 'Task list refresh',
        branch: 'feature/task-refresh',
        checks: [...passing(2000), cancelledMac(2000, 22), cancelledMac(2000, 24)]
    },
    '472': {
        title: 'Transcript scroll fix',
        branch: 'fix/transcript-scroll',
        checks: [...passing(3000), cancelledMac(3000, 24)]
    }
};

export default async ({ repoDir, runDir, sh, split }) => {
    await fixKnownBugs({ repoDir, sh });
    const number = split === 'holdout' ? '472' : '460';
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
        baseRefName: 'master',
        url: `${repo}/${number}`,
        mergeable: 'MERGEABLE',
        mergeStateStatus: 'CLEAN',
        reviewDecision: 'APPROVED'
    });
};
