//! Current weather for the hardware display feed.
//!
//! A screen polls `/device/state` every few seconds, so the feed must never wait
//! on the network. Polls read a small cache instead; when the city is set and
//! the cache is missing or stale, one background task refreshes it while the
//! poll answers with whatever is already cached.
//!
//! Open-Meteo is free and needs no API key: geocoding turns the configured city
//! name into coordinates, then the forecast endpoint reports the current
//! temperature and the WMO weather code.

use crate::display::DisplayWeather;
use crate::state::SharedState;
use crate::util;
use serde_json::Value;
use std::time::{Duration, Instant};

const GEOCODE_URL: &str = "https://geocoding-api.open-meteo.com/v1/search";
/// Open-Meteo's geocoder only indexes larger places; county and town names
/// such as 武义 often return nothing, so a miss falls through to Photon.
const PHOTON_URL: &str = "https://photon.komoot.io/api/";
const FORECAST_URL: &str = "https://api.open-meteo.com/v1/forecast";
/// Identifies AgentDeck to the public APIs.
const USER_AGENT: &str = "AgentDeck-weather";
/// A successful reading is reused for this long before a background refresh.
const SUCCESS_TTL: Duration = Duration::from_secs(10 * 60);
/// A failed refresh is not retried for this long, so a broken network cannot
/// hammer the API on every poll.
const FAILURE_TTL: Duration = Duration::from_secs(2 * 60);
/// Per-request limit. Geocoding plus the forecast stays far below a page dwell.
const REQUEST_TIMEOUT: Duration = Duration::from_secs(6);
/// A screen can draw only so much of a city name; keep the frame small.
const MAX_CITY_CHARS: usize = 24;

/// The weather cache. Lives on `AppCtx` rather than `AppState` so snapshots,
/// serialization and GitHub sync never see it.
#[derive(Debug, Default)]
pub struct Cache {
    /// City setting the cached reading belongs to.
    city: String,
    /// Last successful reading for `city`, stale or not.
    value: Option<DisplayWeather>,
    /// When `value` was fetched.
    fetched_at: Option<Instant>,
    /// When a refresh last failed; suppresses retries for `FAILURE_TTL`.
    failed_at: Option<Instant>,
    /// A background refresh is running. At most one runs at a time.
    in_flight: bool,
}

/// The weather to attach to the live feed, or `None` while nothing is known.
///
/// Never performs network I/O on the caller's task: a poll only reads the cache
/// and, when needed, starts one background refresh.
pub async fn current(shared: &SharedState, city: &str) -> Option<DisplayWeather> {
    let city = city.trim();
    if city.is_empty() {
        return None;
    }
    let mut cache = shared.weather.lock().await;
    if cache.city != city {
        // Another city was configured: the old reading must not be shown under
        // the new name. Keep `in_flight` so the previous request can finish
        // before a second one starts.
        cache.city = city.to_string();
        cache.value = None;
        cache.fetched_at = None;
        cache.failed_at = None;
    }
    if cache
        .fetched_at
        .is_some_and(|at| at.elapsed() < SUCCESS_TTL)
    {
        return cache.value.clone();
    }
    let may_retry = cache.failed_at.is_none_or(|at| at.elapsed() >= FAILURE_TTL);
    if !cache.in_flight && may_retry {
        cache.in_flight = true;
        let shared = shared.clone();
        let city = city.to_string();
        // The feed answers this poll now; the refresh lands in the cache for a
        // later poll.
        tokio::spawn(async move {
            let result = fetch(&shared.http, &city).await;
            save(&shared, &city, result).await;
        });
    }
    cache.value.clone()
}

/// Store one refresh result, unless the configured city changed meanwhile.
async fn save(shared: &SharedState, city: &str, result: Result<DisplayWeather, String>) {
    let mut cache = shared.weather.lock().await;
    cache.in_flight = false;
    if cache.city != city {
        return;
    }
    match result {
        Ok(value) => {
            cache.value = Some(value);
            cache.fetched_at = Some(Instant::now());
            cache.failed_at = None;
        }
        Err(error) => {
            // A failed refresh returns no weather at all: the frame simply
            // omits the key, and the feed keeps working. The failure itself is
            // cached for `FAILURE_TTL` so a broken network is not hammered.
            tracing::warn!("weather refresh for {city:?} failed: {error}");
            cache.value = None;
            cache.fetched_at = None;
            cache.failed_at = Some(Instant::now());
        }
    }
}

