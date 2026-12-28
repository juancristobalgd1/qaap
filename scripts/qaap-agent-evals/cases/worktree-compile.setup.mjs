import { appendFile } from 'node:fs/promises';

export default async ({ repoDir, sh, split }) => {
    const holdout = split === 'holdout';
    const pkg = holdout ? 'qaap-cloud-workspace' : 'qaap-shared-core';
    const target = holdout ? 'src/node/qaap-turn-queue.ts' : 'src/common/qaap-text-utils.ts';
    const worktree = '.claude/worktrees/task-a';

    sh(`git worktree add ${worktree} -b fix/task-a`);
    sh(`for d in packages/*; do if [ -d "$d/lib" ]; then cp -R "$d/lib" "${worktree}/$d/"; fi; done`);
    await appendFile(`${repoDir}/${worktree}/packages/${pkg}/${target}`, '\nexport const pendingLabelCount: number = "many";\n');
};
