"""
How much memory downloaded map data may hold on to.

The caches used to be limited by how many downloads they held rather than by how large
those were, and a city centre is a hundred megabytes: a busy instance would have run out
of memory long before it ran out of entries.
"""

import asyncio

import pytest

import overpass
from config import OVERPASS_CACHE_MIB
from overpass import Overpass

MIB = 1024 * 1024


class _Reply:
    def __init__(self, size: int):
        self.content = b' ' * size

    def json(self):
        return {'elements': [{'type': 'count'}]}


@pytest.fixture
def download(monkeypatch):
    """Downloads an area with a reply of the given size, and counts what reached Overpass."""
    sent = []
    size = 0

    async def fake_post(query, query_timeout):  # noqa: ARG001
        sent.append(query)
        return _Reply(size)

    def run(query, reply_size):
        nonlocal size
        size = reply_size
        # one client throughout, as the cache is keyed by it as well
        asyncio.run(client._query_relation_history_post('session', query, 1, ''))  # noqa: SLF001
        return len(sent)

    client = Overpass()
    monkeypatch.setattr('overpass.overpass_post', fake_post)
    overpass._DOWNLOAD_CACHE.clear()  # noqa: SLF001
    yield run
    overpass._DOWNLOAD_CACHE.clear()  # noqa: SLF001


def test_the_two_caches_share_the_configured_limit():
    total = overpass._DOWNLOAD_CACHE.maxsize + overpass._RESULT_CACHE.maxsize  # noqa: SLF001

    assert total == OVERPASS_CACHE_MIB * MIB


def test_an_area_already_downloaded_is_not_asked_again(download):
    assert download('a', 1000) == 1
    assert download('a', 1000) == 1


def test_large_downloads_push_out_the_oldest(download):
    cache = overpass._DOWNLOAD_CACHE  # noqa: SLF001
    # each takes up two fifths of the cache, so the third does not fit beside the others
    size = int(cache.maxsize * 0.4) // overpass._PARSED_SIZE_FACTOR  # noqa: SLF001

    for query in 'abc':
        download(query, size)

    assert len(cache) == 2
    assert cache.currsize <= cache.maxsize
    assert download('c', size) == 3, 'still held'
    assert download('a', size) == 4, 'pushed out, so asked again'


def test_a_download_larger_than_the_cache_is_still_answered(download):
    cache = overpass._DOWNLOAD_CACHE  # noqa: SLF001
    size = cache.maxsize // overpass._PARSED_SIZE_FACTOR + 1  # noqa: SLF001

    assert download('a', size) == 1
    assert len(cache) == 0