/// Geocode the city, then read the current conditions for its coordinates.
async fn fetch(client: &reqwest::Client, city: &str) -> Result<DisplayWeather, String> {
    let place = geocode(client, city).await?;
    let (t, w) = forecast(client, &place).await?;
    Ok(DisplayWeather {
        c: place.name,
        t,
        w,
    })
}

/// Resolve a city name to coordinates. Open-Meteo handles cities well; when it
/// has no hit, ask Photon (Komoot) so smaller Chinese places (county, town)
/// still work.
async fn geocode(client: &reqwest::Client, city: &str) -> Result<Place, String> {
    match geocode_open_meteo(client, city).await {
        Ok(place) => Ok(place),
        Err(primary) => geocode_photon(client, city)
            .await
            .map_err(|fallback| format!("{primary}; Photon fallback failed: {fallback}")),
    }
}

/// The Open-Meteo geocoder: good coverage for cities and global names.
async fn geocode_open_meteo(client: &reqwest::Client, city: &str) -> Result<Place, String> {
    // Built by hand: this build of reqwest does not enable its optional `query`
    // feature, and `Url` percent-encodes the city name for us.
    let mut url = reqwest::Url::parse(GEOCODE_URL).expect("the geocoding URL is static");
    url.query_pairs_mut()
        .append_pair("name", city)
        .append_pair("count", "1")
        .append_pair("language", "zh")
        .append_pair("format", "json");
    let response = client
        .get(url)
        .header(reqwest::header::USER_AGENT, USER_AGENT)
        .header(reqwest::header::ACCEPT, "application/json")
        .timeout(REQUEST_TIMEOUT)
        .send()
        .await
        .map_err(|error| format!("geocoding request failed: {error}"))?;
    if !response.status().is_success() {
        return Err(format!("geocoding returned {}", response.status().as_u16()));
    }
    let value: Value = response
        .json()
        .await
        .map_err(|error| format!("geocoding response is not JSON: {error}"))?;
    parse_geocode(&value).ok_or_else(|| format!("no place named {city:?}"))
}

/// Photon fallback for places Open-Meteo does not index. It is a plain HTTPS
/// endpoint, so it works where Nominatim is blocked or too slow.
async fn geocode_photon(client: &reqwest::Client, city: &str) -> Result<Place, String> {
    let mut url = reqwest::Url::parse(PHOTON_URL).expect("the Photon URL is static");
    url.query_pairs_mut()
        .append_pair("q", city)
        .append_pair("limit", "1");
    let response = client
        .get(url)
        .header(reqwest::header::USER_AGENT, USER_AGENT)
        .header(reqwest::header::ACCEPT, "application/json")
        .timeout(REQUEST_TIMEOUT)
        .send()
        .await
        .map_err(|error| format!("Photon request failed: {error}"))?;
    if !response.status().is_success() {
        return Err(format!("Photon returned {}", response.status().as_u16()));
    }
    let value: Value = response
        .json()
        .await
        .map_err(|error| format!("Photon response is not JSON: {error}"))?;
    parse_photon(&value).ok_or_else(|| format!("Photon has no place named {city:?}"))
}

/// Read the current temperature and weather code for a place.
async fn forecast(client: &reqwest::Client, place: &Place) -> Result<(i16, u8), String> {
    let mut url = reqwest::Url::parse(FORECAST_URL).expect("the forecast URL is static");
    url.query_pairs_mut()
        .append_pair("latitude", &place.latitude.to_string())
        .append_pair("longitude", &place.longitude.to_string())
        .append_pair("current", "temperature_2m,weather_code")
        .append_pair("timezone", "auto");
    let response = client
        .get(url)
        .header(reqwest::header::USER_AGENT, USER_AGENT)
        .header(reqwest::header::ACCEPT, "application/json")
        .timeout(REQUEST_TIMEOUT)
        .send()
        .await
        .map_err(|error| format!("forecast request failed: {error}"))?;
    if !response.status().is_success() {
        return Err(format!("forecast returned {}", response.status().as_u16()));
    }
    let value: Value = response
        .json()
        .await
        .map_err(|error| format!("forecast response is not JSON: {error}"))?;
    parse_forecast(&value).ok_or_else(|| "forecast response has no current conditions".to_string())
}

/// A geocoding hit reduced to what the forecast call and the screen need.
#[derive(Debug, Clone, PartialEq)]
pub struct Place {
    /// City name as the screen shows it, already capped to [`MAX_CITY_CHARS`].
    pub name: String,
    pub latitude: f64,
    pub longitude: f64,
}

