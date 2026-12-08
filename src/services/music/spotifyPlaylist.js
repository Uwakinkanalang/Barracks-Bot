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

const SPOTIFY_TRACK_URL = /(?:https?:\\/\\/)?(?:www\\.)?open\\.spotify\\.com\\/track\\/([A-Za-z0-9]+)/i;
const SPOTIFY_OEMBED_URL = 'https://open.spotify.com/oembed?url=';

export function getSpotifyTrackId(input) {
    const match = String(input || '').trim().match(SPOTIFY_TRACK_URL);
    return match?.[1] || null;
}

export async function fetchPublicSpotifyTrack(input) {
    const trackId = getSpotifyTrackId(input);
    if (!trackId) return null;

    const response = await fetch(SPOTIFY_OEMBED_URL + encodeURIComponent('https://open.spotify.com/track/' + trackId), {
        headers: {
            accept: 'application/json',
            'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
        },
        signal: AbortSignal.timeout(15000),
    });

    if (response.status === 404 || response.status === 403) {
        throw new Error('Spotify could not provide this track. It may be private or unavailable.');
    }
    if (response.status === 429) {
        throw new Error('Spotify is temporarily rate-limiting track requests. Please try again in a minute.');
    }
    if (!response.ok) {
        throw new Error('Spotify track lookup failed (HTTP ' + response.status + '). Please try again later.');
    }

    let metadata;
    try {
        metadata = await response.json();
    } catch {
        throw new Error('Spotify returned unreadable track details. Please try again later.');
    }

    const title = String(metadata.title || '').trim();
    const artist = String(metadata.author_name || '').trim();
    if (!title || !artist) {
        throw new Error('Spotify did not provide the title and artist for this track.');
    }

    return { id: trackId, title, artist };
}
