// This is a script specially designed to make the process of gathering app versions from uptodown.com less extruciating. 
// It will not work with any other site. 
//
// How this process works:
//  1. Find app on https://en.uptodown.com/<platform>
//  2. Go to https://<app>.en.uptodown.com/<platform>/versions
//      3a. If there is only one "page" of versions (i.e. no "SEE MORE" button) 
//          -> input: "https://<app>.en.uptodown.com/<platform>/versions"
//      3b. If there is a "SEE MORE" button:
//          (In this case we can retrieve JSON files of the download pages by enumerating a URL)
//          - Open network tab
//          - Click "SEE MORE" button
//          - Find the domain "https://<app>.en.uptodown.com/<platform>/apps/<id>/versions/2" in the new request
//          - Input: "https://<app>.en.uptodown.com/<platform>/apps/<id>/versions/2"

const https = require('https');
const http = require('http');
const { URL } = require('url');
const inquirer = require('inquirer').default;
const chalk = require('chalk');
const cheerio = require('cheerio');

const { pg, createTableInSchema } = require('../../common/database');
const { insertLink, insertMetadata, checkLink } = require('../../collection/collection-helpers');

async function getUptodownDownloadLink(url) {
    return new Promise((resolve) => {
        let parsedUrl;
        try {
            parsedUrl = new URL(url);
        } catch {
            console.log(`Invalid URL: ${url}`);
            return resolve(null);
        }

        const client = parsedUrl.protocol === 'https:' ? https : http;

        const options = {
            method: 'GET',
            timeout: 10000,
            headers: {
                'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:140.0) Gecko/20100101 Firefox/140.0',
                'Accept': '*/*',
                'Connection': 'keep-alive'
            }
        };

        const req = client.request(url, options, (res) => {
            let data = '';

            res.on('data', (chunk) => {
                data += chunk;
            });

            res.on('end', () => {
                if (!res.headers['content-type'].includes('text/html')) {
                    resolve(null);
                }
                
                const $ = cheerio.load(data);
                const download_button = $('#detail-download-button');

                if (download_button.length === 0) resolve(null);

                const data_url = 'https://dw.uptodown.com/dwn/' + download_button.attr('data-url');

                checkLink(data_url, 0, 0, 'GET').then((result) => {
                    if (result === 'INTERRUPTED') resolve(null);

                    resolve(result);
                });
            });

            res.on('error', (err) => {
                console.error('Response error:', err);
                resolve(null);
            });
        });

        req.on('error', () => {
            resolve(null);
        });

        req.setTimeout(60000, () => {
            console.log(chalk.red(`Request timed out after 60 seconds for ${url}`));
            req.destroy();
            resolve(null);
        });

        req.end();
    });
} 

async function scrapePage(url) {
    const found_releases = new Map();

    return new Promise((resolve) => {
        let parsedUrl;
        try {
            parsedUrl = new URL(url);
        } catch {
            console.log(`Invalid URL: ${url}`);
            return resolve(null);
        }

        const client = parsedUrl.protocol === 'https:' ? https : http;

        const options = {
            method: 'GET',
            timeout: 10000,
            headers: {
                'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:140.0) Gecko/20100101 Firefox/140.0',
                'Accept': '*/*',
                'Connection': 'keep-alive'
            }
        };

        const req = client.request(url, options, (res) => {
            let data = '';

            res.on('data', (chunk) => {
                data += chunk;
            });

            res.on('end', async () => {
                const releases = [];

                if (res.headers['content-type'].includes('text/html')) {
                    const $ = cheerio.load(data);

                    $('#versions-items-list > div[data-version-id]').each((index, element) => {
                        const data_url = $(element).attr('data-version-id');
                        const version = $(element).find('span.version').text().trim();

                        // TODO: Site has changed, have to redo this in a similar way to below
                        console.log("Why am I here?");
                        process.exit();

                        if (data_url && version) {
                            releases.push({
                                version,
                                url: data_url,
                            });
                        }
                    });
                } else if (res.headers['content-type'].includes('application/json')) {
                    const json_content = JSON.parse(data);

                    if (json_content.success && json_content.data && Array.isArray(json_content.data)) {
                        json_content.data.forEach(release => {
                            const fileID = release.fileID;
                            const version = release.version

                            if (fileID && version) {
                                const download_url = parsedUrl.origin + '/' + parsedUrl.pathname.split('/').filter(Boolean)[0] + '/download/' + fileID;
                                releases.push({
                                    version: version.trim(),
                                    url: download_url
                                });
                            }
                        })
                    } else {
                        resolve(null);
                    }
                }

                for (const release of releases) {
                    const real_DDL = await getUptodownDownloadLink(release.url);
                    if (real_DDL && real_DDL !== 'INTERRUPTED') found_releases.set(release.version, real_DDL);
                }

                resolve(found_releases);
            });

            res.on('error', (err) => {
                console.error('Response error:', err);
                resolve(null);
            });
        });

        req.on('error', () => {
            resolve(null);
        });

        req.setTimeout(60000, () => {
            console.log(chalk.red(`Request timed out after 60 seconds for ${url}`));
            req.destroy();
            resolve(null);
        });

        req.end();
    });
}

async function main() {
    let uptodown_url = (await inquirer.prompt([
        {
            type: 'input',
            name: 'url',
            message: 'Please enter uptodown URL:'
        }
    ])).url;

    const html_page_regex = /^https:\/\/([^/]+)\.en\.uptodown\.com\/(windows|mac)\/versions(?:\/)?$/;
    const json_page_regex = /^https:\/\/([^/]+)\.en\.uptodown\.com\/(windows|mac)\/apps\/(\d+)\/versions\/\d$/;

    const match = uptodown_url.match(html_page_regex)
        || uptodown_url.match(json_page_regex)
        || null;

    if (!match) {
        console.log(chalk.red(`Unable to parse URL. Exiting...`));
        process.exit(1);
    }

    const app_name = match[1];
    const platform = match[2];
    const id = match[3] || '';

    let found_releases = new Map();
    if (!id) {
        const result = await scrapePage(uptodown_url);
        for (const [version, url] of result) {
            found_releases.set(version, url);
        }
    } else {
        let counter = 1;
        do {
            const result = await scrapePage(uptodown_url.replace(/\d$/, counter));
            if (!result) break;

            for (const [version, url] of result) {
                found_releases.set(version, url);
            }
            counter++;
            
        // eslint-disable-next-line no-constant-condition
        } while (true)
    }

    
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
        console.log(chalk.green(`Found ${found_releases.size} releases.`));
    }

    let github_repo = '';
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

    const output_table = await createTableInSchema(app_name, platform, 'download_links');
    if (!output_table) {
        console.log(`Something went wrong while creating table ${output_table}`);
        pg.end();
        process.exit(1);
    }

    await insertMetadata(app_name, platform, uptodown_url, github_repo);
    for (const [version, url] of found_releases) {
        await insertLink(output_table, version, url);
    }

    pg.end();
}

main();