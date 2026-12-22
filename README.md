# SGTransitData

Data pipelines that scrape, process, and validate Singapore public transit data (Bus and MRT/LRT) for the SG Bus app.

## Requirements

- **Node.js** `>=22`
- An **LTA DataMall** API account key (`LTA_ACCOUNT_KEY`)

## Setup

1. Install dependencies:

   ```bash
   npm install
   ```

2. Create a `.env` file based on `.example.env`:

   ```bash
   cp .example.env .env
   ```

### Environment Variables

| Variable | Required | Description |
| --- | --- | --- |
| `LTA_ACCOUNT_KEY` | Yes | LTA DataMall API key for bus stops, routes, services, and static datasets. |
| `CONTACT_EMAIL` | Required (for MRT / Overpass) | Contact email sent in User-Agent headers for external API requests (e.g., OSM/Overpass). |
| `OVERPASS_URL` | Optional | Custom Overpass API endpoint URL override. |
| `TESTING_MODE` | Optional | Set to `true` to enable testing mode behavior in scrapers (default: `false`). |

## Scripts

| Command | Description |
| --- | --- |
| `npm run data` | Run the full pipeline (MRT/LRT first, then Bus). |
| `npm run bus` | Run only the Bus data pipeline. |
| `npm run mrt` | Run only the MRT/LRT data pipeline. |
| `npm test` | Validate generated files in `Data/Output/` via `Scripts/validateOutput.js`. |
| `npm run changes` | Generate a Markdown diff summary between `HEAD` and local `Data/Output/`. |

## Output Schemas (`Data/Output/`)

### Bus (`Data/Output/bus/`)

- **`stops.json`**: Array of bus stop objects.
  - `id`: Stop code string (e.g., `"01012"`, or prefixed IDs like `"-P110"` for private/shuttle stops).
  - `Name`: Stop description string.
  - `Road`: Road name string (empty string if unavailable, never `null`).
  - `cords`: `[lng, lat]` finite coordinate pair within Singapore/JB bounds.
  - `Services`: Non-empty array of service number strings serving the stop.

- **`services.json`**: Object keyed by service number string.
  - `name`: Route label (2-direction Public Bus services use `⇄`, or `⟲` for dual-loop services).
  - `type`: Service category (`Public Bus`, `Premium Bus (Private)`, `Shuttle to attractions`, `Shuttle to hospitals`).
  - `routes`: Array of directions; each direction is an ordered array of stop ID strings (referential integrity against `stops.json`).

- **`first_last_timings.json` & `first-last-timings/<stopId>.json`**:
  - Monolithic map keyed by stop ID, plus matching per-stop split JSON files.
  - Each value is an array of entries containing `serviceNo`, `direction`, `label`, `WD`, `SAT`, and `SUN / PH` (each period having `First` and `Last` strings).

- **`route_lines.json` & `route-lines/<serviceNo>.json`**:
  - Monolithic map keyed by service number, plus matching per-service split JSON files.
  - Each value is an array of direction objects (`{ direction, name, polyline }`) encoded using Google/Mapbox polyline format.
  - Note: LTA currently only serves KMLs for a subset of non-public special bus services (`-P*` / `-S*` often return 404 upstream).

### MRT / LRT (`Data/Output/mrt/mrt.json`)

Object with `stations` and `lines` arrays:

- **`stations[]`**:
  - `name`: Station name.
  - `name-chinese`, `name-tamil`: Localized station names.
  - `codes`: Array of station codes (e.g., `["EW29"]`), each present in at least one line's `stations[]`.
  - `latitude`, `longitude`: Finite coordinates within Singapore bounds.
  - `trainFirstLastData`: Array of direction timing objects (`towards`, `firstTrain`, `lastTrain`).
  - `exits`: Array of exit objects containing `exitName`, `coordinates` (`[lat, lng]` or `[]`), `landmarks`, and optional `stationType` (e.g., when disambiguating shared/stacked station exits).
  - `amenities`: Array of station amenities.
  - `boundaries`: Non-empty array of encoded polyline strings representing station boundaries.
  - `exitDataApproximate`: Optional boolean (omitted or `true`, never `false`).

- **`lines[]`**:
  - `name`, `code`, `lineColor`, `type`
  - `stations`: Ordered array of `{ code, name }`.
  - `polyline`: Array of encoded polyline segments.

## CI & Distribution Workflows

- **Update transit data (`.github/workflows/update-data.yml`)**:
  - Runs monthly on the 1st at `00:00 UTC` (`08:00 SGT`) or manually via `workflow_dispatch` (`all`, `bus`, `mrt`).
  - Runs the scraper(s), validates `Data/Output/` with `npm test`, generates a capped Markdown summary via `Scripts/generateChangesSummary.js`, and opens/updates a PR from `latest-data` to `main`.

- **Publish slim data branch (`.github/workflows/publish-data.yml`)**:
  - Triggered on pushes to `main` touching `Data/Output/**` (or manually via `workflow_dispatch`).
  - Stages `Data/Output/` without `bus/Crowd Levels/`, enforces a 45 MB safety cap (under jsDelivr's 50 MB limit), skips force-pushing if the `Data/Output` tree hash on `origin/data` is unchanged, and otherwise publishes an orphan `data` branch for jsDelivr CDN consumption.
