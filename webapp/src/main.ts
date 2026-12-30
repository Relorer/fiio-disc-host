import { isBoardId } from './lib/boardAddress'

const address = new URL(location.href)
if (address.searchParams.has('board')) {
  const room = address.searchParams.get('board')
  const invite = address.hash.slice(1)
  address.searchParams.delete('board')
  address.hash = isBoardId(invite) ? '/board?invite=' + invite : isBoardId(room) ? '/board/' + room : '/board'
  history.replaceState(history.state, '', address)
}

void import('./player')
