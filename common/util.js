// Merge arrays `a` and `b`, discarding items from `b` with a `prop` that already exists in `a`.
// Taken from: https://stackoverflow.com/a/41919138
const merge = (a, b, prop) => a.filter((aa) => !b.find((bb) => aa[prop] === bb[prop])).concat(b);

// Remove duplicate array elements by key.
// Adapted after: https://stackoverflow.com/a/36744732
const uniqueByKey = (arr, key) =>
    arr.filter((el, index, self) => !el[key] || index === self.findIndex((e) => e[key] === el[key]));

// Count the occurrences of `char` in `str`.
// Adapted after: https://stackoverflow.com/a/10671743
const characterOccurrencesInString = (char, str) =>
    typeof str !== 'string' ? Infinity : (str.match(new RegExp(char, 'g')) || []).length;

// Find the nearest file (i.e. the one with the fewest slashes, starting from `dir` and descending recursively into
// child directories) matching `file_glob` in `dir`.
const findNearestFile = (file_glob, dir, also_find_directories = false, limit_depth = false) => {
    const glob = require('glob');

    let matches;
    if (!limit_depth) {
        matches = glob.sync(`**/${file_glob}`, {
            cwd: dir,
            absolute: true,
            nodir: !also_find_directories,
            dot: true
        });
    } else {
        // Sometimes, we don't want to search too deep, lest we find something irrelevant 
        // (e.g. an archive during extraction)
        matches = glob.sync(`**/${file_glob}`, {
            cwd: dir,
            absolute: true,
            nodir: !also_find_directories,
            maxDepth: 3,
            dot: true
        });
    }

    return matches.reduce((acc, cur) => {
        return characterOccurrencesInString('/', cur) < characterOccurrencesInString('/', acc) ? cur : acc;
    }, undefined);
};

const findFileByMimeType = async (mime_type, dir) => {
    const glob = require('glob');
    const { fileTypeFromFile } = require('file-type');

    const files = glob.sync(`**/**`, {
        cwd: dir,
        absolute: true,
        nodir: true,
        maxDepth: 2
    });

    let found_file = null;
    for (const file of files) {
        const file_type = await fileTypeFromFile(file);
        if (file_type && file_type.mime === mime_type) {
            found_file = file;
            break;
        }
    }

    return found_file;
}

// Internal function, use downloadFile() instead.
const _downloadFile = async (url, path, filename) => {
    const { DownloaderHelper } = require('node-downloader-helper');

    const dl = new DownloaderHelper(url, path, {
        retry: { maxRetries: 3, delay: 500 },
        override: false,
        fileName: filename ? { name: filename, ext: false } : undefined
    });
    const res = new Promise((resolve, reject) => {
        dl.on('end', resolve);
        dl.on('error', reject);
    });
    dl.start().catch(err => console.error(err));
    return res;
};

// Download the file at `url` to the folder `path` and return the path of the downloaded file.
const downloadFile = async (url, path, filename = '') => {
    let dl_error = false;
    const { filePath: dl_path } =
        (await _downloadFile(url, path, filename).catch((e) => {
            console.log(e);
            dl_error = true;
        })) || {};
    if (dl_error) return false;
    return dl_path;
};

const asyncIdentifyFile = async (file_path) => {
    const path = require('path');
    const { fileTypeFromFile } = require('file-type');

    const KNOWN_EXTENSIONS = {
        '.appimage': 'application/vnd.appimage',
        '.deb': 'application/vnd.debian.binary-package',
        '.gz': 'application/gzip',
        '.zip': 'application/zip',
        '.xz': 'application/x-xz',
        '.tar': 'application/x-tar',
        '.exe': 'application/x-dosexec',
        '.msi': 'application/x-msi',
        '.rpm': 'application/x-rpm',
        '.cpio': 'application/x-cpio',
        '.pkg': 'application/x-xar',
        '.dmg': 'application/zlib',
    };

    const extension = path.extname(file_path).toLowerCase();
    if (Object.keys(KNOWN_EXTENSIONS).includes(extension)) return KNOWN_EXTENSIONS[extension];

    try {
        return (await fileTypeFromFile(file_path)).mime;
    } catch {
        return 'application/octet-stream';
    }
};

