#!/usr/bin/env python3
"""
Starlink High-Demand Congestion Surcharge Adaptive Sparse Sampler
================================================================
Implements an adaptive hierarchical sampling algorithm across the United States:
1. Prioritizes known high-demand congestion hotspots first (e.g. Asheville, Tahoe, Aspen).
2. Traverses a hexagonal blanket grid across CONUS spaced ~115 km apart (~1,350 total hexes).
3. Executes in micro-batches (e.g. 8 points per hour) to stay 100% within free GitHub Actions/Worker tiers
   and well below Starlink rate limits.
4. Rotates the sampling grid offset weekly (by ~5 H3 hex steps / ~15 km) to interleave new coordinates
   and prevent testing the same static locations.
5. Dynamically promotes any hex returning a surcharge > $0 to the persistent Hotspots Queue and triggers
   a 4-point radial perimeter scatter (~25 km N, S, E, W).
6. Auto-demotes hotspots if they test at $0 for 2 consecutive cycles.
7. Upserts all verified points to Supabase PostGIS (`starlink_surcharges`).
"""

import os
import sys
import time
import math
import random
import logging
import json
import argparse
import re
from datetime import datetime, timezone
from typing import Dict, List, Optional, Tuple, Any

try:
    import httpx
    HAS_HTTPX = True
except ImportError:
    HAS_HTTPX = False

try:
    import requests
    HAS_REQUESTS = True
except ImportError:
    HAS_REQUESTS = False

if not HAS_HTTPX and not HAS_REQUESTS:
    import urllib.request
    import urllib.error
    import urllib.parse


DEFAULT_BROWSER_HEADERS = {
    "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
    "Accept": "application/json, text/plain, */*"
}


def http_get_json(url: str, params: Optional[Dict[str, Any]] = None, headers: Optional[Dict[str, str]] = None, timeout: float = 12.0) -> Tuple[int, Optional[Dict[str, Any]]]:
    """Unified HTTP GET helper supporting httpx, requests, or urllib."""
    req_headers = dict(DEFAULT_BROWSER_HEADERS)
    if headers:
        req_headers.update(headers)

    if params:
        query_string = urllib.parse.urlencode(params) if not HAS_HTTPX and not HAS_REQUESTS else ""
        if not HAS_HTTPX and not HAS_REQUESTS:
            url = f"{url}?{query_string}" if "?" not in url else f"{url}&{query_string}"

    if HAS_HTTPX:
        try:
            with httpx.Client(timeout=timeout) as client:
                resp = client.get(url, params=params, headers=req_headers)
                try:
                    return resp.status_code, resp.json()
                except Exception:
                    return resp.status_code, None
        except Exception:
            return 500, None

    if HAS_REQUESTS:
        try:
            resp = requests.get(url, params=params, headers=req_headers, timeout=timeout)
            try:
                return resp.status_code, resp.json()
            except Exception:
                return resp.status_code, None
        except Exception:
            return 500, None

    # Fallback to standard library urllib
    try:
        req = urllib.request.Request(url, headers=req_headers)
        with urllib.request.urlopen(req, timeout=timeout) as response:
            status_code = response.getcode()
            body = response.read().decode("utf-8")
            try:
                return status_code, json.loads(body)
            except Exception:
                return status_code, None
    except urllib.error.HTTPError as he:
        return he.code, None
    except Exception:
        return 500, None


def http_post_json(url: str, payload: Dict[str, Any], headers: Optional[Dict[str, str]] = None, timeout: float = 15.0) -> Tuple[int, str]:
    """Unified HTTP POST helper supporting httpx, requests, or urllib."""
    req_headers = dict(DEFAULT_BROWSER_HEADERS)
    req_headers["Content-Type"] = "application/json"
    if headers:
        req_headers.update(headers)

    if HAS_HTTPX:
        try:
            with httpx.Client(timeout=timeout) as client:
                resp = client.post(url, json=payload, headers=req_headers)
                return resp.status_code, resp.text
        except Exception as e:
            return 500, str(e)

    if HAS_REQUESTS:
        try:
            resp = requests.post(url, json=payload, headers=req_headers, timeout=timeout)
            return resp.status_code, resp.text
        except Exception as e:
            return 500, str(e)

    # Standard library urllib
    try:
        data_bytes = json.dumps(payload).encode("utf-8")
        req = urllib.request.Request(url, data=data_bytes, headers=req_headers, method="POST")
        with urllib.request.urlopen(req, timeout=timeout) as response:
            return response.getcode(), response.read().decode("utf-8")
    except urllib.error.HTTPError as he:
        return he.code, he.read().decode("utf-8")
    except Exception as e:
        return 500, str(e)


# Configure Logging
logging.basicConfig(
    level=logging.INFO,
    format="%(asctime)s [%(levelname)s] %(message)s",
    handlers=[logging.StreamHandler(sys.stdout)]
)
logger = logging.getLogger("starlink_adaptive_sampler")

# Environment Variables
SUPABASE_URL = os.getenv("SUPABASE_URL", "").rstrip("/")
SUPABASE_SERVICE_ROLE_KEY = os.getenv("SUPABASE_SERVICE_ROLE_KEY", "")
WORKER_INGEST_URL = os.getenv("WORKER_INGEST_URL", "https://starlink-surcharge-worker.starlink-surcharge-map.workers.dev/api/ingest")
WORKER_API_URL = os.getenv("WORKER_API_URL", "https://starlink-surcharge-worker.starlink-surcharge-map.workers.dev/api/check-fee")
ADMIN_API_KEY = os.getenv("ADMIN_API_KEY", "")
STATE_FILE_PATH = os.path.join(os.path.dirname(__file__), "sampling_state.json")

USER_AGENTS = [
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
    "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36",
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:132.0) Gecko/20100101 Firefox/132.0"
]

