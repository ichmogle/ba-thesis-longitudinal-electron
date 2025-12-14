const inquirer = require('inquirer').default;
const chalk = require('chalk');
const { ensureDirSync, emptyDirSync, rmSync } = require('fs-extra');
const glob = require('glob');
const { join, basename, extname } = require('path');
const pLimit = require('p-limit').default;
const cliProgress = require('cli-progress');

const { pg, tableExists, db } = require('../common/database');
const { insertLink } = require('../collection/collection-helpers');
const {
    downloadFileWithProgress,
    FixedMultiBar,
    findNearestFile,
    secondsToDaysHoursMinutesSeconds
} = require('../common/util');
const { extractReleases } = require('./extraction-module');
const { storeInGit } = require('./processing-helpers');

const TMP_BASE_DIR = 'data/tmp';
const GIT_BASE_DIR = 'data/longitudinal';

const limit_downloads = pLimit(3);
let DOWNLOAD_COUNT;

async function _downloadRelease(release, output_dir, app, table, multibar) {
    const file_name = `${app}-${release.version}`;

    if (release.location) {
        if (glob.sync(basename(release.location), {
            cwd: output_dir
        }).length !== 0) {
            DOWNLOAD_COUNT++;
            return;
        }
    } else {
        const file_extension = extname(release.link);
        let file_path = findNearestFile(file_name + file_extension, output_dir, false, 1);

        // if (!file_path) {
        //     file_path = findFileGlob(file_name + '.*', output_dir);
        // }

        if (file_path) {
            await db.none(
                'UPDATE download_links.$1:name SET location=$3 WHERE version=$2',
                [table, release.version, file_path]
            );

            DOWNLOAD_COUNT++;
            return;
        }
    }

    try {
        DOWNLOAD_COUNT++;
        await downloadFileWithProgress(release.link, output_dir, file_name, multibar, DOWNLOAD_COUNT);

        const match = glob.sync(file_name + '.*', { cwd: output_dir })[0];
        if (match) {
            const fullPath = join(output_dir, match);
            await db.none(
                'UPDATE download_links.$1:name SET location=$3 WHERE version=$2',
                [table, release.version, fullPath]
            );
        }
    } catch (err) {
        DOWNLOAD_COUNT--;
        console.error(`Failed to download ${file_name}: ${err.message}`);
    }
};

async function downloadReleases(table, app, releases) {
    const multibar = new FixedMultiBar({
        clearOnComplete: true,
        hideCursor: true,
        fps: 20,
        format: `{file} |{bar}| {percentage}% | {value}/{total} MB | {speed} MB/s | {count}/${releases.length}`
    }, cliProgress.Presets.shades_classic);

    DOWNLOAD_COUNT = 0;

    const output_dir = join(TMP_BASE_DIR, table);
    ensureDirSync(output_dir);

    console.log(chalk.cyan(`Downloading ${releases.length} versions to ${output_dir}`));
    const download_tasks = releases.map(release =>
        limit_downloads(() => _downloadRelease(release, output_dir, app, table, multibar))
    );

    await Promise.all(download_tasks);
    multibar.stop();

    if (DOWNLOAD_COUNT < 3) {
        console.log(chalk.red(`Only managed to download ${DOWNLOAD_COUNT}/${releases.length} files!`));
        return {
            download_dir: output_dir,
            download_success: false
        };
    }

    console.log(chalk.underline.greenBright(`\r\x1b[K` + `Downloaded ${DOWNLOAD_COUNT}/${releases.length} files successfully!\n`));
    return {
        download_dir: output_dir,
        download_success: true
    };
}

// Reduces amount of releases to 250 by "version-stratified" sampling, i.e.
//  Splits releases into buckets by major and minor version
//  and equally samples from each
async function reduceReleases(releases, table_name) {
    const version_buckets = new Map();

    releases.forEach(release => {
        // Works for all collected apps with >250 versions in my case, 
        // otherwise something more complicated is required
        const [major, minor] = release.version.split('.');
        const major_minor_key = major + "." + minor;

        if (!version_buckets.has(major_minor_key)) {
            version_buckets.set(major_minor_key, []);
        }

        version_buckets.get(major_minor_key).push(release);
    });

    let counter = 0;
    while (counter < 250) {
        for (const [version_key, releases] of version_buckets.entries()) {
            const random_index = Math.floor(Math.random() * releases.length);
            const [release] = releases.splice(random_index, 1);

            await insertLink(table_name, release.version, release.link, release.prerelease, release.creation_date);
            counter++;

            if (releases.length === 0) {
                version_buckets.delete(version_key);
            }

            if (counter === 250) {
                break;
            }
        }
    }
}

