const fs = require('fs-extra');
const path = require('path');
const chalk = require('chalk');
const { Worker, isMainThread, parentPort, workerData } = require('worker_threads');
// const os = require('os');
const simpleGit = require('simple-git').default;

const { dependencyAnalysis } = require('./dependency-analysis');
const { electronegativityScan } = require('./en-scan');
const { cveScan } = require('./cve-scan');
const {
    pg,
    db,
} = require('../common/database');
const {
    sortReleasesWithinSameDate
} = require('../processing/processing-helpers');
const { findFileGlob } = require('../common/util');
const { detect } = require('./bundle_detection/applyFingerPrints');
const { findFirstPartyNodeModules } = require('../analysis/analysis-helpers');

// REDUCE THIS IF THE MAIN PROCESS GETS KILLED BY THE OS
// const numCPUs = os.cpus().length / 2;
const numCPUs = 8;

require('events').defaultMaxListeners = 100;

const TMP_DIR = "data/tmp/worktrees"


async function gitDiff(git, dir, first_party_modules) {
    const includes = first_party_modules.map(module_path =>
        `:(glob)${path.relative(dir, module_path)}/**`
    );

    let diff_summary;
    try {
        diff_summary = JSON.stringify(await git.diffSummary([
            "HEAD~1",
            ":(glob)**/*.js", ":(glob)**/*.ts",
            ":(exclude)node_modules/**",
            ...includes
        ]));
    } catch (error) {
        // The only way this error can occur is if a commit has no parent, i.e. is the an initial commit
        if (error.message.includes("ambiguous argument 'HEAD~1'")) {
            // 4b825dc642cb6eb9a060e54bf8d69288fbee4904 is the git hash of an empty tree (git hash-object -t tree /dev/null)
            diff_summary = JSON.stringify(await git.diffSummary([
                "4b825dc642cb6eb9a060e54bf8d69288fbee4904",
                ":(glob)**/*.js", ":(glob)**/*.ts",
                ":(exclude)node_modules/**",
                ...includes
            ]));
        } else {
            throw error;
        }
    }
    return diff_summary;
}

async function getNextVersion(git, current_version, chronologically_next) {
    const current_git_hash = (await git.revparse([current_version])).trim();
    const all_children = (await git.raw(['rev-list', '--children', '--all'])).split('\n');

    const matching_child = all_children.find(child_line => child_line.startsWith(current_git_hash));

    if (!matching_child) {
        throw new Error(`Found no child for commit ${current_git_hash}`);
    }

    if ((parts = matching_child.trim().split(' ')).length > 1) {
        // This also works, if there are multiple children:
        //  Because of the way we commit releases, the first child commit (parts[1]) 
        //  will always be chronologically younger commit
        return (await git.raw(["describe", "--tags", parts[1]])).trim();
    } else {
        // This is only the next version by creation_date, which might not be 
        //  the actual next version when branching is involved
        return chronologically_next;
    }
};

/**
 * Main analysis function that can be called from other modules
 * @param {Object} options - Configuration options
 * @param {string} options.table - Table name
 * @param {string} options.app - App name
 * @param {string} options.platform - Platform name
 * @param {Boolean} options.force - Whether to allow intolerable electronegativity errors
 * @returns {Promise<boolean>} - Results of the analysis process
 */