# High-Priority Known Hotspots across Continental US Bottlenecks
INITIAL_HOTSPOTS: List[Dict[str, Any]] = [
    # Appalachia & Blue Ridge
    {"name": "Asheville Blue Ridge, NC", "lat": 35.5951, "lng": -82.5515, "last_surcharge": 0, "consecutive_zeros": 0},
    {"name": "Boone Watauga High Country, NC", "lat": 36.2168, "lng": -81.6758, "last_surcharge": 0, "consecutive_zeros": 0},
    {"name": "Gatlinburg Great Smoky Mtns, TN", "lat": 35.7143, "lng": -83.5102, "last_surcharge": 0, "consecutive_zeros": 0},
    {"name": "Chattanooga Cumberland Plateau, TN", "lat": 35.0456, "lng": -85.3097, "last_surcharge": 0, "consecutive_zeros": 0},
    {"name": "Knoxville Ridge Corridor, TN", "lat": 36.0104, "lng": -84.3880, "last_surcharge": 0, "consecutive_zeros": 0},
    {"name": "Dahlonega North GA Mtns, GA", "lat": 34.5262, "lng": -84.0713, "last_surcharge": 0, "consecutive_zeros": 0},
    {"name": "Hazard Eastern Coalfields, KY", "lat": 37.2487, "lng": -83.4488, "last_surcharge": 0, "consecutive_zeros": 0},
    {"name": "Charleston Kanawha Valley, WV", "lat": 38.3498, "lng": -81.6326, "last_surcharge": 0, "consecutive_zeros": 0},
    {"name": "Roanoke Blue Ridge Valley, VA", "lat": 37.2710, "lng": -79.9414, "last_surcharge": 0, "consecutive_zeros": 0},
    {"name": "Shenandoah Valley, VA", "lat": 38.4496, "lng": -78.8689, "last_surcharge": 0, "consecutive_zeros": 0},
    # Pacific Northwest & Intermountain West
    {"name": "Seattle Puget Sound, WA", "lat": 47.6062, "lng": -122.3321, "last_surcharge": 0, "consecutive_zeros": 0},
    {"name": "Spokane Inland Empire, WA", "lat": 47.6588, "lng": -117.4260, "last_surcharge": 0, "consecutive_zeros": 0},
    {"name": "Bend Deschutes Corridor, OR", "lat": 44.0582, "lng": -121.3153, "last_surcharge": 0, "consecutive_zeros": 0},
    {"name": "Eugene Willamette Valley, OR", "lat": 44.0521, "lng": -123.0868, "last_surcharge": 0, "consecutive_zeros": 0},
    {"name": "Boise Treasure Valley, ID", "lat": 43.6150, "lng": -116.2023, "last_surcharge": 0, "consecutive_zeros": 0},
    {"name": "Coeur d'Alene Hinterland, ID", "lat": 47.6777, "lng": -116.7804, "last_surcharge": 0, "consecutive_zeros": 0},
    {"name": "Kalispell Flathead Basin, MT", "lat": 48.1920, "lng": -114.3553, "last_surcharge": 0, "consecutive_zeros": 0},
    {"name": "Bozeman Gallatin Valley, MT", "lat": 45.6770, "lng": -111.0429, "last_surcharge": 0, "consecutive_zeros": 0},
    {"name": "Missoula Clark Fork, MT", "lat": 46.8721, "lng": -114.0076, "last_surcharge": 0, "consecutive_zeros": 0},
    {"name": "Jackson Hole Teton, WY", "lat": 43.4799, "lng": -110.7624, "last_surcharge": 0, "consecutive_zeros": 0},
    {"name": "Wasatch Front Salt Lake, UT", "lat": 40.7608, "lng": -111.8910, "last_surcharge": 0, "consecutive_zeros": 0},
    {"name": "St. George Red Rock, UT", "lat": 37.1041, "lng": -113.5684, "last_surcharge": 0, "consecutive_zeros": 0},
    # Rocky Mountains & Southwest
    {"name": "Aspen Roaring Fork, CO", "lat": 39.1911, "lng": -106.8370, "last_surcharge": 0, "consecutive_zeros": 0},
    {"name": "Durango San Juan, CO", "lat": 37.2753, "lng": -107.8801, "last_surcharge": 0, "consecutive_zeros": 0},
    {"name": "Denver Front Range, CO", "lat": 39.7392, "lng": -104.9903, "last_surcharge": 0, "consecutive_zeros": 0},
    {"name": "Flagstaff Coconino, AZ", "lat": 35.1983, "lng": -111.6513, "last_surcharge": 0, "consecutive_zeros": 0},
    {"name": "Sedona Oak Creek, AZ", "lat": 34.8697, "lng": -111.8315, "last_surcharge": 0, "consecutive_zeros": 0},
    {"name": "Show Low White Mtns, AZ", "lat": 34.2542, "lng": -110.0831, "last_surcharge": 0, "consecutive_zeros": 0},
    {"name": "Santa Fe Foothills, NM", "lat": 35.6870, "lng": -105.9378, "last_surcharge": 0, "consecutive_zeros": 0},
    {"name": "Taos Enchanted Circle, NM", "lat": 36.4072, "lng": -105.5734, "last_surcharge": 0, "consecutive_zeros": 0},
    # California & Nevada
    {"name": "Truckee Lake Tahoe Basin, CA", "lat": 39.3280, "lng": -120.1278, "last_surcharge": 0, "consecutive_zeros": 0},
    {"name": "Mammoth Lakes Eastern Sierra, CA", "lat": 37.6485, "lng": -118.9721, "last_surcharge": 0, "consecutive_zeros": 0},
    {"name": "Mount Shasta Siskiyou, CA", "lat": 41.3100, "lng": -122.3861, "last_surcharge": 0, "consecutive_zeros": 0},
    {"name": "Mendocino Coastal Ridge, CA", "lat": 39.3077, "lng": -123.7995, "last_surcharge": 0, "consecutive_zeros": 0},
    {"name": "Joshua Tree High Desert, CA", "lat": 34.1347, "lng": -116.3131, "last_surcharge": 0, "consecutive_zeros": 0},
    {"name": "Reno Tahoe Corridor, NV", "lat": 39.5296, "lng": -119.8138, "last_surcharge": 0, "consecutive_zeros": 0},
    # Texas & South
    {"name": "Austin Travis Exurb, TX", "lat": 30.2672, "lng": -97.7431, "last_surcharge": 0, "consecutive_zeros": 0},
    {"name": "Fredericksburg Hill Country, TX", "lat": 30.2752, "lng": -98.8719, "last_surcharge": 0, "consecutive_zeros": 0},
    {"name": "Waco Brazos Corridor, TX", "lat": 31.5493, "lng": -97.1467, "last_surcharge": 0, "consecutive_zeros": 0},
    {"name": "Lubbock South Plains, TX", "lat": 33.5779, "lng": -101.8552, "last_surcharge": 0, "consecutive_zeros": 0},
    {"name": "Huntsville Tennessee Valley, AL", "lat": 34.6818, "lng": -86.5810, "last_surcharge": 0, "consecutive_zeros": 0},
    {"name": "Destin Emerald Coast, FL", "lat": 30.4005, "lng": -86.1477, "last_surcharge": 0, "consecutive_zeros": 0},
    {"name": "Tampa Outer Bay, FL", "lat": 27.9506, "lng": -82.4572, "last_surcharge": 0, "consecutive_zeros": 0},
    # Midwest & Ozarks
    {"name": "Minocqua Northwoods, WI", "lat": 45.8944, "lng": -89.6886, "last_surcharge": 0, "consecutive_zeros": 0},
    {"name": "Traverse City Leelanau, MI", "lat": 44.7631, "lng": -85.6206, "last_surcharge": 0, "consecutive_zeros": 0},
    {"name": "Brainerd Lakes, MN", "lat": 46.3527, "lng": -94.1632, "last_surcharge": 0, "consecutive_zeros": 0},
    {"name": "Branson Ozark Lakes, MO", "lat": 36.6437, "lng": -93.2185, "last_surcharge": 0, "consecutive_zeros": 0},
    {"name": "Fayetteville Ozarks, AR", "lat": 36.0626, "lng": -94.1574, "last_surcharge": 0, "consecutive_zeros": 0}
]


