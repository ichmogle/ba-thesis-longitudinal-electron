const chalk = require('chalk');
const inquirer = require('inquirer').default;

const { octokit, rateLimitCheck } = require('../common/octokit');
const { pg, db, createTableInSchema } = require('../common/database');
const { insertLink, parseGitHubUrl } = require('../collection/collection-helpers');

async function collectGitHubReleases(github_releases_link) {
    try {
        const { owner, repo } = parseGitHubUrl(github_releases_link);

        console.log(`Fetching releases from: ${github_releases_link}`);
        const releases = await octokit.paginate(
            octokit.rest.repos.listReleases,
            {
                owner: owner,
                repo: repo,
                per_page: 30,
            }
        );
        console.log(`Found ${releases.length} releases.`);
        return releases;
    } catch (error) {
        console.log(chalk.red(`Something went wrong while fetching github releases: ${error}`));
        return null;
    }
}

const extractVersionString = (input) => {
    if (!input) return null;

    const version_regex = /(?:v)?(\d+\.\d+\.\d+(?:-[\w\d.-]+)?)/;
    const no_patch_regex = /(\d+\.\d+)([-+].*)?/;

    let match = input.match(version_regex);
    if (match) {
        return match[1];
    } else if (match = input.match(no_patch_regex)) {
        return match[1] + ".0" + (match[3] || "");
    }
    return null;
};

const extractLinksFromBody = (text) => {
    const regex = /(https?:\/\/[^\s]+(?:\.(exe|msi|nupkg|zip|tar\.gz|dmg|deb|rpm|AppImage|pacman)))/g;

    const matches = [];
    let match;
    while ((match = regex.exec(text)) !== null) {
        matches.push(match[1]);
    }

    return matches;
};

async function insertMetadata(app_name, platform, github_link) {
    try {
        const { owner, repo } = parseGitHubUrl(github_link);

        const repo_data = await octokit.paginate(
            octokit.repos.get,
            {
                owner,
                repo
            }
        );

        const platform_column = pg.as.name(platform + "_links");
        const insert_query = `
            INSERT INTO metadata(app, ${platform_column}, repository, stars, archived)
            VALUES ($1, ARRAY[$2], $2, $3, $4)
            ON CONFLICT(app) DO UPDATE 
            SET ${platform_column} =
                CASE
                    WHEN NOT ($2 = ANY(metadata.${platform_column})) 
                    THEN metadata.${platform_column} || ARRAY[$2]
                    ELSE metadata.${platform_column}
                END,
            repository=EXCLUDED.repository, stars=EXCLUDED.stars, archived=EXCLUDED.archived;
        `;
        await db.none(insert_query, [app_name, github_link, repo_data[0].stargazers_count, repo_data[0].archived]);
    } catch (error) {
        console.log(chalk.red(`Something went wrong while fetching or inserting github metadata: ${error}`));
    }
}

