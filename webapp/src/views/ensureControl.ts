/**
 * Connect on the first playback action (owner's decision, proposal 1): when
 * this browser holds a pairing token, pressing Play connects and pairs as
 * part of that explicit action. Report a missing credential or failed
 * connection inline with the other operation notices.
 */
import { connect, connection } from '../stores/connection'
import { pairing } from '../stores/pairing'
import { toast } from '../stores/ui'

export async function ensureControl(): Promise<boolean> {
  if (connection.connection === 'connected' && pairing.paired) return true
  if (!pairing.stored) {
    toast('pair_to_control')
    return false
  }
  if (connection.connection === 'disconnected') await connect()
  if (connection.connection === 'connected' && pairing.paired && connection.identity?.compatible) return true
  toast(connection.notice ?? 'pair_to_control')
  return false
}
