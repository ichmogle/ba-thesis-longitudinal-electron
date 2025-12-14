const fs = require("fs");
const path = require("path");

function generateSyntheticLockfile(dir) {
    const pkg_json_path = path.join(dir, "package.json");
    const node_modules_path = path.join(dir, "node_modules");

    if (!fs.existsSync(node_modules_path)) {
        return false;
    }

    const package_json = JSON.parse(fs.readFileSync(pkg_json_path, "utf-8"));

    function collectPackages(module_dir, prefix = "node_modules") {
        const packages = {};

        if (!fs.existsSync(module_dir)) return packages;

        for (const entry of fs.readdirSync(module_dir)) {
            const entry_path = path.join(module_dir, entry);

            let stat;
            try {
                stat = fs.lstatSync(entry_path);
            } catch {
                continue;
            }

            if (!stat.isDirectory()) {
                continue;
            }

            if (entry.startsWith("@")) {
                Object.assign(
                    packages,
                    collectPackages(entry_path, path.join(prefix, entry))
                );
                continue;
            }

            const pkg_path = path.join(entry_path, "package.json");
            if (!fs.existsSync(pkg_path)) continue;

            try {
                const pkg = JSON.parse(fs.readFileSync(pkg_path, "utf-8"));
                let pkg_key = path.join(prefix, entry);
                if (entry.startsWith('.')) {
                    // Weird formatting where the module folder looks like '.<version>@<package_name>'
                    pkg_key = path.join(prefix, entry.split('@').slice(-1)[0]);
                }

                const minimal_entry = {
                    version: pkg.version,
                };

                if (pkg.dependencies && Object.keys(pkg.dependencies).length > 0) {
                    minimal_entry.dependencies = pkg.dependencies;
                }

                packages[pkg_key] = minimal_entry;

                const nested_module_folder = path.join(entry_path, "node_modules");
                Object.assign(
                    packages,
                    collectPackages(nested_module_folder, path.join(pkg_key, "node_modules"))
                );
            } catch {
                console.warn(`Skipping invalid package.json at ${pkg_path}`);
                const pkg_key = path.join(prefix, entry);
                const minimal_entry = {
                    version: '*',
                    dependencies: {}
                };
                packages[pkg_key] = minimal_entry;
            }
        }

        return packages;
    }

    const lockfile = {
        name: package_json.name,
        version: package_json.version,
        lockfileVersion: 3,
        requires: true,
        packages: {
            "": {
                name: package_json.name,
                version: package_json.version,
                license: package_json.license,
                dependencies: package_json.dependencies || {},
            },
            ...collectPackages(node_modules_path),
        },
    };

    const output_file = path.join(dir, "package-lock.json");
    fs.writeFileSync(output_file, JSON.stringify(lockfile, null, 2));
    return true;
}

function findFirstPartyNodeModules(dir, app_name) {
    const node_modules_dir = path.join(dir, "node_modules");
    if (!fs.existsSync(node_modules_dir)) return [];

    let pkg_name = "";
    let dependencies = null;
    const package_json_path = path.join(dir, "package.json");
    if (fs.existsSync(package_json_path)) {
        const pkg = JSON.parse(fs.readFileSync(package_json_path, "utf-8"));
        pkg_name = pkg.name || "";
        dependencies = {
            ...(pkg.dependencies || {}),
            ...(pkg.devDependencies || {}),
            ...(pkg.optionalDependencies || {}),
        };
    } else {
        throw new Error(`No package.json found at ${package_json_path}`);
    }

    const FIRST_PARTY_SCOPES = new Set([
        "@app",
        "@main",
        "@renderer",
        "@preload",
        "@core",
        "@common",
        "@ui",
        "@entry",
        "@shared",
    ]);
    if (app_name) FIRST_PARTY_SCOPES.add(`@${app_name}`);
    if (pkg_name) FIRST_PARTY_SCOPES.add(`@${pkg_name}`);


    if (dependencies) {
        for (const [dep, version] of Object.entries(dependencies)) {
            if (version.startsWith("workspace:")
                || version.startsWith("file:")
                || version.startsWith("link:")) {
                FIRST_PARTY_SCOPES.add(dep.split('/')[0]);
            }
        }
    }

    function isFirstParty(name) {
        return FIRST_PARTY_SCOPES.has(name.split('/')[0]);
    }

    const first_party_modules = [];

    const top_level_modules = fs.readdirSync(node_modules_dir, { withFileTypes: true });
    for (const module of top_level_modules) {
        if (!module.isDirectory()) continue;
        const potential_scope = module.name;

        if (potential_scope.startsWith("@")) {
            if (isFirstParty(potential_scope)) {
                const scope_dir = path.join(node_modules_dir, potential_scope);
                const scoped_modules = fs.readdirSync(scope_dir, { withFileTypes: true });
                for (const scoped_module of scoped_modules) {
                    if (scoped_module.isDirectory()) {
                        first_party_modules.push(path.join(scope_dir, scoped_module.name));
                    }
                }
            }
        }
    }

    return first_party_modules;
}

module.exports = {
    generateSyntheticLockfile,
    findFirstPartyNodeModules
};