# ---------------------------------------------------------------------------
# GEODETIC MATH: GREAT CIRCLE DESTINATION CALCULATION
# ---------------------------------------------------------------------------
def calculate_destination_point(lat: float, lng: float, distance_km: float, bearing_deg: float) -> Tuple[float, float]:
    """Computes destination coordinates using Haversine spherical geometry."""
    R = 6371.0  # Earth mean radius in km
    delta = distance_km / R
    theta = math.radians(bearing_deg)

    lat_rad = math.radians(lat)
    lng_rad = math.radians(lng)

    dest_lat_rad = math.asin(
        math.sin(lat_rad) * math.cos(delta) +
        math.cos(lat_rad) * math.sin(delta) * math.cos(theta)
    )

    dest_lng_rad = lng_rad + math.atan2(
        math.sin(theta) * math.sin(delta) * math.cos(lat_rad),
        math.cos(delta) - math.sin(lat_rad) * math.sin(dest_lat_rad)
    )

    dest_lat = math.degrees(dest_lat_rad)
    dest_lng = math.degrees(dest_lng_rad)
    dest_lng = (dest_lng + 540) % 360 - 180

    return round(dest_lat, 4), round(dest_lng, 4)


# ---------------------------------------------------------------------------
# CONTINENTAL UNITED STATES (CONUS) & WATER BODY BOUNDARY VERIFICATION
# ---------------------------------------------------------------------------
US_CONUS_STATES = {
    "AL", "AZ", "AR", "CA", "CO", "CT", "DE", "FL", "GA", "ID", "IL", "IN", "IA",
    "KS", "KY", "LA", "ME", "MD", "MA", "MI", "MN", "MS", "MO", "MT", "NE", "NV",
    "NH", "NJ", "NM", "NY", "NC", "ND", "OH", "OK", "OR", "PA", "RI", "SC", "SD",
    "TN", "TX", "UT", "VT", "VA", "WA", "WV", "WI", "WY", "DC"
}

# Polygons covering exclusively water surfaces of the Great Lakes
GREAT_LAKES_POLYGONS = {
    "Lake Superior": [
        (46.7, -92.2), (47.0, -91.7), (47.4, -91.0), (47.9, -90.0), (48.0, -89.4),
        (48.3, -89.2), (48.8, -88.5), (49.0, -88.0), (48.8, -87.0), (48.8, -86.2),
        (48.0, -85.2), (47.5, -84.8), (46.8, -84.4), (46.4, -84.6), (46.5, -85.5),
        (46.7, -86.5), (46.5, -87.4), (46.9, -87.9), (47.4, -88.0), (47.4, -88.5),
        (47.0, -88.6), (46.8, -89.4), (46.7, -90.8), (46.7, -92.2)
    ],
    "Lake Michigan": [
        (41.62, -87.20), (41.75, -87.50), (41.88, -87.60), (42.05, -87.66), (42.50, -87.80),
        (43.00, -87.88), (43.50, -87.75), (44.00, -87.60), (44.50, -87.45), (45.30, -87.00),
        (45.85, -87.00), (46.00, -86.50), (46.10, -85.70), (45.80, -84.75), (45.50, -84.95),
        (45.00, -85.40), (44.20, -86.35), (43.20, -86.35), (42.20, -86.45), (41.75, -86.85),
        (41.62, -87.20)
    ],
    "Lake Huron": [
        (43.0, -82.4), (43.5, -82.5), (44.0, -83.0), (44.5, -83.4), (45.4, -83.5),
        (45.9, -84.3), (46.1, -84.1), (46.4, -83.7), (46.1, -82.5), (46.0, -81.0),
        (45.4, -80.4), (44.7, -79.8), (44.4, -80.5), (44.0, -81.7), (43.2, -82.0),
        (43.0, -82.4)
    ],
    "Lake Erie": [
        (41.4, -82.8), (41.6, -83.4), (41.9, -83.2), (42.0, -82.6), (42.3, -81.8),
        (42.7, -80.8), (42.9, -79.0), (42.8, -78.9), (42.5, -79.5), (42.1, -80.2),
        (41.7, -81.4), (41.4, -82.4), (41.4, -82.8)
    ],
    "Lake Ontario": [
        (43.3, -79.8), (43.6, -79.5), (43.8, -78.8), (44.0, -77.8), (44.2, -76.5),
        (44.0, -76.3), (43.6, -76.3), (43.3, -77.0), (43.2, -77.8), (43.2, -79.2),
        (43.3, -79.8)
    ]
}

# Open coastal water polygons strictly excluded from sampling
COASTAL_WATER_POLYGONS = {
    "Gulf of Mexico Offshore": [
        (24.0, -97.5), (26.0, -97.1), (27.8, -97.0), (28.5, -96.0), (29.0, -94.8),
        (29.4, -93.8), (29.2, -91.0), (28.8, -89.4), (30.0, -88.5), (30.0, -86.0),
        (29.6, -84.0), (28.0, -83.0), (26.5, -82.2), (25.0, -81.8), (24.3, -82.5),
        (24.0, -97.5)
    ]
}

