const pLimit = require('p-limit').default;
const inquirer = require('inquirer').default;
const chalk = require('chalk');

const { pg, createTableInSchema } = require('../common/database');
const {
    insertLink,
    insertMetadata,
    checkLink
} = require('../collection/collection-helpers');

// Limit the number of parallel requests:
// DON'T MAKE THIS VALUE TOO HIGH (>25), WE DON'T WANT TO DOS THE APP-DISTRIBUTOR!
const MAX_CONCURRENT_REQUESTS = 25;

let PATCH_RANGE = 99;
let MINOR_RANGE = 99;
let PLACEHOLDER = "";
let INTERRUPTED = false;

function inferTemplate(input_url) {
    const version_number_regex = /(?:v|%20)?(\d+\.\d+(?:\.\d+)?)/;

    let match = input_url.match(version_number_regex);
    if (!match) return ["", ""]

    const version = match[1];
    PLACEHOLDER = version.split('.').map(() => '@').join('.');

    const url_template = input_url.replace(new RegExp(version.replace(/\./g, '\\.'), 'g'), () => {
        return PLACEHOLDER;
    });

    return [url_template, version];
}

async function enumerateTemplate(base_url, start_version) {
    const limit = pLimit(MAX_CONCURRENT_REQUESTS);
    const found_releases = new Map();

    return new Promise((resolve, reject) => {
        const sigintHandler = () => {
            console.log('Caught interrupt signal. Stopping enumeration.');
            INTERRUPTED = true;
        };
        process.on('SIGINT', sigintHandler);

        const requests = [];

        let [major, minor, patch] = start_version.split('.').map(Number);

        const version_length = start_version.split('.').length;
        if (version_length === 2) patch = 1;

        // Right now only supports version numbers with 2 and 3 parts
        // I'll have to think about a more general solution, but difficult with custom ranges
        for (let m = major; m >= 0; m--) {
            for (let n = minor; n >= 0; n--) {
                for (let p = patch; p >= 0; p--) {
                    if (INTERRUPTED) break;

                    const version = version_length === 3
                        ? `${m}.${n}.${p}`
                        : `${m}.${n}`;
                    const url = base_url.replaceAll(PLACEHOLDER, version);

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

                    if (p === 0) {
                        patch = PATCH_RANGE;
                        break;
                    }
                }
                if (n === 0) {
                    minor = MINOR_RANGE;
                    break;
                }
            }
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

    [base_url, start_version] = inferTemplate(original_url);

    const { template_ok } = await inquirer.prompt([
        {
            type: 'confirm',
            name: 'template_ok',
            message: 'Automatically inferred start version: ' + chalk.cyan(`${start_version}`) + ' and template: ' + chalk.cyan(`${base_url}`) + '\nAre these ok?',
            default: true,
        }
    ]);

    if (!template_ok) {
        start_version = (await inquirer.prompt([
            {
                type: 'input',
                name: 'custom_version',
                message: 'Please input a start version:',
                validate: function (input) {
                    return /(\d+\.\d+(?:\.\d+)?)/.test(input)
                        || 'Invalid version number'
                }
            }
        ])).custom_version;
        PLACEHOLDER = start_version.split('.').map(() => '@').join('.');

        base_url = original_url.replaceAll(start_version, PLACEHOLDER);
        console.log('Selected start version: ' + chalk.cyan(`${start_version}`) + ' and template: ' + chalk.cyan(`${base_url}`));
    }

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

    if (start_version.split('.').length === 2) PATCH_RANGE = 1;

    const { range_ok } = await inquirer.prompt([
        {
            type: 'confirm',
            name: 'range_ok',
            message: `Script will iterate ` + (PATCH_RANGE > 1 ? `patch from ${PATCH_RANGE} to 0 and ` : '') + `minor version from ${MINOR_RANGE} to 0, ok?`,
            default: true,
        }
    ]);

    if (!range_ok) {
        if (PATCH_RANGE > 1) {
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

    const found_releases = await enumerateTemplate(base_url, start_version);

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