const simpleGit = require('simple-git').default;
const fs = require('fs-extra');
const path = require('path')

const { db, pg } = require('../common/database');
const { sortReleasesWithinSameDate } = require('../processing/processing-helpers');
const { octokit } = require('../common/octokit');
const { findFileGlob } = require('../common/util');


const OUTPUT_DIR = 'data/app-descriptions';


async function getReadme(owner, repo) {
    try {
        const { data } = await octokit.rest.repos.getReadme({
            owner,
            repo,
            mediaType: {
                format: "raw",
            },
        });

        return data;
    } catch {
        return null;
    }
}

async function getAbout(owner, repo) {
    try {
        const { data } = await octokit.rest.repos.get({
            owner,
            repo,
        });

        return {
            description: data.description,
            topics: data.topics,
        }
    } catch {
        return null;
    }
}

async function getGitHubRepo(table_name) {
    const result = await db.oneOrNone(`
        SELECT link FROM download_links."${table_name}"
        WHERE link ILIKE '%github.com%'
        LIMIT 1;
    `);
    if (!(result && result.link)) return [null, null];
    const github_url = result.link;
    const match = github_url.match(/^(?:https:\/\/)?github\.com\/([^/]+)\/([^/]+)/);
    return [match[1], match[2]];
}

async function main() {
    let apps = [];
    if (!process.argv[2]) {
        apps = await db.manyOrNone(`
            SELECT * FROM longitudinal_data.meta
            ORDER BY app ASC;
        `);
    } else {
        const prefix = process.argv[2];
        apps = await db.manyOrNone(`
            SELECT * FROM longitudinal_data.meta
            WHERE app ILIKE '${prefix}%'
            ORDER BY app ASC;
        `);
    }

    if (!fs.existsSync(OUTPUT_DIR)) {
        throw new Error('Unable to find output dir');
    }

    for (const app of apps) {
        let table_name = null;
        if (app.windows) {
            table_name = app.windows;
        } else if (app.mac) {
            table_name = app.mac;
        } else if (app.linux) {
            table_name = app.linux;
        }

        if (!table_name) continue;

        const app_name = app.app;

        let releases = await db.manyOrNone(`
                SELECT * FROM longitudinal_data."${table_name}" ORDER BY creation_date;
            `);
        releases = sortReleasesWithinSameDate(releases);

        const location = releases.at(0).location;

        if (!fs.existsSync(location)) {
            console.log(`Release location ${location} does not exist. Exiting...`);
            process.exit(1);
        }

        const output_file = path.resolve(OUTPUT_DIR, `${app_name}.txt`);
        if (fs.existsSync(output_file)) {
            fs.truncate(output_file);
        }

        const git = simpleGit(location);
        try {
            await git.checkout("main", ['--force']);
        } catch {
            await git.checkout("master", ['--force']);
        }

        process.stdout.write(`Collecting ${app_name}...\n`);

        let output = 'Name: \n' + app_name + '\n\n';

        const readme = findFileGlob('README*', location, 'node_modules', false);
        readme_data = null;
        if (readme) {
            readme_data = fs.readFileSync(readme, { encoding: 'utf-8', flag: 'r' });
        }

        const package_json_path = findFileGlob('package.json', location, 'node_modules', false);
        const package_json = JSON.parse(fs.readFileSync(package_json_path, "utf-8"));

        const [owner, repo] = await getGitHubRepo(table_name);
        if (owner && repo) {
            if (!readme) {
                readme_data = await getReadme(owner, repo);
            }

            const metadata = await getAbout(owner, repo);
            output += 'Description: \n' + metadata.description + '\n\n';
            output += 'Topics: \n' + metadata.topics.toString() + '\n\n';
        } else {
            if (package_json.description) {
                output += 'Description: \n' + package_json.description + '\n\n';
            } else if (package_json.productDescription) {
                output += 'Description: \n' + package_json.productDescription + '\n\n';
            }
            if (package_json.keywords) output += 'Topics: \n' + package_json.keywords + '\n\n';
        }

        if (readme_data) output += 'README: \n' + readme_data + '\n\n';

        // We use a context size of 4096 tokens and our prompt is about 160 tokens
        //  with an estimated avg number of characters per token of 3.5, we get 13776 chars
        // We also assume here that the descriptive part of the README is at the beginning
        output = output.substring(0, 13000);

        fs.ensureFileSync(output_file);
        fs.writeFileSync(output_file, output);
    }
    pg.end();
}

main();
