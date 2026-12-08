const SPOTIFY_EMBED_BASE = 'https://open.spotify.com/embed/playlist/';
const SPOTIFY_PLAYLIST_URL = /(?:https?:\/\/)?(?:www\.)?open\.spotify\.com\/playlist\/([A-Za-z0-9]+)/i;

function findEntity(value, depth = 0) {
    if (!value || typeof value !== 'object' || depth > 10) return null;
    if (Array.isArray(value)) {
        for (const item of value) {
            const found = findEntity(item, depth + 1);
            if (found) return found;
        }
        return null;
    }
    if (Array.isArray(value.trackList)) return value;
    for (const item of Object.values(value)) {
        const found = findEntity(item, depth + 1);
        if (found) return found;
    }
    return null;
}

export function getSpotifyPlaylistId(input) {
    const match = String(input || '').trim().match(SPOTIFY_PLAYLIST_URL);
    return match?.[1] || null;
}

export async function fetchPublicSpotifyPlaylist(input) {
    const playlistId = getSpotifyPlaylistId(input);
    if (!playlistId) return null;

    const response = await fetch(SPOTIFY_EMBED_BASE + playlistId, {
        headers: {
            accept: 'text/html,application/xhtml+xml',
            'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
        },
        signal: AbortSignal.timeout(15000),
    });

    if (response.status === 404 || response.status === 403) {
        throw new Error('Spotify could not provide this playlist. It may be private, unavailable, or personalized.');
    }
    if (response.status === 429) {
        throw new Error('Spotify is temporarily rate-limiting playlist requests. Please try again in a minute.');
    }
    if (!response.ok) {
        throw new Error('Spotify playlist lookup failed (HTTP ' + response.status + '). Please try again later.');
    }

    const html = await response.text();
    const match = html.match(/<script[^>]+id=["']__NEXT_DATA__["'][^>]*>([\s\S]*?)<\/script>/i);
    if (!match) {
        throw new Error('Spotify did not expose a readable track list for this playlist. Try a regular public playlist instead of a personalized mix.');
    }

    let pageData;
    try {
        pageData = JSON.parse(match[1]);
    } catch {
        throw new Error('Spotify returned an unreadable playlist response. Please try again later.');
    }

    const entity = findEntity(pageData);
    if (!entity) {
        throw new Error('Spotify did not expose a readable track list for this playlist. It may be a personalized mix or an unsupported playlist type.');
    }

    const tracks = entity.trackList
        .filter(item => item && typeof item === 'object')
        .map(item => {
            const uri = String(item.uri || '');
            const title = String(item.title || item.name || '').trim();
            const artist = String(item.subtitle || (Array.isArray(item.artists) ? item.artists.map(a => a?.name).filter(Boolean).join(', ') : item.artists || '')).trim();
            return { id: uri.startsWith('spotify:track:') ? uri.slice('spotify:track:'.length) : '', title, artist };
        })
        .filter(track => track.title && track.artist && (!track.id || /^[A-Za-z0-9]+$/.test(track.id)));

    if (!tracks.length) {
        throw new Error('No playable tracks were found in that Spotify playlist. It may be personalized or unavailable.');
    }

    return {
        name: String(entity.name || entity.title || 'Spotify Playlist'),
        tracks: tracks.slice(0, 100),
        truncated: tracks.length > 100,
    };
}

const SPOTIFY_TRACK_URL = /open\.spotify\.com\/track\/([A-Za-z0-9]+)/i;
const SPOTIFY_OEMBED_URL = 'https://open.spotify.com/oembed?url=';
const SPOTIFY_TRACK_EMBED_BASE = 'https://open.spotify.com/embed/track/';
const SPOTIFY_USER_AGENT = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';

export function getSpotifyTrackId(input) {
    const match = String(input || '').trim().match(SPOTIFY_TRACK_URL);
    return match?.[1] || null;
}

function decodeSpotifyText(value) {
    return String(value || '')
        .replace(/&amp;/g, '&')
        .replace(/&quot;/g, '"')
        .replace(/&#x27;|&#39;/g, "'")
        .replace(/&lt;/g, '<')
        .replace(/&gt;/g, '>')
        .trim();
}

function findSpotifyTrackEntity(value, trackId, depth = 0) {
    if (!value || typeof value !== 'object' || depth > 14) return null;
    if (Array.isArray(value)) {
        for (const item of value) {
            const found = findSpotifyTrackEntity(item, trackId, depth + 1);
            if (found) return found;
        }
        return null;
    }

    const uri = String(value.uri || value.external_urls?.spotify || '');
    const id = String(value.id || '');
    const matchesTrack = uri.includes(trackId) || id === trackId;
    const title = String(value.title || value.name || '').trim();
    const artists = Array.isArray(value.artists)
        ? value.artists.map(item => typeof item === 'string' ? item : item?.name).filter(Boolean).join(', ')
        : String(value.artists || value.artistName || value.subtitle || '').trim();

    if (matchesTrack && title && artists) return { title, artist: artists };

    for (const item of Object.values(value)) {
        const found = findSpotifyTrackEntity(item, trackId, depth + 1);
        if (found) return found;
    }
    return null;
}

function extractSpotifyEmbedTrack(html, trackId) {
    const script = html.match(/<script[^>]+id=["']__NEXT_DATA__["'][^>]*>([\s\S]*?)<\/script>/i);
    if (script) {
        try {
            const data = JSON.parse(script[1]);
            const found = findSpotifyTrackEntity(data, trackId);
            if (found) return found;
        } catch {
            // Continue to metadata-tag fallbacks.
        }
    }

    const titleTag = html.match(/<meta[^>]+property=["']og:title["'][^>]+content=["']([^"']+)["']/i)
        || html.match(/<meta[^>]+content=["']([^"']+)["'][^>]+property=["']og:title["']/i);
    const descriptionTag = html.match(/<meta[^>]+property=["']og:description["'][^>]+content=["']([^"']+)["']/i)
        || html.match(/<meta[^>]+content=["']([^"']+)["'][^>]+property=["']og:description["']/i);
    const pageTitle = decodeSpotifyText(titleTag?.[1]);
    const description = decodeSpotifyText(descriptionTag?.[1]);
    const artistMatch = description.match(/(?:by|Song by)\s+(.+?)(?:\s*[|•-]\s*Spotify)?$/i);
    if (pageTitle && artistMatch?.[1]) {
        return {
            title: pageTitle.replace(/\s*[|•-]\s*Spotify$/i, '').trim(),
            artist: artistMatch[1].trim(),
        };
    }
    return null;
}

export async function fetchPublicSpotifyTrack(input) {
    const trackId = getSpotifyTrackId(input);
    if (!trackId) return null;

    const headers = {
        accept: 'application/json,text/html,application/xhtml+xml',
        'user-agent': SPOTIFY_USER_AGENT,
    };
    const canonicalUrl = 'https://open.spotify.com/track/' + trackId;

    // Spotify's oEmbed response is the lightest metadata source, but some
    // responses omit author_name. Fall back to the public track embed page.
    try {
        const response = await fetch(SPOTIFY_OEMBED_URL + encodeURIComponent(canonicalUrl), {
            headers,
            signal: AbortSignal.timeout(12000),
        });
        if (response.status === 429) {
            throw new Error('Spotify is temporarily rate-limiting track requests. Please try again in a minute.');
        }
        if (response.ok) {
            const metadata = await response.json().catch(() => null);
            const title = String(metadata?.title || '').trim();
            const artist = String(metadata?.author_name || '').trim();
            if (title && artist) return { id: trackId, title, artist };
        }
    } catch (error) {
        if (/rate-limiting/.test(error.message || '')) throw error;
        // Try the embed page below.
    }

    const response = await fetch(SPOTIFY_TRACK_EMBED_BASE + trackId, {
        headers: {
            accept: 'text/html,application/xhtml+xml',
            'user-agent': SPOTIFY_USER_AGENT,
        },
        signal: AbortSignal.timeout(15000),
    });
    if (response.status === 429) {
        throw new Error('Spotify is temporarily rate-limiting track requests. Please try again in a minute.');
    }
    if (response.status === 404 || response.status === 403) {
        throw new Error('Spotify could not provide this track. It may be private or unavailable.');
    }
    if (!response.ok) {
        throw new Error('Spotify track lookup failed (HTTP ' + response.status + '). Please try again later.');
    }

    const metadata = extractSpotifyEmbedTrack(await response.text(), trackId);
    if (!metadata?.title || !metadata?.artist) {
        throw new Error('Spotify returned the track page, but its public metadata did not include a readable title and artist.');
    }
    return { id: trackId, title: metadata.title, artist: metadata.artist };
}


export async function resolveSpotifyShortLink(input) {
    const value = String(input || '').trim();
    if (!/^https?:\/\/open\.spotify\.com\/s\/[A-Za-z0-9]+(?:[/?#].*)?$/i.test(value)) return value;

    const supported = (candidate) => {
        const decoded = String(candidate || '').replace(/\\u0026/g, '&').replace(/&amp;/g, '&').replace(/\\\//g, '/');
        const match = decoded.match(/https?:\/\/open\.spotify\.com\/(track|playlist)\/([A-Za-z0-9]+)/i)
            || decoded.match(/open\.spotify\.com\/(track|playlist)\/([A-Za-z0-9]+)/i);
        return match ? 'https://open.spotify.com/' + match[1].toLowerCase() + '/' + match[2] : null;
    };

    try {
        const response = await fetch(value, {
            method: 'GET',
            redirect: 'follow',
            headers: {
                'user-agent': SPOTIFY_USER_AGENT,
                accept: 'text/html,application/xhtml+xml,application/json',
            },
            signal: AbortSignal.timeout(15000),
        });

        const finalUrl = supported(response.url);
        if (finalUrl) return finalUrl;

        const body = await response.text();
        // Some Spotify /s/ links serve an app-shell page instead of an HTTP
        // redirect. Inspect canonical/meta tags and embedded page state too.
        const candidates = [
            body.match(/<link[^>]+rel=["']canonical["'][^>]+href=["']([^"']+)["']/i)?.[1],
            body.match(/<meta[^>]+property=["']og:url["'][^>]+content=["']([^"']+)["']/i)?.[1],
            body.match(/<meta[^>]+http-equiv=["']refresh["'][^>]+content=["'][^;]+;\s*url=([^"']+)["']/i)?.[1],
            body.match(/(?:spotify:)(track|playlist):([A-Za-z0-9]+)/i)?.[0],
        ];
        for (const candidate of candidates) {
            if (!candidate) continue;
            const fromUrl = supported(candidate);
            if (fromUrl) return fromUrl;
            const uri = String(candidate).match(/spotify:(track|playlist):([A-Za-z0-9]+)/i);
            if (uri) return 'https://open.spotify.com/' + uri[1].toLowerCase() + '/' + uri[2];
        }

        // Search serialized JSON / inline scripts for a Spotify track or
        // playlist URI when the page has no canonical URL.
        const uri = body.match(/spotify:(track|playlist):([A-Za-z0-9]+)/i);
        if (uri) return 'https://open.spotify.com/' + uri[1].toLowerCase() + '/' + uri[2];

        const embedded = supported(body);
        if (embedded) return embedded;
        throw new Error('Spotify short link page did not expose its destination. Please paste the full track or playlist link.');
    } catch (error) {
        if (error.message?.includes('did not expose')) throw error;
        throw new Error('Could not resolve that Spotify short link. Please try the full Spotify track or playlist URL.');
    }
}
