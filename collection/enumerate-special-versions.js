// BEWARE: This script is very annoying to use and is only needed for "special" version numbers like
//  - One- or four-digit version numbers
//  - Versions with non-dot delimeters, i.e. '1_0_0'

const pLimit = require('p-limit').default;
const inquirer = require('inquirer').default;
const chalk = require('chalk');

const { pg, createTableInSchema } = require('../common/database');
const { insertLink, insertMetadata, checkLink } = require('../collection/collection-helpers');

// Limit the number of parallel requests:
// DON'T MAKE THIS VALUE TOO HIGH (>25), WE DON'T WANT TO DOS THE APP-DISTRIBUTOR!
const MAX_CONCURRENT_REQUESTS = 25;

let MINOR_RANGE = 99;
let PATCH_RANGE = 99;
let BUILD_RANGE = 99;

let INTERRUPTED = false;

async function enumerateTemplate(base_url, version_parts) {
    const limit = pLimit(MAX_CONCURRENT_REQUESTS);
    const found_releases = new Map();

    return new Promise((resolve, reject) => {
        const sigintHandler = () => {
            console.log('Caught interrupt signal. Stopping enumeration.');
            INTERRUPTED = true;
        };
        process.on('SIGINT', sigintHandler);

        const requests = [];

        const version_length = version_parts.length;

        let counters = [...version_parts];

        const ranges = version_length === 1 ? [counters[0]] :
            version_length === 2 ? [counters[0], MINOR_RANGE] :
                version_length === 3 ? [counters[0], MINOR_RANGE, PATCH_RANGE] :
                    [counters[0], MINOR_RANGE, PATCH_RANGE, BUILD_RANGE];

        while (!INTERRUPTED) {
            let url = base_url;
            counters.forEach((num) => {
                url = url.replace('@', num);
                url = url.replace('#', num);
            });
            const version = counters.join('.');

            // console.log(`Generated version: ${version} -> ${url}`);

            requests.push(limit(async () => {
                if (INTERRUPTED) return Promise.resolve();

                return checkLink(url).then((result) => {
                    if (result === 'INTERRUPTED') INTERRUPTED = true;

                    if (result && !INTERRUPTED) {
                        if (url === result) {
                            found_releases.set(version, url);
                        } else {
                            const version_regex = new RegExp(new Array(version_length).fill('(\\d+)').join('\\.'));
                            const insert_version = result.match(version_regex)[0] || version;
                            found_releases.set(insert_version, result);
                        }
                    }
                });
            }));

            let pos = version_length - 1;
            counters[pos]--;

            while (pos >= 0 && counters[pos] < 0) {
                if (pos === 0) {
                    break;
                }
                counters[pos] = ranges[pos];
                pos--;
                counters[pos]--;
            }

            if (counters[0] < 0) break;
        }

        Promise.allSettled(requests)
            .then(() => {
                process.removeListener('SIGINT', sigintHandler);
                resolve(found_releases);
            })
            .catch((error) => {
                process.removeListener('SIGINT', sigintHandler);
                reject(error);
            });
    });
}

