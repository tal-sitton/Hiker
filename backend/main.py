import json
from threading import Thread
from typing import Callable

from hike_info import HikeInfo
from kkl import get_all_hikes as get_kkl_hikes
from parks import get_all_hikes as get_parks_hikes
from tiuli import get_all_hikes as get_tiuli_hikes

Scraper = Callable[[], list[HikeInfo]]


def drop_hikes_outside_israel(hikes: list[HikeInfo]) -> list[HikeInfo]:
    israeli_hikes = []
    for hike in hikes:
        if not hike.is_in_israel():
            print(f"Dropping hike outside Israel: {hike.name} {hike.coords} {hike.source}")
            continue
        israeli_hikes.append(hike)
    return israeli_hikes


def get_hike_id(hike: HikeInfo) -> str:
    if "tiuli" in hike.source:
        return "tiuli:" + hike.source.split("https://www.tiuli.com/tracks/")[1].split("/")[0]
    return hike.source


def drop_duplicate_hikes(hikes: list[HikeInfo]) -> list[HikeInfo]:
    unique_hikes = []
    seen_ids = set()
    for hike in hikes:
        hike_id = get_hike_id(hike)
        if hike_id in seen_ids:
            continue
        seen_ids.add(hike_id)
        unique_hikes.append(hike)
    print(f"Dropped {len(hikes) - len(unique_hikes)} duplicate hikes")
    return unique_hikes


def fresh():
    """call all scrapers in parallel, combine results and save them to json"""
    results = []

    def run_parks():
        results.extend(get_parks_hikes())

    def run_tiuli():
        results.extend(get_tiuli_hikes())

    def run_kkl():
        results.extend(get_kkl_hikes())

    t1 = Thread(target=run_parks)
    t2 = Thread(target=run_tiuli)
    t3 = Thread(target=run_kkl)

    t1.start()
    t2.start()
    t3.start()

    t1.join()
    t2.join()
    t3.join()

    results = drop_hikes_outside_israel(results)
    results = drop_duplicate_hikes(results)

    with open("hikes.json", "w", encoding='utf8') as f:
        data = [hike.model_dump() for hike in results]
        json.dump(data, f, indent=4, ensure_ascii=False)

def append(scraper: Scraper):
    """call a single scraper and append results to json"""
    new_hikes = drop_hikes_outside_israel(scraper())
    with open("hikes.json", "r+", encoding='utf8') as f:
        existing_data = json.load(f)
        existing_data.extend([hike.model_dump() for hike in new_hikes if hike])
        f.seek(0)
        json.dump(existing_data, f, indent=4, ensure_ascii=False)
    print(f"Appended {len(new_hikes)} hikes from {scraper.__name__} to hikes.json")

def load_hikes() -> list[HikeInfo]:
    hikes = []
    with open("hikes.json", "r", encoding='utf8') as f:
        data = json.loads(f.read())
        hikes = [HikeInfo(**item) for item in data]
    return hikes


def replace(scraper: Scraper):
    """call a single scraper and replace results to json"""
    existing_hikes = load_hikes()
    new_hikes = drop_hikes_outside_israel(scraper())
    ids = []
    for hike in new_hikes:
        if "tiuli" in hike.source:
            hike_id = hike.source.split("https://www.tiuli.com/tracks/")[1].split("/")[0]
            if hike_id in ids:
                print(f"Duplicate Tiuli hike found: {hike.source}")
                continue
        found_hike = False
        for existing_hike in existing_hikes:
            same_hike = existing_hike.source == hike.source
            if "tiuli" in hike.source and "tiuli" in existing_hike.source:
                hike_id = hike.source.split("https://www.tiuli.com/tracks/")[1].split("/")[0]
                existing_hike_id = existing_hike.source.split("https://www.tiuli.com/tracks/")[1].split("/")[0]
                same_hike = hike_id == existing_hike_id
            if same_hike:
                existing_hike.copy_from(hike)
                found_hike = True
                break
        if not found_hike:
            existing_hikes.append(hike)
        if "tiuli" in hike.source:
            hike_id = hike.source.split("https://www.tiuli.com/tracks/")[1].split("/")[0]
            ids.append(hike_id)

    with open("hikes.json", "w", encoding='utf8') as f:
        data = [hike.model_dump() for hike in existing_hikes if hike]
        json.dump(data, f, indent=4, ensure_ascii=False)

if __name__ == '__main__':
    # fresh()
    # append(get_kkl_hikes)
    replace(get_tiuli_hikes)
