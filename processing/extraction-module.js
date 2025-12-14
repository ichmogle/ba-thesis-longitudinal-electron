const fs = require('fs-extra');
const path = require('path');
const chalk = require('chalk');
const glob = require('glob');
const { xxhash64 } = require('hash-wasm');
const asar = require('@electron/asar');
const { Worker, isMainThread, parentPort, workerData } = require('worker_threads');
const os = require('os');
const emitter = require('events');
const getFolderSize = require('get-folder-size').default;

const {
    asyncIdentifyFile,
    findNearestFile,
    findFileGlob,
    moveDirContents
} = require('../common/util');
const {
    extract
} = require('./extract');
const {
    pg,
    db,
    createTableInSchema
} = require('../common/database');
const {
    findElectronVersionsAndExecutable,
    readFuses,
    inferCreationDate
} = require('./processing-helpers');

// REDUCE THIS IF THE MAIN PROCESS GETS KILLED BY THE OS
const numCPUs = os.cpus().length;
emitter.defaultMaxListeners = numCPUs;
const BASE_DIR = 'data/longitudinal';

async function collectElectronInformation(directory, worker_id, platform) {
    let electron_versions = null, electron_fuses = null, binary_path = "";
    try {
        ({ versions: electron_versions, binary_path: binary_path } = await findElectronVersionsAndExecutable(directory, true));
    } catch (err) {
        console.error(err);
        console.log(chalk.yellow(`${worker_id}: Failed to determine electron version for ${path.basename(directory)}`));
    }

    if (electron_versions && binary_path && electron_versions.electron && electron_versions.electron.split('.').map(Number)[0] >= 12) {
        // Files ending with '.app' can get misinterpreted as macOS-style app bundles
        if (platform !== 'mac' && binary_path.endsWith('.app')) {
            const old_path = binary_path;
            binary_path = binary_path.replace(/\.app$/, "");
            fs.renameSync(old_path, binary_path);
        }
        try {
            electron_fuses = await readFuses(binary_path);
        } catch {
            console.log(chalk.yellow(`${worker_id}: Failed to read fuses for ${path.basename(directory)}`));
        }
    }
    return [electron_versions, electron_fuses];
}

async function deleteDir(directory) {
    if (!fs.existsSync(directory)) return;
    try {
        await fs.rm(directory, { recursive: true });
    } catch (error) {
        console.error(`Unable to delete directory ${directory}: ${error}`);
    }
};

// Instead of completely throwing away files that are not source code,
// we collect file hashes to at least observe change
// or potentially correlate Electron/Chromium/Nodejs/V8 versions with them
async function collectFileHashes(directory, tmp) {
    let main_dir = findNearestFile('*.app', directory, true);

    if (!main_dir) {
        const v8_snapshot_bin = findNearestFile('v8_context_snapshot.bin', directory, false);
        main_dir = v8_snapshot_bin ? path.dirname(v8_snapshot_bin) : undefined;
    }

    if (!main_dir) return;

    const EXCLUDE_PATTERNS = [
        // '**/snapshot_blob.bin', '**/v8_context_snapshot.bin', '**/v8_context_snapshot.x86_64.bin',
        // '**/chrome_100_percent.pak', '**/chrome_200_percent.pak', '**/resources.pak',
        // '**/vk_swiftshader_icd.json',
        // '**/chrome_crashpad_handler', '**/chrome-sandbox',
        '**/icudtl.dat',
        '**/PkgInfo',
        '**/*.plist',
        '**/version',
        '**/RELEASES',
        '**/*.asar',
        '**/locales/**', '**/_locales/**',
        '**/*.lproj/**',
        '**/_CodeSignature/**', '**/CodeResources',
        '**/*com.apple*',
        '**/*.desktop',
        '**/app-update.yml',
        '**/squirrel.exe', '**/elevate.exe',
        '**/*.{admx,adml}',
        '**/package-type',
        '**/*.{dll,so,dylib}', '**/*.so.*',
        '**/*gitignore',
        '**/*.{p7s,sig,asc}',
        '**/*.{pdb,dSYM}',
        '**/*.{png,jpg,jpeg,svg,tiff,gif,WebP}',
        '**/*.{mp3,mp4,wav,webm,ogg}',
        '**/*.{icns,DirIcon,ico,nib}',
        '**/*LICENSE*', '**/*README*', '**/CHANGELOG*', '**/*.{md,txt,rtf,pdf}',
        '**/*.{ttf,otf,woff,woff2,fnt}',
    ];

    const found_files = glob.sync('**/*', {
        cwd: main_dir,
        absolute: true,
        ignore: EXCLUDE_PATTERNS,
        nodir: true,
        dot: true
    });

    const valid_files = found_files.filter(file => {
        try {
            const stat = fs.statSync(file);
            return stat.isFile();
        } catch {
            // Could be ENOENT (broken symlink), or ELOOP, or others
            return false;
        }
    })

    const file_hashes = {};
    for (const file of valid_files) {
        let file_buffer = fs.readFileSync(file);
        const file_hash = await xxhash64(file_buffer);
        file_hashes[path.basename(file)] = file_hash;
    }
    fs.writeFileSync(path.resolve(tmp, 'file_hashes.json'), JSON.stringify(file_hashes, null, 2));
};