CONUS_POLYGON = [
    (49.0, -124.8), (49.0, -95.15), (49.38, -95.15), (48.0, -89.5), (47.5, -88.0),
    (46.5, -84.3), (45.4, -83.4), (43.0, -82.4), (41.7, -82.8), (42.9, -78.9),
    (44.0, -76.3), (45.0, -74.8), (45.0, -71.5), (47.46, -69.2), (47.0, -67.8),
    (44.8, -66.9), (43.5, -70.2), (42.0, -70.0), (41.1, -72.0), (40.5, -73.8),
    (38.8, -74.8), (36.9, -75.8), (35.2, -75.4), (33.9, -77.8), (32.0, -80.8),
    (30.4, -81.3), (28.4, -80.4), (26.7, -79.9), (25.7, -80.0), (24.8, -80.5),
    (24.4, -81.9), (25.2, -81.4), (26.5, -82.1), (27.9, -82.9), (29.8, -83.8),
    (30.0, -85.7), (30.4, -87.5), (30.2, -88.1), (29.0, -89.4), (29.7, -93.9),
    (29.3, -94.9), (28.3, -96.6), (27.8, -97.5), (25.8, -97.1), (26.3, -99.0),
    (27.5, -99.6), (29.3, -101.0), (29.0, -103.6), (31.3, -105.1), (31.75, -106.6),
    (31.33, -108.6), (31.33, -111.1), (32.4, -114.9), (32.5, -116.1), (32.5, -117.2),
    (34.0, -118.6), (34.5, -120.6), (36.6, -122.0), (37.8, -122.6), (40.4, -124.5),
    (42.0, -124.5), (46.2, -124.1), (48.5, -124.8)
]

def point_in_polygon(lat: float, lng: float, polygon: List[Tuple[float, float]]) -> bool:
    """Ray-casting algorithm to test point inclusion in an arbitrary polygon."""
    n = len(polygon)
    inside = False
    p1_lat, p1_lng = polygon[0]
    for i in range(1, n + 1):
        p2_lat, p2_lng = polygon[i % n]
        if min(p1_lat, p2_lat) < lat <= max(p1_lat, p2_lat):
            if lng <= max(p1_lng, p2_lng):
                if p1_lat != p2_lat:
                    xinters = (lat - p1_lat) * (p2_lng - p1_lng) / (p2_lat - p1_lat) + p1_lng
                if p1_lng == p2_lng or lng <= xinters:
                    inside = not inside
        p1_lat, p1_lng = p2_lat, p2_lng
    return inside


def is_point_in_water(lat: float, lng: float) -> bool:
    """Detects whether coordinates fall into the Great Lakes or open ocean waters."""
    # 1. Great Lakes Polygons
    for lake_poly in GREAT_LAKES_POLYGONS.values():
        if point_in_polygon(lat, lng, lake_poly):
            return True

    # 2. Coastal & Gulf Polygons
    for water_poly in COASTAL_WATER_POLYGONS.values():
        if point_in_polygon(lat, lng, water_poly):
            return True

    # 3. Atlantic Ocean offshore boundary checks
    if lat < 30.0 and lng > -80.0:
        return True
    if 30.0 <= lat < 35.0 and lng > -75.4:
        return True
    if 35.0 <= lat < 41.0 and lng > -74.0:
        return True
    if 41.0 <= lat < 45.0 and lng > -69.5:
        return True

    # 4. Pacific Ocean offshore boundary checks
    if lng < -124.6:
        return True
    if 32.5 <= lat < 34.5 and lng < -120.6:
        return True

    return False


def is_point_in_conus(lat: float, lng: float) -> bool:
    """Ray-casting algorithm to strictly verify coordinates fall within CONUS landmass (excluding water)."""
    if is_point_in_water(lat, lng):
        return False
    return point_in_polygon(lat, lng, CONUS_POLYGON)


def generate_radial_scatter_points(center_lat: float, center_lng: float) -> List[Dict[str, Any]]:
    """Generates 4 cardinal perimeter points (~25 km N, E, S, W) strictly filtered to CONUS."""
    points = []
    cardinal_bearings = [("North", 0.0), ("East", 90.0), ("South", 180.0), ("West", 270.0)]
    for label, bearing in cardinal_bearings:
        lat, lng = calculate_destination_point(center_lat, center_lng, 25.0, bearing)
        if is_point_in_conus(lat, lng):
            points.append({
                "name": f"Perimeter 25km {label}",
                "lat": lat,
                "lng": lng,
                "distance_km": 25.0,
                "bearing": bearing
            })
    return points


# ---------------------------------------------------------------------------
# HEXAGONAL BLANKET GRID GENERATOR (CONUS LAND MASS)
# ---------------------------------------------------------------------------
def generate_us_blanket_hex_grid(spacing_km: float = 115.0, week_offset: int = 0) -> List[Tuple[float, float]]:
    """
    Generates a true staggered hexagonal honeycomb lattice over Continental US.
    Applies a rotating weekly offset (shifting ~15 km each week) so that consecutive weeks
    interleave different ground locations without re-testing identical cells.
    Every single point is strictly verified against the CONUS land polygon.
    """
    lat_step = spacing_km / 111.0  # ~1.036 deg lat

    shift_lat = (week_offset % 5) * (lat_step / 5.0)
    shift_lng = (week_offset % 5) * (lat_step / 5.0)

    points = []
    lat = 25.0 + shift_lat
    row = 0

    while lat <= 49.2:
        km_per_deg_lng = 111.0 * math.cos(math.radians(lat))
        if km_per_deg_lng <= 0:
            break

        lng_step = (spacing_km * (math.sqrt(3) / 2.0)) / km_per_deg_lng
        lng_stagger = (lng_step / 2.0) if (row % 2 == 1) else 0.0

        lng = -124.5 + lng_stagger + shift_lng
        while lng <= -67.0:
            if is_point_in_conus(lat, lng):
                points.append((round(lat, 4), round(lng, 4)))
            lng += lng_step

        lat += lat_step * 0.75  # Hexagonal vertical step height
        row += 1

    # Interleave points across the nation so each batch samples nationwide rather than clustering by latitude line
    n = len(points)
    if n > 0:
        stride = 71
        while math.gcd(stride, n) != 1:
            stride += 2
        return [points[(i * stride) % n] for i in range(n)]

    return points


