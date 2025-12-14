const fs = require('fs-extra');
const path = require('path');
const chalk = require('chalk');
const { execSync } = require('child_process');

const {
    asyncIdentifyFile,
    findNearestFile,
    findFileGlob,
    moveDirContents
} = require('../common/util');

// Aims to emulate functionality of " strings filePath | grep -i '...' "
function _searchForElectronVersionsInFile(filePath) {
    const buffer = fs.readFileSync(filePath);
    let current = '';
    const minLength = 10;

    // Match Chromium and Electron versions via "Chrome/44.0.2403.125 App/0.31.0" in the Electron binary
    const electron_chrome_regex = new RegExp(/chrome(?: v|\/)?(\d+\.\d+\.\d+\.\d+) \w+(?: v|\/)?(\d+\.\d+\.\d+(?:-[\w\d.-]+)?)/, 'i');
    const only_electron_regex = new RegExp(/Electron v(\d+\.\d+\.\d+(?:-[\w\d.-]+)?)/, 'i');
    const alternate_electron_chrome_regex = new RegExp(/chrome(?: v|\/)?%s \w+(?: v|\/)?(\d+\.\d+\.\d+(?:-[\w\d.-]+)?)/, 'i');
    const chromium_regex = new RegExp(/chrome\/(\d+\.\d+\.\d+\.\d+)/, 'i');

    // Match node.js versions via "node.js/v20.18.1"
    const nodejs_regex = new RegExp(/node\.js\/v(\d+\.\d+\.\d+)/, 'i');
    const alternate_nodejs_regex = new RegExp(/https:\/\/nodejs\.org\/download\/release\/v(\d+\.\d+\.\d+)/, 'i');

    // Matches V8 versions via "13.2.152.38-electron.0"
    const v8_regex = new RegExp(/(\d+\.\d+\.\d+(?:\.\d+)?)-electron\.0/, 'i');

    let electron = null, chrome = null, nodejs = null, v8 = null;
    // Collect all chars in printable ASCII range until unprintable reached
    for (const byte of buffer) {
        const char = String.fromCharCode(byte);
        if (/[\x20-\x7E]/.test(char)) {
            current += char;
        } else {
            if (current.length >= minLength) {
                let electron_chrome_match, chromium_match, nodejs_match, v8_match;
                if (electron_chrome_match = current.match(electron_chrome_regex)) {
                    chrome = electron_chrome_match[1];
                    electron = electron_chrome_match[2];
                } else if (electron_match = current.match(only_electron_regex) || current.match(alternate_electron_chrome_regex)) {
                    electron = electron_match[1];
                } else if (chromium_match = current.match(chromium_regex)) {
                    chrome = chromium_match[1];
                } else if (nodejs_match = current.match(nodejs_regex) || current.match(alternate_nodejs_regex)) {
                    nodejs = nodejs_match[1];
                } else if (v8_match = current.match(v8_regex)) {
                    v8 = v8_match[1];
                }
            }
            current = '';
        }
    }

    return {
        electron,
        chrome,
        nodejs,
        v8
    };
};

async function findElectronVersionsAndExecutable(dir, suppress_logging = false) {
    try {
        // Matches electron version strings of the form 'Electron v<version>', 'Electron/<version>' and 'Chrome/<version> <app_name>/<version>'
        const grep_pattern = '(chrome([[:space:]]v|/)([0-9]+\\.[0-9]+\\.[0-9]+\\.[0-9]+|%s)[[:space:]]\\w+|electron)([[:space:]]v|/)[0-9]+\\.[0-9]+\\.[0-9]+(-[[:alnum:]\\.-]+)?';
        const grep_command = `grep -r -E -i --exclude="*.map" "${grep_pattern}" "${dir}" 2>&1`; // '2>&1' because `grep -r` sends desired output to stderr
        let output;
        try {
            output = execSync(grep_command, {
                encoding: 'utf8',
                maxBuffer: 1024 * 1024 * 10
            }).toString();
        } catch (error) {
            if (error.status === 2) {
                output = error.stdout || '';
            } else {
                throw error;
            }
        }

        const file_paths = output.split('\n').filter(line => line.trim() !== '').map(line => {
            const match = line.match(/grep: (.*?): binary file matches/);
            if (match && match[1]) {
                return match[1];
            }
            return "";
        }).filter(Boolean);

        for (const file_path of file_paths) {
            const mime_type = await asyncIdentifyFile(file_path);
            if (!['application/x-dosexec', 'application/x-pie-executable', 'application/x-mach-binary', 'application/x-sharedlib', 'application/x-executable', 'application/x-elf', 'application/java-vm'].includes(mime_type)) {
                // console.log(chalk.red(`Filtered out: ${file_path} with mime-type: ${mime_type}`));
                continue;
            }

            const electron_versions = _searchForElectronVersionsInFile(file_path);

            if (!(electron_versions && electron_versions.electron)) {
                // console.log(chalk.red("Found no electron version in: " + file_path + " with mime-type: " + mime_type));
                continue;
            }

            if (electron_versions) return {
                versions: electron_versions,
                binary_path: file_path
            };
        }
    } catch (error) {
        // Grep found nothing
        if (error.status === 1) {
            if (!suppress_logging) console.log(chalk.red('Found no executable containing an electron version.'));
            return { versions: null, binary_path: "" };
        }

        throw error;
    }
    return { versions: null, binary_path: "" };
};

