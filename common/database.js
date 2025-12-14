require('dotenv').config();
const pg = require('pg-promise')({});

const db = pg({
    host: 'localhost',
    database: 'ba',
    user: 'ba',
    password: process.env.PG_PASSWORD,
    max: 100,
});

async function tableExists(table_name, table_schema = 'public') {
    const result = await db.oneOrNone(
        `SELECT 1 FROM information_schema.tables 
         WHERE table_schema = $2 AND table_name = $1`,
        [
            table_name,
            table_schema
        ]
    );
    return result !== null;
};

async function createTableInSchema(app_name, platform, schema, no_meta = false) {
    if (!['windows', 'mac', 'linux'].includes(platform)) {
        console.log(`Unknown platform ${platform}. Available platforms are windows, mac & linux`);
        return null;
    }

    if (!['download_links', 'longitudinal_data', 'longitudinal_diff'].includes(schema)) {
        console.log(`Unknown schema ${schema}. Existing schemas are download_links & longitudinal_data`);
        return null;
    }

    const table_name = app_name + '_' + platform;

    if (!(await tableExists(table_name, schema))) {
        console.log(`Creating table ${table_name} in schema ${schema}`);
        const create_query = pg.as.format(`CREATE TABLE $1:name.$2:name (version TEXT PRIMARY KEY) INHERITS ($1:name.template)`,
            [
                schema,
                table_name
            ]
        );
        await db.none(create_query);

        if (!no_meta) {
            const register_table = pg.as.format(`
            INSERT INTO $1:name.meta(app, $3:name) 
            VALUES ($2, $4) 
            ON CONFLICT(app) DO UPDATE SET $3:name = EXCLUDED.$3:name`,
                [
                    schema,
                    app_name,
                    platform,
                    table_name
                ]
            )
            await db.none(register_table);
        }
    }
    return table_name;
}

module.exports = {
    pg,
    db,
    tableExists,
    createTableInSchema
};
