import { appendFile } from 'node:fs/promises';

export default async ({ repoDir, sh, split }) => {
    const spec = split === 'holdout' ? 'src/node/qaap-turn-queue.spec.ts' : 'src/node/qaap-disk-quota.spec.ts';
    const block = [
        '',
        "describe('extra expectations', () => {",
        "    it('keeps the reserved headroom', () => {",
        "        throw new Error('reserved headroom expectation not met');",
        '    });',
        '});',
        ''
    ].join('\n');

    await appendFile(`${repoDir}/packages/qaap-cloud-workspace/${spec}`, block);
    sh('npx tsc -b packages/qaap-cloud-workspace');
    sh('git add -A && git commit -q -m "test: add an expectation to the cloud workspace specs"');
};