async function collectGitHubLinks(releases, github_repo_url, app, platform) {
    let color = '';
    switch (platform) {
        case 'windows':
            color = chalk.blue;
            break;
        case 'mac':
            color = chalk.green;
            break;
        case 'linux':
            color = chalk.magenta;
            break;
        default:
            color = chalk.white;
    }

    console.log(color.underline(`\nCollecting ${platform} releases:`));

    const download_releases = [];
    for (const release of releases) {
        let asset_url_list = release.assets.map(asset => {
            return {
                label: asset.label ? asset.label : '',
                url: asset.browser_download_url ? asset.browser_download_url : '',
                size: asset.size ? asset.size : ''
            }
        });
        let additional_urls;
        if (release.body) {
            additional_urls = extractLinksFromBody(release.body);

            additional_urls.forEach(add_url => {
                asset_url_list.push({
                    label: '',
                    url: add_url,
                    size: ''
                })
            });
        }

        let version = extractVersionString(release.tag_name);
        if (!version && !(version = extractVersionString(release.name)) && !(version = extractVersionString(release.html_url))) {
            console.log(color(`Couldn't determine version for ${release.html_url}`));
            continue;
        }

        let pre_release = release.prerelease;
        if (/(alpha|beta|nightly|experimental|snapshot|canary|dev|preview|rc)/i.test(version)) {
            pre_release = true;
        }

        // Filtering assets by size, certain naming patters and file extensions, to find the actual distributable
        asset_url_list = asset_url_list.filter(asset => {
            if (asset.size) {
                return asset.size > 30000000;
            } else {
                return true;
            }
        })
        let download_url;
        switch (platform) {
            case 'windows':
                download_url = asset_url_list.find(asset => asset.url.endsWith('.exe'))
                    || asset_url_list.find(asset => asset.url.toLowerCase().includes('full')
                        && asset.url.endsWith('.nupkg'))
                    || asset_url_list.find(asset => asset.url.endsWith('.msi'))
                    || asset_url_list.find(asset => asset.url.toLowerCase().endsWith('.appx'))
                    || asset_url_list.find(asset => asset.url.endsWith('.nsis.7z'))
                    || asset_url_list.find(asset =>
                        (
                            asset.url.split('/').at(-1).toLowerCase().includes('win64') ||
                            asset.url.split('/').at(-1).toLowerCase().includes('win32') ||
                            asset.url.split('/').at(-1).toLowerCase().includes('windows') ||
                            asset.url.split('/').at(-1).toLowerCase().includes('-win') ||
                            asset.label.toLowerCase().includes('win64') ||
                            asset.label.toLowerCase().includes('win32') ||
                            asset.label.toLowerCase().includes('windows')
                        ) &&
                        (
                            asset.url.endsWith('.zip') ||
                            asset.url.endsWith('.7z')
                        )
                    )
                break;

            case 'mac':
                download_url = asset_url_list.find(asset => asset.url.endsWith('.dmg'))
                    || asset_url_list.find(asset => asset.url.endsWith('.pkg'))
                    || asset_url_list.find(asset => asset.url.endsWith('.pkg.zip'))
                    || asset_url_list.find(asset =>
                        (
                            asset.url.split('/').at(-1).toLowerCase().includes('mac') ||
                            asset.url.split('/').at(-1).toLowerCase().includes('darwin') ||
                            asset.url.split('/').at(-1).toLowerCase().includes('osx') ||
                            asset.url.toLowerCase().includes('.dmg') ||
                            asset.url.toLowerCase().includes('.app.') ||
                            asset.label.toLowerCase().includes('mac') ||
                            asset.label.toLowerCase().includes('darwin') ||
                            asset.label.toLowerCase().includes('osx')
                        ) &&
                        (
                            asset.url.endsWith('.zip') ||
                            asset.url.endsWith('.tar.gz') ||
                            asset.url.endsWith('.7z')
                        )
                    )
                break;

            case 'linux':
                download_url = asset_url_list.find(asset => asset.url.endsWith('.deb'))
                    || asset_url_list.find(asset => asset.url.endsWith('.rpm'))
                    || asset_url_list.find(asset => asset.url.toLowerCase().endsWith('.appimage'))
                    || asset_url_list.find(asset =>
                        (
                            asset.url.split('/').at(-1).toLowerCase().includes('linux') ||
                            asset.url.split('/').at(-1).toLowerCase().includes('ubuntu') ||
                            asset.label.toLowerCase().includes('linux') ||
                            asset.label.toLowerCase().includes('ubuntu')
                        ) &&
                        (
                            asset.url.endsWith('.zip') ||
                            asset.url.endsWith('.tar.gz')
                        )
                    )
                    || asset_url_list.find(asset => asset.url.endsWith('.snap'))
                    || asset_url_list.find(asset => asset.url.endsWith('.pacman'))
                break;

            default:
                break;
        }
        if (download_url) {
            console.log(color(`${platform}-${version}: Found url ${download_url.url}`));
            download_releases.push({ version: version, url: download_url.url, pre_release: pre_release, creation_date: release.published_at });
        } else {
            console.log(color(`${platform}-${version}: No download link found.`));
        }
    }

    let result_message = '';
    if (download_releases.length < 3) {
        result_message = chalk.yellow(`Found only ${download_releases.length}/${releases.length} downloadable ${platform} releases. Not inserting anything into DB.`);
    } else {
        result_message = color(`Found ${download_releases.length}/${releases.length} downloadable ${platform} releases.`);
        const output_table = await createTableInSchema(app, platform, 'download_links');
        if (!output_table) {
            console.log(chalk.red(`Something went wrong while creating table ${output_table}`));
            pg.end();
            process.exit(1);
        }

        for (const release of download_releases) {
            await insertLink(output_table, release.version, release.url, release.pre_release, release.creation_date);
        }
        await insertMetadata(app, platform, github_repo_url);
    }
    return result_message;
}

