const subs = require('./subSearch.js');
// import fingerprints
// const esbuild = require('./Fingerprints/esbuild.js');
// const browserify = require('./Fingerprints/browserify.js');
// const parcel = require('./Fingerprints/parcel.js');
// const rollup = require('./Fingerprints/rollup.js');
// const webpack = require('./Fingerprints/webpack.js');
const all_FPs = require('./Fingerprints/all.js');
const parser = require("acorn");
let keywords = ["require", "exports"];
//const args = require('yargs').argv;

const fs = require('fs-extra');
const path = require('path');

// const DetectionFPS = [webpack.FP, esbuild.FP, browserify.FP, parcel.FP, rollup.FP]
// const DetectionFPS = [webpack.FP]
const DetectionFPS = all_FPs.FP;

function detect(files){
    // try to match fingerprints from fingerprints.json
    let report = {};
    // report["bundles"] = []; // list of bundles just for some naming statistics and debugging.
    //for (const [fileName,file] of files.entries()) {
    for (const filepath of files) {
        const fileName = path.basename(filepath);
        const file = fs.readFileSync(filepath, 'utf-8');

        let bigAst;
        let currentFile = file;
        try {
            bigAst = parser.parse(currentFile.toString(), { ecmaVersion: 2022 }).body;
        } catch (e) {
            // Not sure if this case can even occur in bundled code, but it doesn't hurt to check
            if (e.message.includes("'return' outside of function")) {
                const wrappedCode = `function __fakeWrapper__() { ${currentFile.toString()} }`;
                try {
                    bigAst = parser.parse(wrappedCode, { ecmaVersion: 2022 }).body; 
                } catch (error) {
                    // console.log(error);
                    continue;
                }
            } else {
                // console.log("Run 1: ", fileName, " raised following exception: ", e)

                // Acorn defaults to 'script' mode, which doesn't work for ES Modules
                try {
                    bigAst = parser.parse(currentFile.toString(), { ecmaVersion: 2022, sourceType: "module" }).body;
                } catch (e) {
                    // console.log("Run 2: ", fileName, filepath, " raised following exception: ", e)
                    continue;
                }
            }
        }
        if (bigAst === undefined) {
            continue;
        }
        // apply detection fingerprints to one file
        let already_detected = false;
        for (const FP of Object.values(DetectionFPS)) {
            if(already_detected) break;
            // let properties = [];
            for (let f of FP.detection) {
                let smallAst = parser.parse(f.fingerprint, { ecmaVersion: 2022 }).body;
                if (subs.subStringSearcher(smallAst, bigAst, keywords)){
                    // in each file we find something, we add it to the properties
                    if(!(FP.name in report)){
                        report[FP.name] = [];
                    };
                    report[FP.name].push(fileName);
                    // report["bundles"].push(fileName);
                    already_detected = true;
                    break;
                    // properties = properties.concat(f.implies);
                    // console.log(`${key} --> ${FP.name}:Matching fingerprint:"${f.name}" suggests presence of ${f.implies}`);
                }
            }

        }

    }
    return report;
}

module.exports = {detect}