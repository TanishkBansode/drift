#!/usr/bin/env python3
"""Build Drift's compact Pune/PCMC destination-search supplement.

Data source: Overture Maps Foundation Places (release 2026-12-16.0), using
records derived from Meta and Overture confidence data under
CDLA-Permissive-2.0.  Only search-relevant fields are retained.

Example:
  python -m pip install --target /tmp/overturemaps overturemaps pyarrow
  PYTHONPATH=/tmp/overturemaps python -m overturemaps download \
    --bbox=73.62,18.37,74.05,18.75 --release=2026-12-16.0 \
    -f geoparquet --type=place -o /tmp/overture-pune.parquet
  python tools/build-pune-places.py /tmp/overture-pune.parquet \
    search-data/pune-places-2026-12-16.json
"""
import gzip
import json
import math
import re
import sys
import unicodedata
from collections import Counter

RELEASE = "2026-12-16.0"
GENERATED = "2027-01-01"
BOUNDS = [73.62, 18.37, 74.05, 18.75]
LICENSE = "CDLA-Permissive-2.0"
ATTRIBUTION = "Overture Maps Foundation · Meta"
# Exact-coordinate clusters shared by many unrelated names come from coarse
# locality/city-centroid geocoding in the source data (e.g. hundreds of places
# collapsed onto one Pune centroid point); drop those records rather than show
# them at a fabricated location. Four or more distinct names is well above the
# handful of genuinely co-located tenants in one building.
COLLISION_DISTINCT_NAMES = 4
SAME_SOURCE_DUPE_M = 1000

BASIC_CATEGORY = {
    "restaurant": "Restaurant", "fast_food_restaurant": "Fast Food", "cafe": "Cafe",
    "coffee_shop": "Cafe", "casual_eatery": "Restaurant", "bar": "Bar", "brewery": "Bar",
    "lounge": "Bar", "food_and_beverage_store": "Supermarket", "food_and_drink": "Restaurant",
    "food_truck_stand": "Fast Food", "smoothie_juice_bar": "Cafe", "food_service": "Restaurant",
    "park": "Park", "garden": "Park", "playground": "Playground", "amusement_park": "Park",
    "zoo": "Zoo", "aquarium": "Zoo", "museum": "Museum", "historic_site": "Landmark",
    "monument": "Monument", "art_gallery": "Museum", "cultural_center": "Landmark",
    "library": "Library", "movie_theater": "Cinema", "theatre_venue": "Theatre",
    "performing_arts_venue": "Theatre", "music_venue": "Theatre", "stadium_arena": "Stadium",
    "sport_court": "Stadium", "sports_and_recreation": "Park", "swimming_pool": "Park",
    "campground": "Park", "nature_reserve": "Park", "fort": "Landmark", "castle": "Landmark",
    "beach": "Water", "waterfall": "Water", "lake": "Water", "river": "Water",
    "mountain": "Landmark", "bridge": "Landmark", "public_plaza": "Landmark",
    "dog_park": "Park", "lighthouse": "Landmark", "historic_mission": "Landmark",
    "place_of_worship": "Place of Worship", "hindu_place_of_worship": "Place of Worship",
    "christian_place_of_worship": "Place of Worship", "muslim_place_of_worship": "Place of Worship",
    "sikh_place_of_worship": "Place of Worship", "buddhist_place_of_worship": "Place of Worship",
    "jewish_place_of_worship": "Place of Worship", "religious_organization": "Place of Worship",
    "community_center": "Community Center", "event_venue": "Event Venue", "arcade": "Theatre",
    "skating_rink": "Park", "gaming_venue": "Theatre", "comedy_club": "Theatre",
    "casino": "Landmark", "college_university": "College", "place_of_learning": "School",
    "preschool": "School", "high_school": "School", "elementary_school": "School",
    "middle_school": "School", "education": "School", "specialty_school": "School",
    "educational_facility": "School", "hospital": "Hospital", "health_care": "Hospital",
    "specialized_health_care": "Clinic", "diagnostics_imaging_or_lab_service": "Clinic",
    "dental_clinic": "Dentist", "pharmacy_and_drug_store": "Pharmacy",
    "primary_care_or_general_clinic": "Clinic", "specialized_medical_facility": "Clinic",
    "outpatient_care_facility": "Clinic", "surgery": "Clinic", "vision_or_eye_care_clinic": "Clinic",
    "pediatric_clinic": "Clinic", "medical_service": "Clinic",
    "emergency_or_urgent_care_facility": "Hospital", "behavioral_or_mental_health_clinic": "Clinic",
    "physical_medicine_and_rehabilitation": "Clinic", "reproductive_perinatal_and_womens_care": "Clinic",
    "complementary_and_alternative_medicine": "Clinic", "animal_or_pet_service": "Veterinary Clinic",
    "senior_living_facility": "Clinic", "hotel": "Hotel", "lodging": "Hotel", "resort": "Hotel",
    "private_lodging": "Hotel", "bed_and_breakfast": "Hotel", "shopping": "Shop",
    "shopping_mall": "Mall", "department_store": "Shop", "warehouse_club_store": "Shop",
    "superstore": "Supermarket", "convenience_store": "Supermarket",
    "fashion_and_apparel_store": "Shop", "electronics_store": "Shop",
    "hardware_home_and_garden_store": "Shop", "sporting_goods_store": "Shop",
    "books_music_and_video_store": "Shop", "toys_and_games_store": "Shop",
    "flowers_and_gifts_store": "Shop", "arts_crafts_and_hobby_store": "Shop",
    "animal_and_pet_store": "Shop", "personal_care_and_beauty_store": "Shop",
    "second_hand_store": "Shop", "discount_store": "Shop", "office_supply_store": "Shop",
    "specialty_store": "Shop", "farmers_market": "Market", "market": "Market",
    "bank_or_credit_union": "Bank", "atm": "ATM", "gym": "Gym", "fitness_studio": "Gym",
    "sport_or_fitness_facility": "Gym", "sport_or_recreation_club": "Gym", "sport_league": "Gym",
    "personal_or_beauty_service": "Salon", "wellness_service": "Spa",
    "public_transit_facility_or_service": "Bus Stop", "train_station": "Station", "airport": "Airport",
}

