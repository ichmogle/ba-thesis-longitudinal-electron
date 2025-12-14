const { GithubStats } = require('github-release-stats');

const { db } = require('../common/database');
const { parseGitHubUrl } = require('../collection/collection-helpers');

require('dotenv').config();
const GITHUB_AUTH_TOKEN = process.env.GITHUB_AUTH_TOKEN;

async function main() {
    const apps = await db.manyOrNone(`
        SELECT app, repository 
        FROM metadata
        WHERE repository IS NOT null AND total_downloads IS null
        ORDER BY app ASC;
    `);

    for (const app of apps) {
        const { repo, owner } = parseGitHubUrl(app.repository);
        if (!(repo && owner)) continue;

        const github_stats = new GithubStats(owner, repo, GITHUB_AUTH_TOKEN);

        const total_dls = await github_stats.getTotalDownloads();
        console.log(`${app.app} has ${total_dls} total downloads!`);

        await db.none(`
            UPDATE metadata
            SET total_downloads=${total_dls}
            WHERE app='${app.app}';
        `);
    }
}

main();