async function readFuses(executable_path) {
    // 'npx @electron/fuses read' has problems with paths containing '.app'
    const read_fuses_command = `cd '${path.dirname(executable_path)}'; npx @electron/fuses read --app '${path.basename(executable_path)}'`;
    const output = execSync(read_fuses_command, {
        encoding: 'utf8'
    }).toString();

    const fuses = output.split('\n').filter(line => line.trim() !== '').map(line => {
        const match = line.match(/^\s*(\w+)\s+is\s+(Enabled|Disabled)$/);
        if (match) {
            return {
                [match[1]]: match[2] === 'Enabled'
            };
        }
        return null;
    }).filter(Boolean).reduce((acc, curr) => ({ ...acc, ...curr }), {});

    return fuses;
};

async function inferCreationDate(directory, downloaded_file) {
    const today = new Date();
    const download_date = fs.statSync(downloaded_file).mtime;
    const electron_release_date = new Date('2013-07-15');

    const app_asar = findNearestFile('app.asar', directory);
    let app_date = null;
    if (app_asar) {
        app_date = fs.statSync(app_asar).mtime;
    } else if (!app_asar) {
        if (package_json = findNearestFile('package.json', directory)) {
            app_date = fs.statSync(package_json).mtime;
        }
    }

    // Filter out dates, that are clearly not the original creation date
    if (app_date && !(app_date.toDateString() === today.toDateString()
        || app_date < electron_release_date
        || app_date.toDateString() === download_date.toDateString())) {
        return app_date;
    }

    const all_files = findFileGlob('**', directory, 'node_modules', true);
    for (const file of all_files) {
        const file_date = fs.statSync(file).mtime;

        if (!(file_date.toDateString() === today.toDateString()
            || file_date < electron_release_date
            || file_date.toDateString() === download_date.toDateString())) {
            return file_date;
        }
    }
    return null;
};

// Returns:
// -1 if a < b
//  0 if a == b
//  1 if a > b
function compareVersions(a, b) {
    // Compares alphanumerically by version string parts, as e.g.
    // "0.0.0-rc.1" < "0.0.0-rc.2"
    // "0.18.0-alpha" < "0.18.0-beta"

    const prerelease_order = {
        'dev': 0,
        'canary': 1,
        'alpha': 2,
        'beta': 3,
        'rc': 4
    }

    // Splits versions into comparable alphabetic or numerical tokens, e.g. "4.0.0-rc10" -> ['4', '0', '0', 'rc', '10']
    const splitVersion = v =>
        v.split(/[._-]/).flatMap(part =>
            part.match(/(\d+|[a-zA-Z]+)/g).map(token =>
                /^\d+$/.test(token) ? parseInt(token, 10) : token.toLowerCase()
            )
        );

    const parts_a = splitVersion(a);
    const parts_b = splitVersion(b);
    const max_length = Math.max(parts_a.length, parts_b.length);

    for (let i = 0; i < max_length; i++) {
        let part_a = parts_a[i];
        let part_b = parts_b[i];

        // Because "1.0.0" should be older than "1.0.0-beta", but "1.0.0" < "1.0.0.1"
        if (part_a === undefined) {
            return typeof part_b === "string" ? 1 : -1;
        } else if (part_b === undefined) {
            return typeof part_a === "string" ? -1 : 1;
        }

        if (typeof part_a === typeof part_b) {
            if (typeof part_a === "number") {
                if (part_a < part_b) return -1;
                if (part_a > part_b) return 1;
            } else {
                const rank_a = Object.prototype.hasOwnProperty.call(prerelease_order, part_a) ? prerelease_order[part_a] : Number.POSITIVE_INFINITY;
                const rank_b = Object.prototype.hasOwnProperty.call(prerelease_order, part_b) ? prerelease_order[part_b] : Number.POSITIVE_INFINITY;

                if (rank_a !== rank_b) {
                    return rank_a < rank_b ? -1 : 1;
                } else {
                    // If same rank (or both unknown), fallback to lexicographical
                    if (part_a < part_b) return -1;
                    if (part_a > part_b) return 1;
                }
            }
        } else {
            // Numbers take precedence over strings
            return typeof part_a === "string" ? -1 : 1;
        }
    }

    return 0;
}

