const fs = require('fs');
const path = require('path');
const yaml = require('js-yaml');
const cheerio = require('cheerio');

const { db } = require('../common/database');
const { octokit } = require('../common/octokit');
const {
    merge,
    uniqueByKey,
    cleanupSlug
} = require('../common/util');

async function main() {
    console.time('collect-apps');

    // ---------------------------------------------------------
    // Collect from Electron app list.
    // ---------------------------------------------------------

    console.log('Collecting apps from Electron app list…');

    // Clone `https://github.com/electron/apps.git` into `apps`.
    // Check out `commit e7897933ec8ba56802ee39ed0850e7c42762a9f5`, before some .yml files were broken
    const apps_list_dir = path.resolve(__dirname, 'apps/apps');

    const apps_from_list = fs
        .readdirSync(apps_list_dir)
        .map((slug) => path.resolve(apps_list_dir, slug, slug + '.yml'))
        .filter((filepath) => fs.existsSync(filepath))
        .map((filepath) => ({
            ...yaml.load(fs.readFileSync(filepath, 'utf-8')),
            slug: path.basename(filepath, '.yml'),
        }))
        .map((doc) => ({
            slug: cleanupSlug(doc.slug),
            name: doc.name,
            url: doc.website,
            repository: doc.repository ? doc.repository.replace(/\.git$/, '').replace(/\/$/, '') : undefined,
        }));

    console.log(`Found ${apps_from_list.length} apps in the list.`);

    // ---------------------------------------------------------
    // Collect from Static electronjs.org apps page.
    // ---------------------------------------------------------

    // Expects a webpage snapshot of 'https://www.electronjs.org/apps'
    const STATIC_ELECTRONJS_PAGE = 'electronjs_apps.htm'

    console.log('Collecting apps from electronjs app showcase…');

    let apps_from_showcase = [];
    const html = fs.readFileSync(path.resolve(__dirname, STATIC_ELECTRONJS_PAGE), 'utf-8');
    const $ = cheerio.load(html);

    $('.appCard_CrMO').each((i, elem) => {
        const app_field = $(elem);

        const name = app_field.find('.appName_Xs2Q').text().replace(/\s+/g, ' ').trim();

        let website, repo;

        app_field.find('.button-group--block a').each((i, link) => {
            const text = $(link).text().toLowerCase();

            if (text.includes('website')) {
                website = $(link).attr('href');
            } else if (text.includes('repo')) {
                repo = $(link).attr('href');
            }
        });

        let slug = cleanupSlug(name);
        if (!slug) {
            slug = website ?
                cleanupSlug(website.replace(/^https?:\/\//i, "")) :
                cleanupSlug(repo.replace(/^https?:\/\/github\.com\//i, ""));
        }

        apps_from_showcase.push({
            slug: slug,
            name: name,
            url: website,
            repository: repo,
        })
    });

    console.log(`Found ${apps_from_showcase.length} apps in the showcase.`);

    // ---------------------------------------------------------
    // Collect from GitHub tags.
    // ---------------------------------------------------------

    console.log('Collecting apps from GitHub tags…');

    // Paginate is limited to 1000 items, which I'm hitting when searching with 'topic:electron+stars:>50'.
    // So instead we search in batches:
    const starRanges = [50, 100, 200, 500, 1000, 100000];

    const getAppsInStarRange = async (minStars, maxStars) => {
        return await octokit.paginate(
            'GET /search/repositories', {
            q: `topic:electron+stars:${minStars}..${maxStars}`,
            sort: 'stars',
            order: 'desc',
            per_page: 100,
        },
            (response) =>
                response.data.map((repo) => ({
                    slug: cleanupSlug(repo.full_name),
                    name: repo.name,
                    url: repo.homepage != '' ? repo.homepage : null,
                    repository: repo.html_url,
                }))
        );
    };

    let github_apps = [];
    for (let i = 0; i < starRanges.length - 1; i++) {
        const apps_in_range = await getAppsInStarRange(starRanges[i], starRanges[i + 1]);
        github_apps = [...github_apps, ...apps_in_range];
    }

    console.log(`Found ${github_apps.length} apps on GitHub.`);

    // ---------------------------------------------------------
    // Merge and insert into DB.
    // ---------------------------------------------------------

    console.log('Merging results…');

    let apps = merge(uniqueByKey(apps_from_list, 'url'), uniqueByKey(apps_from_showcase, 'url'), 'url');
    apps = merge(uniqueByKey(apps, 'repository'), uniqueByKey(github_apps, 'repository'), 'repository');
    console.log(`After deduplication, ${apps.length} apps are remaining.`);

    console.log('Inserting into database…');

    await db
        .task((t) => {
            const queries = apps.map((a) =>
                t.none(
                    'INSERT INTO apps(slug, name, url, repository) VALUES(${slug}, ${name}, ${url}, ${repository}) ON CONFLICT(slug) DO UPDATE SET name=EXCLUDED.name, url=COALESCE(EXCLUDED.url,apps.url), repository=COALESCE(EXCLUDED.repository,apps.repository)',
                    a
                )
            );

            return t.batch(queries);
        })
        .catch((e) => console.error(e));

    console.log('Done.');
    console.timeEnd('collect-apps');
}

main();