# ---------------------------------------------------------------------------
# STARLINK QUALIFICATION PROBE ENGINE (AUTHENTIC 4-STEP PIPELINE)
# ---------------------------------------------------------------------------
def probe_starlink_availability(lat: float, lng: float) -> Optional[Dict[str, Any]]:
    """
    Executes Starlink's authentic address qualification and pricing flow:
    1. Reverse-geocode lat/lng -> place_id & address components
    2. POST /api/webagg/v1/public/leads -> processorToken
    3. GET /api/webagg/v1/public/sign-up/lead -> hydrates cart session
    4. GET /api/webagg/v1/public/sign-up/pricing -> exact fee breakdown

    Zero heuristics, zero synthetic bounding boxes.
    """
    browser_headers = {
        "User-Agent": random.choice(USER_AGENTS),
        "Accept": "application/json, text/plain, */*",
        "Accept-Language": "en-US,en;q=0.9",
        "Referer": "https://www.starlink.com/residential",
        "Origin": "https://www.starlink.com"
    }

    max_retries = 3
    backoff = 2.0

    for attempt in range(max_retries):
        try:
            # Polite human browsing delay (3.5 to 6.5 seconds) to avoid any server strain
            jitter = random.uniform(3.5, 6.5)
            time.sleep(jitter)

            # 1. Reverse-geocode coordinate
            rg_url = "https://starlink.com/api/marketing/v1/addresses/reverse-geocode"
            rg_code, rg_data = http_get_json(
                rg_url,
                params={"latitude": f"{lat:.4f}", "longitude": f"{lng:.4f}"},
                headers=browser_headers,
                timeout=12.0
            )
            if rg_code == 429:
                logger.warning("Starlink returned HTTP 429 (Too Many Requests). Circuit breaker tripped.")
                return None
            if rg_code != 200 or not isinstance(rg_data, dict):
                logger.warning(f"Reverse geocode returned HTTP {rg_code} on attempt {attempt+1}")
                continue

            content = rg_data.get("content", [])
            if not content:
                logger.warning(f"No reverse geocode results for ({lat}, {lng})")
                return None

            first_match = content[0]
            comps: Dict[str, Tuple[str, str]] = {}
            for c in first_match.get("address_components", []):
                types = c.get("types", [])
                if types:
                    comps[types[0]] = (c.get("short_name", ""), c.get("long_name", ""))

            country = comps.get("country", ("US", "United States"))[0]
            state_short = comps.get("administrative_area_level_1", ("", ""))[0]
            state_long = comps.get("administrative_area_level_1", ("", ""))[1]
            city = comps.get("locality", ("", ""))[1]
            zip_code = comps.get("postal_code", ("", ""))[0]

            # Gatekeeper: Strictly enforce genuine CONUS land addresses (no open water or foreign territory)
            if country != "US":
                logger.info(f"Skipping non-US coordinate ({lat}, {lng}): country={country}")
                return None

            if state_short not in US_CONUS_STATES:
                logger.info(f"Skipping non-CONUS state ({lat}, {lng}): state={state_short}")
                return None

            first_match_types = first_match.get("types", [])
            formatted_addr = (first_match.get("formatted_address") or "").strip()

            is_water_or_invalid = (
                "," not in formatted_addr or
                first_match_types == ["natural_feature"] or
                any(wb in formatted_addr.lower() for wb in [
                    "lake superior", "lake michigan", "lake huron", "lake erie", "lake ontario",
                    "gulf of mexico", "atlantic ocean", "pacific ocean"
                ])
            )
            if is_water_or_invalid:
                logger.info(f"Skipping water body / raw unplaced plus code ({lat}, {lng}): {formatted_addr}")
                return None

            # 2. Create Lead Session
            lead_payload = {
                "source": 0,
                "sourceV2": "1",
                "leadAttributes": {
                    "page": "/residential",
                    "activation": "false"
                },
                "countryCode": country or "US",
                "locale": "en-US",
                "latitude": lat,
                "longitude": lng,
                "formattedAddress": first_match.get("formatted_address"),
                "placeId": first_match.get("place_id"),
                "zipCode": zip_code,
                "region": state_short,
                "administrativeArea": state_long,
                "locality": city
            }

            lead_url = "https://starlink.com/api/webagg/v1/public/leads"
            lead_code, lead_text = http_post_json(
                lead_url,
                payload=lead_payload,
                headers={**browser_headers, "Content-Type": "application/json"},
                timeout=15.0
            )
            if lead_code != 200:
                logger.warning(f"Lead creation returned HTTP {lead_code}: {lead_text[:160]}")
                continue

            lead_json = json.loads(lead_text)
            token = lead_json.get("content", {}).get("processorToken")
            if not token:
                logger.warning("No processorToken in lead response")
                continue

            # 3. Hydrate cart session via /sign-up/lead
            hydrate_url = "https://starlink.com/api/webagg/v1/public/sign-up/lead"
            hyd_code, _ = http_get_json(
                hydrate_url,
                params={"processorToken": token},
                headers={**browser_headers, "Referer": f"https://starlink.com/order?processorToken={token}"},
                timeout=15.0
            )
            if hyd_code != 200:
                logger.warning(f"Lead hydration returned HTTP {hyd_code}")
                continue

            # 4. Retrieve exact pricing breakdown
            price_url = "https://starlink.com/api/webagg/v1/public/sign-up/pricing"
            price_code, price_data = http_get_json(
                price_url,
                params={"processorToken": token},
                headers={**browser_headers, "Referer": f"https://starlink.com/order?processorToken={token}"},
                timeout=15.0
            )
            if price_code != 200 or not isinstance(price_data, dict):
                logger.warning(f"Pricing returned HTTP {price_code}")
                continue

            pricing_content = price_data.get("content", {})
            surcharge_prods = pricing_content.get("demandSurchargeProducts", [])
            surcharge = 0
            if surcharge_prods:
                surcharge = int(surcharge_prods[0].get("price", 0))

            deposit = int(pricing_content.get("depositAmount", 0))
            base_service = float(pricing_content.get("serviceAmount", 120))

            # Genuine extraction of Service Price Adjustment from Starlink promotionEvaluation
            service_adjustment = 0.0
            promo = pricing_content.get("promotionEvaluation") or {}
            promo_apps = promo.get("promotionApplications", [])
            for app in promo_apps:
                desc = (app.get("publicDescription") or app.get("description") or "").lower()
                if "service" in desc or "adjustment" in desc:
                    service_adjustment = float(app.get("unitDelta") if app.get("unitDelta") is not None else (app.get("lineDelta") or 0.0))
                    break

            # Total monthly service cost: Base + Adjustment
            total_monthly = round(base_service + service_adjustment, 2)

            if deposit > 0:
                status = "sold_out"       # Purple: unavailable
            elif total_monthly >= 170:
                status = "high_demand"    # Red: $170+
            elif total_monthly >= 130:
                status = "congested"      # Orange: $130 - $170
            elif total_monthly > 55:
                status = "standard"       # Blue: $55 - $130
            else:
                status = "discounted"     # Green: $0 - $55

            logger.info(f"Verified Live: ({lat}, {lng}) -> Base: ${base_service}/mo, Adj: {'+' if service_adjustment >= 0 else ''}${service_adjustment}/mo, Total: ${total_monthly}/mo, Surcharge: ${surcharge}, Status: {status}")

            return {
                "base_service_fee": base_service,
                "service_price_adjustment": service_adjustment,
                "total_monthly_fee": total_monthly,
                "monthly_service_fee": total_monthly,
                "surcharge_amount": surcharge,
                "status": status,
                "verified_live": True,
                "location_name": first_match.get("formatted_address") or f"{city}, {state_short}",
                "deposit_amount": deposit
            }

        except Exception as e:
            logger.warning(f"Probe attempt {attempt+1} encountered error for ({lat}, {lng}): {e}")
            time.sleep(backoff)
            backoff *= 1.5

    logger.warning(f"Unable to qualify ({lat:.4f}, {lng:.4f}) after {max_retries} retries.")
    return None


