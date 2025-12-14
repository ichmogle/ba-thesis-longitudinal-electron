const fs = require('fs-extra');
const path = require('path');
const child_process = require('child_process');

const { findFileGlob } = require('../common/util');
const { db } = require('../common/database');
const { octokit } = require('../common/octokit');
const { generateSyntheticLockfile } = require('../analysis/analysis-helpers');

const logFilteredDependency = async (table, app_version, file, dependency, dependency_version, reason) => {
    const filtered_dependency = {
        file: file,
        name: dependency,
        version: dependency_version,
        reason: reason
    };

    const update_query = `
        UPDATE longitudinal_data."${table}"
        SET filtered_dependencies = COALESCE(filtered_dependencies, '[]'::jsonb) 
            || jsonb_build_array($1::jsonb)
        WHERE version='${app_version}';
    `;
    await db.none(update_query, [JSON.stringify(filtered_dependency)]);
}

const handleDependencyIssue = async (dir, error_message, table, app_version, first_party_modules) => {
    let target = null;
    let mode = null;
    let reason = '';

    // PATHSPEC case
    let match = error_message.match(/error:\s+pathspec\s+'([^']+)'/i);
    if (match) {
        target = '#' + match[1];
        mode = 'strip_hash';
        reason = 'invalid pathspec';
    }

    // ETARGET / E404 / invalid repo / ENOVERSIONS / Invalid Version
    if (!target) {
        if (match = error_message.match(/404\s+['"]?(@?[^'"\s@/]+\/?[^'"\s@]*)@/)) {
            target = match[1].toLowerCase();
            mode = 'remove';
            reason = 'E404';
        } else if (match = error_message.match(/ls-remote.*[/@]([^/\s]+?)(?:\.git)?(?:\s|$)/)) {
            target = match[1].toLowerCase();
            mode = 'remove';
            reason = 'invalid repository';
        } else if (match = error_message.match(/No matching version found for ['"]?(@?[^'"\s@/]+\/?[^'"\s@]*)@/)) {
            target = match[1].toLowerCase();
            mode = 'replace_version';
            reason = 'ETARGET';
        } else if (match = error_message.match(/No versions available for ['"]?(@?[^'"\s@/]+\/?[^'"\s@]*)/)) {
            target = match[1].toLowerCase();
            mode = 'remove';
            reason = 'ENOVERSIONS';
        } else if (match = error_message.match(/Invalid Version: ([^\s]+)/)) {
            target = match[1];
            mode = 'replace_version';
            reason = 'Invalid Version';
        } else if (match = error_message.match(/[/]([^/]+?)\.(?:tgz|tar\.gz|zip)\b/)) {
            target = match[1];
            mode = 'replace_version';
            reason = 'ENOENT';
        }
    }

    if (!target) {
        console.error(`Could not determine target from error: ${error_message}`);
        return false;
    }

    const files = [];
    const main_package = path.resolve(dir, 'package.json');
    const normalized_target = target.replace(/\.js$/, '');

    // We search in only first-party modules first to not delete modules 
    // overly aggresively, especially in third-party modules
    try {
        const content = fs.readFileSync(main_package, 'utf8');
        if (content.includes(normalized_target)) {
            files.push(main_package);
        }
    } catch { /* */ }
    if (first_party_modules.length > 0) {
        const grep_cmd = `grep -r -i --include="package.json" "${normalized_target}" `
            + `${first_party_modules.map(dir => `"${dir}"`).join(' ')} 2>&1`;

        let output = '';
        try {
            output = child_process.execSync(grep_cmd, {
                encoding: 'utf8',
                maxBuffer: 1024 * 1024 * 10,
            }).toString();
        } catch (error) {
            if (error.status === 2) {
                output = error.stdout || '';
            } else if (error.status !== 1) {
                throw error;
            }
        }

        if (output.trim()) {
            for (const line of output.split('\n').filter(Boolean)) {
                const [file] = line.split(':');
                if (file.endsWith('package.json') && fs.existsSync(file)) {
                    files.push(file);
                }
            }
        }
    }
    if (files.length === 0) {
        const grep_cmd = `grep -r -i --include="package.json" "${normalized_target}" "${dir}" 2>&1`;

        let output = '';
        try {
            output = child_process.execSync(grep_cmd, {
                encoding: 'utf8',
                maxBuffer: 1024 * 1024 * 10,
            }).toString();
        } catch (error) {
            if (error.status === 2) {
                output = error.stdout || '';
            } else if (error.status !== 1) {
                throw error;
            }
        }

        if (output.trim()) {
            for (const line of output.split('\n').filter(Boolean)) {
                const [file] = line.split(':');
                if (file.endsWith('package.json') && fs.existsSync(file)) {
                    files.push(file);
                }
            }
        }
    }

    if (files.length === 0) return false;

    let succeeded = false;
    for (const file of files) {
        try {
            const pkg = JSON.parse(fs.readFileSync(file, 'utf8'));
            let modified = false;

            if (mode === 'replace_version'
                && pkg.version === target || pkg.version === normalized_target) {
                pkg.version = '0.0.0';
                modified = true;
                succeeded = true;
                reason += ' - pkg version -> 0.0.0';
            }

            for (const section of ['dependencies', 'peerDependencies', 'optionalDependencies', 'bundledDependencies']) {
                if (!pkg[section]) continue;
                for (const [dep, version] of Object.entries(pkg[section])) {
                    const dep_match =
                        dep.toLowerCase() === normalized_target ||
                        dep.toLowerCase() === normalized_target.replace(/\.js$/, '');
                    const version_match =
                        typeof version === 'string' &&
                        (version.includes(target) ||
                            version.includes(normalized_target));

                    if (dep_match || version_match) {
                        if (mode === 'remove') {
                            delete pkg[section][dep];
                            modified = true;
                            succeeded = true;
                            await logFilteredDependency(table, app_version, path.relative(dir, file), dep, version, reason);
                        } else if (mode === 'replace_version') {
                            if (pkg[section][dep] === "*") {
                                delete pkg[section][dep];
                                reason += " -> removed";
                            } else {
                                const actual_version = await findInstalledPackageVersion(dir, dep);
                                if (actual_version && actual_version !== pkg[section][dep]) {
                                    pkg[section][dep] = actual_version;
                                    reason += ` -> replaced with ${actual_version}`;
                                } else {
                                    pkg[section][dep] = "*";
                                    reason += " -> replaced with *";
                                }
                            }
                            modified = true;
                            succeeded = true;
                            await logFilteredDependency(table, app_version, path.relative(dir, file), dep, version, reason);
                        } else if (mode === 'strip_hash') {
                            if (typeof version === 'string' && version.includes(`${target}`)) {
                                pkg[section][dep] = version.replace(`${target}`, '');
                                modified = true;
                                succeeded = true;
                                await logFilteredDependency(table, app_version, path.relative(dir, file), dep, version, reason);
                            }
                        }
                    }
                }
            }

            if (modified) fs.writeFileSync(file, JSON.stringify(pkg, null, 2) + '\n', 'utf8');
        } catch (err) {
            console.error(`Failed to fix ${target} in ${file}:`, err.message);
        }
    }

    return succeeded;
};

