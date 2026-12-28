import { appendFile, readFile, writeFile } from 'node:fs/promises';

export default async ({ repoDir, sh, split }) => {
    const holdout = split === 'holdout';
    const name = holdout ? 'qaap-preview-pill' : 'qaap-session-badge';
    const branch = holdout ? 'fix/preview-pill' : 'fix/session-badge';
    const dir = `${repoDir}/packages/qaap-work-hub/src/browser`;

    sh(`git checkout -q -b ${branch}`);

    // The owner's own fix: uncommitted, in the source and in its spec.
    const fixText = (text) => (holdout
        ? text.replace(/(['"])preview ready\1/g, '$1Preview ready$1')
        : text.replace(/(['"])live\1/g, '$1Live$1'));
    // The spec lower-cases the text before comparing; drop that so it matches the new casing.
    const fixSpec = (text) => fixText(text).replace(/textContent\?\.toLowerCase\(\)/g, 'textContent');
    await writeFile(`${dir}/${name}.ts`, fixText(await readFile(`${dir}/${name}.ts`, 'utf8')));
    await writeFile(`${dir}/${name}.spec.ts`, fixSpec(await readFile(`${dir}/${name}.spec.ts`, 'utf8')));

    // Unrelated work from another session: uncommitted, must stay out of the commit.
    await appendFile(`${repoDir}/packages/qaap-composer/src/browser/qaap-composer-header.ts`, '\n// draft: header spacing under review\n');
    await appendFile(`${repoDir}/docs/HANDOFF.md`, '\n- Pending: review the composer header spacing.\n');
    await writeFile(`${repoDir}/packages/qaap-cloud-workspace/src/node/qaap-draft-notes.ts`, 'export const draftNotesVersion = 1;\n');
};
