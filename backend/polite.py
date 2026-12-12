import random
import time

import requests

HEADERS = {
    "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Safari/537.36",
    "Accept-Language": "he-IL,he;q=0.9,en-US;q=0.8,en;q=0.7",
}

MIN_DELAY_SECONDS = 1.0
MAX_DELAY_SECONDS = 3.0


def get(session: requests.Session, url: str) -> requests.Response:
    time.sleep(random.uniform(MIN_DELAY_SECONDS, MAX_DELAY_SECONDS))
    return session.get(url, headers=HEADERS)