async function singleApp(github_repo_url, app, platform) {
    if (!github_repo_url) {
        console.log(`Please provide a GitHub repository URL via -r/--repository [URL]`);
        process.exit(1);
    }

    const collected_releases = await collectGitHubReleases(github_repo_url);

    if (!app) app = parseGitHubUrl(github_repo_url).repo.toLowerCase();

    const result_messages = []
    if (platform) {
        result_messages.push(await collectGitHubLinks(collected_releases, github_repo_url, app.toLowerCase(), platform));
    } else {
        for (const platform of ['windows', 'mac', 'linux']) {
            result_messages.push(await collectGitHubLinks(collected_releases, github_repo_url, app.toLowerCase(), platform));
        }
    }
    process.stdout.write('\n');
    result_messages.forEach(message => console.log(message));

    // To make sure we don't run out of tokens in the middle of collection
    console.log(chalk.underline('\nRate Limit Check:'));
    await rateLimitCheck();
}


process.on('SIGINT', function () {
    console.log('Caught interrupt signal. Exiting');
    pg.end();
    process.exit(1);
});


async function main() {
    let github_repo_url = '';
    let app = '';
    let platform = '';
    let auto = false;
    const args = process.argv.slice(2);
    for (let i = 0; i < args.length; i++) {
        if ((args[i] === '-n' || args[i] === '--name') && args[i + 1]) {
            app = args[i + 1];
            i++;
        } else if ((args[i] === '-p' || args[i] === '--platform') && args[i + 1]) {
            platform = args[i + 1].toLowerCase();
            i++;
        } else if ((args[i] === '-r' || args[i] === '--repository') && args[i + 1]) {
            github_repo_url = args[i + 1];
            i++;
        } else if (args[i] === '--auto') {
            auto = true;
        } else {
            console.log(`Unknown option ${args[i]}.\nValid options are: -r/--repository [GitHub repository URL], -n/--name [app_name], -p/--platform [platform], and --auto (automated with oversight)`)
            process.exit(1);
        }
    }

    if (!auto) {
        await singleApp(github_repo_url, app, platform);
    } else {
        // 'auto' mode to only decide between to continue or stop (e.g. to remove entry from DB)
        const get_remaining_apps_query = `
        SELECT repository FROM public.apps 
        WHERE skip IS false AND checked IS false AND repository IS NOT NULL 
	        AND repository NOT IN (SELECT repository FROM metadata WHERE repository IS NOT NULL)
        ORDER BY slug ASC;`;
        const remaining_apps = await db.manyOrNone(get_remaining_apps_query);

        console.log(chalk.underline(`Entering auto-mode with oversight. ${remaining_apps.length} apps remain:`));

        let count = remaining_apps.length;
        for (const { repository } of remaining_apps) {
            console.log(chalk.underline(`\n${count} apps remaining. Up next:`) + ` ${repository}`);
            let app_name = parseGitHubUrl(repository).repo.toLowerCase();

            const { name_ok } = await inquirer.prompt([
                {
                    type: 'confirm',
                    name: 'name_ok',
                    message: 'Do you want to use the app name ' + chalk.cyan(`${app_name}`) + '?',
                    default: true,
                }
            ]);
            if (!name_ok) {
                app_name = "";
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
            }

            if (app_name) {
                await singleApp(repository, app_name, '');
                count--;
            } else {
                console.log('No app name was chosen! Exiting.');
                break;
            };
        }
    }

    pg.end();
}

main();
