// the OSM instance the server signs in to and uploads to; see OSM_URL in config.py.
// Map data always comes from Overpass, which only indexes live OSM, so links to
// downloaded elements stay on openstreetmap.org rather than using this.
export const osmUrl = document.documentElement.dataset.osmUrl
export const osmIsLive = document.documentElement.dataset.osmLive === "true"
// the size in degrees of a download cell; see DOWNLOAD_RELATION_GRID_SIZE in config.py
export const downloadGridSize = Number.parseFloat(document.documentElement.dataset.downloadGridSize)
// the most new cells one download may ask for; see VIEW_DOWNLOAD_MAX_CELLS in config.py
export const downloadMaxCells = Number.parseInt(document.documentElement.dataset.downloadMaxCells, 10)
// empty unless MAPBOX_TOKEN is set; see config.py
export const mapboxToken = document.documentElement.dataset.mapboxToken

// The NaPTAN Viewer, which shows a stop or route against NaPTAN and the timetables. Its
// regions are NaPTAN's administrative areas, which an ATCO code starts with.
const NAPTAN_VIEWER_URL = "https://naptan.ryan-bush.com"
const naptanViewerRegion = (atcoCode) => encodeURIComponent(atcoCode.slice(0, 3))

export const naptanViewerStopUrl = (atcoCode) =>
    `${NAPTAN_VIEWER_URL}/#/map/${naptanViewerRegion(atcoCode)}/stop/${encodeURIComponent(atcoCode)}`

export const naptanViewerRouteUrl = (atcoCode, relationId) =>
    `${NAPTAN_VIEWER_URL}/#/map/${naptanViewerRegion(atcoCode)}/route/${relationId}`

export const escapeHtml = (text) => {
    const div = document.createElement("div")
    div.textContent = text
    return div.innerHTML
}

export const haversine_distance = (latLng1, latLng2) => {
    const R = 6371000 // metres

    const toRadians = (degrees) => (degrees * Math.PI) / 180

    const φ1 = toRadians(latLng1[0]) // φ, λ in radians
    const φ2 = toRadians(latLng2[0])
    const Δφ = toRadians(latLng2[0] - latLng1[0])
    const Δλ = toRadians(latLng2[1] - latLng1[1])

    const a = Math.sin(Δφ / 2) ** 2 + Math.cos(φ1) * Math.cos(φ2) * Math.sin(Δλ / 2) ** 2
    const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a))

    return R * c // in metres
}

export const createElementFromHTML = (html) => {
    let body = undefined

    html = html.trim()

    if (html.startsWith("<tr")) body = document.createElement("tbody")
    else body = document.createElement("div")

    body.innerHTML = html
    return body.firstChild
}

export const deflateCompress = async (data) => {
    if (typeof data !== "string") {
        data = JSON.stringify(data)
    }

    const encoder = new TextEncoder()
    const compressionStream = new CompressionStream("deflate-raw")

    const writer = compressionStream.writable.getWriter()
    writer.write(encoder.encode(data))
    writer.close()

    const reader = compressionStream.readable.getReader()

    const chunks = []
    let totalLength = 0

    while (true) {
        const { done, value } = await reader.read()

        if (done) break

        chunks.push(value)
        totalLength += value.length
    }

    const concatenatedChunks = new Uint8Array(totalLength)
    let position = 0

    for (const chunk of chunks) {
        concatenatedChunks.set(chunk, position)
        position += chunk.length
    }

    return concatenatedChunks
}

export const deflateDecompress = async (data) => {
    const decompressionStream = new DecompressionStream("deflate-raw")

    const writer = decompressionStream.writable.getWriter()
    writer.write(data)
    writer.close()

    const reader = decompressionStream.readable.getReader()

    const chunks = []
    let totalLength = 0

    while (true) {
        const { done, value } = await reader.read()

        if (done) break

        chunks.push(value)
        totalLength += value.length
    }

    const concatenatedChunks = new Uint8Array(totalLength)
    let position = 0

    for (const chunk of chunks) {
        concatenatedChunks.set(chunk, position)
        position += chunk.length
    }

    const decoder = new TextDecoder()
    const json = decoder.decode(concatenatedChunks)
    return JSON.parse(json)
}

export const getBusCollectionName = (collection) => {
    const displayName = (stop) => (stop ? stop.name : "")
    const platformName = displayName(collection.platform)
    const stopName = displayName(collection.stop)
    const longestDisplayName = platformName.length >= stopName.length ? platformName : stopName
    return longestDisplayName || "<i>Unnamed</i>"
}
