import { genreTracks } from '../domain/genre'
import { sortTracks } from '../domain/history'
import { connection } from './connection'
import { history } from './history'
import { isLiked } from './hostState'
import { allTracks, favorites } from './library'
import { trackSort } from './preferences'

/** Keep the filtered list and the browser queue in the same order, including liked podcast episodes. */
export function favoriteTracks(genre?: string | null) {
  const liked = connection.mediaServer ? allTracks.value.filter((track) => isLiked(track.path)) : favorites.value
  return sortTracks(genre ? genreTracks(liked, genre) : liked, trackSort.value, history.most)
}
