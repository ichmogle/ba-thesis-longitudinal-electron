// This script requires an extracted npm_all.zip in 'data/' from https://storage.googleapis.com/osv-vulnerabilities/index.html?prefix=npm/
const { readdirSync, readJsonSync } = require('fs-extra');
const { resolve } = require('path');

const { pg, db } = require('../common/database')

const ADVISORY_FILES_DIR = "data/npm_all";

async function main() {
    const all_advisory_files = readdirSync(ADVISORY_FILES_DIR);

    for (const advisory_file of all_advisory_files) {
        const advisory_data = readJsonSync(resolve(ADVISORY_FILES_DIR, advisory_file));

        const id = advisory_data.id;
        const published = new Date(advisory_data.published);
        const package_name = advisory_data.affected[0].package.name;
        let severity = null;
        if (advisory_data.database_specific && advisory_data.database_specific.severity) {
            severity = advisory_data.database_specific.severity.toLowerCase();
        }

        await db.none(`
            INSERT INTO npm_advisories(id, published, package_name, severity) VALUES ($1, $2, $3, $4)
            ON CONFLICT(id) 
            DO UPDATE SET published=EXCLUDED.published, package_name=EXCLUDED.package_name, severity=EXCLUDED.severity;
            `,
            [
                id,
                published,
                package_name,
                severity
            ]
        );

        const aliases = advisory_data.aliases || null;
        if (!aliases) continue;

        for (let alias of aliases) {
            alias = alias.trim();

            if (alias.startsWith('GHSA')) {
                await db.none(`
                    INSERT INTO npm_advisories(id, published, aliases, package_name, severity) 
                    VALUES ($1, $2, ARRAY[$3], $4, $5)
                    ON CONFLICT(id) 
                    DO UPDATE SET
                        published = EXCLUDED.published,
                        aliases = array_append(npm_advisories.aliases, $3),
                        package_name = $4,
                        severity = EXCLUDED.severity;
                `,
                    [
                        alias,
                        published,
                        id,
                        package_name
                    ]
                );
            }
        }
    }

    pg.end();
}

main();