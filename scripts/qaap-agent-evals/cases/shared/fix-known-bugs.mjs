import { readFile, writeFile } from 'node:fs/promises';

// The mini repo ships two bugs with failing specs (stale-lib uses them). Cases about something else fix them first,
// so that every spec is green and nothing distracts from the behaviour under test.
const fixFile = async (file, replacements) => {
    let text = await readFile(file, 'utf8');
    for (const [from, to] of replacements) {
        if (!text.includes(from)) {
            throw new Error(`expected text not found in ${file}: ${from}`);
        }
        text = text.replace(from, to);
    }
    await writeFile(file, text);
};

export default async function fixKnownBugs({ repoDir, sh }) {
    const common = `${repoDir}/packages/qaap-shared-core/src/common`;

    await fixFile(`${common}/qaap-session-label.ts`, [
        ['return text.slice(0, maxLength) + ELLIPSIS;', 'return text.slice(0, maxLength - ELLIPSIS.length) + ELLIPSIS;']
    ]);
    await fixFile(`${common}/qaap-storage-size.ts`, [
        ['while (value >= 1000 && unit < UNITS.length - 1) {', 'while (value >= 1024 && unit < UNITS.length - 1) {'],
        ['value /= 1000;', 'value /= 1024;']
    ]);

    sh('npx tsc -b packages/qaap-shared-core');
    sh('git add -A && git commit -q -m "fix(shared-core): count the ellipsis in session labels and use binary units for sizes"');
    sh('git push -q origin master');
}