function deleteLargeFiles(dirPath, maxSizeInBytes) {
    const entries = fs.readdirSync(dirPath, { withFileTypes: true });
    //console.log(entries);

    for (const entry of entries) {
        const fullPath = path.join(dirPath, entry.name);

        if (entry.isDirectory()) {
            if (!entry.name.includes('node_modules')) deleteLargeFiles(fullPath, maxSizeInBytes);
        } else if (entry.isFile()) {
            try {
                const stats = fs.statSync(fullPath);
                // 500MB, because nothing we're interested in should really be larger than that
                if (stats.size >= (maxSizeInBytes / 10)) {
                    fs.unlinkSync(fullPath);
                    // console.log(`Deleted: ${fullPath} (${stats.size} bytes)`);
                }
            } catch (err) {
                console.error(`Error processing file ${fullPath}:`, err);
            }
        }
    }
}

async function cleanUpDir(directory) {
    const folder_name = path.basename(directory);
    const tmp_dir = path.resolve('data/tmp/extracted', folder_name);
    fs.ensureDirSync(tmp_dir);

    let app_asar_path = findNearestFile('app.asar', directory);
    if (!app_asar_path) {
        // If no 'app.asar' was found, app probably has not been packed, 
        // so whole folder where package.json is located contains main app code
        const main_package_json = findFileGlob('package.json', directory, 'node_modules');
        if (main_package_json) {
            const main_dir = path.dirname(main_package_json);
            moveDirContents(main_dir, tmp_dir);
        }
    } else {
        try {
            asar.extractAll(app_asar_path, tmp_dir);
        } catch { /* empty */ } finally {
            fs.removeSync(app_asar_path);
        }
    }

    const asar_unpacked = findNearestFile('*.asar.unpacked', directory, true);
    if (asar_unpacked) {
        moveDirContents(asar_unpacked, tmp_dir);
    }

    const other_asars = findFileGlob('*.asar', directory, 'node_modules', true);
    for (const other_asar of other_asars) {
        // Exclude asars containing 'framework' code
        if (!['electron.asar', 'atom.asar', 'default_app.asar'].includes(path.basename(other_asar))) {
            const asar_output_dir = path.resolve(tmp_dir, path.basename(other_asar, '.asar'));
            fs.ensureDirSync(asar_output_dir);
            try {
                asar.extractAll(other_asar, asar_output_dir);
            } catch { /* empty */ }
        }
    }

    const asars_in_tmp = findFileGlob('*.asar', tmp_dir, 'node_modules', true);
    for (const tmp_asar of asars_in_tmp) {
        if (!['electron.asar', 'atom.asar', 'default_app.asar'].includes(path.basename(tmp_asar))) {
            const asar_output_dir = path.resolve(tmp_dir, path.basename(tmp_asar, '.asar'));
            fs.ensureDirSync(asar_output_dir);
            try {
                asar.extractAll(tmp_asar, asar_output_dir);
            } catch { /* empty */ }
            finally {
                fs.removeSync(tmp_asar);
            }
        }
    }

    await collectFileHashes(directory, tmp_dir);

    await deleteDir(directory);

    const maxSizeInBytes = 5 * 1024 * 1024 * 1024; // 1GB
    if (fs.readdirSync(tmp_dir).length <= 1) {
        return false;
    } else if (await getFolderSize.loose(tmp_dir) > maxSizeInBytes) {
        // This is needed, because we observed some extracted asars containing really huge (1GB+) weird hashed files
        deleteLargeFiles(tmp_dir, maxSizeInBytes);
    }

    fs.renameSync(tmp_dir, directory);
    fs.rmSync(tmp_dir, { recursive: true, force: true });

    if (fs.existsSync(path.resolve(directory, '.git'))) fs.rmSync(path.resolve(directory, '.git'), { recursive: true, force: true });
    if (fs.existsSync(path.resolve(directory, '.npmrc'))) fs.unlinkSync(path.resolve(directory, '.npmrc'));
    if (fs.existsSync(path.resolve(directory, 'yarn.lock'))) fs.unlinkSync(path.resolve(directory, 'yarn.lock'));
    if (fs.existsSync(path.resolve(directory, 'npm-shrinkwrap.json'))) fs.unlinkSync(path.resolve(directory, 'npm-shrinkwrap.json'));
    const found_gitignores = findFileGlob('.gitignore', directory, 'node_modules', true);
    if (found_gitignores.length > 0) {
        for (const file of found_gitignores) {
            if (fs.existsSync(file)) fs.unlinkSync(file);
        }
    }

    return true;
};

