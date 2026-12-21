import { DurableObject } from 'cloudflare:workers'

// Keep the existing namespaces deployable. An alarm already scheduled on an old
// version is consumed here without opening a socket or scheduling another alarm.
export class FanBroker extends DurableObject {
  alarm() {}
}

export class NightLightBroker extends DurableObject {
  alarm() {}
}

export class VacuumPublisher extends DurableObject {}
