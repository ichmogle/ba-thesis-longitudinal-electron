const insertLink = async (table_name, version, url, pre_release = null, creation_date = null) => {
    const { pg, db } = require('../common/database');

    const insert_query = pg.as.format(`
        INSERT INTO download_links.$1:name(version, link, prerelease, creation_date)
        VALUES ($2, $3, $4, $5)
        ON CONFLICT(version) DO UPDATE SET link=COALESCE($1:name.link, EXCLUDED.link), prerelease=EXCLUDED.prerelease, creation_date=EXCLUDED.creation_date
        `, [
        table_name,
        version,
        url,
        pre_release,
        creation_date
    ]);
    await db.none(insert_query);
}

const parseGitHubUrl = (url) => {
    const regex = /^(?:https:\/\/)?github\.com\/([^/]+)\/([^/]+)(?:\/|\.git)?$/;
    const match = url.match(regex);
    if (match) {
        return {
            owner: match[1],
            repo: match[2].replace(".git", ""),
        };
    } else {
        throw new Error(`Invalid GitHub URL: ${url}`);
    }
}

const insertMetadata = async (app_name, platform, resource_url, github_link) => {
    const { pg, db } = require('../common/database');
    const { octokit } = require('../common/octokit');

    const platform_column = pg.as.name(platform + "_links");
    if (!github_link) {
        const insert_query = `
            INSERT INTO metadata(app, ${platform_column})
            VALUES ($1, ARRAY[$2])
            ON CONFLICT(app) DO UPDATE 
            SET ${platform_column} =
                CASE
                    WHEN NOT ($2 = ANY(metadata.${platform_column})) 
                    THEN metadata.${platform_column} || ARRAY[$2]
                    ELSE metadata.${platform_column}
                END;
        `;
        await db.none(insert_query, [app_name, resource_url]);
    } else {
        const { owner, repo } = parseGitHubUrl(github_link);

        const repo_data = await octokit.paginate(
            octokit.repos.get,
            {
                owner,
                repo
            }
        );

        const insert_query = `
            INSERT INTO metadata(app, ${platform_column}, stars, archived)
            VALUES ($1, ARRAY[$2], $3, $4)
            ON CONFLICT(app) DO UPDATE 
            SET ${platform_column} =
                CASE
                    WHEN NOT ($2 = ANY(metadata.${platform_column})) 
                    THEN metadata.${platform_column} || ARRAY[$2]
                    ELSE metadata.${platform_column}
                END,
            stars=EXCLUDED.stars, archived=EXCLUDED.archived;
        `;
        await db.none(insert_query, [app_name, resource_url, repo_data[0].stargazers_count, repo_data[0].archived]);
    }
}

// Returns 'INTERRUPTED' for errors that should halt execution
const checkLink = (url, retries = 0, redirectCount = 0, method = 'HEAD', verbose = false) => {
    const https = require('https');
    const http = require('http');
    const { URL } = require('url');
    const chalk = require('chalk');

    const MAX_RETRIES = 3;
    const MAX_REDIRECTS = 10;
    const REDIRECT_CODES = [301, 302, 303, 307, 308];
    const SUCCESS_CODES = [200];

    return new Promise((resolve) => {
        let parsedUrl;
        try {
            parsedUrl = new URL(url);
        } catch {
            console.log(`Invalid URL: ${url}`);
            return resolve(null);
        }

        const client = parsedUrl.protocol === 'https:' ? https : http;

        // Add 'Referer': '<origin_url>' if the filehoster checks for referer
        const options = {
            method,
            timeout: 10000,
            headers: {
                'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:140.0) Gecko/20100101 Firefox/140.0',
                'Accept': '*/*',
                'Accept-Encoding': 'gzip, deflate, br',
                'Connection': 'keep-alive'
            }
        };

        const req = client.request(url, options, (res) => {
            // Sometimes we hit a rate limit
            if (res.statusCode === 426) {
                console.log(chalk.red('Received 426. Stopping Execution...'));
                res.destroy();
                return resolve('INTERRUPTED');
            }

            // Handle 405 Method Not Allowed by falling back to GET
            if (res.statusCode === 405 && method === 'HEAD') {
                if (verbose) console.log(`HEAD not allowed for ${url}, trying GET...`);
                res.destroy();
                return resolve(checkLink(url, retries, redirectCount, 'GET'));
            }

            if (REDIRECT_CODES.includes(res.statusCode)) {
                const location = res.headers.location;

                if (!location) {
                    if (verbose) console.log(`Redirect without location: ${url} (Status: ${res.statusCode})`);
                    res.destroy();
                    return resolve(null);
                }

                if (redirectCount >= MAX_REDIRECTS) {
                    if (verbose) console.log(`Too many redirects: ${url}`);
                    res.destroy();
                    return resolve(null);
                }

                const redirectUrl = new URL(location, url).href;

                if (verbose) process.stdout.write(`Redirecting: ${url} -> ${redirectUrl}\r`);

                res.destroy();
                return resolve(checkLink(redirectUrl, 0, redirectCount + 1));
            }

            if (SUCCESS_CODES.includes(res.statusCode)) {
                process.stdout.write("\r\x1b[K");
                console.log(chalk.green(`Valid: ${url}${redirectCount > 0 ? ` after ${redirectCount} redirect(s)` : ''}`));
                resolve(url);
            } else {
                process.stdout.write(chalk.red(`Invalid: ${url} (Status Code: ${res.statusCode})\r`));
                resolve(null);
            }

            res.destroy();
        });

        req.on('error', (err) => {
            if (verbose) {
                console.log(`\nError checking ${url}:`);
                console.log(`  Code: ${err.code || 'N/A'}`);
                console.log(`  Message: ${err.message}`);
                console.log(`  Syscall: ${err.syscall || 'N/A'}`);
                console.log(`  Address: ${err.address || 'N/A'}`);
                console.log(`  Port: ${err.port || 'N/A'}`);
            }

            switch (err.code) {
                case 'ENOTFOUND':
                    if (verbose) console.log(`DNS lookup failed for ${url}`);
                    return resolve(null);

                case 'ECONNREFUSED':
                    if (verbose) console.log(`Connection refused for ${url}`);
                    return resolve(null);

                case 'ECONNRESET':
                    if (verbose) console.log(`Connection reset by peer for ${url}`);
                    break;

                case 'ETIMEDOUT':
                    if (verbose) console.log(`Connection timed out for ${url}`);
                    break;

                case 'EPROTO':
                    if (verbose) console.log(`Protocol error for ${url}`);
                    break;
            }

            if (retries < MAX_RETRIES) {
                if (verbose) console.log(`Retrying ${url}... Attempt ${retries + 1}`);
                return resolve(checkLink(url, retries + 1, redirectCount, method));
            } else {
                process.stdout.write(chalk.red(`Failed to scan ${url} after ${MAX_RETRIES} retries!\r`));
                resolve(null);
            }
        });

        req.setTimeout(60000, () => {
            console.log(chalk.red(`Request timed out after 60 seconds for ${url}`));
            req.destroy();
            resolve('INTERRUPTED');
        });

        req.end();
    });
}


module.exports = {
    insertLink,
    parseGitHubUrl,
    insertMetadata,
    checkLink
}