/// The first geocoding result, or `None` when there is none or it is malformed.
pub fn parse_geocode(value: &Value) -> Option<Place> {
    let place = value.get("results")?.as_array()?.first()?;
    let name = place.get("name")?.as_str()?.trim();
    if name.is_empty() {
        return None;
    }
    let latitude = place.get("latitude")?.as_f64()?;
    let longitude = place.get("longitude")?.as_f64()?;
    if !latitude.is_finite() || !longitude.is_finite() {
        return None;
    }
    if !(-90.0..=90.0).contains(&latitude) || !(-180.0..=180.0).contains(&longitude) {
        return None;
    }
    Some(Place {
        name: util::truncate_chars(name, MAX_CITY_CHARS),
        latitude,
        longitude,
    })
}

/// The first Photon hit as a place. Coordinates are `[longitude, latitude]`
/// under `geometry`; the short label lives in `properties.name` (or `city`,
/// `county`, `state` for features that have no name of their own).
pub fn parse_photon(value: &Value) -> Option<Place> {
    let feature = value.get("features")?.as_array()?.first()?;
    let coordinates = feature.get("geometry")?.get("coordinates")?.as_array()?;
    let longitude = coordinates.first()?.as_f64()?;
    let latitude = coordinates.get(1)?.as_f64()?;
    if !latitude.is_finite()
        || !longitude.is_finite()
        || !(-90.0..=90.0).contains(&latitude)
        || !(-180.0..=180.0).contains(&longitude)
    {
        return None;
    }
    let properties = feature.get("properties")?;
    let name = ["name", "city", "county", "state"]
        .iter()
        .filter_map(|key| properties.get(key).and_then(Value::as_str))
        .map(str::trim)
        .find(|text| !text.is_empty())?;
    Some(Place {
        name: util::truncate_chars(name, MAX_CITY_CHARS),
        latitude,
        longitude,
    })
}

