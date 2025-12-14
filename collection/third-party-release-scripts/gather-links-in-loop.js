const inquirer = require('inquirer').default;
const chalk = require('chalk');

const { pg, createTableInSchema } = require('../../common/database');
const { insertLink, insertMetadata, checkLink } = require('../../collection/collection-helpers');

let INTERRUPTED = false;

function inferVersion(input_url) {
    const version_regex = /(?:v|%20)?(\d+\.\d+((?:\.\d+)?)+)/;
    const dash_version_regex = /(?:v|%20)?(\d+-\d+((?:-\d+)?)+)/;
    const underscore_version_regex = /(?:v|%20)?(\d+_\d+((?:_\d+)?)+)/;

    let match = input_url.match(version_regex)
        || input_url.match(dash_version_regex)
        || input_url.match(underscore_version_regex);

    return match ? match[1].replaceAll('_', '.').replaceAll('-', '.') : "";
}

async function collectionLoop() {
    const found_releases = new Map();

    console.log(chalk.blue('Starting collection prompts. To stop press CTRL+C'));
    do {
        process.stdout.write('\n');
        try {
            let url = (await inquirer.prompt([
                {
                    type: 'input',
                    name: 'url',
                    message: 'Please enter direct download URL:'
                }
            ])).url;

            let version = inferVersion(url);

            const { template_ok } = await inquirer.prompt([
                {
                    type: 'confirm',
                    name: 'template_ok',
                    message: 'Automatically inferred version: ' + chalk.cyan(`${version}`) + '\nIs this ok?',
                    default: true,
                }
            ]);

            if (!template_ok) {
                version = (await inquirer.prompt([
                    {
                        type: 'input',
                        name: 'custom_version',
                        message: 'Please the version number:',
                        validate: function (input) {
                            return /(\d+\.\d+(?:\.\d+)?)/.test(input)
                                || 'Invalid version number'
                        }
                    }
                ])).custom_version;
            }

            await checkLink(url).then((result) => {
                if (result === 'INTERRUPTED') INTERRUPTED = true;

                if (result && !INTERRUPTED) {
                    if (url === result) {
                        found_releases.set(version, url);
                    } else {
                        const version_regex = new RegExp(new Array(version.split('.').length).fill('(\\d+)').join('\\.'));
                        const insert_version = result.match(version_regex)[0] || version;
                        found_releases.set(insert_version, result);
                    }
                }
            });
        } catch (error) {
            if (error.message.includes('SIGINT')) {
                INTERRUPTED = true;
            }
        }
    } while (!INTERRUPTED);

    return found_releases;
}


async function main() {
    let app_name = '';
    let platform = '';
    let github_repo = '';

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

    const found_releases = await collectionLoop();
    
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

    const [first_url] = found_releases.values();

    await insertMetadata(app_name, platform, first_url, github_repo);
    for (const [version, url] of found_releases) {
        await insertLink(output_table, version, url);
    }

    pg.end();
}

main();