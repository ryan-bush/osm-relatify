"""Elements read from OSM are cached for a minute, and a change is built by editing them."""

import asyncio

import httpx

from openstreetmap import OpenStreetMap

XML = '<osm><relation id="1" version="7"><tag k="type" v="route"/><tag k="ref" v="9"/></relation></osm>'


class FakeHttp:
    def __init__(self):
        self.asked = 0

    async def get(self, url, params):  # noqa: ARG002
        self.asked += 1
        return httpx.Response(200, text=XML, request=httpx.Request('GET', 'http://osm.test'))


def _client():
    osm = OpenStreetMap()
    osm._http = FakeHttp()  # noqa: SLF001
    return osm


# downloading the .osc and then uploading builds the change twice
def test_editing_an_element_does_not_edit_the_cached_one():
    async def run():
        osm = _client()
        (await osm.get_relation(1, json=False))['tag'] = []
        assert len((await osm.get_relation(1, json=False))['tag']) == 2
        assert osm._http.asked == 1  # noqa: SLF001

    asyncio.run(run())


def test_a_fresh_read_skips_the_cache():
    async def run():
        osm = _client()
        await osm.get_relation(1, json=False)
        await osm.get_relation(1, json=False, fresh=True)
        assert osm._http.asked == 2  # noqa: SLF001

    asyncio.run(run())
