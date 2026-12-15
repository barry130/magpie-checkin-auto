import { join } from 'node:path'
import { startService } from './lib/service.mjs'

export default {
  id: 'magpie-checkin-auto',
  async server(input, options = {}) {
    await startService(join(input.directory, 'magpie-checkin-auto'), Number(options.port ?? 37165))
    return {}
  },
}