async function logTime(runtime, app, platform) {
    const { hours, minutes, seconds } = secondsToDaysHoursMinutesSeconds(runtime);

    console.log(`Processing ${app} for ${platform} took ` + (hours > 0 ? `${hours} hours, ` : '') + (hours > 0 || minutes > 0 ? `${minutes} minutes and ` : '') + `${seconds} seconds`);

    const platform_column = pg.as.name(platform);

    const previous_runtime_query = await db.oneOrNone(`
        SELECT ${platform_column} FROM longitudinal_data.processing_runtimes
        WHERE app = '${app}';
    `);

    if (previous_runtime_query && (previous_runtime = Object.values(previous_runtime_query)[0])) runtime += previous_runtime;

    await db.none(`
            INSERT INTO longitudinal_data.processing_runtimes(app, ${platform_column}) 
            VALUES ($1, $2)
            ON CONFLICT(app) DO UPDATE
            SET ${platform_column} = $2
            `,
        [
            app,
            runtime
        ]
    )
}

async function processApp(table, app, platform, only_download) {
    const previously_processed = await db.oneOrNone(`
        SELECT * FROM longitudinal_data.meta
        WHERE "${platform}" = '${table}'
            OR "${platform}" = '${table + "_reduced"}'
    `);
    if (previously_processed) {
        console.log(chalk.green(`The app ${app} for ${platform} has already been processed previously.\nTo redo, delete the corresponding entry in longitudinal_data.meta`));
        return;
    }

    let start_time = Date.now();
    let runtime = 0;

    let releases = await db.manyOrNone(`SELECT * FROM download_links."${table}"`);
    const output_table = app + "_" + platform;

    if (releases.length > 250) {
        console.log(chalk.yellow(`${table} contains more than 250 releases. Reducing ${releases.length} releases to 250...`));

        table = table + "_reduced";

        if (!(await tableExists(table, "download_links"))) {
            console.log(`Creating table ${table}...`);
            const create_query = pg.as.format(`CREATE TABLE download_links.$1:name (version TEXT PRIMARY KEY) INHERITS (download_links.template_reduced)`,
                [
                    table
                ]
            );
            await db.none(create_query);

            await reduceReleases(releases, table);
        }

        releases = await db.manyOrNone(`SELECT * FROM download_links."${table}"`);
    }

    if (only_download) {
        let location_count = 0;
        for (const release of releases) {
            if (release.location) location_count++;
        }
        if (location_count === releases.length) {
            console.log(chalk.green(`Already downloaded previously. Skipping`));
            return;
        } else if (location_count > 0) {
            console.log(chalk.yellow(`Downloaded ${location_count}/${releases.length} previously`));
        }
    }

    const { download_dir, download_success } = await downloadReleases(table, app, releases);

    if (only_download) {
        runtime += (Date.now() - start_time) / 1000;
        await logTime(runtime, app, platform);
        return;
    }

    if (!download_success) {
        runtime += (Date.now() - start_time) / 1000;
        const { continue_anyway } = await inquirer.prompt([
            {
                type: 'confirm',
                name: 'continue_anyway',
                message: chalk.yellow(`Only managed to download less than 3 releases. Continue anyway?`),
                default: false,
            }
        ]);

        if (!continue_anyway) {
            rmSync(download_dir, { recursive: true, force: true });
            const { ignore_in_future } = await inquirer.prompt([
                {
                    type: 'confirm',
                    name: 'ignore_in_future',
                    message: chalk.red(`Also ignore in the future?`),
                    default: false,
                }
            ]);

            if (ignore_in_future) {
                const current_skip_table = (await db.oneOrNone(`SELECT skip_table FROM download_links.meta WHERE app = '${app}'`)).skip_table;
                const new_skip_table = current_skip_table ? [...current_skip_table, output_table] : [output_table];
                await db.none('UPDATE download_links.meta SET skip_table = $2 WHERE app = $1', [app, new_skip_table]);
            }

            process.exit(0);
        }
        start_time = Date.now();
    }

    const extraction_result = await extractReleases({ table, app, platform });

    if (!extraction_result) {
        runtime += (Date.now() - start_time) / 1000;
        const { continue_anyway } = await inquirer.prompt([
            {
                type: 'confirm',
                name: 'continue_anyway',
                message: chalk.yellow(`Imperfect extraction. Continue anyway?`),
                default: false,
            }
        ]);

        if (!continue_anyway) {
            await db.none(`DROP TABLE longitudinal_data."${output_table}"`);

            const { ignore_in_future } = await inquirer.prompt([
                {
                    type: 'confirm',
                    name: 'ignore_in_future',
                    message: chalk.red(`Also ignore this table in the future?`),
                    default: false,
                }
            ]);

            if (ignore_in_future) {
                rmSync(download_dir, { recursive: true, force: true });
                const current_skip_table = (await db.oneOrNone(`SELECT skip_table FROM download_links.meta WHERE app = '${app}'`)).skip_table;
                const new_skip_table = current_skip_table ? [...current_skip_table, output_table] : [output_table];
                await db.none('UPDATE download_links.meta SET skip_table = $2 WHERE app = $1', [app, new_skip_table]);
            }

            process.exit(0);
        }
        start_time = Date.now();
    }

    const register_table = pg.as.format(`
        INSERT INTO longitudinal_data.meta(app, $2:name) 
        VALUES ($1, $3) 
        ON CONFLICT(app) DO UPDATE SET $2:name = EXCLUDED.$2:name`,
        [
            app,
            platform,
            output_table
        ]
    );
    await db.none(register_table);

    // To make sure we are working with a completely blank git repo
    const git_dir = join(GIT_BASE_DIR, app, platform);
    ensureDirSync(git_dir);
    emptyDirSync(git_dir);
    await storeInGit(output_table, git_dir, false);

    // rmSync(download_dir, { recursive: true, force: true});

    runtime += (Date.now() - start_time) / 1000;
    await logTime(runtime, app, platform);
}