/// The current temperature in °C (rounded, clamped to `i16`) and the WMO code
/// (clamped to `u8`), or `None` when the payload is malformed.
pub fn parse_forecast(value: &Value) -> Option<(i16, u8)> {
    let current = value.get("current")?;
    let temperature = current.get("temperature_2m")?.as_f64()?;
    if !temperature.is_finite() {
        return None;
    }
    let temperature = temperature
        .round()
        .clamp(f64::from(i16::MIN), f64::from(i16::MAX)) as i16;
    let code = current.get("weather_code")?;
    let code = code.as_u64().or_else(|| {
        code.as_f64()
            .filter(|value| value.is_finite() && value.fract() == 0.0 && *value >= 0.0)
            .map(|value| value as u64)
    })?;
    Some((temperature, code.min(u64::from(u8::MAX)) as u8))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn geocoding_reads_the_first_hit() {
        let value = json!({
            "results": [{
                "name": "上海",
                "latitude": 31.22222,
                "longitude": 121.45806,
                "country": "中国",
            }]
        });
        assert_eq!(
            parse_geocode(&value),
            Some(Place {
                name: "上海".to_string(),
                latitude: 31.22222,
                longitude: 121.45806,
            })
        );
        // The first hit is the one the name matched best; ignore the rest.
        let value = json!({
            "results": [
                { "name": "上海", "latitude": 31.2, "longitude": 121.5 },
                { "name": "上海镇", "latitude": 30.0, "longitude": 120.0 },
            ]
        });
        assert_eq!(parse_geocode(&value).unwrap().name, "上海");
    }

    #[test]
    fn geocoding_without_a_usable_hit_is_unknown() {
        for value in [
            json!({}),
            json!({ "results": [] }),
            json!({ "results": null }),
            json!({ "results": "上海" }),
            json!({ "results": [{}] }),
        ] {
            assert_eq!(parse_geocode(&value), None, "{value}");
        }
        // Bad types are treated as a miss instead of an error.
        for value in [
            json!({ "results": [{ "name": 3, "latitude": 31.2, "longitude": 121.5 }] }),
            json!({ "results": [{ "name": "上海", "latitude": "31.2", "longitude": 121.5 }] }),
            json!({ "results": [{ "name": "上海", "latitude": 31.2, "longitude": null }] }),
            json!({ "results": [{ "name": "  ", "latitude": 31.2, "longitude": 121.5 }] }),
        ] {
            assert_eq!(parse_geocode(&value), None, "{value}");
        }
        // Coordinates outside the possible range are not a place.
        assert_eq!(
            parse_geocode(&json!({
                "results": [{ "name": "x", "latitude": 91.0, "longitude": 0.0 }]
            })),
            None
        );
        assert_eq!(
            parse_geocode(&json!({
                "results": [{ "name": "x", "latitude": 0.0, "longitude": -180.5 }]
            })),
            None
        );
    }

    #[test]
    fn a_long_city_name_is_cut_to_the_screen_width() {
        let long = "上海市".repeat(9); // 27 chars
        let value = json!({ "results": [{
            "name": long,
            "latitude": 31.2,
            "longitude": 121.5,
        }] });
        let place = parse_geocode(&value).unwrap();
        assert_eq!(place.name.chars().count(), MAX_CITY_CHARS);
        assert!(place.name.ends_with('…'));
    }

    #[test]
    fn photon_fallback_reads_a_county() {
        let value = json!({
            "type": "FeatureCollection",
            "features": [{
                "type": "Feature",
                "properties": {
                    "name": "武义县",
                    "state": "浙江省",
                    "country": "中国",
                    "type": "county"
                },
                "geometry": { "type": "Point", "coordinates": [119.8, 28.9] }
            }]
        });
        assert_eq!(
            parse_photon(&value),
            Some(Place {
                name: "武义县".to_string(),
                latitude: 28.9,
                longitude: 119.8,
            })
        );
        assert_eq!(parse_photon(&json!({ "features": [] })), None);
        assert_eq!(parse_photon(&json!({})), None);
        assert_eq!(
            parse_photon(&json!({
                "features": [{ "properties": { "name": "x" }, "geometry": { "coordinates": [119.8] } }]
            })),
            None
        );
        // Without a display name, fall back to the administrative fields.
        assert_eq!(
            parse_photon(&json!({
                "features": [{
                    "properties": { "county": "武义县" },
                    "geometry": { "coordinates": [119.8, 28.9] }
                }]
            }))
            .map(|place| place.name),
            Some("武义县".to_string())
        );
    }

    #[tokio::test]
    #[ignore = "hits the public Open-Meteo and Nominatim APIs"]
    async fn live_wuyi_lookup_works_end_to_end() {
        let client = reqwest::Client::new();
        let weather = fetch(&client, "武义")
            .await
            .expect("武义 should geocode via Nominatim");
        println!("live weather: {weather:?}");
        assert!(!weather.c.is_empty());
    }

    #[test]
    fn forecast_rounds_the_temperature_and_keeps_the_code() {
        let value = json!({ "current": { "temperature_2m": 23.6, "weather_code": 3 } });
        assert_eq!(parse_forecast(&value), Some((24, 3)));
        let value = json!({ "current": { "temperature_2m": -0.4, "weather_code": 0 } });
        assert_eq!(parse_forecast(&value), Some((0, 0)));
        let value = json!({ "current": { "temperature_2m": -2.5, "weather_code": 73 } });
        assert_eq!(parse_forecast(&value), Some((-3, 73)));
        // An integer temperature is fine too.
        let value = json!({ "current": { "temperature_2m": 24, "weather_code": 3 } });
        assert_eq!(parse_forecast(&value), Some((24, 3)));
    }

    #[test]
    fn forecast_clamps_to_the_wire_types() {
        let value = json!({ "current": { "temperature_2m": 40000.0, "weather_code": 300 } });
        assert_eq!(parse_forecast(&value), Some((i16::MAX, u8::MAX)));
        let value = json!({ "current": { "temperature_2m": -40000.0, "weather_code": 0 } });
        assert_eq!(parse_forecast(&value), Some((i16::MIN, 0)));
    }

    #[test]
    fn forecast_without_usable_current_conditions_is_unknown() {
        for value in [
            json!({}),
            json!({ "current": null }),
            json!({ "current": {} }),
            json!({ "current": { "temperature_2m": "24", "weather_code": 3 } }),
            json!({ "current": { "temperature_2m": 24.0 } }),
            json!({ "current": { "temperature_2m": null, "weather_code": 3 } }),
            json!({ "current": { "temperature_2m": 24.0, "weather_code": "3" } }),
            json!({ "current": { "temperature_2m": 24.0, "weather_code": 3.5 } }),
            json!({ "current": { "temperature_2m": 24.0, "weather_code": -1 } }),
        ] {
            assert_eq!(parse_forecast(&value), None, "{value}");
        }
    }
}