async function analyzeReleases(options) {
    const { table, app, platform, force } = options;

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

        const worker_count = Math.min(numCPUs, releases.length);
        console.log(chalk.underline.blue(`Analyzing ${releases.length} versions using ${worker_count} workers`));

        const git = simpleGit(location);
        const worktree_base_path = path.resolve(TMP_DIR, app, platform);
        if (fs.existsSync(worktree_base_path)) {
            fs.rmSync(worktree_base_path, { recursive: true, force: true });
            await git.raw(['worktree', 'prune']);
            for (let i = 0; i < worker_count; i++) {
                // TODO: use git branch -l to find worker branches instead
                try {
                    await git.raw(['branch', '-d', `worker-${i}`])
                } catch { /* */ }
            }
        }
        fs.ensureDirSync(worktree_base_path);

        // Round-robin assignment of releases to workers
        const releases_chunks = Array(worker_count).fill().map(() => []);
        for (let i = 0; i < releases.length; i++) {
            let release = releases[i];

            if (!release.predecessor) {
                release.predecessor = null;
                try {
                    const predecessor_hash = (await git.revparse([`${release.version}~1`])).trim();
                    release.predecessor = (await git.raw(['describe', '--tags', predecessor_hash])).trim();
                } catch { /* */ }
            }
            if (!release.successor) {
                let chronologically_next = null;
                if (i < releases.length - 1) chronologically_next = releases[i + 1].version;
                release.successor = await getNextVersion(git, release.version, chronologically_next);
            }

            releases_chunks[i % worker_count].push(release);
        }

        // Create a promise for each worker
        const worker_promises = releases_chunks.map(async (chunk, index) => {
            const worktree_path = path.resolve(worktree_base_path, `worker-${index}`);
            await git.raw(['worktree', 'add', worktree_path, '-f']);

            return new Promise((resolve, reject) => {
                const worker = new Worker(__filename, {
                    workerData: {
                        releases: chunk,
                        path: worktree_path,
                        table_name: table,
                        force: force,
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
        console.log(chalk.underline.blue('All versions scanned!'));

        fs.rmSync(TMP_DIR, { recursive: true, force: true });
        await git.raw(['worktree', 'prune']);
        for (let i = 0; i < worker_count; i++) {
            await git.raw(['branch', '-D', `worker-${i}`])
        }

        const combinedResults = results.flat();
        let successes = 0;
        for (const result of combinedResults) {
            if (result.success) {
                console.log(result.message);
                successes += 1;
            } else {
                console.log(result.message);
            }
        }

        if (successes == combinedResults.length) {
            console.log(chalk.underline.green(`Analyzed ${successes}/${combinedResults.length} versions successfully in total`));
            return true;
        } else if (successes !== 0) {
            console.log(chalk.underline.yellow(`Analyzed ${successes}/${combinedResults.length} versions of ${table} successfully in total`));
        } else {
            console.log(chalk.underline.red(`Analyzed ${successes}/${combinedResults.length} versions of ${table} successfully in total`));
        }
    } catch (err) {
        console.error('Error in analysis process:', err);
        throw err;
    }
    return false;
}

// Worker thread code
if (!isMainThread) {
    async function processReleases(releases, path, table, force, worker_id) {
        const results = [];
        const worker_git = simpleGit(path);

        // We actually shuffle the releases again for performance reasons, 
        //  so we analyze a mix of lighter and heavier releases simultaneosly
        releases = releases.map(release => ({ release, sort: Math.random() }))
            .sort((a, b) => a.sort - b.sort)
            .map(({ release }) => release);

        for (const release of releases) {
            try {
                const result = await analyzeRelease(release, path, worker_git, table, force, worker_id);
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

    async function analyzeRelease(release, dir, git, table, force, worker_id) {
        console.log(`${worker_id}: Trying to analyze ${release.version}…`);

        let messages = [];
        let success = true;

        let en_result = release.en_result;
        let npm_advisories = release.npm_advisories;
        let dependencies = release.dependencies;
        let audit_report = release.audit_report;
        let git_diff = release.git_diff;
        let cves = release.cves;
        let bundled_code = release.bundled_code;
        if (en_result && npm_advisories && dependencies && audit_report && git_diff && cves && bundled_code) return {
            success: true,
            message: `Already scanned version ${release.version} successfully previously`
        };

        try {
            await git.reset("hard");
            await git.clean("f", "d");
            await git.checkout(release.version, ['--force']);

            const first_party_modules = findFirstPartyNodeModules(dir, table.split('_')[0])

            if (!git_diff) {
                try {
                    git_diff = await gitDiff(git, dir, first_party_modules);
                    if (git_diff) {
                        messages.push(chalk.green(`Successfully produced git diff for ${release.version}`));
                        release.git_diff = git_diff;
                    }
                } catch (error) {
                    success = false;
                    messages.push(chalk.red(`Failed to git diff: ${error.message.substring(0, 1000)}`));
                }
            }

            if (!bundled_code) {
                try {
                    const js_files = findFileGlob('*.js', dir, 'node_modules', true);

                    for (const module of first_party_modules) {
                        js_files.concat(findFileGlob('*.js', module, '', true));
                    }

                    bundled_code = detect(js_files);
                    bundled_code = Object.keys(bundled_code).length > 0 ? bundled_code : null;
                    if (bundled_code) {
                        messages.push(chalk.green(`Successfully scanned ${release.version} for bundled code`));
                        release.bundled_code = bundled_code;
                    }
                } catch (error) {
                    success = false;
                    messages.push(chalk.red(`Failed to scan for bundled code: ${error.message.substring(0, 1000)}`));
                }
            }

            if (!(npm_advisories && dependencies && audit_report)) {
                try {
                    [npm_advisories, dependencies, audit_report] = await dependencyAnalysis(release, dir, table, first_party_modules);
                    if (npm_advisories && dependencies) {
                        messages.push(chalk.green(`Successfully audited ${release.version}`));
                        release.npm_advisories = npm_advisories;
                        release.dependencies = dependencies;
                    }
                } catch (error) {
                    console.error(error)
                    success = false;
                    messages.push(chalk.red(`Failed to audit: ${error.message.substring(0, 1000)}`));
                }

                // dependencyAnalysis changes and adds some files
                await git.reset("hard");
                await git.clean("f", "d");
            }

            if (!en_result || !cves) {
                let cve_info;
                try {
                    let en_errors;
                    [en_result, cve_info, en_errors] = await electronegativityScan(dir, release, first_party_modules);

                    if (en_result) release.en_result = { ...release.en_result, ...en_result };

                    if (release.en_result['noCSP'] != null) {
                        delete release.en_result['insecureCSP'];
                        delete release.en_result['CSPSeverity'];
                        delete release.en_result['_CSPSeverityValue'];
                    }

                    if (en_errors.length > 0) {
                        for (const en_error of en_errors) {
                            if (en_error.tolerable) {
                                messages.push(chalk.yellow(`Tolerable electronegativity error: ${en_error.message}`));
                            } else {
                                if (!force) {
                                    success = false;
                                    en_result = null;
                                }
                                messages.push(chalk.red(`Electronegativity error: ${`${en_error.file} - ${en_error.message}`}`));
                            }
                        }
                    } else {
                        messages.push(chalk.green(`Successfully scanned ${release.version} with Electronegativity`));
                    }
                } catch (error) {
                    console.log(error);
                    success = false;
                    messages.push(chalk.red(`Failed to scan with electronegativity: ${error.message}`));
                }

                try {
                    cves = await cveScan(release, cve_info, table);
                    if (cves) {
                        release.cves = { ...release.cves, ...cves }
                        messages.push(chalk.green(`Successfully scanned ${release.version} for CVEs`));
                    }
                } catch (error) {
                    success = false;
                    messages.push(chalk.red(`Failed to scan for CVEs: ${error.message.substring(0, 1000)}`));
                }
            }

            const insert_results_query = `
                UPDATE longitudinal_data.${pg.as.name(table)} 
                SET 
                    git_diff = $2::jsonb,
                    bundled_code = $3::jsonb,
                    npm_advisories = $4::jsonb, 
                    dependencies = $5::jsonb,
                    audit_report = $6::jsonb,
                    en_result = $7::jsonb,
                    cves = $8::jsonb,
                    predecessor = $9,
                    successor = $10
                WHERE version = $1
            `;
            await db.none(insert_results_query, [
                release.version,
                git_diff,
                bundled_code,
                npm_advisories,
                dependencies,
                audit_report,
                release.en_result,
                release.cves,
                release.predecessor,
                release.successor
            ]);

        } catch (error) {
            console.log(error);
            success = false
            messages = messages.push(chalk.red(`Unexpected error while scanning ${release.version}: ${error.message.substring(0, 1000)}`));
        }

        return {
            success: success,
            message: messages.length > 0 ? messages.join('\n') : "No messages"
        };
    }

    // Start processing the chunk assigned to this worker
    processReleases(workerData.releases, workerData.path, workerData.table_name, workerData.force, workerData.worker_id)
        .then(results => {
            parentPort.postMessage(results);
            pg.end();
        })
        .catch(err => {
            console.error(`Error in worker ${workerData.worker_id}:`, err);
            process.exit(1);
        });
}

module.exports = {
    analyzeReleases
};