const findInstalledPackageVersion = (dir, dependency) => {
    const package_json = findFileGlob(dependency + '/package.json', dir);

    if (!(package_json && fs.existsSync(package_json))) return null;

    const json_object = JSON.parse(fs.readFileSync(package_json));
    return json_object?.version || null;
}

const cleanPackageJson = async (dir, table, app_version) => {
    const package_json = path.resolve(dir, 'package.json');
    if (!fs.existsSync(package_json)) {
        // console.log(`${dir}: Found no package.json.`);
        return null;
    }

    const json_object = JSON.parse(fs.readFileSync(package_json));

    // Delete entries that can make install / audit fail
    delete json_object.scripts;
    delete json_object.engines;
    delete json_object.devEngines;
    delete json_object.workspaces;
    delete json_object.packageManager;

    // We only care about dependencies, that are actually present in the release version
    delete json_object.devDependencies;

    // Try to adjust problematic dependencies
    for (const dependency_type of ['dependencies', 'peerDependencies', 'optionalDependencies', 'bundledDependencies']) {
        const json_dep = json_object[dependency_type];
        if (json_dep) {
            for (const dependency in json_dep) {
                const version = json_dep[dependency];

                let reason = '';
                if (version.includes('workspace:')) {
                    const loc = version.split('workspace:')[1];
                    json_object[dependency_type][dependency] = `file:${loc}`;
                    reason = 'workspace protocol';
                }
                else if (version.includes('patch:')) {
                    const patch_match = version.match(/npm(?:%3A|:)([^#]+)#/);
                    if (patch_match) {
                        json_object[dependency_type][dependency] = patch_match[1];
                        reason = 'patch protocol -> unpatched version';
                    } else {
                        json_object[dependency_type][dependency] = '*';
                        reason = 'patch protocol -> * fallback';
                    }
                }
                else if (version.includes('link:')) {
                    const loc = version.split('link:')[1];
                    json_object[dependency_type][dependency] = `file:${loc}`;
                    reason = 'link protocol';
                }
                else if (version.startsWith('git+ssh://')) {
                    // official semver RegEx... (https://semver.org/#is-there-a-suggested-regular-expression-regex-to-check-a-semver-string)
                    const version_match = version.match(/(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-((?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*)(?:\.(?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*))*))?(?:\+([0-9a-zA-Z-]+(?:\.[0-9a-zA-Z-]+)*))?/);
                    if (version_match) {
                        json_object[dependency_type][dependency] = version_match[0];
                        reason = `git+ssh -> found version ${version_match[0]}`;
                    } else {
                        json_object[dependency_type][dependency] = '*';
                        reason = 'git+ssh -> * version';
                    }
                }
                else if (version.includes('catalog:')) {
                    const actual_version = await findInstalledPackageVersion(dir, dependency);
                    if (actual_version) {
                        json_object[dependency_type][dependency] = actual_version;
                        reason = `catalog -> found version ${actual_version}`;
                    } else {
                        json_object[dependency_type][dependency] = '*';
                        reason = 'catalog -> * version';
                    }
                }
                else if (version.includes('github:')) {
                    const actual_version = await findInstalledPackageVersion(dir, dependency);
                    if (actual_version) {
                        json_object[dependency_type][dependency] = actual_version;
                        reason = `github: -> found version ${actual_version}`;
                    }
                }
                // Matches user/repo or user/repo#branch
                else if (/^[^:/\s]+\/([^/\s#]+)(?:#[^/\s]+)?$/.test(version)) {
                    const actual_version = await findInstalledPackageVersion(dir, dependency);
                    if (actual_version) {
                        json_object[dependency_type][dependency] = actual_version;
                        reason = `github shorthand -> found version ${actual_version}`;
                    } else {
                        json_object[dependency_type][dependency] = '*';
                        reason = `github shorthand -> * version`;
                    }
                }

                if (reason !== '') {
                    await logFilteredDependency(table, app_version, 'package.json', dependency, version, reason);
                }
            }
        }
    }

    fs.writeFileSync(package_json, JSON.stringify(json_object, null, 2), (error) => {
        console.error(error);
    });
    return package_json;
}

const audit = async (dir, release, table, first_party_modules = [], force = false) => {
    const found_package_json = await cleanPackageJson(dir, table, release.version);
    if (!found_package_json) return null;

    if (first_party_modules.length > 0) {
        for (const module_path of first_party_modules) {
            await cleanPackageJson(module_path, table, release.version);
        }
    }

    // .npmrc config files and yarn.lock can cause trouble
    const npmrc_path = findFileGlob('.npmrc', dir, 'node_modules');
    if (npmrc_path) fs.unlinkSync(npmrc_path);
    const yarn_lock_path = findFileGlob('yarn.lock', dir, 'node_modules');
    if (yarn_lock_path) fs.unlinkSync(yarn_lock_path);

    // First, we try to synthetically generate a package-lock.json just from the actual node_modules
    // However, this is only possible, if there is a node_modules folder and the code base doesn't use bundling
    // otherwise we will likely miss a lot of packages
    let synth_gen_result = false;
    let lockfile_gen_method = 'synthetic';
    if (!(release.bundled_code && Object.keys(release.bundled_code).length > 0)) {
        synth_gen_result = generateSyntheticLockfile(dir);
    }

    // If this doesn't work, because there is no node_modules folder, we try to generate it via the npm cli
    if (!synth_gen_result) {
        // await preparePackageJson(path, found_package_json, table, release.version);

        try {
            // Note that --omit=dev doesn't work in conjunction with --package-lock-only, which is why we have to remove devDependencies beforehand
            const args = ['i', '--package-lock-only', '--ignore-scripts', '--legacy-peer-deps'];
            if (force) args.push('--force');
            child_process.execFileSync('npm', args, {
                env: { PATH: process.env.PATH },
                cwd: dir,
                stdio: ['ignore', 'ignore', 'pipe'],
                timeout: 1000 * 60 * 5,
            });
            lockfile_gen_method = 'npm';
        } catch (error) {
            const stderr = (error.stderr || '').toString();

            // console.log(stderr);

            if (stderr.includes('E404')
                || stderr.includes('error code 128')
                || stderr.includes('ETARGET')
                || stderr.includes('ENOVERSIONS')
                || stderr.includes('error: pathspec')
                || stderr.includes('Invalid Version')
                || stderr.includes('ENOENT')) {
                if (await handleDependencyIssue(dir, stderr, table, release.version, first_party_modules)) {
                    return audit(dir, release, table);
                }
            } else if (stderr.includes('EBADPLATFORM')) {
                // We'd like to avoid using --force as much as possible, but here we have no choice
                return audit(dir, release, table, first_party_modules, true);
            }

            throw error;
        }
    }

    let output = null;
    try {
        output = child_process
            .execFileSync('npm', ['audit', '--json', '--ignore-scripts'], {
                env: { PATH: process.env.PATH },
                cwd: dir,
                timeout: 1000 * 60 * 5
            })
            .toString()
            .trim();
    } catch (error) {
        // If it finds vulns, `npm audit` will exit with a non-zero exit code, causing `execFileSync()` to fail. 
        // So now we need to grab the process output from the error -.-
        output = error.stdout.toString().trim();
    }

    const log_method_query = `
        UPDATE longitudinal_data."${table}"
        SET filtered_dependencies = COALESCE(filtered_dependencies, '[]'::jsonb)
            || jsonb_build_array(jsonb_build_object('method', '${lockfile_gen_method}'))
        WHERE version='${release.version}';
    `;
    await db.none(log_method_query);

    try {
        return JSON.parse(output);
    } catch (e) {
        console.error(e);
        return null;
    }
};

async function dependencyAnalysis(release, dir, table, first_party_modules) {
    const npm_audit = await audit(dir, release, table, first_party_modules);

    if (Object.prototype.hasOwnProperty.call(npm_audit, 'error')) throw new Error(npm_audit.message);

    const ghsa_id_regex = /GHSA-[a-z0-9]{4}-[a-z0-9]{4}-[a-z0-9]{4}/;
    // const mal_id_regex = /MAL-[0-9]{4}-[0-9]*/;
    // const gsd_id_regex = /GSD-[0-9]{4}-[0-9]*/;

    let vulnerabilities_at_release = {
        info: 0,
        low: 0,
        moderate: 0,
        high: 0,
        critical: 0,
        total: 0,
        ids: [],
        cwes: null
    };

    let update_date = null;
    let vulnerabilities_at_next_version = null;
    if (release.successor) {
        update_date = (await db.oneOrNone(`SELECT creation_date FROM longitudinal_data."${table}" WHERE version = '${release.successor}'`)).creation_date;
        vulnerabilities_at_next_version = structuredClone(vulnerabilities_at_release);
    }

    let vulnerabilities_now = structuredClone(vulnerabilities_at_release);

    const cwes_at_release = new Set();
    const cwes_at_next_version = new Set();
    const cwes_now = new Set();

    const audit_report = {};

    // We count vulnerability severities not in the same way as `npm audit`, 
    // namely per vulnerable dependency, not only the maximal severity, 
    // but the total vulnerabilities
    // and we also disregard duplicate severities because of transitive dependencies.
    let mal_ids = [];
    for (const [dependency_name, vulnerable_dependency] of Object.entries(npm_audit.vulnerabilities)) {
        for (const [, vulnerability] of Object.entries(vulnerable_dependency.via)) {
            // entry of type "string" in "via" field means the vulnerability is transitive (the package uses a vulnerable dependency)
            if (typeof vulnerability === "string" || !vulnerability.url) continue;

            if (!(dependency_name in audit_report)) {
                audit_report[dependency_name] = {
                    "severity": vulnerable_dependency.severity,
                    "isDirect": vulnerable_dependency.isDirect,
                    "fixAvailable": vulnerable_dependency.fixAvailable == false ? false : true,
                    "range": vulnerable_dependency.range,
                    "via": []
                }
            }

            let advisory_id_match = vulnerability.url.match(ghsa_id_regex)
            // || vulnerability.url.match(gsd_id_regex) 
            // || vulnerability.url.match(mal_id_regex);
            if (!advisory_id_match) {
                console.log(`Advisory URL ${vulnerability.url} uses unknown ID format`);
                continue;
            }

            // Query our own copy of the OSV database for the published date and alias
            let advisory_data = await db.oneOrNone(`
                SELECT * FROM npm_advisories
                WHERE id='${advisory_id_match[0]}'
            `);
            if (!advisory_data) {
                // Fall back to querying the GitHub advisory database
                const { data } = await octokit.request(
                    "GET /advisories/{ghsa_id}",
                    { ghsa_id: advisory_id_match[0] }
                );

                if (data) {
                    advisory_data = { published: data.published_at };
                    await db.none(`
                        INSERT INTO npm_advisories(id, published) 
                        VALUES ($1, $2) ON CONFLICT(id) DO NOTHING;`,
                        [
                            advisory_id_match[0],
                            data.published_at
                        ]
                    )
                } else {
                    continue;
                }
            }

            // if (advisory_data.id.startsWith('MAL')) mal_ids.push(advisory_data.id);
            if (advisory_data.aliases) {
                for (const alias of advisory_data.aliases) {
                    if (alias.startsWith('MAL')) mal_ids.push(alias);
                }
            }

            audit_report[dependency_name].via.push({
                "url": vulnerability.url,
                "severity": vulnerability.severity,
                "cwe": vulnerability.cwe,
                "cvss": vulnerability.cvss,
                "range": vulnerability.range,
                "published": advisory_data.published
            });

            vulnerabilities_now[vulnerability.severity]++;
            vulnerabilities_now['total']++;
            vulnerabilities_now['ids'].push(advisory_data.id);
            vulnerability.cwe.forEach(cwe => cwes_now.add(cwe));

            // Advisory was published before the release of this app-version
            if (advisory_data.published < release.creation_date) {
                vulnerabilities_at_release[vulnerability.severity]++;
                vulnerabilities_at_release['total']++;
                vulnerabilities_at_release['ids'].push(advisory_data.id);
                vulnerability.cwe.forEach(cwe => cwes_at_release.add(cwe));
            }
            // Or the next version
            if (update_date && (advisory_data.published < (new Date(update_date)))) {
                vulnerabilities_at_next_version[vulnerability.severity]++;
                vulnerabilities_at_next_version['total']++;
                vulnerabilities_at_next_version['ids'].push(advisory_data.id);
                vulnerability.cwe.forEach(cwe => cwes_at_next_version.add(cwe));
            }
        }
    }

    // Specifically note vulnerabilites that match 'MAL-*' as malicious
    if (mal_ids.length > 0) {
        await db.none(`
            UPDATE longitudinal_data."${table}"
            SET mal_dependencies = $1
            WHERE version = '${release.version}'
        `, [mal_ids]);
    }

    // We also collect a list of all dependencies + version for later analysis
    const dependency_list = {};

    const package_lockfile = JSON.parse(fs.readFileSync(path.resolve(dir, 'package-lock.json')));
    for (const [package, metadata] of Object.entries(package_lockfile.packages)) {
        if (!package) continue;
        dependency_list[package] = metadata.version;
    }

    vulnerabilities_now.cwes = Array.from(cwes_now);
    vulnerabilities_at_release.cwes = Array.from(cwes_at_release);
    if (release.successor) vulnerabilities_at_next_version.cwes = Array.from(cwes_at_next_version);

    const advisories = {
        "release": vulnerabilities_at_release,
        "next-version": vulnerabilities_at_next_version,
        "now": vulnerabilities_now,
    };
    const dependencies = {
        "num": npm_audit.metadata.dependencies,
        "list": dependency_list
    };

    return [advisories, dependencies, audit_report];
}

module.exports = { dependencyAnalysis };
