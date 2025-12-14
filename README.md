# Bachelor Thesis: A Longitudinal Study of Electron Security

# Setup:
Currently requires the `msitools` package for full extraction functionality.

Currently uses the same database setup as [this thesis](https://github.com/baltpeter/thesis-electron-analysis-src) as this project was initially based on theirs: (However I might want to rework this in the future)
```
sudo apt install postgresql postgresql-contrib -y
sudo -u postgres createuser -EPd ba
sudo -u postgres createdb ba
sudo adduser ba
```
Then import my current database setup (`clean.sql`), which is missing the analysis results as they are too large for GitHub. (I can provide them upon request though)
```
sudo -u postgres psql -d ba < clean.sql
```

Optional: To retrieve download links via GitHub's Rest API (in `collection/collect-github-links.js`), you need to create a (classic) [personal GitHub access token](https://github.com/settings/tokens) with the scopes `repo` and `read:packages`.

Inside the repository, create a .env file and fill in the password you chose for postgres user `ba` and optionally the GitHub access token you created previously. 
```
PG_PASSWORD=ba_POSTGRES_PASSWORD
GITHUB_AUTH_TOKEN=YOUR_TOKEN
```

Install Node.js, Yarn (we recommend using nvm for this), and then all required dependencies via:
```
yarn install
```

# Database Overview:
Currently the database `ba` is split into four schemas:
- `public`: 
    - `apps`: The initial set of applications before any filtering, including links to website/repository
    - `metadata`: Apps after filtering with download link locations and metadata, such as GitHub-stars and -downloads
    - `CVEs`: Dataset of 22 Elecron framework CVEs
    - `electron_versions`: Dataset of all Electron versions with metadata, such as release date, included component versions, and end-of-life date
    - `npm_advisories`: Dataset of NPM vulnerabilities (originally from https://osv.dev/list?q&ecosystem=npm)
    - `app_categorization`: Dataset of app categories, as inferred by different classifiers
- `download_links`:
    - `*_windows`, `*_mac` & `*_linux`: One table for each App+Platform pair in our dataset; Contain all download links we found for this combination
    - `meta`: Table that references each of the aforementioned tables by app name
    - `template`: Template table from which all data tables inherit from
- `longitudinal_data`:
    - Also `meta` and `template`, and `*_windows`, `*_mac` & `*_linux` tables containing all data collected during processing and analysis
- `longitudinal_diff`:
    - Also `meta` and `template`, and `*_windows`, `*_mac` & `*_linux` tables containing only the differences between versions of the `longitudinal_data` tables

# Running the scripts:

## Processing:
To process (download, extract and store) a particular app on a specific platform:
```
node processing/process-apps.js
```
To only download an application for all platforms use:
```
node processing/process-apps.js --download --cross
```
To automatically process the whole dataset use (just `--auto` for supervised processing):
```
node processing/process-apps.js --full-auto --cross
```

## Automated Analysis:
To analyze (analysis and creation of differences-table) a particular app on a specific platform:
```
node analysis/analyze-apps.js
```
To analyze without creating a differences-table, you can use the `--no-diff` option. The rest is analogous to processing.

## LICENSE
This project and [project it is based on](https://github.com/baltpeter/thesis-electron-analysis-src) are licensed under the MIT License - see the [LICENSE](LICENSE) file for details.

[Electronegativity](https://github.com/doyensec/electronegativity) and [my fork](https://github.com/ichmogle/my_electronegativity) are both licensed under the Apache license.

This project also makes us of the following tools:
- [7zip](https://7-zip.org/) - see [LICENSE_7zip](processing/extractors/LICENSE_7zip) for details.
- [innoextract](https://github.com/dscharrer/innoextract) - see [LICENSE_innoextract](processing/extractors/LICENSE_innoextract) for details.
- [msitools](https://github.com/GNOME/msitools)' msiextract - see [LICENSE_msiextract](processing/extractors/LICENSE_msiextract) for details.
