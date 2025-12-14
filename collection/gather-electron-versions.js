const https = require('https');
const http = require('http');
const { URL } = require('url');
const cheerio = require('cheerio');

const { octokit } = require('../common/octokit');
const { pg, db } = require('../common/database');

async function insertVersion(version, release_date, release_type, chromium_version = null, nodejs_version = null, v8_version = null) {
    const insert_query = pg.as.format(`
        INSERT INTO electron_versions(version, release_date, release_type, chromium_version, nodejs_version, v8_version)
        VALUES ($1, TO_DATE($2, 'YYYY-MM-DD'), $3, $4, $5, $6)
        ON CONFLICT(version) DO UPDATE SET 
            release_date=COALESCE(electron_versions.release_date, EXCLUDED.release_date), 
            release_type=COALESCE(electron_versions.release_type, EXCLUDED.release_type),
            chromium_version=COALESCE(electron_versions.chromium_version, EXCLUDED.chromium_version),
            nodejs_version=COALESCE(electron_versions.nodejs_version, EXCLUDED.nodejs_version),
            v8_version=COALESCE(electron_versions.v8_version, EXCLUDED.v8_version)
        `, [
        version,
        release_date,
        release_type,
        chromium_version,
        nodejs_version,
        v8_version
    ]);
    await db.none(insert_query);
}

async function collectElectronReleases() {
    try {
        console.log(`Fetching releases from: https://github.com/electron/electron`);
        const releases = await octokit.paginate(
            octokit.rest.repos.listReleases,
            {
                owner: 'electron',
                repo: 'electron',
                per_page: 30,
            }
        );
        console.log(`Found ${releases.length} electron versions.`);
        return releases;
    } catch (error) {
        console.log(`Something went wrong while fetching github releases: ${error}`);
        return null;
    }
}

async function gatherVersionsFromGitHub() {
    const stable_regex = new RegExp(/^\d+\.\d+\.\d+$/);
    const electron_github_releases = await collectElectronReleases();
    for (const release of electron_github_releases) {
        const electron_version = release.tag_name.trim().substring(1);
        const release_date = release.created_at.trim().substring(0, 10);

        let release_type = 'other';
        if (stable_regex.test(electron_version)) {
            release_type = 'stable';
        } else if (electron_version.includes('alpha') || electron_version.includes('beta')) {
            release_type = 'pre-release';
        }

        await insertVersion(electron_version, release_date, release_type);
    }
}

async function scrapePageForVersionInformation(url) {
    const versions = {};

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
                const $ = cheerio.load(data);

                const labels = ["Chromium", "Node.js", "V8"];

                labels.forEach(label => {
                    const label_element = $(`span.text-sm:contains("${label}")`).first();
                    if (label_element.length > 0) {
                        const version = label_element.parent().parent().find('span.text-base a').first().text().trim()
                            || label_element.parent().parent().find('span.text-base').last().text().trim();

                        versions[label] = version;
                    }
                })

                resolve(versions);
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

async function gatherInformationFromWebsite() {
    const found_electron_versions = await db.manyOrNone('SELECT * FROM electron_versions');
    if (!found_electron_versions) {
        console.log('Failed to retrieve electron versions from DB');
        return;
    }

    for (const electron_version of found_electron_versions) {
        const release_url = `https://releases.electronjs.org/release/v${electron_version.version}`;

        const found_versions = await scrapePageForVersionInformation(release_url);

        if (found_versions) {
            const insert_query = pg.as.format(`UPDATE electron_versions
                SET "chromium_version" = $2, "nodejs_version" = $3, "v8_version" = $4
                WHERE version = $1`,
                [
                    electron_version.version,
                    found_versions["Chromium"] ? found_versions["Chromium"] : null,
                    found_versions["Node.js"] ? found_versions["Node.js"] : null,
                    found_versions["V8"] ? found_versions["V8"] : null
                ]
            );
            await db.none(insert_query);
        } else {
            console.log(`Found no chromium, nodejs, or v8 version for electron version ${electron_version.version}`);
        }
    }
}

function fetchPageData(url) {
    const options = {
        method: 'GET',
        timeout: 10000,
        headers: {
            'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:140.0) Gecko/20100101 Firefox/140.0',
            'Accept': '*/*',
            'Connection': 'keep-alive'
        }
    };

    return new Promise((resolve, reject) => {
        const req = https.request(url, options, (res) => {
            let data = "";

            res.on("data", (chunk) => {
                data += chunk;
            });

            res.on("end", () => {
                resolve({ statusCode: res.statusCode, body: data });
            });
        });

        req.on("error", reject);
        req.setTimeout(60000, () => {
            reject(new Error(`Request timed out for ${url}`));
            req.destroy();
        });

        req.end();
    });
}

async function enumerateNightlys() {
    let page = 1;
    while (true) {
        const releases_url = new URL(`https://releases.electronjs.org/release?channel=nightly&page=${page}`);

        try {
            const respone = await fetchPageData(releases_url);
            if (respone.statusCode !== 200) break;

            console.log(`Successfully fetched ${releases_url}`);

            const $ = cheerio.load(respone.body);
            $("tbody tr").each(async (_, tr) => {
                const tds = $(tr).find("td");

                const electron_nightly_version = $(tds[0]).text().trim();

                const release_date = new Date($(tds[1]).find("span.text-xs").text().trim());
                if (isNaN(release_date)) {
                    console.log(`Skipping ${electron_nightly_version}, because the date ${release_date} is invalid`);
                    return;
                }

                const chromium_version = $(tds[2]).text().trim();
                const nodejs_version = $(tds[3]).text().trim();

                console.log(`Found ${electron_nightly_version} - ${release_date} - Chromium: ${chromium_version} - Nodejs: ${nodejs_version}`);
                await insertVersion(electron_nightly_version, release_date, 'nightly', chromium_version, nodejs_version);
            });

            process.stdout.write('\n');
        } catch (error) {
            console.error(error);
            break;
        }

        page++;
    }
}

async function main() {
    let from_github = false;
    let from_website = false;
    let from_files = false;
    let nightly = false;
    const args = process.argv.slice(2);
    for (let i = 0; i < args.length; i++) {
        if (args[i] === '--github') {
            from_github = true;
        } else if (args[i] === '--website') {
            from_website = true;
        } else if (args[i] === '--files') {
            from_files = true;
        } else if (args[i] === '--nightly') {
            nightly = true;
        } else {
            console.log(`Unknown option ${args[i]}.\nValid options are: --github (to gather versions from github) and --website (to gather additional information for collected versions from electronjs.org)`)
            process.exit(1);
        }
    }

    if (!(from_github || from_website || from_files || nightly)) {
        console.log('No option provided exiting...');
        process.exit(0);
    }

    if (from_github) await gatherVersionsFromGitHub();

    if (from_website) await gatherInformationFromWebsite();

    if (nightly) await enumerateNightlys();

    pg.end();
}

process.on('SIGINT', function () {
    console.log('Caught interrupt signal. Exiting');
    pg.end();
    process.exit(1);
});

main();