# ---------------------------------------------------------------------------
# CLOUDFLARE EDGE WORKER BRIDGE INGESTION
# ---------------------------------------------------------------------------
def upsert_via_worker_bridge(records: List[Dict[str, Any]]) -> int:
    """Fallback ingestion bridge: routes sampled records through the Cloudflare Edge Worker API."""
    if not records:
        return 0

    logger.info(f"Routing {len(records)} records through Cloudflare Worker Edge bridge...")

    # Strategy 1: Batch POST to Worker /api/ingest
    if WORKER_INGEST_URL:
        try:
            ingest_headers = {"Content-Type": "application/json"}
            if ADMIN_API_KEY:
                ingest_headers["Authorization"] = f"Bearer {ADMIN_API_KEY}"
            status_code, resp_text = http_post_json(
                WORKER_INGEST_URL,
                payload={"records": records},
                headers=ingest_headers
            )
            if status_code in (200, 201):
                try:
                    data = json.loads(resp_text)
                    count = data.get("count", len(records))
                    logger.info(f"Worker batch ingest succeeded: {count}/{len(records)} saved to Supabase.")
                    return count
                except Exception:
                    logger.info("Worker batch ingest succeeded.")
                    return len(records)
            else:
                logger.warning(f"Worker batch ingest returned status {status_code}: {resp_text}. Falling back to check-fee edge probes.")
        except Exception as e:
            logger.warning(f"Worker batch ingest error: {e}. Falling back to check-fee edge probes.")

    # Strategy 2: Individual GET to Worker /api/check-fee?lat={lat}&lng={lng}&force=true
    successful = 0
    if WORKER_API_URL:
        for rec in records:
            lat = rec["lat"]
            lng = rec["lng"]
            try:
                probe_url = f"{WORKER_API_URL}?lat={lat}&lng={lng}&force=true"
                code, resp_json = http_get_json(probe_url)
                if code in (200, 201) and resp_json:
                    successful += 1
                else:
                    logger.warning(f"Edge probe failed for ({lat}, {lng}) with status {code}")
            except Exception as e:
                logger.warning(f"Worker edge probe exception for ({lat}, {lng}): {e}")

    logger.info(f"Worker edge bridge completed: {successful}/{len(records)} points ingested.")
    return successful


# ---------------------------------------------------------------------------
# SUPABASE POSTGRESQL + POSTGIS INGESTION
# ---------------------------------------------------------------------------
def upsert_batch_to_supabase(records: List[Dict[str, Any]]) -> int:
    """Batches and upserts verified sampled records into Supabase PostgreSQL."""
    if not SUPABASE_URL or not SUPABASE_SERVICE_ROLE_KEY:
        logger.info("Direct SUPABASE_SERVICE_ROLE_KEY not configured. Routing through Worker Edge bridge...")
        return upsert_via_worker_bridge(records)

    headers = {
        "apikey": SUPABASE_SERVICE_ROLE_KEY,
        "Authorization": f"Bearer {SUPABASE_SERVICE_ROLE_KEY}",
        "Content-Type": "application/json",
        "Prefer": "return=minimal"
    }

    successful = 0
    for rec in records:
        rpc_url = f"{SUPABASE_URL}/rest/v1/rpc/upsert_starlink_surcharge"
        base_fee = rec.get("base_service_fee", rec.get("monthly_service_fee", 120.0))
        adj = rec.get("service_price_adjustment", 0.0)
        tot_fee = rec.get("total_monthly_fee", base_fee + adj)

        payload = {
            "p_lat": rec["lat"],
            "p_lng": rec["lng"],
            "p_surcharge_amount": rec["surcharge_amount"],
            "p_status": rec["status"],
            "p_sample_type": rec["sample_type"],
            "p_location_name": rec.get("location_name"),
            "p_base_service_fee": base_fee,
            "p_service_price_adjustment": adj,
            "p_total_monthly_fee": tot_fee,
            "p_adjustment_description": rec.get("adjustment_description", "Service Price Adjustment")
        }

        try:
            status_code, text = http_post_json(rpc_url, payload=payload, headers=headers)
            if status_code in (200, 201, 204):
                successful += 1
            else:
                # Direct table upsert fallback
                table_url = f"{SUPABASE_URL}/rest/v1/starlink_surcharges"
                geom_wkt = f"SRID=4326;POINT({rec['lng']} {rec['lat']})"
                row_data = {
                    "coordinates": geom_wkt,
                    "lat": rec["lat"],
                    "lng": rec["lng"],
                    "base_service_fee": base_fee,
                    "service_price_adjustment": adj,
                    "total_monthly_fee": tot_fee,
                    "monthly_service_fee": tot_fee,
                    "surcharge_amount": rec["surcharge_amount"],
                    "status": rec["status"],
                    "sample_type": rec["sample_type"],
                    "location_name": rec.get("location_name"),
                    "adjustment_description": rec.get("adjustment_description", "Service Price Adjustment"),
                    "last_checked": datetime.now(timezone.utc).isoformat(),
                    "sampled_at": datetime.now(timezone.utc).isoformat()
                }

                fb_status, fb_text = http_post_json(
                    table_url,
                    payload=row_data,
                    headers={**headers, "Prefer": "resolution=merge-duplicates"}
                )
                if fb_status in (200, 201, 204):
                    successful += 1
                elif "base_service_fee" in fb_text or "service_price_adjustment" in fb_text:
                    # Older schema fallback: remove newer columns
                    row_data.pop("base_service_fee", None)
                    row_data.pop("service_price_adjustment", None)
                    row_data.pop("total_monthly_fee", None)
                    row_data.pop("adjustment_description", None)
                    retry_status, retry_text = http_post_json(
                        table_url,
                        payload=row_data,
                        headers={**headers, "Prefer": "resolution=merge-duplicates"}
                    )
                    if retry_status in (200, 201, 204):
                        successful += 1
                    else:
                        logger.error(f"Fallback upsert failed ({rec['lat']}, {rec['lng']}): {retry_text}")
                else:
                    logger.error(f"Failed upsert ({rec['lat']}, {rec['lng']}): {fb_text}")
        except Exception as ex:
            logger.error(f"Exception during upsert for ({rec['lat']}, {rec['lng']}): {ex}")

    return successful


