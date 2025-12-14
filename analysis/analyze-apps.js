const inquirer = require('inquirer').default;
const chalk = require('chalk');

const { pg, tableExists, db } = require('../common/database');
const { analyzeReleases } = require('./analysis-module')
const { diffReleases } = require('./diff-module');
const { secondsToDaysHoursMinutesSeconds } = require('../common/util');


async function logTime(runtime, app, platform) {
    const { hours, minutes, seconds } = secondsToDaysHoursMinutesSeconds(runtime);

    console.log(`Analyzing ${app} for ${platform} took ` + (hours > 0 ? `${hours} hours, ` : '') + (hours > 0 || minutes > 0 ? `${minutes} minutes and ` : '') + `${seconds} seconds`);

    const platform_column = pg.as.name(platform);

    const previous_runtime_query = await db.oneOrNone(`
        SELECT ${platform_column} FROM longitudinal_diff.analysis_runtimes
        WHERE app = '${app}';
    `);

    if (previous_runtime_query && (previous_runtime = Object.values(previous_runtime_query)[0])) runtime += previous_runtime;

    await db.none(`
            INSERT INTO longitudinal_diff.analysis_runtimes(app, ${platform_column}) 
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

async function analyzeApp(table, app, platform, no_diff, only_diff, force) {
    const previously_analyzed = await db.oneOrNone(`
        SELECT * FROM longitudinal_diff.meta
        WHERE "${platform}" = '${table}';
    `);
    if (previously_analyzed) {
        console.log(chalk.green(`The app ${app} for ${platform} has already been scanned previously.\nTo redo, delete the corresponding entry in longitudinal_diff.meta`));
        return;
    }

    let start_time = Date.now();
    let runtime = 0;

    let analysis_success = false;
    if (only_diff) {
        analysis_success = 0 == (await db.oneOrNone(`
            SELECT COUNT(*) FROM longitudinal_data."${table}" 
            WHERE npm_advisories IS NULL OR dependencies IS NULL OR en_result IS NULL OR git_diff IS NULL
            `)).count;
    }

    if (!analysis_success) analysis_success = await analyzeReleases({ table, app, platform, force })

    if (!analysis_success) {
        runtime += (Date.now() - start_time) / 1000;
        const { continue_anyway } = await inquirer.prompt([
            {
                type: 'confirm',
                name: 'continue_anyway',
                message: chalk.yellow(`Analysis did not finish successfully. Continue anyway?`),
                default: false,
            }
        ]);

        if (!continue_anyway) {
            const { ignore_in_future } = await inquirer.prompt([
                {
                    type: 'confirm',
                    name: 'ignore_in_future',
                    message: chalk.red(`Also ignore this distribution in the future?`),
                    default: false,
                }
            ]);

            await db.none(`
                UPDATE longitudinal_data."${table}"
                SET
                    git_diff = null,
                    bundled_code = null,
                    npm_advisories = null, 
                    dependencies = null,
                    audit_report = null,
                    mal_dependencies = null,
                    filtered_dependencies = null,
                    en_result = null,
                    cves = null
            `);

            if (ignore_in_future) {
                const current_skip_table = (await db.oneOrNone(`SELECT skip_table FROM longitudinal_data.meta WHERE app = '${app}'`)).skip_table;
                const new_skip_table = current_skip_table ? [...current_skip_table, table] : [table];
                await db.none('UPDATE longitudinal_data.meta SET skip_table = $2 WHERE app = $1', [app, new_skip_table]);
            }

            process.exit(0);
        }

        start_time = Date.now();
    }

    if (no_diff) {
        runtime += (Date.now() - start_time) / 1000;
        await logTime(runtime, app, platform);
        return;
    }

    const diffing_success = await diffReleases({ table, app, platform });

    if (!diffing_success) {
        runtime += (Date.now() - start_time) / 1000;
        const { continue_anyway } = await inquirer.prompt([
            {
                type: 'confirm',
                name: 'continue_anyway',
                message: chalk.yellow(`Something went wrong while diffing releases. Continue anyway?`),
                default: false,
            }
        ]);

        if (!continue_anyway) {
            const { ignore_in_future } = await inquirer.prompt([
                {
                    type: 'confirm',
                    name: 'ignore_in_future',
                    message: chalk.red(`Also ignore this distribution in the future?`),
                    default: false,
                }
            ]);

            if (!only_diff) {
                await db.none(`
                    UPDATE longitudinal_data."${table}"
                    SET
                        git_diff = null,
                        bundled_code = null,
                        npm_advisories = null, 
                        dependencies = null,
                        audit_report = null,
                        mal_dependencies = null,
                        filtered_dependencies = null,
                        en_result = null,
                        cves = null
                `);
            }
            await db.none(`DROP TABLE longitudinal_diff."${table}"`);

            if (ignore_in_future) {
                const current_skip_table = (await db.oneOrNone(`SELECT skip_table FROM longitudinal_data.meta WHERE app = '${app}'`)).skip_table;
                const new_skip_table = current_skip_table ? [...current_skip_table, table] : [table];
                await db.none('UPDATE longitudinal_data.meta SET skip_table = $2 WHERE app = $1', [app, new_skip_table]);
            }

            process.exit(0);
        }

        start_time = Date.now();
    }

    const register_table = pg.as.format(`
        INSERT INTO longitudinal_diff.meta(app, $2:name) 
        VALUES ($1, $3) 
        ON CONFLICT(app) DO UPDATE SET $2:name = EXCLUDED.$2:name`,
        [
            app,
            platform,
            table
        ]
    );
    await db.none(register_table);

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
    let cross_platform = false;
    let no_diff = false;
    let only_diff = false;
    let force = false;

    const args = process.argv.slice(2);
    for (let i = 0; i < args.length; i++) {
        if (args[i] === '--auto') {
            auto = true;
        } else if (args[i] === '--full-auto') {
            full_auto = true;
        } else if (args[i] === '--cross') {
            cross_platform = true;
        } else if (args[i] === '--no-diff') {
            no_diff = true;
        } else if (args[i] === '--only-diff') {
            only_diff = true;
        } else if (args[i] === '--force') {
            force = true;
        } else {
            console.log(`Unknown option ${args[i]}.\nOnly valid options are: --auto (you will be asked to continue per app), --full-auto (to initiate fully automic scanning), and --cross (to analyze for all available platforms)`);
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
                                SELECT COUNT(*) FROM longitudinal_data.meta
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
                                SELECT COUNT(*) FROM longitudinal_data.meta
                                WHERE app='${app_name}'
                                AND "${input}" IS NOT NULL;
                            `)).count;
                    return platform_exists > 0
                        || 'Invalid: Platform could not be found for table'
                }
            }
        ])).custom_platform;

        const table_name = app_name + '_' + platform;

        if (!(await tableExists(table_name, "longitudinal_data"))) {
            console.log(chalk.red(`Table longitudinal_data.${table_name} could not be found! Exiting...`));
            process.exit(1);
        }

        if (await tableExists(table_name, "longitudinal_diff")) {
            console.log(chalk.red(`Table longitudinal_diff.${table_name} already exists, so has likely already been analyzed.`));
            process.exit(1);
        }

        await analyzeApp(table_name, app_name, platform, no_diff, only_diff, force);
    } else {
        const apps = await db.manyOrNone(`
            SELECT * FROM longitudinal_data.meta
            ORDER BY app ASC;
        `);

        for (const app of apps) {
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
                            row_count = (await db.oneOrNone(`SELECT COUNT(*) FROM longitudinal_data."${table}"`)).count;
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
                if (!platform_release.table || await tableExists(platform_release.table, "longitudinal_diff")
                    || (app.skip_table && app.skip_table.includes(platform_release.table))) {
                    // if (platform_release.table) console.log(`Skipped ${platform_release.table}`)
                    continue;
                }

                if (full_auto) {
                    console.log(chalk.blue.underline(`\nStarting to analyze app ${app.app} table ${platform_release.table}.`));
                    await analyzeApp(platform_release.table, app.app, platform_release.platform, no_diff, only_diff, force);
                    continue;
                }

                process.stdout.write('\n');
                const { continue_analyzing } = await inquirer.prompt([
                    {
                        type: 'confirm',
                        name: 'continue_analyzing',
                        message: chalk.blue.underline(`Starting to analyze app ${app.app} table ${platform_release.table}. Continue?`),
                        default: true,
                    }
                ]);

                if (continue_analyzing) {
                    await analyzeApp(platform_release.table, app.app, platform_release.platform, no_diff, only_diff, force);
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