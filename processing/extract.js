const path = require('path');
const { extractFull } = require('node-7z');
const { execSync } = require('child_process');
const fs = require('fs-extra');

const { findNearestFile, asyncIdentifyFile, findFileByMimeType, findFileGlob } = require('../common/util');

const extractFullPromise = async (archive, output) => {
    const a = extractFull(archive, output, { $bin: path.resolve(__dirname, './extractors/7zz') });
    return new Promise((resolve, reject) => {
        a.on('end', resolve);
        a.on('error', reject);
    });
};

// Some extractions don't translate Windows file paths correctly leading to paths like:
// 'resources\app.asar' (Only observed with .rdata files and some zips so far)
const refactorWindowsFileStructure = async (directory) => {
    if (!(fs.existsSync(directory))) return;

    const affected_files = fs.readdirSync(directory, { withFileTypes: true })
        .map(entry => path.join(directory, entry.name))
        .filter(entry => entry.includes('\\'));

    for (var file_path of affected_files) {
        const new_file_path = file_path.replaceAll('\\', '/');
        fs.ensureDirSync(path.dirname(new_file_path));

        if (!fs.existsSync(new_file_path)) {
            fs.renameSync(file_path, new_file_path);
        } else {
            fs.rmSync(file_path);
        }
    }
}