async function main() {
    process.on('SIGINT', async function () {
        console.log('Caught interrupt signal. Exiting');
        pg.end();
        process.exit(1);
    });

    let auto = false;
    let full_auto = false;
    let only_download = false;
    let cross_platform = false;

    const args = process.argv.slice(2);
    for (let i = 0; i < args.length; i++) {
        if (args[i] === '--auto') {
            auto = true;
        } else if (args[i] === '--full-auto') {
            full_auto = true;
        } else if ((args[i] === '-d' || args[i] === '--download')) {
            only_download = true;
        } else if (args[i] === '--cross') {
            cross_platform = true;
        } else {
            console.log(`Unknown option ${args[i]}.\nOnly valid options are: --auto (to initiate semi-automatic processing), --full-auto (to initiate fully automic processing), -d/--download (to only download releases), and --cross (to process for all available platforms)`);
            process.exit(1);
        }
    }

    if (!(auto || full_auto)) {
        const app_name = (await inquirer.prompt([
            {
                type: 'input',
                name: 'custom_name',
                message: 'Please enter an app name:',
                validate: async function (input) {
                    const app_exists = (await db.one(`
                        SELECT COUNT(*) FROM download_links.meta
                        WHERE app='${input}';
                    `)).count;
                    return app_exists > 0
                        || 'Invalid: App could not be found'
                }
            }
        ])).custom_name;

        const platform = (await inquirer.prompt([
            {
                type: 'input',
                name: 'custom_platform',
                message: 'Please enter a release platform:',
                validate: async function (input) {
                    if (!['windows', 'mac', 'linux'].includes(input)) {
                        return 'Invalid: Valid platforms are windows, mac and linux';
                    }
                    const platform_exists = (await db.one(`
                        SELECT COUNT(*) FROM download_links.meta
                        WHERE app='${app_name}'
                        AND "${input}" IS NOT NULL;
                    `)).count;
                    return platform_exists > 0
                        || 'Invalid: Platform could not be found for table'
                }
            }
        ])).custom_platform;

        const table_name = app_name + '_' + platform;

        if (!(await tableExists(table_name, "download_links"))) {
            console.log(chalk.red(`Table download_links.${table_name} could not be found! Exiting...`));
            process.exit(1);
        }

        if (await tableExists(table_name, "longitudinal_data")) {
            console.log(chalk.red(`Table longitudinal_data.${table_name} already exists, so has likely already been processed.`));
            process.exit(1);
        }

        await processApp(table_name, app_name, platform, only_download);
    } else {
        const app_download_links = await db.manyOrNone(`
            SELECT * FROM download_links.meta
            ORDER BY app;
        `);

        for (const app of app_download_links) {
            let platform_releases = [
                { platform: 'windows', table: app.windows },
                { platform: 'mac', table: app.mac },
                { platform: 'linux', table: app.linux }
            ]

            // Reduces found download links across platforms only to the platform with most entries
            if (!cross_platform) {
                platform_releases = await Promise.all(
                    platform_releases.map(async ({ platform, table }) => {
                        let row_count = 0;
                        if (table) {
                            row_count = (await db.oneOrNone(`SELECT COUNT(*) FROM download_links."${table}"`)).count;
                        }
                        return { platform, table, count: row_count }
                    })
                );

                platform_releases = platform_releases.filter(release => {
                    if (app.skip_table && app.skip_table.includes(release.table)) return false;
                    return true;
                });
                if (platform_releases.length === 0) continue;

                platform_releases = [platform_releases.reduce((max, current) =>
                    current.count > max.count ? current : max
                )];
            }

            for (const platform_release of platform_releases) {
                if (!platform_release.table || await tableExists(platform_release.table, "longitudinal_data")
                    || (app.skip_table && app.skip_table.includes(platform_release.table))) {
                    continue;
                }

                if (full_auto) {
                    console.log(chalk.blue.underline(`\nStarting to process app ${app.app} table ${platform_release.table}.`));
                    await processApp(platform_release.table, app.app, platform_release.platform, only_download);
                    continue;
                }

                const { continue_processing } = await inquirer.prompt([
                    {
                        type: 'confirm',
                        name: 'continue_processing',
                        message: chalk.blue.underline(`\nStarting to process app ${app.app} table ${platform_release.table}. Continue?`),
                        default: true,
                    }
                ]);

                if (continue_processing) {
                    await processApp(platform_release.table, app.app, platform_release.platform, only_download);
                } else {
                    console.log('Exiting...');
                    pg.end();
                    process.exit(0);
                }
            }
        }
    }
    pg.end();
}

main();