# ---------------------------------------------------------------------------
# PERSISTENT SAMPLING STATE MANAGEMENT
# ---------------------------------------------------------------------------
def load_sampling_state() -> Dict[str, Any]:
    """Loads sampling cursor and hotspots queue from state file or initializes defaults."""
    now = datetime.now(timezone.utc)
    current_week = now.isocalendar().week

    if os.path.exists(STATE_FILE_PATH):
        try:
            with open(STATE_FILE_PATH, "r", encoding="utf-8") as f:
                state = json.load(f)
                # Check for weekly rotation boundary
                if state.get("current_week_index") != current_week:
                    logger.info(f"New calendar week detected ({state.get('current_week_index')} -> {current_week}). Shifting hex grid offset by +5 hex steps.")
                    state["current_week_index"] = current_week
                    state["blanket_cursor"] = 0
                return state
        except Exception as e:
            logger.warning(f"Could not read state file ({e}). Re-initializing state.")

    # Default state initialization
    return {
        "current_week_index": current_week,
        "blanket_cursor": 0,
        "known_hotspots": INITIAL_HOTSPOTS,
        "hotspot_cursor": 0,
        "stats": {
            "total_probes_run": 0,
            "high_demand_hits_found": 1,
            "cycles_completed": 0
        },
        "last_run_timestamp": None
    }


def save_sampling_state(state: Dict[str, Any]):
    """Persists sampling state to disk."""
    state["last_run_timestamp"] = datetime.now(timezone.utc).isoformat()
    try:
        with open(STATE_FILE_PATH, "w", encoding="utf-8") as f:
            json.dump(state, f, indent=2)
    except Exception as e:
        logger.error(f"Failed to save sampling state: {e}")