const extract = async (file_path, mime_type, dest_dir, suppress_logging = false, clean_up = false) => {
    if (!suppress_logging) console.log('Extracting', file_path, 'to', dest_dir);

    // MSI need special extractor
    if (mime_type == 'application/x-msi') {
        let err = false;
        try {
            const msiextract_bin = path.resolve(__dirname, './extractors/msiextract');
            execSync(`${msiextract_bin} "${file_path}" -C "${dest_dir}"`,
                { stdio: ['ignore', 'ignore', 'pipe'] }
            );
        } catch (error) {
            err = true;
            if (!suppress_logging) console.error(error);
        }
        return err ? false : dest_dir;
    } else {
        let err = false;

        // For "Inno Setup" installers the usual .exe extraction routine doesn't work
        if (mime_type == 'application/x-dosexec') {
            let is_inno_setup_installer = false;
            try {
                is_inno_setup_installer = execSync(`grep "Inno Setup" "${file_path}" 2>&1`, {
                    encoding: 'utf8'
                }).toString().includes('binary file matches');
            } catch (error) {
                if (error.status !== 1) {
                    err = true;
                    if (!suppress_logging) console.error(error);
                }
            }

            if (is_inno_setup_installer) {
                try {
                    const innoextract_bin = path.resolve(__dirname, './extractors/innoextract');
                    execSync(`${innoextract_bin} --silent -e ${file_path} -d ${dest_dir} ${suppress_logging ? '' : '2>/dev/null'}`);
                } catch (error) {
                    err = true;
                    if (!suppress_logging) console.error(error);
                }
                return err ? false : dest_dir;
            }
        }

        await extractFullPromise(file_path, dest_dir).catch((e) => {
            // Ignore some warnings that still produce valid files
            if (e.message && !(e.message.includes('Headers Error') || e.message.includes('ignored') || e.message.includes('unknown error'))) {
                err = true;
                if (!suppress_logging) console.log(e);
            }
        });
        if (err) return false;

        // Many archives contain additional archives themselves, which we also need to extract.
        const findAndExtract = async (glob, suppress_logging) => {
            const match = findNearestFile(glob, dest_dir, false, true);
            if (match) {
                // Some methods have problems working with hidden directories
                let output_folder = (path.basename(match) + '_extracted').replace('.', '_');
                return await extract(
                    match,
                    (await asyncIdentifyFile(match)),
                    path.join(dest_dir, output_folder),
                    suppress_logging,
                    clean_up
                );
            }
        };

        const findByMimeAndExtract = async (mime_type, clean_up = false) => {
            const found_file = await findFileByMimeType(mime_type, dest_dir);
            if (!found_file) return;

            let output_folder = (path.basename(found_file) + '_extracted').replace('.', '_');
            const extracted = await extract(
                found_file,
                mime_type,
                path.join(dest_dir, output_folder),
                suppress_logging,
                clean_up
            );
            if (clean_up) fs.rmSync(found_file);
            return extracted;
        }

        switch (mime_type) {
            // GZIP and XZ archives usually contain a tarball. Sometimes TAR as well.
            case 'application/gzip':
            case 'application/x-xz':
            case 'application/x-tar':
            case 'application/x-bzip2': {
                let tarball_extracted = await findAndExtract('*.tar', suppress_logging);
                if (!tarball_extracted) tarball_extracted = await findByMimeAndExtract('application/x-tar');
                if (tarball_extracted) {
                    if (clean_up && (tar = findNearestFile('*.tar', dest_dir, false, true))) fs.rmSync(tar);
                    return tarball_extracted;
                };
                
                if (!findNearestFile('package.json', dest_dir)) {
                    // We also encountered nested gzip archives a few times
                    const gzip_extracted = await findByMimeAndExtract('application/gzip');
                    if (gzip_extracted) {
                        if (clean_up && (gzip = findNearestFile('*.gz', dest_dir, false, true))) fs.rmSync(gzip);
                        return gzip_extracted;
                    }

                    // And application/x-cpio without file delimitors
                    const cpio_extracted = await findByMimeAndExtract('application/x-cpio');
                    if (cpio_extracted) return cpio_extracted;
                }
                break;
            }

            // DEBs contain a `control.tar.gz` and a `data.tar.*`, the latter being the one we are interested in.
            case 'application/vnd.debian.binary-package': {
                const data_archive_extracted = await findAndExtract('data.*', suppress_logging);
                if (data_archive_extracted) {
                    if (clean_up) fs.rmSync(findNearestFile('data.*', dest_dir, false, true));
                    return data_archive_extracted;
                }
                break;
            }

            // If we manage to extract an EXE, it can contain all kinds of stuff.
            case 'application/x-dosexec': {
                const nupkg_extracted = await findAndExtract('*.nupkg', suppress_logging);
                if (nupkg_extracted) {
                    if (clean_up) fs.rmSync(findNearestFile('*.nupkg', dest_dir, false, true));
                    return nupkg_extracted;
                }

                // NSIS installers contain a folder `$PLUGINSDIR` with the actual app archive inside.
                const nsis_extracted = await findAndExtract('$PLUGINSDIR/*.7z', suppress_logging);
                if (nsis_extracted) {
                    if (clean_up) fs.rmSync(findNearestFile('$PLUGINSDIR', dest_dir, true, true), { recursive: true });
                    return nsis_extracted;
                }

                // Some .exes don't properly extract the first time and leave a .rdata file
                const rdata_extracted = await findAndExtract('.rdata', suppress_logging);
                if (rdata_extracted) {
                    if (clean_up) fs.rmSync(findNearestFile('.rdata', dest_dir, false, true));
                    await refactorWindowsFileStructure(rdata_extracted, clean_up);
                    return rdata_extracted;
                }
                break;
            }

            // RPM archives usually contain a *.cpio archive.
            case 'application/x-rpm': {
                const cpio_extracted = await findAndExtract('*.cpio', suppress_logging);
                if (cpio_extracted) {
                    if (clean_up) fs.rmSync(findNearestFile('*.cpio', dest_dir, false, true));
                    return cpio_extracted;
                }
                break;
            }

            // Apparently some zip releases are exe, dmg or AppImage in disguise
            case 'application/zip':
            case 'application/x-7z-compressed': {
                if (!findNearestFile('package.json', dest_dir, 'node_modules') || !findNearestFile('app.asar', dest_dir, 'node_modules')) {
                    if ((alt_path = (findFileGlob('*package.json*', dest_dir, 'node_modules') || findFileGlob('*app.asar*', dest_dir, 'node_modules')))
                        && alt_path.includes('\\')) {
                        await refactorWindowsFileStructure(dest_dir, clean_up);
                        return dest_dir;
                    }

                    const exe_extracted = await findAndExtract('*.exe', suppress_logging);
                    if (exe_extracted) {
                        if (clean_up) fs.rmSync(findNearestFile('*.exe', dest_dir, false, true));
                        return exe_extracted;
                    }

                    const dmg_extracted = await findAndExtract('*.dmg', suppress_logging);
                    if (dmg_extracted) {
                        if (clean_up) fs.rmSync(findNearestFile('*.dmg', dest_dir, false, true));
                        return dmg_extracted;
                    }

                    const deb_extracted = await findAndExtract('*.deb', suppress_logging);
                    if (deb_extracted) {
                        if (clean_up) fs.rmSync(findNearestFile('*.deb', dest_dir, false, true));
                        return deb_extracted;
                    }

                    const appimage_extracted = await findAndExtract('*.AppImage', suppress_logging);
                    if (appimage_extracted) {
                        if (clean_up) fs.rmSync(findNearestFile('*.AppImage', dest_dir, false, true));
                        return appimage_extracted;
                    }
                    
                    const elf_extracted = await findByMimeAndExtract('application/x-elf', clean_up);
                    if (elf_extracted) return elf_extracted;

                    const nupkg_extracted = await findAndExtract('*.nupkg', suppress_logging);
                    if (nupkg_extracted) {
                        if (clean_up) fs.rmSync(findNearestFile('*.nupkg', dest_dir, false, true));
                        return nupkg_extracted;
                    }

                    const zip_extracted = await findAndExtract('*.zip', suppress_logging);
                    if (zip_extracted) {
                        if (clean_up) fs.rmSync(findNearestFile('*.zip', dest_dir, false, true));
                        return zip_extracted;
                    }

                    const pkg_extracted = await findAndExtract('*.pkg', suppress_logging);
                    if (pkg_extracted) {
                        if (clean_up) fs.rmSync(findNearestFile('*.pkg', dest_dir, false, true));
                        return pkg_extracted;
                    }
                }
                break;
            }
            
            // .pkg releases have a really funky structure...
            case 'application/x-xar': {
                const first_payload_extracted = await findAndExtract('Payload*', suppress_logging);
                if (first_payload_extracted) {
                    const old_payload_file = findFileGlob('Payload*', dest_dir, first_payload_extracted);
                    fs.rmSync(old_payload_file);

                    const second_payload_extracted = await findAndExtract('Payload*', suppress_logging);
                    if (second_payload_extracted) {
                        return second_payload_extracted;
                    } else {
                        return first_payload_extracted;
                    }
                }
                break;
            }

            // Sometimes, .dmg archives can contain the actual .pkg
            case 'application/zlib': {
                const pkg_extracted = await findAndExtract('*.pkg', suppress_logging);
                if (pkg_extracted) {
                    if (clean_up) fs.rmSync(findNearestFile('*.pkg', dest_dir, false, true));
                    return pkg_extracted;
                }
                break;
            }
        }
        return dest_dir;
    }
};

module.exports = { extract };