# Parks/outdoor/culture records get a lower confidence floor so newer/less-reviewed
# public spaces (including Rajmata Jijau Garden) are still included. Other categories
# require >= 0.65.
LOW_CONFIDENCE_BASICS = {
    "park", "garden", "amusement_park", "zoo", "aquarium", "playground", "nature_reserve",
    "museum", "monument", "fort", "castle", "beach", "waterfall", "lake", "river",
    "dog_park", "public_plaza",
}
LOW_CONFIDENCE = 0.40
STANDARD_CONFIDENCE = 0.65

# A single verified common-name correction for the place this supplement was
# originally requested to make searchable (OSM currently mislabels the way).
CURATED = [
    (
        "rajmata jijau garden", 73.81747, 18.59174,
        [
            "Dinosaur Garden", "Dinosaur Themed Garden", "Dinosaur Garden Pimple Gurav",
            "Rajmata Jijau Udyan", "Rajmata Jijau Garden Pimple Gurav",
            "Jijamata Udyan", "Jijamata Garden",
        ],
    ),
]


def normalize_name(s):
    s = s.lower().replace("'", "").replace("’", "")
    if all(ord(ch) < 0x0B80 for ch in s):
        s = unicodedata.normalize("NFKD", s).encode("ascii", "ignore").decode("ascii")
    s = re.sub(r"[^a-z0-9\u0080-\uffff]+", " ", s).strip()
    return s