function _group(array, keyFn) {
    const map = new Map();
    for (const item of array) {
        const key = keyFn(item);
        if (!map.has(key)) map.set(key, []);
        map.get(key).push(item);
    }
    return map;
}

// Sorts releases, which have the same release date, by version in ascending order
// This is needed, because postgres' version sorting isn't consistent
function sortReleasesWithinSameDate(releases) {
    const grouped = _group(releases, r => r.creation_date.toISOString());

    const sortedGroups = Array.from(grouped.entries()).map(([, group]) => {
        return group.length > 1
            ? group.slice().sort((a, b) => compareVersions(a.version, b.version))
            : group;
    });

    return sortedGroups.flat();
}

function _findBranchPoint(releases, current_release, current_index) {
    // Find the latest committed, highest versioned release that has a version < current version

    let branch_point = releases[0];

    for (let i = 0; i < current_index; i++) {
        if (compareVersions(releases[i].version, current_release.version) < 0
            && compareVersions(releases[i].version, branch_point.version) > 0) {
            branch_point = releases[i];
        }
    }

    return branch_point;
}

async function storeInGit(table_name, git_dir, suppress_logging = true) {
    const simpleGit = require('simple-git').default;
    const { pg, db } = require('../common/database');

    if (!suppress_logging) console.log(chalk.underline.blue(`\nStoring extracted releases in git repository:`));

    let releases = [];
    try {
        const query = pg.as.format('SELECT version, creation_date, location FROM longitudinal_data.$1:name WHERE location IS NOT NULL ORDER BY creation_date', [table_name]);
        releases = await db.manyOrNone(query);
    } catch (error) {
        console.log(`Something went wrong while trying to retrieve app releases from longitudinal_data.${table_name}`, error);
        pg.end();
        process.exit(1);
    }
    releases = sortReleasesWithinSameDate(releases);

    const git = simpleGit(git_dir);
    await git.init(['--initial-branch=main']);

    // We keep track of the highest versioned release which should always be on main
    let latest_main_release = null;
    const created_branches = new Set();
    created_branches.add('main');

    let branch_count = 0;
    for (let i = 0; i < releases.length; i++) {
        const current_release = releases[i];

        if (!suppress_logging) process.stdout.write(chalk.blue(`${i + 1}/${releases.length}: Committing release ${current_release.version} (${current_release.creation_date.toISOString().split('T')[0]}) ... `));

        // Always start from the assumption that we are on the main branch
        let branch = "main";
        if (!latest_main_release || (compareVersions(current_release.version, latest_main_release.version) > 0)) {
            // This is the case for strictly linear release histories, where always date_1 < date_2 && version_1 < version_2
            latest_main_release = current_release;
        } else {
            // If that is not the case, we found a potential backport or LTS release, 
            //  so webranch off from the last appropriate version into "feature" branch

            // Creating a new, version-specific branch each time might seem excessive, 
            //  as it produces a lot of "unnecessary" branches, however this avoids misattribution without much overhead 
            //  and gives us a simple metric to measure "branch-complexity" by just counting branches
            branch = `branch-${current_release.version}`;
            branch_count++;
        }

        if (!created_branches.has(branch)) {
            const branch_point = _findBranchPoint(releases, current_release, i);
            await git.checkout(branch_point.version, ['--force']);
            await git.checkoutLocalBranch(branch);
            created_branches.add(branch);
        } else if (i > 0) {
            await git.checkout(branch, ['--force']);
        }

        // Completely clean up before inserting new version
        for (const content of fs.readdirSync(git_dir)) {
            if (content !== '.git') {
                fs.rmSync(path.resolve(git_dir, content), {
                    recursive: true,
                    force: true
                });
            }
        }

        // Move content from location to git folder and clean up old location
        moveDirContents(current_release.location, git_dir);
        fs.rmSync(current_release.location, { recursive: true, force: true });

        const update_location_query = pg.as.format('UPDATE longitudinal_data.$1:name SET location=$2 WHERE version=$3',
            [table_name, git_dir, current_release.version]);
        await db.none(update_location_query);

        await git.add('.');
        await git.commit(`v${current_release.version}`);
        await git.addTag(current_release.version);

        if (!suppress_logging) console.log(chalk.green(`on branch ${branch}`));
    }
    if (branch_count > 0) {
        console.log(chalk.yellow(`Release branched ${branch_count} times. Please review`));
    }
};

module.exports = {
    findElectronVersionsAndExecutable,
    readFuses,
    inferCreationDate,
    storeInGit,
    sortReleasesWithinSameDate,
    compareVersions
};