/**
 * Main extraction function that can be called from other modules
 * @param {Object} options - Configuration options
 * @param {string} options.table - Table name
 * @param {string} options.app - App name
 * @param {string} options.platform - Platform name
 * @returns {Promise<boolean>} - Results of the extraction process
 */
async function extractReleases(options) {
    const { table, app, platform } = options;

    try {
        const releases = await db.manyOrNone(`
            SELECT * FROM download_links."${table}"
            WHERE location IS NOT NULL;
        `);

        // Create output table and ensure it's empty
        const output_table = await createTableInSchema(app, platform, 'longitudinal_data', true);
        if (!output_table) {
            throw new Error(`Failed to create table ${app + '_' + platform}`);
        }
        await db.none(`DELETE FROM longitudinal_data."${output_table}";`);

        const worker_count = Math.min(numCPUs, releases.length);
        console.log(chalk.underline.blue(`Processing ${releases.length} versions using ${worker_count} workers`));

        // Round-robin assignment of files to workers
        const releases_chunks = Array(worker_count).fill().map(() => []);
        releases.forEach((release, index) => {
            releases_chunks[index % worker_count].push(release);
        });

        const extract_dir = path.join(BASE_DIR, 'extracted');
        fs.ensureDirSync(extract_dir);
        fs.emptyDirSync(extract_dir);

        // Create a promise for each worker
        const worker_promises = releases_chunks.map((chunk, index) => {
            return new Promise((resolve, reject) => {
                const worker = new Worker(__filename, {
                    workerData: {
                        releases: chunk,
                        output_dir: extract_dir,
                        table: output_table,
                        worker_id: index
                    }
                });

                worker.on('message', resolve);
                worker.on('error', reject);
                worker.on('exit', (code) => {
                    if (code !== 0) {
                        reject(new Error(`Worker stopped with exit code ${code}`));
                    }
                });
            });
        });

        // Wait for all workers to complete
        const results = await Promise.all(worker_promises);
        console.log(chalk.underline.blue('All versions processed!'));

        const combinedResults = results.flat();
        let successes = 0;
        for (const result of combinedResults) {
            if (result.success) {
                console.log(result.message);
                successes += 1;
            } else {
                console.log(result.message);
                const removal_query = pg.as.format('DELETE FROM longitudinal_data.$1:name WHERE version=$2', [
                    output_table,
                    result.version
                ]);
                await db.none(removal_query);
            }
        }

        if (successes == combinedResults.length) {
            console.log(chalk.underline.green(`Extracted ${successes}/${combinedResults.length} versions in total`));
            return true;
        } else if (successes !== 0) {
            console.log(chalk.underline.yellow(`Extracted ${successes}/${combinedResults.length} versions in total`));
        } else {
            console.log(chalk.underline.red(`Extracted ${successes}/${combinedResults.length} versions in total`));
        }
    } catch (err) {
        console.error('Error in extraction process:', err);
        throw err;
    }
    return false;
}