def category_for(basic, taxonomy_primary):
    basic = (basic or "").lower()
    tax = (taxonomy_primary or "").lower()
    if basic == "casual_eatery":
        if any(k in tax for k in ("bakery", "cupcake", "chocolatier", "donut", "candy")):
            return "Bakery"
        if any(k in tax for k in ("ice_cream", "frozen_yogurt", "gelato", "dessert")):
            return "Ice Cream"
        if "bar" in tax or "pub" in tax:
            return "Bar"
        return "Restaurant"
    if basic == "food_and_beverage_store":
        if any(k in tax for k in ("liquor", "tobacco", "vitamin", "supplement", "specialty", "butcher", "fish", "cheese")):
            return "Shop"
        return "Supermarket"
    if basic in ("sport_or_fitness_facility", "sport_or_recreation_club", "sport_league"):
        if any(k in tax for k in ("boat", "bowling", "arcade", "pool_billiards", "horse", "shooting", "race", "climbing", "golf")):
            return "Park"
        return "Gym"
    if basic == "personal_or_beauty_service":
        return "Spa" if ("spa" in tax or "tanning" in tax) else "Salon"
    if basic == "public_transit_facility_or_service":
        if "bus" in tax or "transit" in tax:
            return "Bus Stop"
        return "Station"
    return BASIC_CATEGORY.get(basic)


def distance_m(a, b):
    dx = (a["x"] - b["x"]) * 105000 * math.cos(math.radians((a["y"] + b["y"]) / 2))
    dy = (a["y"] - b["y"]) * 111000
    return math.hypot(dx, dy)


