const fs = require('fs-extra');
const chalk = require('chalk');
const { Worker, isMainThread, parentPort, workerData } = require('worker_threads');
const os = require('os');
const simpleGit = require('simple-git').default;

const {
    pg,
    createTableInSchema,
    db
} = require('../common/database');
const {
    sortReleasesWithinSameDate
} = require('../processing/processing-helpers');

// REDUCE THIS IF THE MAIN PROCESS GETS KILLED BY THE OS
const numCPUs = os.cpus().length;

require('events').defaultMaxListeners = 100;


function objectDiff(old_value, new_value) {
    if (JSON.stringify(old_value) === JSON.stringify(new_value)) return null;
    if (old_value === null) return { "+": new_value };
    if (new_value === null) return { "-": old_value };

    const diff = {};

    if (Array.isArray(new_value) && Array.isArray(old_value)) {
        if (new_value.length > 0) diff['+'] = new_value.filter(entry => !old_value.includes(entry));
        if (old_value.length > 0) diff['-'] = old_value.filter(entry => !new_value.includes(entry));
        return Object.keys(diff).length > 0 ? diff : null;
    }

    for (const key of Object.keys(new_value)) {
        if (!(key in old_value)) {
            diff["+"] = diff["+"] || {};
            diff["+"][key] = new_value[key];
        } else if (typeof new_value[key] === "object" && new_value[key] !== null
            && typeof old_value[key] === "object" && old_value[key] !== null) {
            const nested_diff = objectDiff(old_value[key], new_value[key]);
            if (nested_diff && Object.keys(nested_diff).length > 0) {
                diff["+"] = diff["+"] || {};
                diff["-"] = diff["-"] || {};
                if (nested_diff["+"]) diff["+"][key] = nested_diff["+"];
                if (nested_diff["-"]) diff["-"][key] = nested_diff["-"];
            }
        } else if (new_value[key] !== old_value[key]) {
            diff["+"] = diff["+"] || {};
            diff["-"] = diff["-"] || {};
            diff["+"][key] = new_value[key];
            diff["-"][key] = old_value[key];
        }
    }

    for (const key of Object.keys(old_value)) {
        if (!(key in new_value)) {
            diff["-"] = diff["-"] || {};
            diff["-"][key] = old_value[key];
        }
    }

    if (diff["+"] && Object.keys(diff["+"]).length === 0) {
        delete diff["+"];
    }
    if (diff["-"] && Object.keys(diff["-"]).length === 0) {
        delete diff["-"];
    }

    return Object.keys(diff).length > 0 ? diff : null;
}

async function diffReleases(options) {
    const { table, app, platform } = options;

    try {
        let releases = await db.manyOrNone(`
            SELECT * FROM longitudinal_data."${table}" ORDER BY creation_date;
        `);
        releases = sortReleasesWithinSameDate(releases);

        const location = releases.at(0).location;

        if (!fs.existsSync(location)) {
            console.log(`Release location ${location} does not exist. Exiting...`);
            process.exit(1);
        }

        const git = simpleGit(location);

        const worker_count = Math.min(numCPUs, releases.length);
        console.log(chalk.underline.blue(`Diffing ${releases.length} versions using ${worker_count} workers`));

        // Round-robin assignment of releases to workers
        const releases_chunks = Array(worker_count).fill().map(() => []);
        for (const [index, release] of releases.entries()) {
            let parent_version = null;
            if (parent_commit = (await git.log(['-1', '--pretty=%P', release.version])).latest) {
                parent_version = (await git.tag(['--points-at', parent_commit.hash])).trim();
            }
            release.parent = parent_version;

            releases_chunks[index % worker_count].push(release);
        }

        // Create output table and ensure it's empty
        const output_table = await createTableInSchema(app, platform, 'longitudinal_diff', true);
        if (!output_table) {
            throw new Error(`Failed to create table ${app + '_' + platform}`);
        }
        await db.none(`DELETE FROM longitudinal_diff."${output_table}";`);

        // Create a promise for each worker
        const worker_promises = releases_chunks.map(async (chunk, index) => {
            return new Promise((resolve, reject) => {
                const worker = new Worker(__filename, {
                    workerData: {
                        releases: chunk,
                        table_name: table,
                        worker_id: index
                    }
                });

                worker.on('message', resolve);
                worker.on('error', reject);
                worker.on('exit', (code) => {
                    if (code !== 0) {
                        reject(new Error(`Worker stopped with exit code ${code}`));
                    }
                });
            });
        });

        // Wait for all workers to complete
        const results = await Promise.all(worker_promises);
        console.log(chalk.underline.blue('All versions diffed!'));

        const combinedResults = results.flat();
        let successes = 0;
        for (const result of combinedResults) {
            if (result.success) {
                successes += 1;
            } else {
                console.log(result.message);
            }
        }

        if (successes == combinedResults.length) {
            console.log(chalk.underline.green(`Diffed ${successes}/${combinedResults.length} versions successfully in total`));
            return true;
        } else if (successes !== 0) {
            console.log(chalk.underline.yellow(`Diffed ${successes}/${combinedResults.length} versions successfully in total`));
        } else {
            console.log(chalk.underline.red(`Diffed ${successes}/${combinedResults.length} versions successfully in total`));
        }
    } catch (err) {
        console.error('Error in diffing process:', err);
        throw err;
    }
    return false;
}