// Finds nearest file matching 'file_glob' in 'dir', excluding files in exclude_dir
// If find_all=true, returns all files instead of nearest
const findFileGlob = (file_glob, dir, exclude_dir = "", find_all = false) => {
    const { statSync } = require('fs-extra');
    const { globSync } = require('glob');

    let ignore = ["**/._*"];
    if (exclude_dir) ignore.push(`**/${exclude_dir}/**`);

    let matches = globSync(`**/${file_glob}`, {
        cwd: dir,
        ignore: ignore,
        absolute: true,
        dot: true,
        nodir: true
    });

    matches = matches.filter(file => {
        try {
            const stat = statSync(file);
            return stat.isFile();
        } catch {
            // Could be ENOENT (broken symlink), or ELOOP, or others
            return false;
        }
    })

    if (find_all) {
        return matches;
    } else {
        return matches.reduce((acc, cur) => {
            return characterOccurrencesInString('/', cur) < characterOccurrencesInString('/', acc) ? cur : acc;
        }, undefined);
    }
}

const cleanupSlug = (slug) => slug.replace('/', '_').replace(/\s+/g, '-').replace(/[^A-Za-z0-9_-]/g, '').toLowerCase();

const moveDirContents = (src, dest) => {
    const fs = require('fs-extra');
    const path = require('path');

    fs.ensureDirSync(dest);

    const content = fs.readdirSync(src, { withFileTypes: true });
    for (const item of content) {
        const src_path = path.join(src, item.name);
        const dest_path = path.join(dest, item.name);
        try {
            if (item.isDirectory() && fs.pathExistsSync(dest_path)) {
                // Recurse to not overwrite all contents of existing subdirectory
                moveDirContents(src_path, dest_path);
            } else {
                fs.moveSync(src_path, dest_path, { overwrite: true })
            }
        } catch (error) {
            console.error(`Error moving ${item.name} to ${dest}: ${error}`);
        }
    }
}

const silenceFunction = async (func) => {
    const saved_console_log = console.log;
    const saved_stdout_write = process.stdout.write;
    const saved_stderr_write = process.stderr.write;
    console.log = () => { };
    process.stdout.write = () => { };
    process.stderr.write = (err) = {};

    try {
        return await func();
    } finally {
        console.log = saved_console_log;
        process.stdout.write = saved_stdout_write;
        process.stderr.write = saved_stderr_write;
    }
}

const downloadFileWithProgress = (url, output_dir, file_name, multibar, download_count) => {
    const { DownloaderHelper } = require('node-downloader-helper');

    return new Promise((resolve, reject) => {
        const dl = new DownloaderHelper(url, output_dir, {
            retry: { maxRetries: 3, delay: 500 },
            override: false,
            fileName: file_name ? { name: file_name, ext: false } : undefined,
            headers: {
                'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36'
            }
        });

        let bar;

        dl.on('progress', stats => {
            const downloaded_mb = Math.round(stats.downloaded / (1024 * 1024));
            const total_mb = Math.round(stats.total / (1024 * 1024));
            const speed_in_mb = Math.round(stats.speed / (1024 * 1024));
            
            if (!bar) {
                bar = multibar.create(total_mb, 0, {
                    file: file_name,
                    speed: speed_in_mb,
                    count: download_count
                });
            }

            bar.update(downloaded_mb, {
                speed: speed_in_mb
            });
        });

        dl.on('end', () => {
            if (bar) {
                bar.update(bar.getTotal(), { speed: 0 });
                bar.stop();
            }
            resolve(dl.downloadedFilePath);
        });

        dl.on('error', (err) => {
            if (bar) bar.stop();
            reject(err);
        });

        dl.start().catch(reject);
    });
};

// Fix for console flooding problem from: https://github.com/npkgz/cli-progress/issues/59#issuecomment-1364853913
const cliProgress = require('cli-progress');
const { MultiBar } = cliProgress;
class FixedMultiBar extends MultiBar {
    create(total, startValue, payload) {
        this.cleanup();
        return super.create(total, startValue, payload);
    }

    cleanup() {
        const bars = this.bars;

        if (bars.length > 3) {
            for (let i = 0, to = bars.length - 3; i < to; i++) {
                const inst = bars[i];

                if (inst && !inst.isActive) {
                    this.remove(inst);
                } else {
                    break;
                }
            }
        }
    }
}

function secondsToDaysHoursMinutesSeconds(seconds) {
    let minutes = Math.floor(seconds / 60);
    seconds = Math.round(seconds % 60);
    let hours = Math.floor(minutes / 60);
    minutes = minutes % 60;
    let days = Math.floor(hours / 24);
    hours = hours % 24;

    return {days: days, hours: hours, minutes: minutes, seconds: seconds};
}

module.exports = {
    merge,
    uniqueByKey,
    findNearestFile,
    characterOccurrencesInString,
    downloadFile,
    asyncIdentifyFile,
    findFileGlob,
    cleanupSlug,
    moveDirContents,
    silenceFunction,
    findFileByMimeType,
    downloadFileWithProgress,
    FixedMultiBar,
    secondsToDaysHoursMinutesSeconds
};