def main():
    if len(sys.argv) != 3:
        raise SystemExit(f"usage: {sys.argv[0]} <overture-pune.parquet> <output.json>")
    import pyarrow.parquet as pq

    src, out_path = sys.argv[1], sys.argv[2]
    rows = []
    pf = pq.ParquetFile(src)
    cols = ["names", "bbox", "confidence", "taxonomy", "sources", "operating_status", "basic_category"]
    # Pass 1: count distinct primary names per rounded coordinate across the
    # whole extract so locality-centroid geocodes can be excluded.
    coord_names = {}
    for batch in pf.iter_batches(columns=["names", "bbox"], batch_size=16384):
        for row in batch.to_pylist():
            names = row.get("names") or {}
            name = re.sub(r"\s+", " ", (names.get("primary") or "")).strip()
            bbox = row.get("bbox") or {}
            lng, lat = bbox.get("xmin"), bbox.get("ymin")
            if not name or lng is None or lat is None:
                continue
            key = (round(float(lng), 6), round(float(lat), 6))
            s = coord_names.get(key)
            if s is None:
                coord_names[key] = {name}
            elif len(s) < COLLISION_DISTINCT_NAMES:
                s.add(name)
    for batch in pf.iter_batches(columns=cols, batch_size=8192):
        for row in batch.to_pylist():
            names = row.get("names") or {}
            name = re.sub(r"\s+", " ", (names.get("primary") or "")).strip()
            if not name or row.get("operating_status") == "permanently_closed":
                continue
            sources = row.get("sources") or []
            datasets = {str(s.get("dataset") or "").lower() for s in sources}
            licenses = {str(s.get("license") or "") for s in sources}
            # Keep only Meta + Overture-schema rows, all under CDLA-Permissive-2.0.
            if "meta" not in datasets or not licenses <= {"CDLA-Permissive-2.0"}:
                continue
            bbox = row.get("bbox") or {}
            lng, lat = bbox.get("xmin"), bbox.get("ymin")
            if lng is None or lat is None:
                continue
            lng, lat = float(lng), float(lat)
            if not (BOUNDS[0] <= lng <= BOUNDS[2] and BOUNDS[1] <= lat <= BOUNDS[3]):
                continue
            if len(coord_names.get((round(lng, 6), round(lat, 6)), ())) >= COLLISION_DISTINCT_NAMES:
                continue
            conf = float(row.get("confidence") or 0)
            basic = (row.get("basic_category") or "").lower()
            tax = row.get("taxonomy") or {}
            cat = category_for(basic, tax.get("primary") or "")
            if not cat:
                continue
            min_conf = LOW_CONFIDENCE if basic in LOW_CONFIDENCE_BASICS else STANDARD_CONFIDENCE
            if conf < min_conf:
                continue

            common = names.get("common") or {}
            aliases = []
            if isinstance(common, dict):
                aliases.extend(v for v in common.values() if isinstance(v, str))
            for rule in names.get("rules") or []:
                if isinstance(rule, dict) and isinstance(rule.get("value"), str):
                    aliases.append(rule["value"])
            aliases = [re.sub(r"\s+", " ", a).strip() for a in aliases]
            aliases = [a for a in dict.fromkeys(aliases) if a and a != name and len(a) <= 80]
            en = common.get("en") if isinstance(common, dict) else None
            if isinstance(en, str):
                en = re.sub(r"\s+", " ", en).strip()
                if en == name or len(en) > 80:
                    en = None
            else:
                en = None

            norm = normalize_name(name)
            for cur_norm, cur_lng, cur_lat, extra in CURATED:
                if norm == cur_norm and abs(lng - cur_lng) < 0.01 and abs(lat - cur_lat) < 0.01:
                    for a in extra:
                        if a not in aliases:
                            aliases.append(a)
            aliases = aliases[:12]
            rank = max(1, min(15, round((1 - conf) * 20)))
            meta = next((s for s in sources if str(s.get("dataset") or "").lower() == "meta"), {})
            feat = {"n": name, "c": cat, "x": round(lng, 6), "y": round(lat, 6), "r": rank}
            if en:
                feat["e"] = en
            if aliases:
                feat["a"] = aliases
            feat["_rid"] = str(meta.get("record_id") or "")
            feat["_upd"] = str(meta.get("update_time") or "")
            rows.append(feat)

    # Prefer higher-confidence (lower rank) and fresher source records when merging.
    rows.sort(key=lambda f: (f["n"], f["x"], f["y"], f["_upd"]))
    rows.sort(key=lambda f: f["_upd"], reverse=True)
    rows.sort(key=lambda f: f["r"])
    # Merge nearby Overture duplicates with the same normalized name + category.
    seen = {}
    deduped = []
    for feat in rows:
        key = (normalize_name(feat["n"]), feat["c"])
        group = seen.setdefault(key, [])
        hit = None
        for existing in reversed(group):
            same_source = bool(feat["_rid"]) and feat["_rid"] == existing["_rid"]
            if distance_m(feat, existing) <= (SAME_SOURCE_DUPE_M if same_source else 250):
                hit = existing
                break
        if hit is None:
            group.append(feat)
            deduped.append(feat)
            continue
        if feat["r"] < hit["r"] or (feat["r"] == hit["r"] and feat["_upd"] > hit["_upd"]):
            for k in ("x", "y", "r", "e"):
                if k in feat:
                    hit[k] = feat[k]
            if feat["_rid"]:
                hit["_rid"] = feat["_rid"]
            if feat["_upd"]:
                hit["_upd"] = feat["_upd"]
        if feat.get("a"):
            merged = list(hit.get("a") or [])
            for alias in feat["a"]:
                if alias not in merged and alias not in (hit["n"], hit.get("e")):
                    merged.append(alias)
            if merged:
                hit["a"] = merged[:12]

    for feat in deduped:
        feat.pop("_rid", None)
        feat.pop("_upd", None)
    deduped.sort(key=lambda f: (normalize_name(f["n"]), f["c"], f["x"], f["y"]))
    payload = {
        "v": 1,
        "release": RELEASE,
        "generated": GENERATED,
        "bounds": BOUNDS,
        "license": LICENSE,
        "attribution": ATTRIBUTION,
        "features": deduped,
    }
    data = json.dumps(payload, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
    with open(out_path, "wb") as fh:
        fh.write(data)
    print(f"features={len(deduped)} raw={len(data)} gzip={len(gzip.compress(data, 9))}")
    print("categories:", Counter(f["c"] for f in deduped).most_common())
    print("curated:", [f for f in deduped if f["n"] == "Rajmata Jijau Garden"])


if __name__ == "__main__":
    main()