async function main() {
    let base_url = '';
    let start_version = '';
    let app_name = '';
    let platform = '';
    let github_repo = '';

    const original_url = (await inquirer.prompt([
        {
            type: 'input',
            name: 'url',
            message: 'Please enter direct download URL:'
        }
    ])).url;

    start_version = (await inquirer.prompt([
        {
            type: 'input',
            name: 'custom_version',
            message: 'Please input a start version:',
            validate: function (input) {
                return /(\d+(?:[._]\d+)?(?:([._]\d+)+)?)/.test(input)
                    || 'Invalid version number'
            }
        }
    ])).custom_version;
    const version_parts = start_version.split(/[._]/);
    const version_length = version_parts.length;
    if (version_length < 4) BUILD_RANGE = 0;
    if (version_length < 3) PATCH_RANGE = 0;
    if (version_length < 2) MINOR_RANGE = 0;

    // Replace first occurrences of version numbers with '@' and second occurrences with '#'
    base_url = (await inquirer.prompt([
        {
            type: 'input',
            name: 'base_url',
            message: 'Please enter the URL-template you want to enumerate:'
        }
    ])).base_url;

    console.log('You input start version: ' + chalk.cyan(`${start_version}`) + ' and template: ' + chalk.cyan(`${base_url}`));

    app_name = (await inquirer.prompt([
        {
            type: 'input',
            name: 'custom_name',
            message: 'Please enter an app name:',
            validate: function (input) {
                return /^[a-zA-Z0-9._-]+$/.test(input)
                    || 'Invalid: App name must only contain letters, numbers, or [._-]'
            }
        }
    ])).custom_name;

    platform = (await inquirer.prompt([
        {
            type: 'input',
            name: 'custom_platform',
            message: 'Please enter a release platform:',
            validate: function (input) {
                return ['windows', 'mac', 'linux'].includes(input)
                    || 'Invalid: Valid platforms are windows, mac and linux'
            }
        }
    ])).custom_platform;

    const { has_github_repo } = await inquirer.prompt([
        {
            type: 'confirm',
            name: 'has_github_repo',
            message: 'Does this app have a source-code-only GitHub repository?',
            default: false,
        }
    ]);

    if (has_github_repo) {
        github_repo = (await inquirer.prompt([
            {
                type: 'input',
                name: 'custom_repo',
                message: 'Please input the GitHub repo URL:',
                validate: function (input) {
                    return /^(?:https:\/\/)?github\.com\/[^/]+\/[^/]+(?:\/)?$/.test(input)
                        || 'Invalid: URL should be of the form github.com/{owner}/{repo}'
                }
            }
        ])).custom_repo;
    }

    const { range_ok } = await inquirer.prompt([
        {
            type: 'confirm',
            name: 'range_ok',
            message: `Script will iterate `
                + (BUILD_RANGE > 0 ? `build from ${BUILD_RANGE} to 0 and ` : '')
                + (PATCH_RANGE > 0 ? `patch from ${PATCH_RANGE} to 0 and ` : '')
                + (MINOR_RANGE > 0 ? `minor from ${MINOR_RANGE} to 0, ok?` : '')
                + (BUILD_RANGE + PATCH_RANGE + MINOR_RANGE === 0 ? `only major version from ${version_parts[0]} to 0.` : ''),
            default: true,
        }
    ]);

    if (!range_ok) {
        if (BUILD_RANGE > 0) {
            BUILD_RANGE = (await inquirer.prompt([
                {
                    type: 'input',
                    name: 'custom_build_range',
                    message: 'Please enter a build version limit:',
                    validate: function (input) {
                        return !isNaN(input)
                            || 'Invalid: Input is NaN'
                    }
                }
            ])).custom_build_range;
        }

        if (PATCH_RANGE > 0) {
            PATCH_RANGE = (await inquirer.prompt([
                {
                    type: 'input',
                    name: 'custom_patch_range',
                    message: 'Please enter a patch version limit:',
                    validate: function (input) {
                        return !isNaN(input)
                            || 'Invalid: Input is NaN'
                    }
                }
            ])).custom_patch_range;
        }

        if (MINOR_RANGE > 0) {
            MINOR_RANGE = (await inquirer.prompt([
                {
                    type: 'input',
                    name: 'custom_minor_range',
                    message: 'Please enter a minor version limit:',
                    validate: function (input) {
                        return !isNaN(input)
                            || 'Invalid: Input is NaN'
                    }
                }
            ])).custom_minor_range;
        }
    }

    const found_releases = await enumerateTemplate(base_url, version_parts);

    process.stdout.write('\n');

    if (found_releases.size < 3) {
        const { amount_ok } = await inquirer.prompt([
            {
                type: 'confirm',
                name: 'amount_ok',
                message: chalk.yellow(`Found only ${found_releases.size} releases. Insert them anyway?`),
                default: false,
            }
        ]);
        if (!amount_ok) return;
    } else {
        console.log(chalk.green(`Found ${found_releases.size} releases. Inserting into DB...`));
    }

    const output_table = await createTableInSchema(app_name, platform, 'download_links');
    if (!output_table) {
        console.log(`Something went wrong while creating table ${output_table}`);
        pg.end();
        process.exit(1);
    }

    await insertMetadata(app_name, platform, original_url, github_repo);
    for (const [version, url] of found_releases) {
        await insertLink(output_table, version, url);
    }

    pg.end();
}

main();