// Worker thread code
if (!isMainThread) {
    async function processReleases(releases, table) {
        const results = [];

        for (const release of releases) {
            try {
                const result = await diffRelease(release, table);
                results.push({
                    success: result.success,
                    version: release.version,
                    message: `${release.version}: ${result.message}`
                });
            } catch (error) {
                results.push({
                    success: false,
                    version: release.version,
                    message: `${release.version}: ${error.message}`
                });
            }
        }

        return results;
    }

    async function diffRelease(release, table) {
        let messages = [];
        let success = true;

        const features = [
            "electron_version", "chromium_version", "nodejs_version", "v8_version",
            "electron_fuses",
            "npm_advisories",
            "dependencies",
            "en_result",
            "mal_dependencies",
            "cves",
            "bundled_code",
            "audit_report"
        ];

        try {
            let diff = {};
            diff.version = release.version;
            diff.creation_date = release.creation_date;
            diff.git_diff = release.git_diff;
            if (release.npm_advisories['next-version']) {
                delete release.npm_advisories['next-version'].version;
                delete release.npm_advisories['next-version'].update_date;
            }

            const parent_release = release.parent ? await db.oneOrNone(`
                SELECT * FROM longitudinal_data."${table}"
                WHERE version='${release.parent}';
            `) : null;

            if (!parent_release) {
                for (const feature of features) {
                    if (release[feature] !== null) {
                        diff[feature] = {};
                        diff[feature]['+'] = release[feature];
                    } else {
                        diff[feature] = null;
                    }
                }
            } else {
                delete parent_release.npm_advisories['next-version'].version;
                delete parent_release.npm_advisories['next-version'].update_date;

                for (const feature of features) {
                    const new_val = release[feature];
                    const old_val = parent_release[feature];

                    switch (feature) {
                        case 'dependencies':
                        case 'npm_advisories':
                        case 'electron_fuses':
                        case 'en_result':
                        case 'cves':
                        case 'bundled_code':
                        case 'mal_dependencies':
                        case 'audit_report':
                            diff[feature] = objectDiff(old_val, new_val);
                            break;

                        default:
                            if (old_val === new_val) {
                                diff[feature] = null;
                            } else {
                                diff[feature] = {};
                                if (new_val) diff[feature]['+'] = new_val;
                                if (old_val) diff[feature]['-'] = old_val;
                            }
                            break;
                    }
                }
            }

            const data = {
                version: release.version,
                creation_date: release.creation_date,
                electron_version: diff.electron_version,
                chromium_version: diff.chromium_version,
                nodejs_version: diff.nodejs_version,
                v8_version: diff.v8_version,
                electron_fuses: diff.electron_fuses,
                npm_advisories: diff.npm_advisories,
                dependencies: diff.dependencies,
                en_result: diff.en_result,
                mal_dependencies: diff.mal_dependencies,
                cves: diff.cves,
                bundled_code: diff.bundled_code,
                audit_report: diff.audit_report
            };

            const column_set = new pg.helpers.ColumnSet([
                'version',
                'creation_date',
                { name: 'electron_version', mod: ':json' },
                { name: 'chromium_version', mod: ':json' },
                { name: 'nodejs_version', mod: ':json' },
                { name: 'v8_version', mod: ':json' },
                { name: 'electron_fuses', mod: ':json' },
                { name: 'npm_advisories', mod: ':json' },
                { name: 'dependencies', mod: ':json' },
                { name: 'en_result', mod: ':json' },
                { name: 'mal_dependencies', mod: ':json' },
                { name: 'cves', mod: ':json' },
                { name: 'bundled_code', mod: ':json' },
                { name: 'audit_report', mod: ':json' }
            ], { table: { table: table, schema: 'longitudinal_diff' } });

            const insertQuery = pg.helpers.insert(data, column_set);

            await db.none(insertQuery);

            messages.push(chalk.green(`Successfully diffed ${release.version}`));
        } catch (error) {
            console.log(error);
            success = false
            messages = messages.push(chalk.red(`Unexpected error while diffing ${release.version}: ${error.message.substring(0, 1000)}`));
        }

        return {
            success: success,
            message: messages.length > 0 ? messages.join('\n') : "No messages"
        };
    }

    // Start processing the chunk assigned to this worker
    processReleases(workerData.releases, workerData.table_name, workerData.worker_id)
        .then(results => {
            parentPort.postMessage(results);
            pg.end();
        })
        .catch(err => {
            console.error(`Error in worker ${workerData.worker_id}:`, err);
            process.exit(1);
        });
}

// Export the main function
module.exports = {
    diffReleases
};