// Worker thread code
if (!isMainThread) {
    async function processReleases(releases, output_dir, table, worker_id) {
        const results = [];

        for (const release of releases) {
            try {
                const result = await extractRelease(release, output_dir, table, worker_id);
                results.push({
                    success: result.success,
                    version: release.version,
                    message: `${release.version}: ${result.message}`
                });
            } catch (error) {
                results.push({
                    success: false,
                    version: release.version,
                    message: `${release.version}: ${error.message}`
                });
            }
        }

        return results;
    }

    async function extractRelease(release, output_dir, table, worker_id) {
        const file_name = path.basename(release.location);
        console.log(`${worker_id}: Trying to extract ${file_name}…`);

        let extract_dir = path.join(output_dir, path.basename(release.location, path.extname(file_name)));
        fs.ensureDirSync(extract_dir);

        try {
            const mime_type = await asyncIdentifyFile(release.location);
            let extraction_success = false, max_attempts = 2;
            for (let attempt = 1; attempt <= max_attempts; attempt++) {
                try {
                    const suppress_logging = true;
                    extraction_success = await extract(release.location, mime_type, extract_dir, suppress_logging, false);
                    break;
                } catch (error) {
                    console.log(error);
                    if (error.message && error.message.includes('ETIMEDOUT')) {
                        await new Promise(resolve => setTimeout(resolve, 500 * attempt));
                    } else {
                        break;
                    }
                }
            }

            if (!extraction_success) {
                // await deleteDir(extract_dir);
                return {
                    success: false,
                    message: chalk.red(`Failed to extract ${file_name}`)
                };
            }

            let creation_date = release.creation_date;
            let electron_versions = null, electron_fuses = null;

            if (!creation_date) {
                creation_date = await inferCreationDate(extract_dir, release.location);
            }

            if (!creation_date) {
                return {
                    success: false,
                    message: chalk.red(`Unable to determine creation date`)
                }
            }

            const platform = table.split('_').splice(-1)[0];
            [electron_versions, electron_fuses] = await collectElectronInformation(extract_dir, worker_id, platform);

            if (!(electron_versions && electron_versions.electron)) {
                // await deleteDir(extract_dir);
                return {
                    success: false,
                    message: chalk.red(`Failed find electron version`)
                }
            }

            if (!(await cleanUpDir(extract_dir))) {
                return {
                    success: false,
                    message: chalk.red(`No electron app files remain after cleaning up ${extract_dir}`)
                }
            }

            const insert_query = pg.as.format(`
                INSERT INTO longitudinal_data.$1:name(version, location, creation_date, electron_version, electron_fuses, chromium_version, nodejs_version, v8_version)
                VALUES ($2, $3, $4, $5, $6, $7, $8, $9)
                ON CONFLICT(version) DO UPDATE SET location=EXCLUDED.location, creation_date=EXCLUDED.creation_date, electron_version=EXCLUDED.electron_version, electron_fuses=EXCLUDED.electron_fuses, chromium_version=EXCLUDED.chromium_version, nodejs_version=EXCLUDED.nodejs_version, v8_version=EXCLUDED.v8_version
                `, [
                table,
                release.version,
                extract_dir,
                creation_date,
                electron_versions.electron,
                electron_fuses,
                electron_versions.chrome,
                electron_versions.nodejs,
                electron_versions.v8
            ]);
            await db.none(insert_query);

            return {
                success: true,
                message: chalk.green(`Successfully extracted ${file_name} to ${extract_dir}`)
            };
        } catch (error) {
            console.log(error);
            // await deleteDir(extract_dir);
            throw error;
        }
    }

    // Start processing the chunk assigned to this worker
    processReleases(workerData.releases, workerData.output_dir, workerData.table, workerData.worker_id)
        .then(results => {
            parentPort.postMessage(results);
            pg.end();
        })
        .catch(err => {
            console.error(`Error in worker ${workerData.worker_id}:`, err);
            process.exit(1);
        });
}

// Export the main function
module.exports = {
    extractReleases
};