# ---------------------------------------------------------------------------
# ADAPTIVE BATCH RUNNER
# ---------------------------------------------------------------------------
def run_sampling_batch(batch_size: int = 12, hotspots_only: bool = False, dry_run: bool = False):
    """
    Executes a single micro-batch:
    - 1-2 known hotspots checked first.
    - Next slice of the hexagonal blanket grid (advancing the cursor).
    - If surcharge > 0, auto-promotes to hotspots and triggers 4-point radial scatter.
    - If hotspot reports $0 twice consecutively, demotes back to blanket.
    """
    state = load_sampling_state()
    week_idx = state.get("current_week_index", 0)
    blanket_cursor = state.get("blanket_cursor", 0)
    hotspots: List[Dict[str, Any]] = state.get("known_hotspots", INITIAL_HOTSPOTS)

    records_to_upsert: List[Dict[str, Any]] = []

    logger.info("==========================================================")
    logger.info("Starlink Adaptive Congestion Surcharge Sparse Sampler")
    logger.info(f"Week Index: {week_idx} (Hex Grid Shift Offset: {week_idx % 5})")
    logger.info(f"Active Known Hotspots Queue: {len(hotspots)}")
    logger.info(f"Blanket Grid Cursor: {blanket_cursor}")
    logger.info(f"Batch Size: {batch_size} points")
    logger.info("==========================================================")

    # 1. Allocate checks between Priority Hotspots Queue and Blanket Hex Lattice
    hotspots_checked = 0
    if hotspots_only:
        max_hotspots_per_batch = min(len(hotspots), batch_size)
    else:
        # Check 1 priority hotspot per batch (leaving 5 coordinates for blanket lattice in a batch of 6)
        max_hotspots_per_batch = min(len(hotspots), 1 if batch_size <= 6 else max(1, batch_size // 4))

    remaining_blanket_quota = max(0, batch_size - max_hotspots_per_batch)

    while hotspots and hotspots_checked < max_hotspots_per_batch:
        hotspot_idx = state.get("hotspot_cursor", 0) % len(hotspots)
        target_hotspot = hotspots[hotspot_idx]
        state["hotspot_cursor"] = (hotspot_idx + 1) % len(hotspots)

        h_lat = target_hotspot["lat"]
        h_lng = target_hotspot["lng"]
        h_name = target_hotspot["name"]

        # Ensure hotspot is strictly within CONUS
        if not is_point_in_conus(h_lat, h_lng):
            logger.warning(f"Removing non-CONUS hotspot: {h_name} ({h_lat}, {h_lng})")
            hotspots.remove(target_hotspot)
            continue

        logger.info(f"[Priority Hotspot {hotspots_checked+1}/{max_hotspots_per_batch}] Probing: {h_name} ({h_lat}, {h_lng})")
        probe_res = probe_starlink_availability(h_lat, h_lng)

        if probe_res:
            surcharge = probe_res["surcharge_amount"]
            monthly_service = probe_res.get("monthly_service_fee", 120)
            base_service = float(probe_res.get("base_service_fee", 120.0))
            target_hotspot["last_surcharge"] = surcharge
            target_hotspot["last_monthly_fee"] = monthly_service
            target_hotspot["last_checked"] = datetime.now(timezone.utc).isoformat()

            # Hotspot criteria:
            # - Standard minimum baseline is $55/mo
            # - Any cell requiring residential max ($120 baseline) is a hotspot
            # - A $55 baseline plan with price adjustments is NOT a hotspot
            # - One-time demand surcharge > 0 or sold_out capacity is a hotspot
            is_congested_hotspot = (
                (base_service >= 120.0) or
                (surcharge > 0) or
                (probe_res.get("status") == "sold_out")
            )

            if is_congested_hotspot:
                target_hotspot["consecutive_zeros"] = 0
                logger.info(f"  -> Hotspot Active: Base ${base_service}/mo, Total ${monthly_service}/mo (${surcharge} surcharge) congestion maintained.")
            else:
                target_hotspot["consecutive_zeros"] = target_hotspot.get("consecutive_zeros", 0) + 1
                logger.info(f"  -> Cell qualifies for $55 minimum baseline (strikes: {target_hotspot['consecutive_zeros']}/2).")

                # Auto-demote after 2 consecutive non-congested checks
                if target_hotspot["consecutive_zeros"] >= 2:
                    logger.info(f"  -> Demoting {h_name} from priority hotspots (returned to $55 baseline tier).")
                    hotspots.remove(target_hotspot)

            records_to_upsert.append({
                "lat": h_lat,
                "lng": h_lng,
                "base_service_fee": probe_res.get("base_service_fee", 120.0),
                "service_price_adjustment": probe_res.get("service_price_adjustment", 0.0),
                "total_monthly_fee": probe_res.get("total_monthly_fee", monthly_service),
                "monthly_service_fee": probe_res.get("total_monthly_fee", monthly_service),
                "surcharge_amount": surcharge,
                "status": probe_res["status"],
                "sample_type": "hotspot_priority",
                "location_name": probe_res.get("location_name") or h_name,
                "adjustment_description": probe_res.get("adjustment_description", "Service Price Adjustment")
            })
            hotspots_checked += 1

    # 2. Probe Next Slice of Blanket Grid (if not hotspots_only)
    if not hotspots_only:
        grid = generate_us_blanket_hex_grid(spacing_km=115.0, week_offset=week_idx)
        total_grid_points = len(grid)

        # Remaining quota in this batch
        remaining_quota = remaining_blanket_quota if batch_size == 1 else max(0, batch_size - hotspots_checked)
        if remaining_quota > 0:
            start_idx = blanket_cursor % total_grid_points
            end_idx = start_idx + remaining_quota
            batch_coords = grid[start_idx:end_idx]

            logger.info(f"Blanket Lattice Slice: Points {start_idx} to {end_idx} of {total_grid_points}")

            for idx, (b_lat, b_lng) in enumerate(batch_coords, start=1):
                logger.info(f"[Blanket Hex {idx}/{len(batch_coords)}] Probing ({b_lat}, {b_lng})")
                probe_res = probe_starlink_availability(b_lat, b_lng)

                if not probe_res:
                    continue

                surcharge = probe_res["surcharge_amount"]
                monthly_service = probe_res.get("monthly_service_fee", 120)
                status = probe_res["status"]
                base_service = float(probe_res.get("base_service_fee", 120.0))
                loc_name = probe_res.get("location_name") or f"US Cell ({b_lat:.3f}°N, {b_lng:.3f}°W)"

                records_to_upsert.append({
                    "lat": b_lat,
                    "lng": b_lng,
                    "base_service_fee": base_service,
                    "service_price_adjustment": probe_res.get("service_price_adjustment", 0.0),
                    "total_monthly_fee": probe_res.get("total_monthly_fee", monthly_service),
                    "monthly_service_fee": probe_res.get("total_monthly_fee", monthly_service),
                    "surcharge_amount": surcharge,
                    "status": status,
                    "sample_type": "blanket_grid",
                    "location_name": loc_name,
                    "adjustment_description": probe_res.get("adjustment_description", "Service Price Adjustment")
                })

                # 3. Discovery: If cell requires residential max ($120 baseline) or surcharge > 0, promote!
                # The $55 baseline plan with price adjustments is NOT marked as a hotspot.
                is_discovered_congestion = (
                    (base_service >= 120.0) or
                    (surcharge > 0) or
                    (status == "sold_out")
                )
                if is_discovered_congestion:
                    logger.info(f"  -> CONGESTION ZONE DISCOVERED! Base: ${base_service}/mo, Total: ${monthly_service}/mo (+${surcharge} surcharge) at {loc_name}")
                    state["stats"]["high_demand_hits_found"] = state["stats"].get("high_demand_hits_found", 0) + 1

                    # Promote to Known Hotspots (strictly within CONUS)
                    if is_point_in_conus(b_lat, b_lng) and not any(abs(h["lat"] - b_lat) < 0.1 and abs(h["lng"] - b_lng) < 0.1 for h in hotspots):
                        hotspots.append({
                            "name": loc_name,
                            "lat": b_lat,
                            "lng": b_lng,
                            "last_surcharge": surcharge,
                            "last_monthly_fee": monthly_service,
                            "consecutive_zeros": 0,
                            "last_checked": datetime.now(timezone.utc).isoformat()
                        })

                    # Fire 4-point perimeter scatter (~25 km) if batch allows
                    if batch_size > 1:
                        logger.info("  -> Triggering 4-point perimeter radial scatter...")
                        scatters = generate_radial_scatter_points(b_lat, b_lng)
                        for sc in scatters:
                            s_res = probe_starlink_availability(sc["lat"], sc["lng"])
                            if s_res:
                                records_to_upsert.append({
                                    "lat": sc["lat"],
                                    "lng": sc["lng"],
                                    "base_service_fee": s_res.get("base_service_fee", 120.0),
                                    "service_price_adjustment": s_res.get("service_price_adjustment", 0.0),
                                    "total_monthly_fee": s_res.get("total_monthly_fee", s_res.get("monthly_service_fee", 120)),
                                    "monthly_service_fee": s_res.get("total_monthly_fee", s_res.get("monthly_service_fee", 120)),
                                    "surcharge_amount": s_res["surcharge_amount"],
                                    "status": s_res["status"],
                                    "sample_type": "radial_scatter",
                                    "location_name": s_res.get("location_name") or f"{loc_name} {sc['name']}",
                                    "adjustment_description": s_res.get("adjustment_description", "Service Price Adjustment")
                                })

            # Advance cursor and check for cycle wrap
            new_cursor = end_idx % total_grid_points
            if end_idx >= total_grid_points:
                state["stats"]["cycles_completed"] = state["stats"].get("cycles_completed", 0) + 1
                logger.info("==========================================================")
                logger.info(f"Full Blanket Grid Cycle Complete! Total Cycles: {state['stats']['cycles_completed']}")
                logger.info("==========================================================")

            state["blanket_cursor"] = new_cursor

    state["stats"]["total_probes_run"] = state["stats"].get("total_probes_run", 0) + len(records_to_upsert)

    # 4. Ingest batch into Supabase PostGIS
    if records_to_upsert and not dry_run:
        logger.info(f"Upserting {len(records_to_upsert)} verified records into Supabase PostGIS...")
        upserted = upsert_batch_to_supabase(records_to_upsert)
        logger.info(f"Successfully upserted {upserted}/{len(records_to_upsert)} records to PostGIS.")
    elif dry_run:
        logger.info(f"Dry run mode: skipped database write for {len(records_to_upsert)} records.")

    # 5. Persist State
    save_sampling_state(state)
    logger.info("Sampling batch finished. State updated successfully.")


# ---------------------------------------------------------------------------
# CLI ENTRY POINT
# ---------------------------------------------------------------------------
def main():
    parser = argparse.ArgumentParser(description="Starlink Adaptive Sparse Congestion Sampler")
    parser.add_argument("--batch-size", type=int, default=12, help="Number of coordinates to probe in this run")
    parser.add_argument("--hotspots-only", action="store_true", help="Only probe known hotspots; skip blanket grid")
    parser.add_argument("--dry-run", action="store_true", help="Probe endpoints without writing to Supabase")
    parser.add_argument("--reset-state", action="store_true", help="Reset cursor to 0 and reinitialize state file")

    args = parser.parse_args()

    if args.reset_state and os.path.exists(STATE_FILE_PATH):
        os.remove(STATE_FILE_PATH)
        logger.info("Sampling state reset.")

    run_sampling_batch(batch_size=args.batch_size, hotspots_only=args.hotspots_only, dry_run=args.dry_run)


if __name__ == "__main__":
    main()
