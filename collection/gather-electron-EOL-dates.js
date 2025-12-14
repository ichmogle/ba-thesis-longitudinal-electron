const cheerio = require('cheerio');

const { db } = require('../common/database');

async function scrapeEOLDates() {
    const url = "https://www.electronjs.org/docs/latest/tutorial/electron-timelines";

    const content = await (await fetch(url)).text();
    const $ = cheerio.load(content);

    const eol_dates = $('tbody tr').map((_, el) => ({
        version: $(el).find('td').eq(0).text().trim(),
        EOL: $(el).find('td').eq(4).text().trim()
    })).get();

    for (const { version, EOL } of eol_dates) {
        const major_version = version.split('.')[0];
        const date = new Date(EOL);

        await db.none(`UPDATE electron_versions
            SET eol_date = $1::date
            WHERE version ILIKE '${major_version}.%'`,
            [date]);
    }
}

async function extrapolateEOLDates() {
    const eol_releases = await db.manyOrNone(`
        SELECT * from electron_versions
        WHERE eol_date IS NOT NULL
    `);

    const lifecycle_durations = eol_releases.map(v => {
        const release = new Date(v.release_date);
        const eol = new Date(v.eol_date);
        return (eol - release) / (1000 * 60 * 60 * 24);
    });

    const avg_lifecycle_duration = (lifecycle_durations.reduce((a, b) => a + b, 0) / lifecycle_durations.length).toFixed(0);

    const missing_eols = await db.manyOrNone(`
        SELECT version, release_date 
        FROM electron_versions
        WHERE eol_date IS NULL
    `);

    const date_updates = missing_eols.map(v => {
        const release = new Date(v.release_date);
        const extrapolated_eol = new Date(release.getTime() + avg_lifecycle_duration * 24 * 60 * 60 * 1000);
        const eol_iso = extrapolated_eol.toISOString().split('T')[0];
        return { version: v.version, eol_date: eol_iso };
    });

    for (const update of date_updates) {
        await db.none(`
            UPDATE electron_versions
            SET eol_date = $1::date
            WHERE version = $2
        `, [
            update.eol_date,
            update.version
        ])
    }
}

async function main() {
    // First, we scrape the official EOL dates from the electron.js website
    await scrapeEOLDates();
    // Then, for the missing data (electron version < 2.0.0) we extrapolate
    await extrapolateEOLDates();
}

main();